import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { addRepo, categories, initProject, loadProject, LoginNameSchema, type Project, type Repo } from '../config/project.ts';
import { refreshFlows, type EngineDeps } from '../engine/engine.ts';
import { exportFlows } from '../engine/export.ts';
import { loadFlows, type FlowSet } from '../engine/store.ts';
import { stepDetails, stepLine } from '../engine/views.ts';
import { NO_ROUTE } from '../model/tags.ts';
import type { Graph } from '../graph/schema.ts';
import { loadGraph } from '../graph/store.ts';
import { scanRepo } from '../ingest/pipeline.ts';
import { openProject } from '../config/auto.ts';
import { healFlows } from '../agent/heal.ts';
import { gapLines } from '../agent/report.ts';
import { serve } from '../mcp/server.ts';
import { loginByHand, sessionFile } from '../live/login.ts';
import { planOf } from '../engine/plan.ts';
import { runAgent } from '../agent/session.ts';
import { FlowsError } from '../shared/errors.ts';
import { writeJsonAtomic } from '../shared/json-file.ts';
import { startUi } from '../ui/server.ts';

const USAGE = `usage: flows <command> [--project <dir>]
  init [--name <name>]                     create .flows/config.json
  repo add <path> --role web|api           register a repo folder (repo list shows them)
  scan                                     find the flows in each repo's code
  show flows [--json]                      the flows found, each step with the code behind it
  agent <url> [--as <name>] [--auto] [--speak] [--claude]  open the app and tell it what to do, in your own words (typed or
                                           spoken); "save <name>" adds it to the regression suite as a Playwright test
  setup                                    connect this folder's Claude (terminal or desktop) to Flows: one command, once
  mcp                                      let Claude (terminal or desktop) drive the agent as tools; you talk to Claude
  heal [name] [--show]                     replay your saved flows against the app; fix the ones whose buttons or fields were
                                           renamed, rewrite their tests, and say which need a person
  gaps                                     which found flows your saved flows cover, which they don't, and where they go
                                           that the code doesn't know
  login <url> --as <name>                  log in by hand once; the agent and its tests reuse the session
  export [--format plan] [--out <file>]    the flows as JSON, or as a Playwright test plan
  ui [--port <n>]                          the flows on a local page`;

// A wrong option is the user's mistake: one line and the way to the help, not Node's stack.
const parsed = (() => {
  try {
    return parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string', default: '.' },
    name: { type: 'string' },
    role: { type: 'string' },
    kind: { type: 'string' },
    type: { type: 'string' },
    last: { type: 'string' },
    json: { type: 'boolean', default: false },
    save: { type: 'boolean', default: false },
    example: { type: 'string', multiple: true },
    keys: { type: 'string' },
    samples: { type: 'string' },
    comment: { type: 'string' },
    repo: { type: 'string' },
    port: { type: 'string' },
    out: { type: 'string' },
    as: { type: 'string' },
    headed: { type: 'boolean', default: false },
    auto: { type: 'boolean', default: false },
    show: { type: 'boolean', default: false },
    speak: { type: 'boolean', default: false },
    claude: { type: 'boolean', default: false },
    changed: { type: 'boolean', default: false },
    flow: { type: 'string' },
    'base-url': { type: 'string' },
    drop: { type: 'string' },
    format: { type: 'string' },
    writes: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    file: { type: 'string' },
    'allow-writes': { type: 'boolean', default: false },
    'allow-destructive': { type: 'boolean', default: false },
  },
});
  } catch (error) {
    const option = error instanceof Error ? /Unknown option '([^']+)'/.exec(error.message)?.[1] : undefined;
    if (!(error instanceof Error) || !String((error as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS')) throw error;
    console.error(`flows: ${option === undefined ? error.message.split('. ')[0] : `unknown option ${option}`}; see "flows help"`);
    process.exit(1);
  }
})();
const { values, positionals } = parsed;

