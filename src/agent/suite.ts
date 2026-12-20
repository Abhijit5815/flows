import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative as pathRelative, resolve } from 'node:path';
import { z } from 'zod';
import type { Project } from '../config/project.ts';
import { FlowsError } from '../shared/errors.ts';
import { HOWS, keyOf, lineOf, q, slug, type Step } from './agent.ts';
import { envFile, genConst, KINDS, marker } from './testdata.ts';
import { importPath, profileOf, type Dialect, type Unit } from './dialect.ts';

// The regression suite Flows keeps for a project: one <name>.flow.json per recorded flow in flows-regression/ (the
// flow itself: what was done and what the app answered), and one test file per flow, written in the project's own
// style (dialect.ts). The flow file is the record; the test is made from it, so it can be made again.

export const regressionDir = (project: Project): string => join(project.root, 'flows-regression');

const CallSchema = z.object({ method: z.string(), path: z.string(), status: z.number() });
const StepSchema = z.discriminatedUnion('do', [
  z.object({ do: z.literal('open'), path: z.string() }),
  z.object({ do: z.literal('wait'), ms: z.number() }),
  z.object({ do: z.literal('waitText'), text: z.string() }),
  z.object({ do: z.literal('fill'), how: z.enum(HOWS), text: z.string(), value: z.string(), secret: z.boolean(), key: z.string().optional(), gen: z.object({ kind: z.enum(KINDS), limit: z.number().optional(), min: z.number().optional(), max: z.number().optional() }).optional() }),
  z.object({ do: z.literal('click'), how: z.enum(HOWS), text: z.string(), within: z.string().optional(), first: z.boolean().optional(), calls: z.array(CallSchema).optional() }),
  z.object({ do: z.literal('scroll'), dir: z.enum(['down', 'up', 'top', 'bottom']).optional(), px: z.number().optional(), to: z.string().optional() }),
  z.object({ do: z.literal('hover'), how: z.enum(HOWS), text: z.string() }),
  z.object({ do: z.literal('press'), key: z.string() }),
  z.object({ do: z.literal('select'), how: z.enum(HOWS), text: z.string(), value: z.string() }),
  z.object({ do: z.literal('check'), how: z.enum(HOWS), text: z.string(), on: z.boolean() }),
  z.object({ do: z.literal('expectGone'), text: z.string() }),
  z.object({ do: z.literal('expectField'), how: z.enum(HOWS), text: z.string(), value: z.string().optional(), state: z.enum(['checked', 'unchecked', 'selected']).optional() }),
  z.object({ do: z.literal('expectText'), text: z.string(), auto: z.boolean().optional() }),
  z.object({ do: z.literal('expectUrl'), path: z.string() }),
]);
export const RecordedSchema = z.object({ name: z.string(), origin: z.string(), saved: z.string(), steps: z.array(StepSchema), spec: z.string().optional() });
export type Recorded = z.infer<typeof RecordedSchema>;

export function loadRecorded(project: Project): Recorded[] {
  const dir = regressionDir(project);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith('.flow.json')).sort().flatMap((file) => {
    const parsed = RecordedSchema.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    return parsed.success ? [parsed.data] : [];
  });
}

const norm = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
const camel = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
const usesExpect = (steps: readonly Step[]) => steps.some((step) => step.do === 'expectText' || step.do === 'expectUrl' || step.do === 'expectGone' || step.do === 'expectField');

// A unit (a page-object method or helper) that does exactly these steps, with the values to hand it.
function call(unit: Unit, window: readonly Step[]): { args: string[]; secrets: string[] } | undefined {
  if (unit.ops.length !== window.length) return undefined;
  const args: string[] = [];
  const secrets: string[] = [];
  for (const [k, op] of unit.ops.entries()) {
    const step = window[k];
    if (op.act === 'goto') {
      if (step?.do !== 'open' || step.path.split('?')[0] !== op.text.split('?')[0]) return undefined;
      continue;
    }
    if (op.unknown || step === undefined || norm(op.text) !== norm(step.do === 'fill' || step.do === 'click' ? step.text : '')) return undefined;
    if (op.act === 'fill') {
      if (step.do !== 'fill' || !op.field || (op.literal !== undefined && (step.gen !== undefined || op.literal !== step.value))) return undefined;
      if (op.param !== undefined) {
        args[op.param] = step.gen ? `generated.${step.gen.kind}` : step.secret ? `process.env.${keyOf(step)} ?? ''` : q(step.value);
        if (step.secret) secrets.push(keyOf(step));
      }
    } else if (step.do !== 'click' || op.field || step.within !== undefined || step.first === true) return undefined;
  }
  return args.length === unit.params.length && args.every((arg) => arg !== undefined) ? { args, secrets } : undefined;
}

