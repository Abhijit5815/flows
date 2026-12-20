import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Project } from '../config/project.ts';
import { FlowsError } from '../shared/errors.ts';
import { ENV, lineOf, q, slug, type Step } from './agent.ts';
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
  z.object({ do: z.literal('fill'), how: z.enum(['label', 'placeholder', 'name', 'button', 'link', 'text']), text: z.string(), value: z.string(), secret: z.boolean() }),
  z.object({ do: z.literal('click'), how: z.enum(['label', 'placeholder', 'name', 'button', 'link', 'text']), text: z.string(), calls: z.array(CallSchema).optional() }),
  z.object({ do: z.literal('expectText'), text: z.string() }),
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
const usesExpect = (steps: readonly Step[]) => steps.some((step) => step.do === 'expectText' || step.do === 'expectUrl');

// A unit (a page-object method or helper) that does exactly these steps, with the values to hand it.
function call(unit: Unit, window: readonly Step[]): { args: string[] } | undefined {
  if (unit.ops.length !== window.length) return undefined;
  const args: string[] = [];
  for (const [k, op] of unit.ops.entries()) {
    const step = window[k];
    if (op.unknown || step === undefined || norm(op.text) !== norm(step.do === 'fill' || step.do === 'click' ? step.text : '')) return undefined;
    if (op.act === 'fill') {
      if (step.do !== 'fill' || !op.field || (op.literal !== undefined && op.literal !== step.value)) return undefined;
      if (op.param !== undefined) args[op.param] = step.secret ? `process.env.${ENV(step.text)} ?? ''` : q(step.value);
    } else if (step.do !== 'click' || op.field) return undefined;
  }
  return args.length === unit.params.length && args.every((arg) => arg !== undefined) ? { args } : undefined;
}

export type Emitted = { code: string; reused: string[]; secrets: string[] };

// The steps as a test in the project's style, calling what the project already has where it does the same thing.
export function emit(name: string, steps: readonly Step[], origin: string, dialect: Dialect, specFile: string): Emitted {
  const relative = dialect.relativeGoto && (dialect.baseURL === undefined || dialect.baseURL === origin);
  const units = [...dialect.units].sort((a, b) => b.ops.length - a.ops.length);
  const body: string[] = [];
  const imports = new Map<string, Set<string>>();
  const instances = new Map<string, string>();
  const reused: string[] = [];
  for (let i = 0; i < steps.length; ) {
    const hit = units.flatMap((unit) => {
      const found = call(unit, steps.slice(i, i + unit.ops.length));
      return found === undefined ? [] : [{ unit, ...found }];
    })[0];
    if (hit === undefined) {
      body.push(lineOf(steps[i] as Step, relative));
      i++;
      continue;
    }
    const { unit, args } = hit;
    const from = importPath(specFile, unit.file);
    imports.set(from, (imports.get(from) ?? new Set()).add(unit.className ?? unit.name));
    if (unit.className === undefined) body.push(`await ${unit.name}(${['page', ...args].join(', ')});`);
    else {
      const variable = camel(unit.className);
      instances.set(variable, unit.className);
      body.push(`await ${variable}.${unit.name}(${args.join(', ')});`);
    }
    reused.push(unit.className === undefined ? `${unit.name}()` : `${unit.className}.${unit.name}()`);
    i += unit.ops.length;
  }
  const secrets = [...new Set(steps.flatMap((step) => (step.do === 'fill' && step.secret ? [ENV(step.text)] : [])))];
  const testModule = dialect.module.startsWith('/') ? importPath(specFile, dialect.module) : dialect.module;
  const needExpect = usesExpect(steps) && !dialect.names.includes('expect');
  const indent = dialect.describe ? '    ' : '  ';
  const test = [
    `${dialect.describe ? '  ' : ''}test(${q(name)}, async ({ page }) => {`,
    ...[...instances].map(([variable, cls]) => `${indent}const ${variable} = new ${cls}(page);`),
    ...body.map((line) => `${indent}${line}`),
    `${dialect.describe ? '  ' : ''}});`,
  ];
  const code = [
    `// Recorded by "flows agent". Run it: npx playwright test`,
    ...(secrets.length === 0 ? [] : [`// Set before running: ${secrets.join(', ')} (passwords are never written to this file)`]),
    `import { ${dialect.names.join(', ')} } from '${testModule}';`,
    ...(needExpect ? [`import { expect } from '@playwright/test';`] : []),
    ...[...imports].map(([from, names]) => `import { ${[...names].join(', ')} } from '${from}';`),
    ``,
    ...(relative ? [] : [`const base = process.env.FLOWS_BASE_URL ?? ${q(origin)};`, ``]),
    ...(dialect.describe ? [`test.describe('Recorded flows', () => {`, ...test, `});`] : test),
    ``,
  ].join('\n');
  return { code, reused, secrets };
}