const root = resolve(values.project);

const engineDeps = (project: Project): EngineDeps => ({ categories: categories(project.config), config: project.config.engine });

// What this scan found against the last one: the commit, and the flows that are new, changed or renamed.
function sinceLines(set: FlowSet): string[] {
  const since = set.since;
  if (since === undefined) return [];
  const at = since.commit === null ? 'not a git repo' : `${since.commit.slice(0, 8)}${since.branch === null ? '' : ` on ${since.branch}`}${since.dirty ? ' + uncommitted changes' : ''}`;
  const from = since.previous_commit === null || since.previous_commit === since.commit ? '' : ` (was ${since.previous_commit.slice(0, 8)}${since.files_changed === null ? '' : `, ${since.files_changed} files changed`})`;
  const marks = Object.values(since.changes);
  const count = (kind: string) => marks.filter((mark) => mark === kind).length;
  const renamed = Object.keys(since.replaces).length;
  return [`  code at ${at}${from}`, since.first ? '  first scan: every flow is new to you; changes show from the next scan' : `  since the last scan: ${count('new')} new, ${count('changed')} changed${renamed === 0 ? '' : ` (${renamed} renamed)`}; "flows export --changed" writes only these`];
}

function flowSummary(set: FlowSet): string {
  const count = (status: string) => set.flows.filter((flow) => flow.status === status).length;
  const held = set.flows.filter((flow) => flow.destructive !== 'no' && !flow.enabled && flow.status !== 'rejected').length;
  const statuses = ['verified', 'unverified', 'unreachable', 'rejected'];
  return `  flows: ${set.flows.length} (${statuses.map((status) => `${count(status)} ${status}`).join(', ')}), ${set.rejected.length} candidates rejected, ${held} held for review (destructive or unsure); see "flows show flows"`;
}

// Commands that work on the repos say so when there are none, rather than doing nothing.
function withRepos(project: Project): Project {
  if (project.config.repos.length === 0) throw new FlowsError('no supported framework found here (Next.js, Express, NestJS); point at a folder with "flows repo add <path> --role web|api"');
  return project;
}

async function scanAll(project: Project): Promise<void> {
  const engine = engineDeps(project);
  // Every graph first, then the flows: a web repo's calls are linked to the routes of this scan's API graphs.
  const scanned: { repo: Repo; graph: Graph }[] = [];
  for (const repo of project.config.repos) {
    const { stack, graph, coverage, ms } = await scanRepo(project, repo);
    console.log(`${repo.role}  ${repo.path}  ${stack.framework ?? 'unknown framework'}${stack.version ? ` ${stack.version}` : ''}  (${ms.toFixed(0)} ms)`);
    if (graph === undefined) {
      console.log('  no adapter fits this repo, so there is no graph');
      continue;
    }
    const counts = new Map<string, number>();
    for (const node of graph.nodes) counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
    console.log(`  found: ${[...counts].map(([kind, n]) => `${n} ${kind}`).join(', ') || 'nothing'}`);
    const cached = coverage.sources - coverage.parsed.length;
    console.log(`  files: ${coverage.files} listed, ${coverage.sources} source (${coverage.parsed.length} parsed now, ${cached} unchanged), ${coverage.parseErrors.length} with parse errors`);
    for (const { file, errors } of coverage.parseErrors) console.log(`    ${file}: ${errors} parse error(s); matches elsewhere in the file are still used`);
    // The hint to read route handlers as an API says nothing once this folder is registered as api too.
    const asApi = repo.role === 'web' && project.config.repos.some((other) => other.role === 'api' && other.path === repo.path);
    const unrecognised = coverage.unrecognised.filter((note) => !(asApi && note.reason.includes('--role api too')));
    if (unrecognised.length > 0) console.log(`  unrecognised (${unrecognised.length}):`);
    for (const note of unrecognised) console.log(`    ${note.file}:${note.line}  ${note.reason}`);
    scanned.push({ repo, graph });
  }
  for (const { repo, graph } of scanned) {
    const set = await refreshFlows(project, repo, graph, engine, true);
    console.log(`${repo.role}  ${repo.path}`);
    console.log(flowSummary(set));
    for (const line of sinceLines(set)) console.log(line);
    for (const flow of set.flows.filter((candidate) => candidate.tags.includes(NO_ROUTE))) console.log(`  no backend route: ${flow.id}  ${flow.name}: ${(set.reasons[flow.id] ?? []).filter((reason) => reason.endsWith('no route of the API repos answers it')).join('; ')}`);
    for (const note of set.notes) console.log(`    ${note}`);
    for (const flow of set.gone) console.log(`  gone: ${flow.id}  ${flow.name}: ${flow.reason}`);
  }
}


