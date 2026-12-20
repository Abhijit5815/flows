import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { ADAPTERS, adapterFor } from '../adapters/registry.ts';
import { addRepo, categories, configFile, defaultStorageDir, findRepo, initProject, loadProject, LoginNameSchema, projectDataDir, setFramework, setLlm, storageDir, threshold, type Project, type Repo } from '../config/project.ts';
import { createDecider, createGrounding } from '../decider/create.ts';
import { DeciderV1 } from '../decider/decider.ts';
import { drift, evaluateTask, MIN_OVERRIDES } from '../decider/eval.ts';
import { loadBuiltInTasks } from '../decider/task.ts';
import { CATALOGUE, catalogueEntry } from '../embeddings/catalogue.ts';
import { createEmbeddingProvider } from '../embeddings/create.ts';
import { ensureModelFiles, modelDir } from '../embeddings/download.ts';
import { NLI_MODEL } from '../decider/entailment.ts';
import { launchBrowser } from '../live/browser.ts';
import { refreshFlows, verdictsOf, type EngineDeps } from '../engine/engine.ts';
import { exportFlows } from '../engine/export.ts';
import { qaFlows } from '../engine/qa.ts';
import { learnedExamples, withLearned } from '../engine/learning.ts';
import { OptionalLlm } from '../engine/llm.ts';
import { loadFlows, saveFlows, type FlowSet } from '../engine/store.ts';
import { stepDetails, stepLine } from '../engine/views.ts';
import { NO_ROUTE, STALE } from '../model/tags.ts';
import type { Graph } from '../graph/schema.ts';
import { loadGraph, repoFile } from '../graph/store.ts';
import { stackOf } from '../ingest/detect.ts';
import { evaluate, loadKeys, type Score } from '../ingest/eval.ts';
import { listFiles } from '../ingest/files.ts';
import { isSource } from '../ingest/match.ts';
import { CoverageSchema, scanRepo } from '../ingest/pipeline.ts';
import { checksOf, loadChecks, saveChecks, verifyLocators } from '../live/locators.ts';
import { envCredentials, loginByHand, sessionFile } from '../live/login.ts';
import { requireTestHost } from '../live/writes.ts';
import { runApiFlows, summary } from '../run/api-runner.ts';
import { planOf } from '../engine/plan.ts';
import { runAgent } from '../agent/session.ts';
import { createdIn } from '../live/ledger.ts';
import { runReset } from '../live/writes.ts';
import { loadRuns, runDir } from '../live/run.ts';
import { crossCheckLines, runLines } from '../live/report.ts';
import { exploreProject, walkInInspector } from '../live/walk.ts';
import { answerJob, loadJobs } from '../llm/assistant.ts';
import { createGateway } from '../llm/create.ts';
import { draftRule } from '../rules/draft.ts';
import { addRule, loadRules, rulesFile, now } from '../rules/learned.ts';
import { proposeRule } from '../rules/propose.ts';
import { FlowsError } from '../shared/errors.ts';
import { readCache, writeJsonAtomic } from '../shared/json-file.ts';
import type { TraceEvent } from '../trace/event.ts';
import { costs, priceOf, type RunCost } from '../trace/cost.ts';
import { JsonlTraceSink, MemoryTraceSink, readTrace, RUN, traceFile } from '../trace/sink.ts';
import { startUi } from '../ui/server.ts';

