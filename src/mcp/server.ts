import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Project } from '../config/project.ts';
import { describe, explain } from '../agent/agent.ts';
import { healFlows } from '../agent/heal.ts';
import { loadRecorded } from '../agent/suite.ts';
import { corrected, loadLessons, record } from '../agent/learning.ts';
import { gapLines } from '../agent/report.ts';
import { openSession, snapshotOf, type Session } from '../agent/session.ts';
import { interpret } from '../agent/understand.ts';

// Flows as tools for Claude (terminal or desktop). You talk to Claude; Claude plans and calls these; Flows drives a
// visible browser, records what worked and writes the test. Every reply is a few plain sentences, because Claude reads
// them aloud. Speaking and hearing are Claude's job, not Flows'.
// shortcut: speaks MCP's JSON-RPC over stdio by hand (initialize, tools/list, tools/call), no SDK; move to the
// official SDK if resources, prompts or streaming are ever needed.

const text = { type: 'string' } as const;
const TOOLS = [
  { name: 'start', description: 'Open the app in a visible browser to begin (or continue) recording. Give the URL to start on; "as" reuses a saved login. Returns what is on the page.', inputSchema: { type: 'object', properties: { url: text, as: text }, required: ['url'] } },
  { name: 'do', description: 'Do something in the browser. Either "say": what the person said, in their own words (Flows reads it and acts only when sure), or "commands": exact commands, e.g. "open /login", "fill Email with a@b.c", "click Sign in", "click Add to cart within Desk lamp", "expect Welcome", "wait 2", "undo". Prefer commands once you know the page from "look". Each success is recorded for the test. Never ask for or repeat a password or any private value: write fill Password with ? (or $FLOWS_PASSWORD) and Flows uses the one in flows.env, or asks the person to type it in a masked box in the browser (it never reaches you). To make data up, write fill Email with {email} ({email} {name} {phone} {text} {number} {date} {password}): the saved test makes fresh values on every run.', inputSchema: { type: 'object', properties: { say: text, commands: { type: 'array', items: text } } } },
  { name: 'look', description: 'What is on the current page: its headings, fields, buttons and links, and the start of its text.', inputSchema: { type: 'object', properties: {} } },
  { name: 'save', description: 'Save everything recorded so far as a regression test, in the project\'s own Playwright style, and run it once. Give it a short name.', inputSchema: { type: 'object', properties: { name: text }, required: ['name'] } },
  { name: 'heal', description: 'Replay saved flows against the running app FOR REAL (logins, saves and deletes happen again) and repair the ones whose buttons or fields were renamed. Give the flow names, or all: true after the person agreed to replay everything.', inputSchema: { type: 'object', properties: { names: { type: 'array', items: text }, all: { type: 'boolean' } } } },
  { name: 'gaps', description: 'Which flows found in the code the saved flows cover, and which they do not.', inputSchema: { type: 'object', properties: {} } },
  { name: 'end', description: 'Close the browser and finish the session.', inputSchema: { type: 'object', properties: {} } },
] as const;

type Args = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