export type Emitted = { code: string; reused: string[]; secrets: string[] };

// The steps as a test in the project's style, calling what the project already has where it does the same thing.
export function emit(name: string, steps: readonly Step[], origin: string, dialect: Dialect, specFile: string, envPath?: string): Emitted {
  const relative = dialect.relativeGoto && (dialect.baseURL === undefined || dialect.baseURL === origin);
  const units = [...dialect.units].sort((a, b) => b.ops.length - a.ops.length);
  const body: string[] = [];
  const imports = new Map<string, Set<string>>();
  const instances = new Map<string, string>();
  const reused: string[] = [];
  const secrets = new Set<string>();
  const checked = new Set<string>();
  for (let i = 0; i < steps.length; ) {
    const hit = units.flatMap((unit) => {
      const found = call(unit, steps.slice(i, i + unit.ops.length));
      return found === undefined ? [] : [{ unit, ...found }];
    })[0];
    if (hit === undefined) {
      const step = steps[i] as Step;
      if (step.do === 'fill' && step.secret) secrets.add(keyOf(step));
      const line = lineOf(step, relative);
      // The same check twice with nothing done in between adds nothing.
      const isCheck = line.startsWith('await expect');
      if (!isCheck) checked.clear();
      if (!(isCheck && checked.has(line))) body.push(line);
      if (isCheck) checked.add(line);
      i++;
      continue;
    }
    const { unit, args } = hit;
    checked.clear();
    for (const name of hit.secrets) secrets.add(name);
    const from = importPath(specFile, unit.file);
    imports.set(from, (imports.get(from) ?? new Set()).add(unit.className ?? unit.name));
    if (unit.className === undefined) body.push(`await ${unit.name}(${['page', ...args].join(', ')});`);
    else {
      const variable = camel(unit.className);
      instances.set(variable, unit.className);
      body.push(`await ${variable}.${unit.name}(${args.join(', ')});`);
    }
    reused.push(`${unit.className === undefined ? unit.name : `${unit.className}.${unit.name}`}()${unit.also === undefined ? '' : ` (it also calls ${unit.also.join(', ')})`}`);
    i += unit.ops.length;
  }
  const testModule = dialect.module.startsWith('/') ? importPath(specFile, dialect.module) : dialect.module;
  const needExpect = usesExpect(steps) && !dialect.names.includes('expect');
  const indent = dialect.describe ? '    ' : '  ';
  const test = [
    `${dialect.describe ? '  ' : ''}test(${q(name)}, async ({ page }) => {`,
    ...[...instances].map(([variable, cls]) => `${indent}const ${variable} = new ${cls}(page);`),
    ...[genConst(steps.flatMap((step) => (step.do === 'fill' && step.gen !== undefined ? [step.gen] : [])))].flatMap((line) => (line === undefined ? [] : [`${indent}${line}`])),
    ...body.map((line) => `${indent}${line}`),
    `${dialect.describe ? '  ' : ''}});`,
  ];
  const code = [
    `${MARK} Run it: npx playwright test`,
    ...(secrets.size === 0 ? [] : [`// Needs: ${[...secrets].join(', ')}. Flows keeps them in flows.env (never committed, never in this file); this test loads it.`]),
    `import { ${dialect.names.join(', ')} } from '${testModule}';`,
    ...(needExpect ? [`import { expect } from '@playwright/test';`] : []),
    ...[...imports].map(([from, names]) => `import { ${[...names].join(', ')} } from '${from}';`),
    ``,
    // Playwright does not read env files itself: relative to where it runs (its config folder).
    ...(secrets.size === 0 || envPath === undefined ? [] : [`try { process.loadEnvFile(${q(pathRelative(dialect.configFile === undefined ? dirname(specFile) : dirname(dialect.configFile), envPath).replaceAll('\\', '/'))}); } catch {}`, ``]),
    ...(relative ? [] : [`const base = process.env.FLOWS_BASE_URL ?? ${q(origin)};`, ``]),
    ...(dialect.describe ? [`test.describe('Recorded flows', () => {`, ...test, `});`] : test),
    ``,
  ].join('\n');
  return { code, reused, secrets: [...secrets] };
}