const USAGE = `usage: flows <command> [--project <dir>]
  init [--name <name>]                     create .flows/config.json
  repo add <path> --role web|api           register a repo folder (repo list shows them)
  scan                                     find the flows in each repo's code
  show flows [--json]                      the flows found, each step with the code behind it
  agent <url> [--as <name>] [--auto]       open the app and tell it what to do, in your own words (typed or
                                           spoken); "save <name>" adds it to the regression suite as a Playwright test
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

// Download progress on stderr, one line per tenth of each file.
function progress(): (file: string, received: number, total: number) => void {
  let shown = -1;
  return (file, received, total) => {
    const tenth = Math.floor((received / total) * 10);
    if (tenth !== shown) process.stderr.write(`downloading ${file} ${tenth * 10}%\n`);
    shown = tenth === 10 ? -1 : tenth;
  };
}

const jobsFile = (project: Project): string => join(projectDataDir(project), 'jobs.json');

function engineDeps(project: Project, embedder: ReturnType<typeof createEmbeddingProvider>): EngineDeps {
  const trace = new JsonlTraceSink(traceFile(projectDataDir(project)));
  return {
    decider: createDecider(project, progress(), embedder, withLearned(loadBuiltInTasks(), learnedExamples(project))),
    grounding: createGrounding(project, progress()),
    llm: new OptionalLlm(
      createGateway(project.config.llm, trace, jobsFile(project)),
      join(projectDataDir(project), 'llm-cache.json'),
      (reason) => console.log(`  the LLM is off for the rest of this scan, so names and unknown categories come from source: ${reason}`),
      join(project.root, '.flows', 'answers.jsonl'),
    ),
    trace,
    categories: categories(project.config),
    categoryLabels: loadBuiltInTasks().find((task) => task.task === 'flow-category')?.labels ?? [],
    config: project.config.engine,
  };
}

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
  const statuses = [...(set.runs.length > 0 ? ['confirmed', 'observed-only'] : []), 'verified', 'unverified', 'unreachable', 'rejected'];
  return `  flows: ${set.flows.length} (${statuses.map((status) => `${count(status)} ${status}`).join(', ')}), ${set.rejected.length} candidates rejected, ${held} held for review (destructive or unsure); see "flows show flows"`;
}

// Commands that work on the repos say so when there are none, rather than doing nothing.
function withRepos(project: Project): Project {
  if (project.config.repos.length === 0) throw new FlowsError('no repos registered yet; run "flows repo add <path> --role web|api" first');
  return project;
}

async function scanAll(project: Project): Promise<void> {
  const embedder = createEmbeddingProvider(project.config.embedder, join(storageDir(project), 'models'), progress());
  const engine = engineDeps(project, embedder);
  const { min_similarity: minSimilarity, limit } = project.config.possibly_missed;
  // Every graph first, then the flows: a web repo's calls are linked to the routes of this scan's API graphs.
  const scanned: { repo: Repo; graph: Graph }[] = [];
  for (const repo of project.config.repos) {
    const { stack, graph, coverage, ms } = await scanRepo(project, repo, { embedder, possiblyMissed: { minSimilarity, limit } });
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
    for (const flow of set.flows.filter((candidate) => candidate.tags.includes(STALE))) console.log(`  stale: ${flow.id}  ${flow.name}: ${(set.reasons[flow.id] ?? []).filter((reason) => reason.startsWith('stale')).join('; ')}`);
    for (const flow of set.gone) console.log(`  gone: ${flow.id}  ${flow.name}: ${flow.reason}`);
  }
}


// PLAN.md Phase 7 setup: download the models ahead of time (some coding assistants block the network in their
// sandbox), checksummed, and say whether the explorer has a browser to drive. Works with or without a project.
// Models a local server already has: Ollama and LM Studio on their usual ports. Nothing found is a normal answer.
async function localModels(): Promise<{ base_url: string; model: string }[]> {
  const servers = [
    { base_url: 'http://localhost:11434/v1', url: 'http://localhost:11434/api/tags', names: (j: any) => (j.models ?? []).map((m: any) => m.name) },
    { base_url: 'http://localhost:1234/v1', url: 'http://localhost:1234/v1/models', names: (j: any) => (j.data ?? []).map((m: any) => m.id) },
  ];
  const found = await Promise.all(servers.map(async (server) => {
    try {
      const response = await fetch(server.url, { signal: AbortSignal.timeout(1500) });
      return (server.names(await response.json()) as string[]).map((model) => ({ base_url: server.base_url, model }));
    } catch {
      return [];
    }
  }));
  return found.flat();
}

// First run on a terminal: which LLM, then the repos. Keys are never asked for, only the variable that holds them.
// Without an answer the config keeps its default, which may not exist on this machine; the review page can change it later.
async function askFirstRun(project: Project): Promise<{ project: Project; setup: boolean }> {
  let setUp = false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question: string, fallback = ''): Promise<string> => (await rl.question(fallback ? `${question} [${fallback}] ` : `${question} `)).trim() || fallback;
  try {
    const local = await localModels();
    const options: { label: string; llm: () => Promise<object> }[] = [
      { label: 'a coding assistant such as Claude Code (no API)', llm: async () => ({ provider: 'assistant' }) },
      ...local.map((m) => ({ label: `${m.model} (local, ${m.base_url})`, llm: async () => ({ provider: 'openai-compatible', ...m }) })),
      { label: 'Anthropic API', llm: async () => ({ provider: 'anthropic' }) },
      { label: 'Gemini API', llm: async () => ({ provider: 'gemini', api_key_env: await ask('Environment variable holding the key', 'GEMINI_API_KEY') }) },
      {
        label: 'another OpenAI-compatible server',
        llm: async () => {
          const key = await ask('Environment variable holding the key (blank for none)');
          return { provider: 'openai-compatible', base_url: await ask('Base URL'), model: await ask('Model'), ...(key ? { api_key_env: key } : {}) };
        },
      },
    ];
    console.log(local.length === 0 ? 'No local model server found on the usual ports.' : `Found ${local.length} local model(s).`);
    options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}`));
    const picked = options[Number(await ask('Which LLM names and sorts the flows? (blank to decide later)')) - 1];
    if (picked !== undefined) project = setLlm(project, await picked.llm());
    for (;;) {
      const path = await ask('Add a repo folder (blank to finish):');
      if (!path) break;
      const role = await ask('Is it the web app or the api?', 'web');
      try {
        project = addRepo(project, path, role);
      } catch (error) {
        console.log((error as Error).message);
      }
    }
    setUp = (await ask('Download the local models now (about 430 MB, once; they work offline after)? y/n', 'y')).toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
  return { project, setup: setUp };
}