// Runs the new test once, when the project has Playwright installed and nothing the run needs is missing.
export type Verdict = { ran: false; why: string } | { ran: true; ok: boolean; output: string };
export type Runner = (cwd: string, file: string) => { status: number | null; output: string };
const playwright: Runner = (cwd, file) => {
  const result = spawnSync('npx', ['--no-install', 'playwright', 'test', file, '--reporter=line'], { cwd, encoding: 'utf8', timeout: 180_000, shell: process.platform === 'win32' });
  return { status: result.status, output: `${result.stdout}${result.stderr}`.trim() };
};

export function verify(dialect: Dialect, root: string, file: string, secrets: readonly string[], run: Runner = playwright): Verdict {
  const cwd = dialect.configFile === undefined ? undefined : dirname(dialect.configFile);
  if (cwd === undefined) return { ran: false, why: 'the project has no playwright.config' };
  const installed = [cwd, root].some((dir) => existsSync(join(dir, 'node_modules', '@playwright', 'test')));
  if (!installed) return { ran: false, why: '@playwright/test is not installed here' };
  const missing = secrets.filter((name) => process.env[name] === undefined);
  if (missing.length > 0) return { ran: false, why: `${missing.join(', ')} not set` };
  const { status, output } = run(cwd, file);
  return { ran: true, ok: status === 0, output: output.split('\n').slice(-12).join('\n') };
}

// Writes the flow file and its test. A test that was run and failed is not kept (the flow file is, so nothing said is
// lost); one that could not be run is kept and says so.
export function saveFlow(project: Project, name: string, steps: readonly Step[], origin: string, run?: Runner): { lines: string[]; spec?: string } {
  if (slug(name) === '') throw new FlowsError('give the flow a name: save <name>');
  if (!steps.some((step) => step.do !== 'open')) throw new FlowsError('nothing to save yet: do something on the page first');
  const dialect = profileOf(project.root);
  const dir = regressionDir(project);
  const spec = join(dialect.testDir ?? dir, `${slug(name)}${dialect.extension}`);
  const { code, reused, secrets } = emit(name, steps, origin, dialect, spec);
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(spec), { recursive: true });
  writeFileSync(spec, code);
  const flowFile = join(dir, `${slug(name)}.flow.json`);
  const record = (kept: string | undefined) => writeFileSync(flowFile, `${JSON.stringify({ name, origin, saved: new Date().toISOString(), steps, ...(kept === undefined ? {} : { spec: resolve(kept) }) }, null, 2)}\n`);
  const lines = [...(dialect.configFile === undefined ? [] : [`  written in this project's style (${dialect.module === '@playwright/test' ? 'standard imports' : 'your own test import'}${dialect.relativeGoto ? ', relative URLs' : ''})`]), ...(reused.length === 0 ? [] : [`  reused: ${[...new Set(reused)].join(', ')}`])];
  const verdict = verify(dialect, project.root, spec, secrets, run);
  if (verdict.ran && !verdict.ok) {
    rmSync(spec);
    record(undefined);
    return { lines: [...lines, `  the test failed when run, so I did not keep it (the flow is kept in ${flowFile}):`, ...verdict.output.split('\n').map((line) => `    ${line}`)] };
  }
  record(spec);
  return { spec, lines: [...lines, verdict.ran ? '  ran it once: it passes' : `  not run (${verdict.why})`] };
}
