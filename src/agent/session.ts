import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { Page } from 'playwright-core';
import type { Project } from '../config/project.ts';
import { launchBrowser, newContext } from '../live/browser.ts';
import { sessionFile } from '../live/login.ts';
import { describe, ENV, explain, keyOf, parseCommand, perform, plain, settle, type Call, type Step } from './agent.ts';
import { gitState, filesChanged } from '../ingest/gitstate.ts';
import { accuracy, corrected, loadLessons, record } from './learning.ts';
import { learnPage, loadSite, saveSite, type Site } from './knowledge.ts';
import { randomBytes } from 'node:crypto';
import { serveHttp } from '../mcp/server.ts';
import { startClaude } from './claude.ts';
import { speak } from './speak.ts';
import { keep, loadEnv } from './testdata.ts';
import { loadRecorded, saveFlow } from './suite.ts';
import { CURSOR, PILL } from './pill.ts';
import { interpret, type Lesson, type Snapshot } from './understand.ts';

// What the page calls its fields and clickable things right now, so "the sine in button" can become "Sign in".
export const snapshotOf = async (page: Page): Promise<Snapshot> => {
  await settle(page);
  return page
    .evaluate(() => {
      const text = (element: Element) => (element.getAttribute('aria-label') || (element as HTMLInputElement).value || element.textContent || '').trim().replace(/\s+/g, ' ');
      const fields = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select')].flatMap((field) => [
        ...[...((field as HTMLInputElement).labels ?? [])].map((label) => text(label)),
        field.getAttribute('aria-label') ?? '',
        field.getAttribute('placeholder') ?? '',
        field.getAttribute('name') ?? '',
      ]);
      const clickables = [...document.querySelectorAll('button, a[href], [role=button], [role=radio], [role=tab], [role=menuitem], [role=checkbox], [role=option], [role=switch], input[type=submit], input[type=button]')].map(text);
      const headings = [...document.querySelectorAll('h1, h2, h3, [role=heading]')].map(text).filter((name) => name !== '');
      return { fields: fields.filter((name) => name !== ''), clickables: clickables.filter((name) => name !== ''), headings };
    })
    .catch(() => ({ fields: [], clickables: [], headings: [] }));
};

// What drives the agent, whoever is talking to it (a person at a terminal, the floating pill, or Claude through the
// MCP server): a visible browser window, the steps recorded so far, and what Flows has learned about this app.
// Not read-only: the person is the one telling it what to do, so a click on "Log in" really logs in.
export type Session = {
  page: Page;
  steps: Step[];
  origin: string;
  browserName: string;
  lessons: Lesson[];
  site: Site;
  snap: () => Promise<Snapshot>;
  execute: (commands: readonly string[]) => Promise<'ok' | 'failed' | 'quit'>;
  // One thing at a time: the pill and Claude both drive this one browser, so they take turns.
  turn: <T>(work: () => Promise<T>) => Promise<T>;
  log: (line: string) => void;
  // Runs `work` and returns what the session said while it ran, as plain sentences.
  capture: <T>(work: () => Promise<T>) => Promise<{ value: T; said: string[] }>;
  end: () => Promise<void>;
};