async function setup(): Promise<void> {
  const project = existsSync(configFile(root)) ? loadProject(root) : undefined;
  const models = join(project === undefined ? defaultStorageDir() : storageDir(project), 'models');
  const embedder = project?.config.embedder ?? { provider: 'local' as const, model: 'bge-small-en-v1.5' };
  if (embedder.provider === 'local') {
    await ensureModelFiles(catalogueEntry(embedder.model), models, progress());
    console.log(`embedding model ${embedder.model}: ready in ${models}`);
  } else console.log('embedding model: a remote one is configured, nothing to download');
  await ensureModelFiles(NLI_MODEL, models, progress());
  console.log(`entailment model cross-encoder/nli-deberta-v3-xsmall: ready in ${models}`);
  try {
    const { browser, name } = await launchBrowser(project?.config.explorer.browser, true);
    await browser.close();
    console.log(`browser for "flows explore": ${name}`);
  } catch (error) {
    console.log(`browser for "flows explore": ${(error as Error).message} (only the live-app commands need one)`);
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
    const verdicts = verdictsOf(loadRules(resolve(project.root, repo.path)));
    const marked = set.flows.flatMap((flow) => verdicts.get(flow.id) ?? []);
    const correct = marked.filter((verdict) => verdict === 'correct').length;
    console.log(`  reviewed ${marked.length} of ${set.flows.length}: ${correct} correct, ${marked.length - correct} wrong${marked.length > 0 ? ` (precision ${((100 * correct) / marked.length).toFixed(0)}%)` : ''}`);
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

async function run(): Promise<void> {
  const [command, sub, ...rest] = positionals;
  switch (`${command ?? ''} ${command === 'repo' || command === 'models' || command === 'stack' ? (sub ?? '') : ''}`.trim()) {
    case 'init': {
      let project = initProject(root, values.name ?? basename(root));
      console.log(`created ${join(root, '.flows', 'config.json')} (project ${project.config.id})`);
      if (process.stdin.isTTY && process.stdout.isTTY) {
        const asked = await askFirstRun(project);
        project = asked.project;
        if (asked.setup) await setup();
        else console.log('run "flows setup" before the first scan to download the models');
      }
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
      return await scanAll(withRepos(loadProject(root)));
    case 'show':
      if (!sub) throw new FlowsError('usage: flows show <kind> [--json], e.g. flows show routes');
      return show(withRepos(loadProject(root)), sub);
    case 'export': {
      const project = withRepos(loadProject(root));
      const sets = project.config.repos.map((repo) => loadFlows(project, repo));
      if (sets.some((set) => set === undefined)) throw new FlowsError('some repos have no flows yet; run "flows scan"');
      const exported = exportFlows(sets.flatMap((set) => set ?? []), categories(project.config), values.changed, { runs: loadRuns(project), checks: loadChecks(project), testPrefix: project.config.explorer.test_prefix, ...(values['base-url'] === undefined ? {} : { baseUrl: values['base-url'] }) });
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
      return await runAgent(loadProject(root), sub, { as: loginName(), auto: values.auto });
    case 'login': {
      const name = loginName();
      if (!sub || name === undefined) throw new FlowsError('usage: flows login <url> --as <name>');
      const project = loadProject(root);
      await loginByHand(sub, sessionFile(project, name), project.config.explorer, async () => {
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
      const ui = await startUi(loadProject(root), port);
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