// The last scan's flows: status, confidence, id, name, category and each step with its evidence; then the precision
// of what reviewers marked.
function showFlows(project: Project, what: 'flows' | 'rejected' | 'unreachable'): void {
  for (const repo of project.config.repos) {
    const set = loadFlows(project, repo);
    if (set === undefined) {
      console.log(`${repo.role}  ${repo.path}: no flows yet; run "flows scan"`);
      continue;
    }
    if (values.json) {
      const rows = what === 'flows' ? set.flows : what === 'rejected' ? [...set.flows.filter((flow) => flow.status === 'rejected'), ...set.rejected] : set.unreachable;
      for (const row of rows) console.log(JSON.stringify(row));
      continue;
    }
    console.log(`${repo.role}  ${repo.path}`);
    if (what === 'unreachable') {
      for (const id of set.unreachable) console.log(`  ${id}`);
      continue;
    }
    if (what === 'rejected') {
      for (const flow of set.flows.filter((candidate) => candidate.status === 'rejected')) console.log(`  ${flow.id}  ${flow.name}: ${(set.reasons[flow.id] ?? []).join('; ')}`);
      for (const rejected of set.rejected) console.log(`  ${rejected.subject}  ${rejected.name}: ${rejected.reasons.join('; ')}`);
      continue;
    }
    for (const flow of set.flows) {
      const review = flow.destructive !== 'no' && !flow.enabled && flow.status !== 'rejected' ? `  REVIEW: destructive ${flow.destructive}` : '';
      console.log(`  ${flow.status.padEnd(11)} ${flow.confidence.toFixed(2)}  ${flow.id}  ${flow.name}  [${flow.category}]${flow.enabled ? '' : '  (disabled)'}${review}`);
      if (flow.description !== undefined) console.log(`      ${flow.description}`);
      for (const step of flow.steps) {
        console.log(`      ${step.id} ${stepLine(step)}   ${step.evidence.map((item) => item.ref).join(', ')}`);
        for (const line of stepDetails(step)) console.log(`         ${line}`);
      }
      for (const reason of set.reasons[flow.id] ?? []) console.log(`      - ${reason}`);
    }
  }
}

// Best effort: the URL is printed either way.
function openBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function describe(graph: Graph, node: Graph['nodes'][number]): string {
  const linked = (kind: string) => graph.edges.filter((edge) => edge.from === node.id && edge.kind === kind).map((edge) => edge.to.split(':').slice(2).join(':'));
  const extra = node.kind === 'route' ? `  -> ${linked('handled-by').join(', ') || 'no handler'}${linked('guarded-by').length > 0 ? `  guarded by ${linked('guarded-by').join(', ')}` : ''}` : '';
  return `${node.id}  ${node.file}:${node.line}${extra}`;
}

// The login a run signs in as: --as names it, and it must have a saved session or env credentials.
function loginName(): string | undefined {
  if (values.as === undefined) return undefined;
  const parsed = LoginNameSchema.safeParse(values.as);
  if (!parsed.success) throw new FlowsError(`--as "${values.as}": ${parsed.error.issues[0]?.message ?? 'not a login name'}`);
  return parsed.data;
}