// Runs the new test once, when the project has Playwright installed and nothing the run needs is missing.
export type Verdict = { ran: false; why: string } | { ran: true; ok: boolean; output: string };
export type Runner = (cwd: string, file: string) => Promise<{ status: number | null; output: string }>;
// Not spawnSync: the app being recorded may be served from this very process, and must keep answering.
const MARK = '// Recorded by "flows agent".';
const playwright: Runner = (cwd, file) =>
  new Promise((done) => {
    const child = spawn('npx', ['--no-install', 'playwright', 'test', file, '--reporter=line'], { cwd, shell: process.platform === 'win32', detached: process.platform !== 'win32' });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    // The whole group, or the browser Playwright started keeps running after npx is gone.
    const stop = () => (child.pid === undefined ? child.kill() : process.platform === 'win32' ? void spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) : process.kill(-child.pid, 'SIGKILL'));
    const timer = setTimeout(stop, 180_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, output: output.trim() });
    });
    child.on('error', (error) => done({ status: 1, output: String(error) }));
  });

export async function verify(dialect: Dialect, root: string, file: string, secrets: readonly string[], run: Runner = playwright): Promise<Verdict> {
  const cwd = dialect.configFile === undefined ? undefined : dirname(dialect.configFile);
  if (cwd === undefined) return { ran: false, why: 'the project has no playwright.config' };
  const installed = [cwd, root].some((dir) => existsSync(join(dir, 'node_modules', '@playwright', 'test')));
  if (!installed) return { ran: false, why: '@playwright/test is not installed here' };
  const missing = secrets.filter((name) => process.env[name] === undefined);
  if (missing.length > 0) return { ran: false, why: `${missing.join(', ')} not set` };
  const { status, output } = await run(cwd, file);
  // Playwright could not start its browser (not installed for this version): nothing was learned about the test.
  if (status !== 0 && /Executable doesn't exist|npx playwright install/.test(output)) return { ran: false, why: "Playwright's browser is not installed here (run: npx playwright install)" };
  // The first failure, not the footer: Playwright's report ends with attachments and usage hints.
  const lines = output.split('\n');
  const first = lines.findIndex((line) => /^\s*1\) /.test(line));
  return { ran: true, ok: status === 0, output: (first >= 0 ? lines.slice(first, first + 14) : lines.slice(-12)).join('\n') };
}

// Writes the flow file and its test. A test that was run and failed is not kept (the flow file is, so nothing said is
// lost); one that could not be run is kept and says so.
export async function saveFlow(project: Project, name: string, steps: readonly Step[], origin: string, run?: Runner): Promise<{ lines: string[]; spec?: string }> {
  if (slug(name) === '') throw new FlowsError('give the flow a name: save <name>');
  if (!steps.some((step) => step.do !== 'open')) throw new FlowsError('nothing to save yet: do something on the page first');
  const dialect = profileOf(project.root);
  const dir = regressionDir(project);
  const spec = join(dialect.testDir ?? dir, `${slug(name)}${dialect.extension}`);
  // Never replace (or, if the new test fails, delete) a test somebody else wrote: only Flows' own files are rewritten.
  if (existsSync(spec) && !readFileSync(spec, 'utf8').startsWith(MARK)) throw new FlowsError(`${spec} already exists and was not made by Flows, so I left it alone: save under another name`);
  const { code, reused, secrets } = emit(name, steps, origin, dialect, spec, envFile(project.root));
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(spec), { recursive: true });
  writeFileSync(spec, code);
  const flowFile = join(dir, `${slug(name)}.flow.json`);
  const record = (kept: string | undefined) => writeFileSync(flowFile, `${JSON.stringify({ name, origin, saved: new Date().toISOString(), steps: steps.map((step) => (step.do === 'fill' && step.secret ? { ...step, value: '' } : step)), ...(kept === undefined ? {} : { spec: resolve(kept) }) }, null, 2)}\n`);
  const lines = [...(dialect.configFile === undefined ? [] : [`  written in this project's style (${dialect.module === '@playwright/test' ? 'standard imports' : 'your own test import'}${dialect.relativeGoto ? ', relative URLs' : ''})`]), ...(reused.length === 0 ? [] : [`  reused: ${[...new Set(reused)].join(', ')}`]), ...(steps.some((step) => step.do === 'fill' && step.gen !== undefined) ? [`  each run makes new rows in the app with made-up data (they start with "${marker('flows-')}" or "${marker('Flows ')}"): use a test database, and clear them out now and then`] : [])];
  const verdict = await verify(dialect, project.root, spec, secrets, run);
  if (verdict.ran && !verdict.ok) {
    rmSync(spec);
    record(undefined);
    return { lines: [...lines, `  the test failed when run, so I did not keep it (the flow is kept in ${flowFile}):`, ...verdict.output.split('\n').map((line) => `    ${line}`)] };
  }
  record(spec);
  return { spec, lines: [...lines, verdict.ran ? '  ran it once: it passes' : `  not run (${verdict.why})`] };
}