export function serve(project: Project, io: { input?: Readable; output?: Writable } = {}): Promise<void> {
  let session: Session | undefined;
  let lastSay: { heard: string; proposed: string[] } | undefined; // an unsure reading, so Claude's correction can teach it
  const out = io.output ?? process.stdout;
  const send = (message: unknown) => out.write(`${JSON.stringify(message)}\n`);

  const need = (): Session => {
    if (session === undefined) throw new Error('No browser is open yet. Call start with the app URL first.');
    return session;
  };
  const here = async (s: Session) => describe(s.page.url(), await snapshotOf(s.page));
  const run = async (s: Session, commands: string[]) => {
    const { value, said } = await s.turn(() => s.capture(() => s.execute(commands)));
    return { status: value, text: `${said.join(' ')}${value === 'failed' ? ' Stopped there.' : ''}\n${await here(s)}` };
  };

  const tools: Record<string, (args: Args) => Promise<string>> = {
    async start(args) {
      const url = str(args.url);
      if (url === undefined) throw new Error('Give the app URL to start on.');
      await session?.end();
      const boot: string[] = [];
      session = await openSession(project, url, { ...(str(args.as) === undefined ? {} : { as: str(args.as) as string }), log: (line) => boot.push(line.trim()) });
      return `${boot.filter((line) => line !== '').join(' ')}\n${await here(session)}`;
    },
    async do(args) {
      const s = need();
      const commands = list(args.commands);
      if (commands.length > 0) {
        const result = await run(s, commands);
        // Claude corrected an unsure reading: remember it, but only when the corrected commands worked.
        if (lastSay !== undefined && corrected(project, lastSay.heard, lastSay.proposed, commands, result.status)) s.lessons.splice(0, s.lessons.length, ...loadLessons(project));
        lastSay = undefined;
        return result.text;
      }
      const said = str(args.say);
      if (said === undefined) throw new Error('Give either "say" or "commands".');
      const understood = interpret(said, await s.snap(), s.lessons);
      const notes = understood.notes.join(' ');
      if (understood.commands.length === 0) {
        lastSay = { heard: said, proposed: [] };
        return `I did not understand "${said}". ${notes}\n${await here(s)}\nSend exact commands instead.`;
      }
      if (!understood.confident) {
        lastSay = { heard: said, proposed: understood.commands };
        return `I am not sure what "${said}" means here. My best reading is: ${understood.commands.join('; ')}. I did nothing. Send the exact commands if that is right or needs changing.\n${await here(s)}`;
      }
      lastSay = undefined;
      record(project, 'accepted');
      return `${notes} ${(await run(s, understood.commands)).text}`.trim();
    },
    async look() {
      const s = need();
      // The words on the page too, so Claude can say what a section says, not only that it exists.
      const words = await s.page.evaluate(() => (document.querySelector('main') ?? document.body).innerText.replace(/\s+/g, ' ').trim().slice(0, 900)).catch(() => '');
      return `${await here(s)}${words === '' ? '' : `\nText on the page: ${words}`}`;
    },
    async save(args) {
      const name = str(args.name);
      if (name === undefined) throw new Error('Give the flow a name.');
      const s = need();
      const { value, said } = await s.turn(() => s.capture(() => s.execute([`save ${name}`])));
      return `${said.join(' ')}${value === 'failed' ? ' It was not saved.' : ''}`;
    },
    async heal(args) {
      const saved = loadRecorded(project).map((each) => each.name);
      if (saved.length === 0) return 'There are no saved flows yet.';
      // Healing replays the flows for real: every click, form and login happens again. So it asks which, unless told "all".
      const names = list(args.names);
      if (names.length === 0 && args.all !== true) return `Healing replays flows against the live app for real, including logins and anything that saves or deletes. Which of these: ${saved.join(', ')}? Or say all.`;
      const results = await healFlows(project, { names });
      return results.map((each) => `${each.name}: ${{ fine: 'still works', healed: 'repaired', broken: 'is broken and needs a person', skipped: 'skipped' }[each.status]}${each.why === undefined ? '' : ` (${each.why.slice(0, 160)})`}${each.changes.length === 0 ? '' : `. ${each.changes.join('; ')}`}.`).join('\n');
    },
    async gaps() {
      return gapLines(project).join('\n');
    },
    async end() {
      if (session === undefined) return 'Nothing was open.';
      const s = session;
      session = undefined;
      const steps = s.steps.length;
      await s.end();
      return `Closed the browser. ${steps} step${steps === 1 ? '' : 's'} were recorded in that session.`;
    },
  };

  const lines = createInterface({ input: io.input ?? process.stdin });
  const handle = async (message: { id?: number | string; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: Args } }) => {
    const { id, method, params } = message;
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'flows', version: '0.1.0' } } });
    if (id === undefined) return; // notifications (initialized, cancelled) need no answer
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const tool = tools[params?.name ?? ''];
      if (tool === undefined) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `no tool called ${params?.name}` } });
      try {
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: await tool(params?.arguments ?? {}) }] } });
      } catch (error) {
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: explain(error) }] } });
      }
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
  };
  // One request at a time: a browser has one page, and Claude waits for each answer anyway.
  let queue: Promise<unknown> = Promise.resolve();
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return void send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); // and keep serving
    }
    queue = queue.then(() => handle(message).catch(() => undefined));
  });
  return new Promise((done) => lines.on('close', () => void queue.then(async () => (await session?.end(), done()))));
}
