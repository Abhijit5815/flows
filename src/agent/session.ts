import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { Page } from 'playwright-core';
import type { Project } from '../config/project.ts';
import { launchBrowser, newContext } from '../live/browser.ts';
import { sessionFile } from '../live/login.ts';
import { parseCommand, perform, shown, type Call, type Step } from './agent.ts';
import { accuracy, learn, loadLessons, record } from './learning.ts';
import { saveFlow } from './suite.ts';
import { interpret, type Snapshot } from './understand.ts';

// What the page calls its fields and clickable things right now, so "the sine in button" can become "Sign in".
const snapshotOf = (page: Page): Promise<Snapshot> =>
  page
    .evaluate(() => {
      const text = (element: Element) => (element.getAttribute('aria-label') || (element as HTMLInputElement).value || element.textContent || '').trim().replace(/\s+/g, ' ');
      const fields = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select')].flatMap((field) => [
        ...[...((field as HTMLInputElement).labels ?? [])].map((label) => text(label)),
        field.getAttribute('aria-label') ?? '',
        field.getAttribute('placeholder') ?? '',
        field.getAttribute('name') ?? '',
      ]);
      const clickables = [...document.querySelectorAll('button, a[href], [role=button], input[type=submit], input[type=button]')].map(text);
      return { fields: fields.filter((name) => name !== ''), clickables: clickables.filter((name) => name !== '') };
    })
    .catch(() => ({ fields: [], clickables: [] }));