export async function openSession(project: Project, start: string, opts: { as?: string; auto?: boolean; log?: (line: string) => void; speak?: boolean; headless?: boolean } = {}): Promise<Session> {
  const echo = opts.log ?? console.log;
  let trail: string[] | undefined; // what the run in progress said, for whoever asked (Claude, or the pill)
  const pillLog: [string, boolean][] = []; // what the floating pill shows, live, whoever is driving
  let pageRef: Page | undefined;
  const log = (line: string) => {
    echo(line);
    trail?.push(line.trim());
    if (line.trim() !== '') {
      pillLog.push([line.trim(), false]);
      void pageRef?.evaluate(() => (window as unknown as { __flowsSync?: () => void }).__flowsSync?.()).catch(() => undefined);
    }
    if (opts.speak === true && line.trim() !== '') speak(line);
  };
  loadEnv(project.root);
  const origin = new URL(start).origin;
  const saved = opts.as === undefined ? undefined : sessionFile(project, opts.as);
  const { browser, name } = await launchBrowser(project.config.browser, opts.headless === true);
  const context = await newContext(browser, saved !== undefined && existsSync(saved) ? saved : undefined);
  await context.grantPermissions(['microphone'], { origin }).catch(() => undefined); // the panel's mic button
  const page = await context.newPage();
  pageRef = page;
  const steps: Step[] = [];
  const lessons = loadLessons(project);
  const site = loadSite(project, origin);
  // The page as it is now, plus where this app's links led in earlier sessions.
  const snap = async (): Promise<Snapshot> => ({ ...(await snapshotOf(page)), pages: site.pages });

  // What the app asked of its own server because of a step, kept with the step: a test cannot see this from the page.
  const calls: Call[] = [];
  page.on('response', (response) => {
    const request = response.request();
    const url = new URL(response.url());
    const type = request.resourceType();
    if (url.origin === origin && (type === 'fetch' || type === 'xhr' || (type === 'document' && request.method() !== 'GET'))) calls.push({ method: request.method(), path: url.pathname, status: response.status() });
  });

  // The floating pill in the page: it hears (what I understood) and runs (what the box held when Enter was pressed).
  await page.exposeFunction('flowsNote', (text: string, bold: boolean) => void pillLog.push([text, bold]));
  await page.exposeFunction('flowsLog', () => pillLog);
  let queue: Promise<unknown> = Promise.resolve();
  const turn = <T>(work: () => Promise<T>): Promise<T> => (queue = queue.then(work, work)) as Promise<T>;
  await page.exposeFunction('flowsHear', (said: string) =>
    turn(async () => {
      const understood = interpret(said, await snap(), lessons);
      const asTyped = understood.commands.join('; ') === said;
      if (understood.commands.length > 0 && (asTyped || (opts.auto === true && understood.confident))) {
        trail = [];
        if (!asTyped) log(`understood: ${understood.commands.join('; ')}`);
        await execute(understood.commands);
        trail = undefined;
        return { ran: true, lines: [], notes: understood.notes, commands: understood.commands, confident: true };
      }
      return { ran: false, lines: [], notes: understood.notes, commands: understood.commands, confident: understood.confident };
    }),
  );
  await page.exposeFunction('flowsRun', (heard: string, text: string) =>
    turn(async () => {
      trail = [];
      const proposed = interpret(heard, await snap(), lessons).commands;
      const final = text.split(/\s*;\s*/).filter((command) => command !== '');
      const bad = final.find((command) => parseCommand(command, origin) === undefined);
      if (final.length === 0) {
        record(project, 'skipped');
        log('skipped');
      } else if (bad !== undefined) log(`I can't run "${bad}"; write it as a command, like: click Sign in`);
      else {
        if (corrected(project, heard, proposed, final, await execute(final))) {
          lessons.splice(0, lessons.length, ...loadLessons(project));
          log('got it, I will remember that');
        }
      }
      trail = undefined;
      return [];
    }),
  );
  await context.addInitScript(PILL);
  await context.addInitScript(CURSOR);

  // A value Flows needs and does not have: the person types it into a masked box in the browser. It goes to the page and
  // to flows.env and nowhere else: not to the log, and not to Claude.
  const ask = async (key: string, label: string): Promise<string | undefined> => {
    log(`  I need a value for ${label}: type it in the Flows box in the browser (it stays on this computer).`);
    const value = await page.evaluate((text) => (window as unknown as { __flowsAsk?: (label: string) => Promise<string | null> }).__flowsAsk?.(text), label).catch(() => undefined);
    return value === null || value === undefined || value === '' ? undefined : value;
  };

  const open = async (step: Step): Promise<boolean> => {
    try {
      calls.length = 0;
      const performed = await perform(page, step, origin, ask);
      const done = performed.map((each) => (each.do === 'click' && calls.length > 0 ? { ...each, calls: [...calls] } : each));
      // What the person typed that belongs in flows.env (a password, who they log in as) goes there, not into the test.
      // A second, different value for a field of the same name (sign-up email, then login email) gets a key of its own.
      const kept = done.map((each) => {
        if (each.do !== 'fill' || !each.secret || each.gen !== undefined || each.value === '') return each;
        let key = keyOf(each);
        for (let n = 2; process.env[key] !== undefined && process.env[key] !== each.value; n++) key = `${ENV(each.text)}_${n}`;
        const told = keep(project.root, key, each.value);
        if (told !== undefined) log(`  ${told}`);
        return key === keyOf(each) ? each : { ...each, key };
      });
      steps.push(...kept);
      // A click that moved the page teaches where that link goes, for the next session too.
      done.forEach((each, index) => {
        const next = done[index + 1];
        if (each.do === 'click' && next?.do === 'expectUrl') learnPage(site, each.text, next.path);
      });
      saveSite(project, site);
      log(`  ${done.map(plain).join(', then ')}.`);
      return true;
    } catch (error) {
      log(`  I couldn't do that, so I did not record it: ${explain(error)}`);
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
          log(`  I couldn't do that, so I did not record it: that is another site (${new URL(command.url).origin}), and a recorded flow stays on ${origin}.`);
          return 'failed';
        }
        if (!(await open(command.step))) return 'failed';
      } else if (command.kind === 'show') steps.forEach((step, index) => log(`  ${index + 1}. ${plain(step)}`));
      else if (command.kind === 'undo') log(steps.pop() === undefined ? '  nothing to undo' : '  dropped the last step from the recording (the page is where it is)');
      else if (command.kind === 'look') {
        const here = await snapshotOf(page);
        log(`  ${describe(page.url(), here)}`);
      } else if (command.kind === 'save') {
        try {
          log('  Saving it, and running the new test once.');
          const saved = await saveFlow(project, command.arg, steps, origin);
          log(saved.spec === undefined ? '  It was not kept as a test.' : `  Saved as a test: ${saved.spec}`);
          for (const line of saved.lines) log(line);
        } catch (error) {
          log(`  ${error instanceof Error ? error.message : String(error)}`);
          return 'failed';
        }
      } else return 'quit';
    }
    return 'ok';
  };

  // Has the code moved since the last session here? Then what was saved may no longer match the app.
  const now = gitState(project.root);
  if (site.head !== undefined && now !== undefined && now.commit !== site.head) {
    const files = filesChanged(project.root, site.head, now.commit);
    const saved = loadRecorded(project).length;
    log(`The code changed since your last session here${files === undefined ? '' : ` (${files} files)`}.${saved === 0 ? '' : ` You have ${saved} saved flow${saved === 1 ? '' : 's'}: run "flows heal" to check them against the app and fix what moved.`}`);
  }
  await open({ do: 'open', path: new URL(start).pathname + new URL(start).search });
  return {
    page,
    steps,
    origin,
    browserName: name,
    lessons,
    site,
    snap,
    execute,
    turn,
    log,
    capture: async (work) => {
      trail = [];
      try {
        const value = await work();
        return { value, said: trail.filter((line) => line !== '') };
      } finally {
        trail = undefined;
      }
    },
    end: async () => {
      site.sessions += 1;
      if (now !== undefined) site.head = now.commit;
      saveSite(project, site);
      await browser.close();
    },
  };
}

