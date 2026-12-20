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
  setup                                    download the models ahead of time (checksummed) and look for a browser
  init [--name <name>]                     create .flows/config.json; on a terminal, asks which LLM and which repos
  repo add <path> --role web|api           register a repo folder under a role
  repo list
  stack                                    the framework found for each repo, and why
  stack set <path> <framework|auto> [--role web|api]   pin a repo's framework, or go back to detection
  scan                                     build each repo's graph (files are parsed again only when they change),
                                           then its flows
  show <kind> [--json]                     what the last scan found: routes, pages, handlers, guards, ... missed,
                                           or flows, rejected (with reasons) and unreachable (code no entry reaches),
                                           or crosscheck (what the live runs confirmed, missed and added)
  ui [--port <n>]                          the review page: the flows on a canvas with their evidence (a local web
                                           page; Ctrl-C stops it)
  review <flow-id> correct|wrong|never [--comment <text>] [--repo <path>]   a reviewer's verdict (never: don't
                                           suggest it again), kept in the repo's rules; the next scan applies it
                                           (--repo when two repos have that id)
  runs [--writes] [--drop <origin>]        list the live runs, what the runs that wrote changed, or drop one origin's runs
  cleanup [--yes]                          run explorer.cleanup with the list of what Flows wrote (Flows deletes nothing itself)
  export --format plan --out specs/plan.md  the flows as the Markdown test plan Playwright's planner and generator agents read
  verify-locators <url> [--as <name>]      open each page the flows act on (read-only) and check every exported selector finds one element
  explore <url> [--as <name>] [--headed]   explore the live app read-only (writes never reach it), then cross-check
           [--allow-writes [--allow-destructive]]  on a test host only (localhost, *.test, explorer.test_hosts): let writes through,
                                           and run explorer.reset before and after
                                           its flows with source; --as signs in with the saved session of
                                           "flows login" or the env credentials in explorer.logins.<name>
  run <url> [--as <name>] [--allow-writes] [--out file]
                                           run the API flows against the app as pass/fail cases; exit 1 on a failure.
                                           Writes only with --allow-writes, and only on a test host
  agent <url> [--as <name>] [--auto]                open the app in a visible browser and do what you tell it, line by line (open, wait,
                                           fill, click, expect); "save <name>" writes the steps to flows-regression/ as a
                                           Playwright test. Not read-only: it does what you say
  login <url> --as <name>                  log in by hand in a browser window; the session is kept, locally, for
                                           "flows explore --as <name>"
  inspect [<url>] [--as <name>] [--flow <id>]   use the app by hand in a browser window (the inspector: nothing is
                                           blocked, what you do is recorded and cross-checked); point at anything
                                           to see what source knows; --flow walks one flow, ticking its steps
  export [--out <file>] [--changed]        the reviewed flows as JSON for a test tool: every enabled flow in an
                                           enabled category, with the subflows they use; --changed: only those the
                                           last scan found new or changed
  qa [--changed]                           an AI reviews each flow as a QA engineer would (specific results? end to end?);
                                           --changed: only the flows new or changed since the last scan. Advice only.
  jobs [--json]                            with "llm": {"provider": "assistant"}: the AI jobs waiting for your
                                           coding assistant (names, descriptions, unknown categories, rule drafts)
  answer --file <answers.json>             keep many answers at once: {"<job-id>": <answer>, ...}
  answer <job-id> '<json>'                 the assistant's answer to a job; the next scan checks it and uses it
  rule missed <path:line> [--save]         propose a rule that finds what the scan missed there (kept with --save)
  rule exclude <node-id>                   leave a node out of every scan ("not a flow")
  rule draft --example <path:line>... [--save]   for code no adapter reads: the LLM drafts a rule, kept only if it
                                           reproduces the examples exactly
  rule list                                the rules each repo has learned (<repo>/.flows/rules.jsonl)
  eval [--keys <dir>] [--samples <dir>]    recall and precision against hand-written answer keys (default: the
                                           sample apps), exiting 1 on any miss or extra; in a project folder also
                                           the Decider's accuracy, calibration and drift since its last refit
  models list                              the embedding model catalogue
  decide <task> <text>                     run the Decider once, all of the task's labels allowed
  trace [--kind decision|llm_call] [--type <task>] [--last <n>] [--json]
  cost [--last <n>]                        LLM calls, tokens and cost of each run (a cost only with
                                           llm.price_per_mtok in the config; local models and the assistant cost 0)`;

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

function formatEvent(event: TraceEvent): string {
  if (event.kind === 'decision') {
    return `${event.at}  decision  ${event.decision_type}  ${event.label} (${event.source}, p=${Math.max(...Object.values(event.probs)).toFixed(2)})  ${event.model_version}  ${JSON.stringify(event.input)}`;
  }
  if (event.kind === 'verdict') return `${event.at}  verdict  ${event.stage}  ${event.subject}  ${event.outcome}${event.reasons.length > 0 ? `  ${event.reasons.join('; ')}` : ''}`;
  const tokens = event.tokens ? `tokens ${event.tokens.input}/${event.tokens.output}` : 'no token count';
  return `${event.at}  llm_call  ${event.purpose}  ${event.llm_call.ok ? 'ok' : `failed: ${event.llm_call.error}`}  ${event.model_version}  ${tokens}`;
}

function showTrace(project: Project): void {
  let events = readTrace(traceFile(projectDataDir(project)));
  if (values.kind) events = events.filter((event) => event.kind === values.kind);
  if (values.type) events = events.filter((event) => event.kind === 'decision' && event.decision_type === values.type);
  if (values.last) events = events.slice(-Number(values.last));
  for (const event of events) console.log(values.json ? JSON.stringify(event) : formatEvent(event));
}

function listModels(project: Project): void {
  const models = join(storageDir(project), 'models');
  for (const entry of CATALOGUE) {
    const megabytes = Math.round(entry.files.reduce((sum, file) => sum + file.size, 0) / 1e6);
    const downloaded = entry.files.every((file) => existsSync(join(modelDir(models, entry), file.path)));
    const inUse = project.config.embedder.provider === 'local' && project.config.embedder.model === entry.id;
    console.log(`${inUse ? '*' : ' '} ${entry.id}  ${entry.license}  ${entry.dims} dims  ${megabytes} MB  ${downloaded ? 'downloaded' : 'not downloaded'}  ${entry.source}@${entry.revision.slice(0, 7)}`);
  }
}

function showStacks(project: Project, repos: readonly Repo[]): void {
  for (const repo of repos) {
    const stack = stackOf(project.root, repo);
    if (values.json) {
      console.log(JSON.stringify({ ...repo, ...stack }));
      continue;
    }
    console.log(`${repo.role}  ${repo.path}  ${stack.framework ?? 'unknown'}${stack.version ? ` ${stack.version}` : ''}  (${stack.source})`);
    for (const line of stack.evidence) console.log(`    ${line}`);
    for (const line of stack.warnings) console.log(`  ! ${line}`);
  }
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
      console.log('  no adapter fits this repo, so there is no graph; see "flows stack"');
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
    if (coverage.missed.length > 0) console.log(`  possibly missed: ${coverage.missed.length}; see "flows show missed" (listed for review, never added to the graph)`);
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
  if (engine.llm.pending > 0) console.log(`${engine.llm.pending} AI job(s) wait for your coding assistant: run "flows jobs", answer them, then scan again`);
  const run = costs(readTrace(traceFile(projectDataDir(project))), priceOf(project.config.llm)).find((candidate) => candidate.run === RUN);
  console.log(run === undefined ? 'LLM: no calls this scan' : `LLM: ${costLine(run)}; see "flows cost"`);
}

const money = (value: number) => `$${value.toFixed(value < 0.01 ? 4 : 2)}`;

function costLine(run: RunCost): string {
  const tokens = run.models.map((use) => `${use.model} ${use.calls} calls, ${use.input} in / ${use.output} out tokens${use.uncounted > 0 ? ` (${use.uncounted} without a count)` : ''}`).join('; ');
  return `${tokens}; ${run.cost === null ? 'cost unknown (set llm.price_per_mtok to price it)' : money(run.cost)}`;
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

// PLAN.md Phase 7: tokens and cost per run, from the trace.
function showCost(project: Project): void {
  const runs = costs(readTrace(traceFile(projectDataDir(project))), priceOf(project.config.llm)).slice(-Number(values.last ?? 10));
  if (runs.length === 0) console.log('no LLM calls yet');
  for (const run of runs) console.log(`${run.run}  ${costLine(run)}`);
}

function showJobs(project: Project): void {
  const pending = Object.entries(loadJobs(jobsFile(project))).filter(([, job]) => job.answer === undefined);
  if (values.json) {
    console.log(JSON.stringify(pending.map(([id, job]) => ({ id, purpose: job.purpose, instructions: job.system, facts: job.prompt, answer_schema: job.schema, ...(job.error === undefined ? {} : { last_refusal: job.error }) })), null, 2));
    return;
  }
  if (pending.length === 0) console.log('no AI jobs are waiting');
  for (const [id, job] of pending) {
    console.log(`${id}  ${job.purpose}  (asked ${job.asked})`);
    console.log(`  instructions: ${job.system}`);
    console.log(`  facts: ${job.prompt.replace(/\n/g, ' ')}`);
    console.log(`  answer with JSON that meets: ${JSON.stringify(job.schema)}`);
    if (job.error !== undefined) console.log(`  the last answer was refused: ${job.error}`);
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

// The repo whose last scan has this flow. Ids come from node ids, so two repos of the same role can share one
// ("Open /"); --repo picks the repo.
function ownerOf(project: Project, id: string): Repo {
  const repos = values.repo === undefined ? project.config.repos : [findRepo(project, values.repo, values.role)];
  const owners = repos.filter((repo) => loadFlows(project, repo)?.flows.some((flow) => flow.id === id));
  if (owners.length !== 1) {
    throw new FlowsError(owners.length === 0 ? `no flow ${id} in the last scan; see "flows show flows"` : `${id} is in ${owners.map((repo) => repo.path).join(' and ')}; add --repo <path>`);
  }
  return owners[0];
}

function review(project: Project, id: string | undefined, verdict: string | undefined): void {
  if (id === undefined || (verdict !== 'correct' && verdict !== 'wrong' && verdict !== 'never')) throw new FlowsError('usage: flows review <flow-id> correct|wrong|never [--comment <text>]');
  const owners = [ownerOf(project, id)];
  const dir = resolve(project.root, owners[0].path);
  addRule(dir, { type: 'feedback', flow: id, kind: verdict, ...(values.comment === undefined ? {} : { comment: values.comment }), added: now() });
  console.log(`${id} marked ${verdict} in ${rulesFile(dir)}; run "flows scan" to apply it`);
}

function showMissed(project: Project): void {
  for (const repo of project.config.repos) {
    const coverage = readCache(repoFile(project, 'coverage', repo), CoverageSchema);
    if (coverage === undefined) {
      console.log(`${repo.role}  ${repo.path}: not scanned yet; run "flows scan"`);
      continue;
    }
    for (const suspect of coverage.missed) console.log(values.json ? JSON.stringify({ repo: repo.path, ...suspect }) : `${repo.role}  ${repo.path}  ${suspect.file}:${suspect.line}  ${suspect.reason}`);
  }
}

function describe(graph: Graph, node: Graph['nodes'][number]): string {
  const linked = (kind: string) => graph.edges.filter((edge) => edge.from === node.id && edge.kind === kind).map((edge) => edge.to.split(':').slice(2).join(':'));
  const extra = node.kind === 'route' ? `  -> ${linked('handled-by').join(', ') || 'no handler'}${linked('guarded-by').length > 0 ? `  guarded by ${linked('guarded-by').join(', ')}` : ''}` : '';
  return `${node.id}  ${node.file}:${node.line}${extra}`;
}

function showCrossCheck(project: Project): void {
  for (const repo of project.config.repos) {
    const set = loadFlows(project, repo);
    console.log(`${repo.role}  ${repo.path}`);
    for (const line of set === undefined ? ['  no flows yet; run "flows scan"'] : crossCheckLines(set)) console.log(line);
  }
}

// The login a run signs in as: --as names it, and it must have a saved session or env credentials.
function loginName(): string | undefined {
  if (values.as === undefined) return undefined;
  const parsed = LoginNameSchema.safeParse(values.as);
  if (!parsed.success) throw new FlowsError(`--as "${values.as}": ${parsed.error.issues[0]?.message ?? 'not a login name'}`);
  return parsed.data;
}

// `flows explore`: one read-only run, kept in the cache, then every scanned repo's flows again with the cross-check.
async function exploreLive(project: Project, url: string): Promise<void> {
  const embedder = createEmbeddingProvider(project.config.embedder, join(storageDir(project), 'models'), progress());
  const engine = engineDeps(project, embedder);
  const { run, sets, noRepoScanned } = await exploreProject(project, { url, as: loginName(), headed: values.headed, allowWrites: values['allow-writes'], allowDestructive: values['allow-destructive'] }, engine, (line) => console.log(line));
  if (noRepoScanned) console.log('no repo is scanned yet: pages are grouped by guessed ids, and nothing is cross-checked; run "flows scan" first');
  for (const line of runLines(run)) console.log(line);
  for (const { repo, set } of sets) {
    console.log(`${repo.role}  ${repo.path}`);
    for (const line of crossCheckLines(set)) console.log(line);
  }
  if (engine.llm.pending > 0) console.log(`${engine.llm.pending} AI job(s) wait for your coding assistant: run "flows jobs", answer them, then explore or scan again`);
}

// What a graph holds, by node kind (show routes, show pages, ...).
const NODE_KINDS = ['route', 'handler', 'guard', 'middleware', 'request-schema', 'response', 'model', 'page', 'layout', 'component', 'form', 'action', 'api-call'];

function show(project: Project, what: string): void {
  if (what === 'crosscheck') return showCrossCheck(project);
  if (what === 'missed') return showMissed(project);
  if (what === 'flows' || what === 'rejected' || what === 'unreachable') return showFlows(project, what);
  const kind = what.replace(/s$/, '');
  if (!NODE_KINDS.includes(kind)) throw new FlowsError(`there is no "${what}" to show; one of: flows, rejected, unreachable, missed, crosscheck, ${NODE_KINDS.map((each) => (each.endsWith('ware') ? each : `${each}s`)).join(', ')}`);
  for (const repo of project.config.repos) {
    const graph = loadGraph(project, repo);
    if (graph === undefined) {
      console.log(`${repo.role}  ${repo.path}: not scanned yet; run "flows scan"`);
      continue;
    }
    for (const node of graph.nodes.filter((candidate) => candidate.kind === kind)) console.log(values.json ? JSON.stringify(node) : describe(graph, node));
  }
}

// A place the user points at ("apps/api/src/server.ts:17", from the project root) -> its repo and repo-relative file.
function locate(project: Project, place: string): { repo: Repo; file: string; line: number } {
  const match = /^(.+):([1-9]\d*)$/.exec(place);
  if (match === null) throw new FlowsError(`"${place}" should look like path/to/file.ts:17`);
  const absolute = resolve(project.root, match[1]);
  const inside = project.config.repos
    .map((repo) => ({ repo, file: relative(resolve(project.root, repo.path), absolute) }))
    .filter(({ repo, file }) => !file.startsWith('..') && (values.role === undefined || repo.role === values.role))
    .sort((a, b) => a.file.length - b.file.length);
  if (inside.length === 0) throw new FlowsError(`${match[1]} is not inside a registered repo`);
  if (inside.length > 1 && inside[0].file === inside[1].file) throw new FlowsError(`${match[1]} is in a repo registered as both web and api; add --role`);
  return { ...inside[0], line: Number(match[2]) };
}

function saveOrHint(repoDir: string, rule: Parameters<typeof addRule>[1]): void {
  if (!values.save) {
    console.log('not saved: run the same command with --save to keep it');
    return;
  }
  addRule(repoDir, rule);
  console.log(`saved to ${rulesFile(repoDir)}; run "flows scan" to use it`);
}

async function rule(project: Project, action: string | undefined, args: string[]): Promise<void> {
  switch (action) {
    case 'missed': {
      if (!args[0]) throw new FlowsError('usage: flows rule missed <path:line> [--save]');
      const { repo, file, line } = locate(project, args[0]);
      const proposal = await proposeRule(project, repo, { file, line });
      console.log(`proposed rule: ${JSON.stringify(proposal.rule)}`);
      console.log(`it adds ${proposal.finds.length} node(s):`);
      for (const id of proposal.finds) console.log(`  ${id}`);
      return saveOrHint(resolve(project.root, repo.path), proposal.rule);
    }
    case 'exclude': {
      if (!args[0]) throw new FlowsError('usage: flows rule exclude <node-id>');
      const owners = project.config.repos.filter((repo) => loadGraph(project, repo)?.nodes.some((node) => node.id === args[0]) && (values.role === undefined || repo.role === values.role));
      if (owners.length !== 1) throw new FlowsError(owners.length === 0 ? `no scanned graph has ${args[0]}; run "flows scan" or check the id with "flows show"` : `${args[0]} is in more than one repo; add --role`);
      addRule(resolve(project.root, owners[0].path), { type: 'exclude', node: args[0], added: now() });
      console.log(`${args[0]} will be left out of every scan of ${owners[0].path}; run "flows scan"`);
      return;
    }
    case 'draft': {
      const examples = (values.example ?? []).map((place) => locate(project, place));
      if (examples.length === 0) throw new FlowsError('usage: flows rule draft --example <path:line> [--example <path:line> ...] [--save]');
      const repo = examples[0].repo;
      if (examples.some((example) => example.repo !== repo)) throw new FlowsError('all examples must be in the same repo');
      const dir = resolve(project.root, repo.path);
      const sources = new Map(listFiles(dir).filter(isSource).map((path) => [path, readFileSync(join(dir, path), 'utf8')]));
      const gateway = createGateway(project.config.llm, new JsonlTraceSink(traceFile(projectDataDir(project))), jobsFile(project));
      const result = await draftRule(gateway, repo.role === 'api' ? 'route' : 'page', examples.map(({ file, line }) => `${file}:${line}`), sources);
      if (!result.accepted) throw new FlowsError(`the drafted rule was rejected: ${result.reason}`);
      console.log(`drafted rule (reproduces all ${examples.length} example(s)): ${JSON.stringify(result.rule)}`);
      return saveOrHint(dir, result.rule);
    }
    case 'list':
      for (const repo of project.config.repos) {
        for (const learned of loadRules(resolve(project.root, repo.path))) console.log(`${repo.role}  ${repo.path}  ${JSON.stringify(learned)}`);
      }
      return;
    default:
      throw new FlowsError('usage: flows rule missed|exclude|draft|list ...');
  }
}

async function evalAll(): Promise<void> {
  const keys = values.keys ?? fileURLToPath(new URL('../../ground-truth/', import.meta.url));
  const samples = values.samples ?? fileURLToPath(new URL('../../fixtures/samples/', import.meta.url));
  const cell = (found: Score | undefined) =>
    found === undefined ? '-' : `${found.matched}/${found.expected}  recall ${(found.recall * 100).toFixed(0)}%  precision ${(found.precision * 100).toFixed(0)}%`;
  let clean = true;
  console.log(`${'app'.padEnd(28)}${'endpoints'.padEnd(40)}pages`);
  for (const key of loadKeys(keys)) {
    const result = await evaluate(key, join(samples, key.app));
    console.log(`${key.app.padEnd(28)}${cell(result.endpoints).padEnd(40)}${cell(result.pages)}`);
    for (const [what, found] of [['endpoint', result.endpoints], ['page', result.pages]] as const) {
      for (const missed of found?.missed ?? []) console.log(`    missed ${what}: ${missed}`);
      for (const extra of found?.extra ?? []) console.log(`    extra ${what}: ${extra}`);
      if ((found?.missed.length ?? 0) + (found?.extra.length ?? 0) > 0) clean = false;
    }
    for (const [role, coverage] of Object.entries(result.coverage)) {
      console.log(`    ${role}: ${coverage.unrecognised.length} unrecognised, ${coverage.missed.length} possibly missed (pattern search), ${coverage.parseErrors.length} files with parse errors  (${result.ms.toFixed(0)} ms)`);
    }
  }
  if (existsSync(join(root, '.flows', 'config.json'))) await evalDecider(loadProject(root));
  else console.log('\nno Flows project here, so no Decider report; run "flows eval" in a project folder for it');
  if (!clean) process.exitCode = 1;
}

// PLAN.md Phase 7 eval harness: each decision type on its held-out half, with what the project taught it, and the
// drift monitor. Its own decisions are kept out of the project's trace, which the drift monitor reads.
async function evalDecider(project: Project): Promise<void> {
  const learned = learnedExamples(project);
  const tasks = withLearned(loadBuiltInTasks(), learned);
  const decider = new DeciderV1({
    tasks,
    provider: createEmbeddingProvider(project.config.embedder, join(storageDir(project), 'models'), progress()),
    trace: new MemoryTraceSink(),
    cacheDir: join(projectDataDir(project), 'index'),
    threshold: (task) => threshold(project.config, task),
  });
  const pct = (value: number) => `${(value * 100).toFixed(0)}%`;
  const events = readTrace(traceFile(projectDataDir(project)));
  console.log('\nDecider (held-out half of each labelled set, with this project\'s learned examples)');
  for (const task of tasks) {
    const report = await evaluateTask(decider, task);
    const added = Object.values(learned[task.task] ?? {}).flat().length;
    console.log(`  ${task.task.padEnd(18)} accuracy ${pct(report.accuracy)} on ${report.decided}/${report.heldOut} decided (coverage ${pct(report.coverage)})  ECE ${report.ece.toFixed(2)}  learned examples ${added}`);
    console.log(`    ${report.labels.map((label) => `${label.label}: precision ${pct(label.precision)} recall ${pct(label.recall)}`).join('  |  ')}`);
    if (report.accuracy < 0.9) console.log('    below the 90% gate');
    const version = await decider.version(task.task);
    const decisions = new Map(events.flatMap((event) => (event.kind === 'decision' && event.decision_type === task.task && event.model_version === version ? [[event.input, event.label] as const] : [])));
    const found = drift(task.task, decisions, learned[task.task] ?? {}, project.config.decider.drift_warn);
    const rate = found.rate === null ? `too few to tell (${found.overridden} of ${MIN_OVERRIDES} needed)` : pct(found.rate);
    console.log(`    drift since the last refit: ${found.overridden} of ${found.decided} decisions overridden, ${rate}${found.warn ? `  WARNING: above decider.drift_warn ${project.config.decider.drift_warn}` : ''}`);
  }
}

async function run(): Promise<void> {
  const [command, sub, ...rest] = positionals;
  if (command === 'rule') return rule(loadProject(root), sub, rest);
  switch (`${command ?? ''} ${command === 'repo' || command === 'models' || command === 'stack' ? (sub ?? '') : ''}`.trim()) {
    case 'setup':
      return await setup();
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
    case 'stack': {
      const project = loadProject(root);
      return showStacks(project, project.config.repos);
    }
    case 'stack set': {
      const [path, name] = rest;
      if (!path || !name) throw new FlowsError('usage: flows stack set <path> <framework|auto> [--role web|api]');
      const project = loadProject(root);
      const framework = name === 'auto' ? undefined : name;
      // The framework says which role it reads, so --role is only needed for "auto" on a folder with both roles.
      const repo = findRepo(project, path, values.role ?? ADAPTERS.find((adapter) => adapter.id === framework)?.role);
      if (framework !== undefined) adapterFor(framework, repo.role);
      return showStacks(setFramework(project, repo, framework), [{ ...repo, framework }]);
    }
    case 'scan':
      return await scanAll(withRepos(loadProject(root)));
    case 'eval':
      return await evalAll();
    case 'show':
      if (!sub) throw new FlowsError('usage: flows show <kind> [--json], e.g. flows show routes');
      return show(withRepos(loadProject(root)), sub);
    case 'review':
      return review(loadProject(root), sub, rest[0]);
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
    case 'verify-locators': {
      if (!sub) throw new FlowsError('usage: flows verify-locators <url> [--as <name>]');
      const project = withRepos(loadProject(root));
      const sets = project.config.repos.map((repo) => loadFlows(project, repo));
      if (sets.some((set) => set === undefined)) throw new FlowsError('some repos have no flows yet; run "flows scan"');
      const exported = exportFlows(sets.flatMap((set) => set ?? []), categories(project.config), false);
      const name = loginName();
      const saved = name === undefined ? undefined : sessionFile(project, name);
      const results = await verifyLocators(exported.flows, new URL(sub), { browser: project.config.explorer.browser, storageState: saved !== undefined && existsSync(saved) ? saved : undefined, safe: project.config.explorer.safe_requests, log: console.log });
      saveChecks(project, { ...loadChecks(project), ...checksOf(results) });
      for (const r of results) console.log(`${r.result.padEnd(9)} ${r.page}  ${r.selector}${r.after === undefined ? '' : `  (after clicking ${r.after.join(', ')})`}${r.note === undefined ? '' : `  (${r.note})`}`);
      const count = (what: string) => results.filter((r) => r.result === what).length;
      console.log(`${count('verified')} verified, ${count('missing')} missing, ${count('ambiguous')} ambiguous, ${count('skipped')} skipped; "flows export" now carries these`);
      return;
    }
    case 'run': {
      // The API flows as pass/fail cases against a running app; exits 1 if any case fails (see run/api-runner.ts).
      if (!sub) throw new FlowsError('usage: flows run <url> [--as <name>] [--allow-writes] [--out results.json]');
      const project = withRepos(loadProject(root));
      const sets = project.config.repos.map((repo) => loadFlows(project, repo));
      if (sets.some((set) => set === undefined)) throw new FlowsError('some repos have no flows yet; run "flows scan"');
      if (values['allow-writes']) requireTestHost(sub, project.config.explorer.test_hosts);
      const name = loginName();
      const exported = exportFlows(sets.flatMap((set) => set ?? []), categories(project.config), false);
      const results = await runApiFlows({ baseUrl: sub, flows: exported.flows, allowWrites: values['allow-writes'], ...(name === undefined ? {} : { credentials: envCredentials(project.config.explorer, name) }), log: console.log });
      if (values.out !== undefined) writeJsonAtomic(resolve(values.out), results, 2);
      console.log(summary(results));
      if (results.some((one) => one.outcome === 'fail')) process.exitCode = 1;
      return;
    }
    case 'cleanup': {
      // Hands the project's own cleanup command the list of what Flows wrote, and nothing else. Flows deletes nothing itself.
      const project = loadProject(root);
      const created = loadRuns(project).flatMap(createdIn);
      if (created.length === 0) {
        console.log('no run of this project wrote anything to an app; nothing to clean up');
        return;
      }
      const ledger = join(projectDataDir(project), 'ledger.json');
      writeJsonAtomic(ledger, created, 2);
      const command = project.config.explorer.cleanup;
      console.log(`${created.length} write(s) by Flows runs, listed in ${ledger}`);
      if (command === undefined) {
        console.log('nothing was deleted: set explorer.cleanup to a command that deletes only what that file lists (it gets FLOWS_LEDGER=<the file>), or remove them by hand');
        return;
      }
      if (!values.yes) {
        if (!process.stdin.isTTY) throw new FlowsError(`this runs "${command}" on the app's data; add --yes to say so`);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const reply = await rl.question(`Run "${command}" with FLOWS_LEDGER=${ledger}? y/n `);
        rl.close();
        if (!reply.trim().toLowerCase().startsWith('y')) return;
      }
      await runReset(command, project.root, console.log, { FLOWS_LEDGER: ledger });
      console.log('cleanup command finished');
      return;
    }
    case 'runs': {
      // The live runs by origin: an old staging run keeps feeding the flows until it is dropped.
      const project = loadProject(root);
      const runs = loadRuns(project);
      if (values.drop !== undefined) {
        const gone = runs.filter((run) => run.origin === values.drop);
        for (const run of gone) rmSync(runDir(project, run.id), { recursive: true, force: true });
        console.log(`dropped ${gone.length} run(s) of ${values.drop}; run "flows scan" to rebuild the flows`);
        return;
      }
      if (values.writes) {
        for (const created of runs.flatMap(createdIn)) console.log(`${created.run}  ${created.method} ${created.path}  ${created.status}${created.id === undefined ? '' : `  id ${created.id}`}`);
        return;
      }
      for (const run of runs) console.log(`${run.id}  ${run.origin}  ${run.session ?? 'signed out'}  ${run.states.length} pages`);
      if (runs.length === 0) console.log('no live runs yet');
      return;
    }
    case 'agent':
      if (!sub) throw new FlowsError('usage: flows agent <url> [--as <name>] [--auto]');
      return await runAgent(loadProject(root), sub, { as: loginName(), auto: values.auto });
    case 'explore':
      if (!sub) throw new FlowsError('usage: flows explore <url> [--as <name>] [--headed]');
      return await exploreLive(loadProject(root), sub);
    case 'login': {
      const name = loginName();
      if (!sub || name === undefined) throw new FlowsError('usage: flows login <url> --as <name>');
      const project = loadProject(root);
      await loginByHand(sub, sessionFile(project, name), project.config.explorer, async () => {
        console.log('Log in in the browser window, then press Enter here.');
        await new Promise<void>((done) => process.stdin.once('data', () => done()));
        process.stdin.pause();
      });
      console.log(`saved the session "${name}" in Flows' cache (never in .flows/); "flows explore ${sub} --as ${name}" uses it`);
      return;
    }
    case 'inspect': {
      const project = loadProject(root);
      const flow = values.flow === undefined ? undefined : { repo: ownerOf(project, values.flow), id: values.flow };
      const embedder = createEmbeddingProvider(project.config.embedder, join(storageDir(project), 'models'), progress());
      const result = await walkInInspector(project, { url: sub, as: loginName(), flow }, engineDeps(project, embedder), (line) => console.log(line));
      for (const line of runLines(result.run)) console.log(line);
      if (flow !== undefined) console.log(`  ticked ${result.ticked.length} of ${result.steps} steps of ${flow.id}`);
      for (const { repo, set } of result.sets) {
        console.log(`${repo.role}  ${repo.path}`);
        for (const line of crossCheckLines(set)) console.log(line);
      }
      return;
    }
    case 'qa': {
      const project = withRepos(loadProject(root));
      const embedder = createEmbeddingProvider(project.config.embedder, join(storageDir(project), 'models'), progress());
      const engine = engineDeps(project, embedder);
      for (const repo of project.config.repos) {
        const set = loadFlows(project, repo);
        if (set === undefined) throw new FlowsError(`${repo.role} ${repo.path} has no flows yet; run "flows scan"`);
        const ids = new Set(set.flows.filter((flow) => flow.status !== 'rejected' && (!values.changed || set.since?.changes[flow.id] !== undefined)).map((flow) => flow.id));
        const done = await qaFlows(set, ids, engine.llm, now());
        saveFlows(project, repo, set);
        const reviews = [...ids].flatMap((id) => (set.qa[id] === undefined ? [] : [{ flow: set.flows.find((flow) => flow.id === id), qa: set.qa[id] }]));
        const count = (verdict: string) => reviews.filter((review) => review.qa.verdict === verdict).length;
        console.log(`${repo.role}  ${repo.path}: ${done} reviewed now; ${count('ready')} ready, ${count('needs-work')} need work, ${count('not-testable')} not testable`);
        for (const { flow, qa } of reviews.filter((review) => review.qa.verdict !== 'ready')) console.log(`  ${qa.verdict}  ${flow?.id}  ${flow?.name}${qa.gaps.length === 0 ? '' : `: ${qa.gaps.join('; ')}`}`);
      }
      if (engine.llm.pending > 0) console.log(`${engine.llm.pending} AI job(s) wait for your coding assistant: run "flows jobs", answer them, then run qa again`);
      return;
    }
    case 'jobs':
      return showJobs(loadProject(root));
    case 'answer': {
      const [answer] = rest;
      if (values.file !== undefined) {
        // Many at once: a JSON file of {"<job-id>": <answer>} (or a list of [id, answer] pairs), as `flows jobs --json` ids.
        const given = JSON.parse(readFileSync(resolve(values.file), 'utf8')) as Record<string, unknown> | [string, unknown][];
        const pairs = Array.isArray(given) ? given : Object.entries(given);
        const file = jobsFile(loadProject(root));
        let kept = 0;
        for (const [id, each] of pairs) {
          try {
            answerJob(file, id, JSON.stringify(each));
            kept++;
          } catch (error) {
            console.log(`${id}: ${(error as Error).message}`);
          }
        }
        console.log(`kept ${kept} of ${pairs.length} answers; run "flows scan" to check them and use them`);
        return;
      }
      if (!sub || answer === undefined) throw new FlowsError("usage: flows answer <job-id> '<json>'  or  flows answer --file <answers.json>");
      answerJob(jobsFile(loadProject(root)), sub, answer);
      console.log(`kept the answer to ${sub}; run "flows scan" to check it and use it`);
      return;
    }
    case 'ui': {
      const port = values.port === undefined ? 0 : Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new FlowsError(`--port must be a port number, not "${values.port}"`);
      const project = loadProject(root);
      const embedder = createEmbeddingProvider(project.config.embedder, join(storageDir(project), 'models'), progress());
      const trace = new JsonlTraceSink(traceFile(projectDataDir(project)));
      const ui = await startUi(project, { ...engineDeps(project, embedder), embedder, gatewayFor: (config) => createGateway(config, trace, jobsFile(project)) }, port);
      console.log(`review page: ${ui.url}  (Ctrl-C stops it)`);
      openBrowser(ui.url);
      return;
    }
    case 'models list':
      return listModels(loadProject(root));
    case 'decide': {
      const text = [sub, ...rest].slice(1).join(' ');
      const task = loadBuiltInTasks().find((candidate) => candidate.task === sub);
      if (!sub || !text) throw new FlowsError('usage: flows decide <task> <text>');
      const decision = await createDecider(loadProject(root), progress()).decide(sub, text, task?.labels ?? []);
      console.log(JSON.stringify(decision, null, 2));
      return;
    }
    case 'trace':
      return showTrace(loadProject(root));
    case 'cost':
      return showCost(loadProject(root));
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