// What a graph holds, by node kind (show routes, show pages, ...).
const NODE_KINDS = ['route', 'handler', 'guard', 'middleware', 'request-schema', 'response', 'model', 'page', 'layout', 'component', 'form', 'action', 'api-call'];

function show(project: Project, what: string): void {
  if (what === 'flows' || what === 'rejected' || what === 'unreachable') return showFlows(project, what);
  const kind = what.replace(/s$/, '');
  if (!NODE_KINDS.includes(kind)) throw new FlowsError(`there is no "${what}" to show; one of: flows, rejected, unreachable, ${NODE_KINDS.map((each) => (each.endsWith('ware') ? each : `${each}s`)).join(', ')}`);
  for (const repo of project.config.repos) {
    const graph = loadGraph(project, repo);
    if (graph === undefined) {
      console.log(`${repo.role}  ${repo.path}: not scanned yet; run "flows scan"`);
      continue;
    }
    for (const node of graph.nodes.filter((candidate) => candidate.kind === kind)) console.log(values.json ? JSON.stringify(node) : describe(graph, node));
  }
}

// The project here, made on the spot (and told so) when there is none yet.
// quiet: stdout belongs to a protocol (the MCP server), so say it on stderr.
function setUp(quiet = false): Project {
  const { project, added } = openProject(root);
  if (added.length > 0) (quiet ? console.error : console.log)(`no .flows/config.json here, so I made one and registered:\n${added.map((line) => `  ${line}`).join('\n')}`);
  return project;
}