// The agent at a terminal: a text box you talk to (speak into it, or type). What you say is turned into commands and,
// while the agent is still learning you, shown in the box for you to correct before anything runs. A correction teaches
// it; when it has been right 20 times running it suggests --auto, which runs what it is sure of without asking and
// still asks about the rest. A line that fails is reported and not kept.
export async function runAgent(project: Project, start: string, opts: { as?: string; auto?: boolean; speak?: boolean; claude?: boolean; input?: Readable; log?: (line: string) => void; onPage?: (page: Page) => Promise<void> } = {}): Promise<void> {
  const log = opts.log ?? console.log;
  const live = opts.input === undefined && process.stdin.isTTY === true; // a person at a keyboard, so there is a box to edit in
  const session = await openSession(project, start, { ...(opts.as === undefined ? {} : { as: opts.as }), ...(opts.auto === undefined ? {} : { auto: opts.auto }), ...(opts.speak === undefined ? {} : { speak: opts.speak }), log });
  const { origin, lessons, snap, execute } = session;
  const recent = accuracy(project);
  log(`${session.browserName} is open. Say what to do, in your own words ("go to /login, type me@x.com in the email box, hit sign in, then wait a couple of seconds"). "save <name>" adds it to the regression suite; "quit" ends.`);
  if (live && !opts.auto) log('I show you what I understood before I do it: change it if it is wrong (that teaches me), clear the line to skip, Enter to run.');
  if (recent.asked >= 20 && recent.accepted / recent.asked >= 0.95) log(`I was right ${recent.accepted} of the last ${recent.asked} times. Start with --auto and I will only stop to ask when I am unsure.`);

  let stopClaude = (): void => undefined;
  if (opts.claude === true) {
    // A Claude of its own, driving this very window: type or dictate in the Flows box and it does it, and answers there.
    const token = randomBytes(16).toString('hex');
    const http = await serveHttp(project, session, token);
    const claude = startClaude({ url: http.url, token, cwd: project.root });
    await session.page.exposeFunction('flowsClaude', async (text: string) => {
      const reply = await claude.ask(text);
      if (opts.speak === true) speak(reply);
      return reply;
    });
    await session.page.evaluate(() => (window as unknown as { __flowsSync?: () => void }).__flowsSync?.()).catch(() => undefined);
    stopClaude = () => (claude.stop(), http.close());
    log('Tell Claude what to do in the Flows box in the browser: type, or dictate with your computer (macOS: the dictation key; Windows: Win+H). The Claude button there switches to exact commands.');
  }
  await opts.onPage?.(session.page);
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
        if (corrected(project, heard, proposed, final, next)) {
          lessons.splice(0, lessons.length, ...loadLessons(project));
          log('  got it, I will remember that');
        }
      }
    } else if (said !== '' && !said.startsWith('#')) {
      const understood = interpret(said, await snap(), lessons);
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
  log(`I know ${Object.keys(session.site.pages).length} pages of this app and ${loadLessons(project).length} of your phrases so far.`);
  stopClaude();
  await session.end();
}
