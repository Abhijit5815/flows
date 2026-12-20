import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Test data, two kinds. What the person has to supply (a password, a login email) lives in a local file of KEY=value
// lines, flows.env, that is never committed: the saved flow and the test hold only the key. What Flows can make up
// itself (a new email, a name, a number) is generated fresh on every run, and carries a "flows" marker so the rows it
// leaves in the app can be found and cleaned up.

export const envFile = (root: string): string => resolve(root, process.env.FLOWS_ENV_FILE ?? 'flows.env');

// Puts flows.env into the environment (what is already set wins), so the agent, heal and the run-once check see it.
export function loadEnv(root: string): void {
  const file = envFile(root);
  if (existsSync(file)) process.loadEnvFile(file);
}

// Remembers a value under its key. Never overwrites a key already in the file. The file is added to .gitignore, and
// flows.env.example lists the keys without values, so someone cloning the repo knows what to fill in.
// Returns what the person should be told, if anything.
export function keep(root: string, key: string, value: string): string | undefined {
  const file = envFile(root);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (process.env[key] !== undefined) return undefined; // it came from the environment (or this file): nothing to store
  process.env[key] = value;
  if (new RegExp(`^${key}=`, 'm').test(text)) return undefined;
  if (/["\n\r]/.test(value)) return `${key} has characters I cannot store safely: add it to ${file} yourself.`;
  appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${key}=${/^[^\s'"#\\]+$/.test(value) ? value : `"${value}"`}\n`, { mode: 0o600 });
  const keys = [...readFileSync(file, 'utf8').matchAll(/^([A-Z0-9_]+)=/gm)].map((match) => match[1]);
  writeFileSync(`${file}.example`, `${keys.map((each) => `${each}=`).join('\n')}\n`);
  const ignore = join(root, '.gitignore');
  const ignored = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
  const name = file.slice(root.length + 1);
  if (!ignored.split('\n').includes(name)) appendFileSync(ignore, `${ignored === '' || ignored.endsWith('\n') ? '' : '\n'}${name}\n`);
  return `Saved ${key} in ${name} (not committed: it is in .gitignore).`;
}

export const KINDS = ['email', 'name', 'phone', 'text', 'number', 'date', 'password'] as const;
export type Kind = (typeof KINDS)[number];
export type Gen = { kind: Kind; limit?: number; min?: number; max?: number };

// Each as the code a test runs, so the recording and the test make the same kind of value.
// FLOWS_MARKER=off drops the "flows" word from made-up values (they stay unique, but are harder to find and clear).
export const marker = (word: string): string => (process.env.FLOWS_MARKER === 'off' ? '' : word);
const TAG = '${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}';
const CODE: Record<Kind, (gen: Gen) => string> = {
  email: () => `\`${marker('flows-')}${TAG}@example.test\``, // a reserved domain: nothing is ever sent to a real address
  name: () => `\`${marker('Flows ')}${TAG}\``,
  phone: () => `String(9e9 + Math.floor(Math.random() * 1e9))`,
  text: () => `\`${marker('Flows ')}test ${TAG}\``,
  number: ({ min = 1, max = 1000 }) => `String(${min} + Math.floor(Math.random() * ${max - min + 1}))`,
  date: () => `new Date().toISOString().slice(0, 10)`,
  password: () => `\`Fl0ws-${TAG}-A1!\``,
};
export const genCode = (gen: Gen): string => (gen.limit === undefined || gen.kind === 'email' ? CODE[gen.kind](gen) : `${CODE[gen.kind](gen)}.slice(0, ${gen.limit})`);
// shortcut: the generators are our own constants run with new Function, so the recording and the test share one source;
// move to real functions if a generator ever takes user input.
export const genValue = (gen: Gen): string => String(new Function(`return ${genCode(gen)}`)());

// "a random email", "some dummy name": the spoken way to ask for one.
export const spokenGen = (text: string): Kind | undefined => {
  const match = /^(?:a|an|some|any)?\s*(?:random|new|dummy|fake|made[- ]up|test|sample)\s+(email|e-mail|name|phone|text|number|date|password)(?:\s+(?:address|number))?$/i.exec(text.trim());
  const word = match?.[1]?.toLowerCase();
  return word === undefined ? undefined : ((word === 'e-mail' ? 'email' : word) as Kind);
};

// One value per kind within a flow, so a sign-up email can be used again to log in, and a password typed twice matches.
export const genConst = (gens: readonly Gen[]): string | undefined => {
  const first = new Map(gens.map((gen) => [gen.kind, gen]).reverse() as [Kind, Gen][]);
  return first.size === 0 ? undefined : `const generated = { ${[...first.values()].map((gen) => `${gen.kind}: ${genCode(gen)}`).join(', ')} };`;
};