// The agent session: a visible browser window and a text box you talk to (speak into it, or type). What you say is
// turned into commands and, while the agent is still learning you, shown in the box for you to correct before
// anything runs. A correction teaches it; when it has been right 20 times running it suggests --auto, which runs what
// it is sure of without asking and still asks about the rest. A line that fails is reported and not kept.
// Not read-only: the person is the one telling it what to do, so a click on "Log in" really logs in.
export async function runAgent(project: Project, start: string, opts: { as?: string; auto?: boolean; input?: Readable; log?: (line: string) => void } = {}): Promise<void> {
  const log = opts.log ?? console.log;
  const origin = new URL(start).origin;
  const live = opts.input === undefined && process.stdin.isTTY === true; // a person at a keyboard, so there is a box to edit in
  const saved = opts.as === undefined ? undefined : sessionFile(project, opts.as);
  const { browser, name } = await launchBrowser(project.config.browser, false);
  const context = await newContext(browser, saved !== undefined && existsSync(saved) ? saved : undefined);
  const page = await context.newPage();
  const steps: Step[] = [];
  const lessons = loadLessons(project);

  // What the app asked of its own server because of a step, kept with the step: a test cannot see this from the page.
  const calls: Call[] = [];
  page.on('response', (response) => {
    const request = response.request();
    const url = new URL(response.url());
    const type = request.resourceType();
    if (url.origin === origin && (type === 'fetch' || type === 'xhr' || (type === 'document' && request.method() !== 'GET'))) calls.push({ method: request.method(), path: url.pathname, status: response.status() });
  });

  const open = async (step: Step): Promise<boolean> => {
    try {
      calls.length = 0;
      const performed = await perform(page, step, origin);
      const done = performed.map((each) => (each.do === 'click' && calls.length > 0 ? { ...each, calls: [...calls] } : each));
      steps.push(...done);
      log(`  ok  ${done.map(shown).join('  then  ')}`);
      return true;
    } catch (error) {
      log(`  failed, not recorded: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`);
      return false;
    }
  };

  // Runs commands in order and stops at the first that fails; 'quit' when the person is done.
  const execute = async (commands: readonly string[]): Promise<'ok' | 'failed' | 'quit'> => {
    for (const text of commands) {
      const command = parseCommand(text, origin);
      if (command === undefined) {
        log(`  not a command: ${text}`);
        return 'failed';
      }
      if (command.kind === 'step') {
        if (command.url !== undefined && new URL(command.url).origin !== origin) {
          log(`  failed, not recorded: that is another site (${new URL(command.url).origin}); a recorded flow stays on ${origin}`);
          return 'failed';
        }
        if (!(await open(command.step))) return 'failed';
      } else if (command.kind === 'show') steps.forEach((step, index) => log(`  ${index + 1}. ${shown(step)}`));
      else if (command.kind === 'undo') log(steps.pop() === undefined ? '  nothing to undo' : '  dropped the last step from the recording (the page is where it is)');
      else if (command.kind === 'look') {
        const here = await snapshotOf(page);
        log(`  ${page.url()}\n  fields: ${here.fields.join(' | ') || 'none'}\n  buttons and links: ${here.clickables.join(' | ') || 'none'}`);
      } else if (command.kind === 'save') {
        try {
          const saved = saveFlow(project, command.arg, steps, origin);
          log(saved.spec === undefined ? '  not saved as a test' : `  saved ${saved.spec}`);
          for (const line of saved.lines) log(line);
        } catch (error) {
          log(`  ${error instanceof Error ? error.message : String(error)}`);
          return 'failed';
        }
      } else return 'quit';
    }
    return 'ok';
  };

  const recent = accuracy(project);
  log(`${name} is open. Say what to do, in your own words ("go to /login, type me@x.com in the email box, hit sign in, then wait a couple of seconds"). "save <name>" adds it to the regression suite; "quit" ends.`);
  if (live && !opts.auto) log('I show you what I understood before I do it: change it if it is wrong (that teaches me), clear the line to skip, Enter to run.');
  if (recent.asked >= 20 && recent.accepted / recent.asked >= 0.95) log(`I was right ${recent.accepted} of the last ${recent.asked} times. Start with --auto and I will only stop to ask when I am unsure.`);

  await open({ do: 'open', path: new URL(start).pathname + new URL(start).search });
  const lines = createInterface({ input: opts.input ?? process.stdin, ...(live ? { output: process.stdout, prompt: '> ' } : {}) });
  let pending: { heard: string; proposed: string[] } | undefined;
  if (live) lines.prompt();
  for await (const line of lines) {
    const said = line.trim();
    let next: 'ok' | 'failed' | 'quit' = 'ok';
    if (pending !== undefined) {
      // The box was shown with what I understood; this is what the person made of it.
      const { heard, proposed } = pending;
      const final = said.split(/\s*;\s*/).filter((command) => command !== '');
      const bad = final.find((command) => parseCommand(command, origin) === undefined);
      if (said === '') {
        record(project, 'skipped');
        log('  skipped');
        pending = undefined;
      } else if (bad !== undefined) {
        log(`  I can't run "${bad}"; write it as a command, like: click Sign in`);
        lines.write(said);
      } else {
        pending = undefined;
        next = await execute(final);
        const same = final.join('; ') === proposed.join('; ');
        record(project, same ? 'accepted' : proposed.length === 0 ? 'taught' : 'edited');
        if (!same && next !== 'failed') {
          learn(project, heard, proposed, final);
          lessons.splice(0, lessons.length, ...loadLessons(project));
          log('  got it, I will remember that');
        }
      }
    } else if (said !== '' && !said.startsWith('#')) {
      const understood = interpret(said, await snapshotOf(page), lessons);
      for (const note of understood.notes) log(`  ${note}`);
      const asTyped = understood.commands.join('; ') === said;
      if (understood.commands.length === 0 && !live) log('  not a command; for example: open /login, fill email with a@b.c, click Sign in');
      else if (!live || asTyped || (opts.auto === true && understood.confident)) {
        if (!asTyped) log(`  understood: ${understood.commands.join('; ')}`);
        next = await execute(understood.commands);
      } else {
        pending = { heard: said, proposed: understood.commands };
        log(understood.commands.length === 0 ? "  I didn't understand that. Write it as commands (click Sign in; fill Email with a@b.c) and I will learn it:" : `  I understood${understood.confident ? '' : ' (not sure)'}:`);
        lines.write(understood.commands.join('; '));
      }
    }
    if (next === 'quit') break;
    if (live) lines.prompt();
  }
  await browser.close();
}
