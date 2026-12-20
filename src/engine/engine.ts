import { resolve } from 'node:path';
import type { Project, ProjectConfig, Repo } from '../config/project.ts';
import { lookup } from '../graph/lookup.ts';
import type { Graph } from '../graph/schema.ts';
import { FALLBACK_CATEGORY_ID, type Category } from '../model/category.ts';
import { FlowSchema, type Flow } from '../model/flow.ts';
import { NO_ROUTE } from '../model/tags.ts';
import { loadGraph } from '../graph/store.ts';
import { backendOf, linkCalls } from './backend.ts';
import { enrich } from './enrich.ts';
import { judge } from './judge.ts';
import { candidates } from './candidates.ts';
import { classify } from './classify.ts';
import { deciderText } from './describe.ts';
import { loadEdits, type Edits } from './edits.ts';
import { gitState } from '../ingest/gitstate.ts';
import { reachability, unreachableBecause } from './reach.ts';
import { loadFlows, saveFlows, type FlowSet } from './store.ts';
import { journeys } from './journeys.ts';
import { carrySince, sinceScan } from './since.ts';
import { markStale } from './stale.ts';
import { addLoginSubflows } from './subflows.ts';
import { verifyFlows, type Human, type Verified } from './verify.ts';

export type EngineDeps = { categories: readonly Category[]; config: ProjectConfig['engine'] };

// What people taught Flows about the repo: their edits and the flows they added (the agent's saved flows too).
export type HumanInput = { edits: Edits };

export const now = (): string => new Date().toISOString();

// The flow engine for one repo's graph: candidates, Login subflows, the verifier, reachability, category, judge. A
// person's edits and added flows are laid over the result, and what a person set is never overwritten.
// backends: the project's API graphs; a web repo's calls are linked to the routes that answer them.
export async function buildFlows(graph: Graph, human: HumanInput, deps: EngineDeps, backends: readonly Graph[] = []): Promise<FlowSet> {
  const backend = graph.role === 'web' ? backendOf(backends) : undefined;
  const nodes = lookup(graph);
  const { overrides } = human.edits;
  // A folder registered as both web and api shares one .flows/: each role takes only the flows of its own kind.
  const added = human.edits.added.filter((flow) => (flow.kind === 'ui') === (graph.role === 'web'));

  const base = candidates(graph);
  const found = { ...base, flows: [...base.flows, ...journeys(graph, nodes)] };
  const generated = addLoginSubflows(found.flows, nodes);
  // A person's steps replace the generated ones, and steps they switched off stay off.
  const withSteps = (flow: Flow): Flow => {
    const override = overrides[flow.id];
    if (override === undefined) return flow;
    const steps = (override.steps ?? flow.steps).map((step) => (override.disabled_steps?.includes(step.id) ? { ...step, enabled: false } : step));
    return { ...flow, steps };
  };
  const addedIds = new Set(added.map((flow) => flow.id));
  const flows = [...generated.flows.filter((flow) => !addedIds.has(flow.id)), ...added].map(withSteps).map((flow) => (backend === undefined ? flow : linkCalls(flow, backend)));
  const people = new Map<string, Human>(flows.flatMap((flow) => (addedIds.has(flow.id) || overrides[flow.id]?.steps !== undefined ? [[flow.id, { steps: true, text: addedIds.has(flow.id) }] as const] : [])));

  const results = await verifyFlows(flows, { graph, nodes, maxDepth: deps.config.max_subflow_depth, human: people, backend });
  const reach = reachability(graph, nodes);
  const set: FlowSet = { flows: [], reasons: {}, rejected: [], unreachable: reach.unreachable, notes: generated.notes, gone: [] };
  for (const skip of found.skipped) {
    if (skip.flow !== undefined && addedIds.has(skip.flow.id)) continue; // a person promoted it
    set.rejected.push({ subject: skip.node, name: skip.name, reasons: [skip.reason], ...(skip.flow === undefined ? {} : { flow: skip.flow }) });
  }

  const judged: Verified[] = [];
  for (const result of results) {
    if (result.ok) judged.push(result);
    else set.rejected.push({ subject: result.id, name: result.name, reasons: result.reasons });
  }
  const byId = new Map(judged.map((result) => [result.flow.id, result.flow]));
  for (const result of judged) {
    const { id } = result.flow;
    const override = overrides[id] ?? {};
    const own = addedIds.has(id);
    const classified = classify(deciderText(result.flow, nodes), deps.categories);
    const judgement = judge({ claims: result.claims, proven: result.proven, unreachable: unreachableBecause(result.flow, reach, byId, people.get(id)?.steps ?? false), destructive: classified.destructive, sourceOnlyWeight: deps.config.source_only_weight });
    // A call no route of the API repos answers: tagged at every scan, and said why.
    const unanswered = backend === undefined ? [] : result.flow.steps.filter((step) => step.kind === 'api' && step.request !== undefined && step.answered_by === undefined);
    const route_reasons = unanswered.map((step) => `${step.id} ${step.request?.method} ${step.request?.path}: no route of the API repos answers it`);
    const description = override.description ?? result.flow.description;
    const flow: Flow = FlowSchema.parse({
      ...result.flow,
      name: override.name ?? result.flow.name,
      ...(description === undefined ? {} : { description }),
      category: override.category ?? (own && result.flow.category !== FALLBACK_CATEGORY_ID ? result.flow.category : classified.category),
      destructive: classified.destructive,
      status: judgement.status,
      confidence: judgement.confidence,
      enabled: override.enabled ?? judgement.enabled,
      priority: override.priority ?? result.flow.priority,
      tags: [...new Set([...(override.tags ?? result.flow.tags).filter((tag) => tag !== NO_ROUTE), ...(unanswered.length > 0 ? [NO_ROUTE] : [])])],
      version: overrides[id]?.version ?? result.flow.version,
    });
    set.flows.push(flow);
    set.reasons[id] = [...(found.notes[id] ?? []), ...result.reasons, ...judgement.reasons, ...route_reasons, ...(overrides[id] === undefined ? [] : [`edited by a person (version ${flow.version})`])];
  }
  // What a test needs to run each flow: path parameters, and how the Log-in step's session is carried.
  set.flows = enrich(set.flows, nodes, backend);
  return set;
}

// A repo's flows from its graph and what people taught Flows about it (<repo>/.flows/), saved for `flows show` and the
// page. scan: this is a scan of the code (not an edit), so the flows are compared with the last scan's.
export async function refreshFlows(project: Project, repo: Repo, graph: Graph, deps: EngineDeps, scan = false): Promise<FlowSet> {
  const dir = resolve(project.root, repo.path);
  const edits = loadEdits(dir);
  const backends = repo.role === 'web' ? project.config.repos.flatMap((own) => (own.role === 'api' ? (loadGraph(project, own) ?? []) : [])) : [];
  const set = await buildFlows(graph, { edits }, deps, backends);
  const previous = loadFlows(project, repo);
  markStale(set, graph, previous, edits, new Set(Object.keys(edits.overrides)));
  set.since = scan ? sinceScan(set, previous, gitState(dir), dir, now()) : carrySince(set, previous);
  saveFlows(project, repo, set);
  return set;
}
