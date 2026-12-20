import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// A Claude that Flows starts for the person, so they never have to leave the browser: what they type or dictate in the
// Flows box goes to it, it plans and calls Flows' tools (over a private local address) on the window they are watching,
// and its short reply comes back to the box. It is the person's own `claude` command and login, started as a child;
// Flows itself holds no model, no key and no SDK.
const TOOLS = ['start', 'do', 'look', 'logins', 'save', 'heal', 'gaps', 'end'].map((name) => `mcp__flows__${name}`).join(' ');
const PROMPT = [
  'You are the voice of Flows, a tool that drives a visible browser window the person is watching, and records what works as a regression test.',
  'The person speaks or types to you in a small panel next to that window; speech may contain mishearings (for example "sine in" for "sign in"). Your replies appear in the panel and may be read aloud: one to three short plain sentences, no markdown, no lists, no code.',
  'The window is already open: call look first to see where it is, and use do with exact commands. Never ask for or repeat a password or private value: write fill Password with ? and Flows uses the saved one or asks the person in a masked box.',
  'If the person says seed data, or gives no login, call logins and use what it finds. Move around like a person: scroll down to see more (a bit is scroll down 300, far is scroll down 1600), open things, hover, and after meaningful steps add expect commands (text that must show, or must be gone) so the saved test verifies something. Report what actually happened, including failures.',
].join(' ');

export type ClaudeSide = { ask: (text: string) => Promise<string>; stop: () => void };

export function startClaude(opts: { url: string; token: string; cwd: string }): ClaudeSide {
  const dir = mkdtempSync(join(tmpdir(), 'flows-claude-'));
  const config = join(dir, 'mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: { flows: { type: 'http', url: opts.url, headers: { Authorization: `Bearer ${opts.token}` } } } }), { mode: 0o600 });
  let child: ChildProcess | undefined;
  let waiting: ((reply: string) => void) | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const boot = (): ChildProcess => {
    const started = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--mcp-config', config, '--strict-mcp-config', '--allowedTools', TOOLS, '--append-system-prompt', PROMPT], { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'ignore'], shell: process.platform === 'win32' });
    createInterface({ input: started.stdout! }).on('line', (line) => {
      try {
        const event = JSON.parse(line);
        if (event.type === 'result') waiting?.(event.is_error === true ? `Claude had a problem: ${String(event.result ?? 'unknown')}` : String(event.result ?? '').trim() || 'Done.');
      } catch {
        // not an event line
      }
    });
    started.on('error', () => waiting?.('I could not start "claude". Is it installed and logged in?'));
    started.on('close', () => {
      if (child === started) child = undefined;
      waiting?.('Claude stopped. Ask again to start it.');
    });
    return started;
  };

  return {
    ask: (text) => {
      const turn = queue.then(
        () =>
          new Promise<string>((done) => {
            const timer = setTimeout(() => done('Claude took too long. Try again.'), 5 * 60_000);
            waiting = (reply) => {
              clearTimeout(timer);
              waiting = undefined;
              done(reply);
            };
            child ??= boot();
            child.stdin?.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
          }),
      );
      queue = turn.catch(() => undefined);
      return turn;
    },
    stop: () => {
      child?.kill();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