async function run(): Promise<void> {
  const [command, sub, ...rest] = positionals;
  switch (`${command ?? ''} ${command === 'repo' || command === 'models' || command === 'stack' ? (sub ?? '') : ''}`.trim()) {
    case 'init': {
      initProject(root, values.name ?? basename(root));
      console.log(`created ${join(root, '.flows', 'config.json')}; next: flows repo add <path> --role web|api, then flows scan`);
      return;
    }
    case 'repo add': {
      const [path] = rest;
      if (!path || !values.role) throw new FlowsError('usage: flows repo add <path> --role web|api');
      const project = addRepo(loadProject(root), path, values.role);
      console.log(`registered ${project.config.repos.at(-1)?.path} as ${values.role}`);
      return;
    }
    case 'repo list':
      for (const repo of loadProject(root).config.repos) console.log(`${repo.role}  ${repo.path}`);
      return;
    case 'scan':
      return await scanAll(withRepos(setUp()));
    case 'show':
      if (!sub) throw new FlowsError('usage: flows show <kind> [--json], e.g. flows show routes');
      return show(withRepos(setUp()), sub);
    case 'gaps': {
      for (const line of gapLines(withRepos(setUp()))) console.log(line);
      return;
    }
    case 'export': {
      const project = withRepos(setUp());
      const sets = project.config.repos.map((repo) => loadFlows(project, repo));
      if (sets.some((set) => set === undefined)) throw new FlowsError('some repos have no flows yet; run "flows scan"');
      const exported = exportFlows(sets.flatMap((set) => set ?? []), categories(project.config), values.changed, values['base-url']);
      if (values.format === 'plan') {
        // The flows as the Markdown test plan Playwright's planner/generator agents read (specs/plan.md).
        const names = new Map(categories(project.config).map((category) => [category.id, category.name]));
        const plan = planOf(exported.flows.filter((flow) => flow.kind === 'ui' || flow.kind === 'api'), { name: project.config.name, baseUrl: exported.base_url, categories: names });
        if (values.out === undefined) console.log(plan);
        else {
          mkdirSync(dirname(resolve(values.out)), { recursive: true });
          writeFileSync(resolve(values.out), plan);
          console.log(`${exported.flows.length} flows written as a Playwright test plan to ${resolve(values.out)}`);
        }
        return;
      }
      if (values.format !== undefined && values.format !== 'json') throw new FlowsError(`--format is json or plan, not "${values.format}"`);
      if (values.out === undefined) console.log(JSON.stringify(exported, null, 2));
      else {
        try {
          writeJsonAtomic(resolve(values.out), exported, 2);
        } catch (error) {
          throw new FlowsError(`could not write ${resolve(values.out)}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        console.log(`${exported.flows.length} flows written to ${resolve(values.out)}`);
      }
      return;
    }
    case 'agent':
      if (!sub) throw new FlowsError('usage: flows agent <url> [--as <name>] [--auto]');
      return await runAgent(setUp(), sub, { as: loginName(), auto: values.auto, speak: values.speak, claude: values.claude });
    case 'setup': {
      // The one command to get going: Claude in this folder can now drive Flows. (Same as: claude mcp add flows -- node <this> mcp)
      const add = ['mcp', 'add', 'flows', '--', process.execPath, import.meta.filename, 'mcp', '--project', root];
      const done = spawnSync('claude', add, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
      if (done.status !== 0) {
        console.log(`Could not run "claude" here. Run this yourself, in ${root}:\n  claude ${add.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ')}`);
        process.exitCode = 1;
        return;
      }
      // The instruction sheet Claude reads about these tools, in the project's own .claude/skills (kept if already there).
      const sheet = join(import.meta.dirname, '..', '..', 'skill', 'flows', 'SKILL.md');
      const target = join(root, '.claude', 'skills', 'flows', 'SKILL.md');
      if (existsSync(sheet) && !existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(sheet, target);
        console.log(`Added the Flows skill sheet at ${target}.`);
      }
      console.log(`Done. Open Claude in ${root} and say: "start Flows on http://localhost:3000 and log in".\nValues you type go to flows.env here (never committed). Passwords are asked for in the browser box, not in the chat.`);
      return;
    }
    case 'mcp':
      return await serve(setUp(true));
    case 'heal': {
      const project = loadProject(root);
      const results = await healFlows(project, { names: sub ? [sub, ...rest] : [], show: values.show, log: console.log });
      if (results.length === 0) console.log('no saved flows yet: record one with "flows agent <url>"');
      for (const each of results) {
        console.log(`${{ fine: 'fine   ', healed: 'healed ', broken: 'BROKEN ', skipped: 'skipped' }[each.status]}  ${each.name}${each.why === undefined ? '' : `: ${each.why}`}`);
        for (const change of each.changes) console.log(`          ${change}`);
      }
      if (results.some((each) => each.status === 'broken')) process.exitCode = 1;
      return;
    }
    case 'login': {
      const name = loginName();
      if (!sub || name === undefined) throw new FlowsError('usage: flows login <url> --as <name>');
      const project = loadProject(root);
      await loginByHand(sub, sessionFile(project, name), project.config.browser, async () => {
        console.log('Log in in the browser window, then press Enter here.');
        await new Promise<void>((done) => process.stdin.once('data', () => done()));
        process.stdin.pause();
      });
      console.log(`saved the session "${name}" in Flows' cache (never in .flows/); "flows agent ${sub} --as ${name}" uses it`);
      return;
    }
    case 'ui': {
      const port = values.port === undefined ? 0 : Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new FlowsError(`--port must be a port number, not "${values.port}"`);
      const ui = await startUi(setUp(), port);
      console.log(`${ui.url}  (Ctrl-C stops it)`);
      openBrowser(ui.url);
      return;
    }
    default:
      console.log(USAGE);
      if (command !== undefined && command !== 'help') process.exitCode = 1;
  }
}

try {
  await run();
} catch (error) {
  // Expected failures get a one-line message; anything else is a bug and keeps its stack.
  if (!(error instanceof FlowsError)) throw error;
  console.error(`flows: ${error.message}`);
  process.exitCode = 1;
}
