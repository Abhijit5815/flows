import type { FlowSet } from './store.ts';

// Flows the last scan had that this one doesn't: the code that made them changed. Listed so a flow never disappears
// without a word.
export function markGone(set: FlowSet, previous: FlowSet | undefined): FlowSet {
  const now = new Set(set.flows.map((flow) => flow.id));
  set.gone = (previous?.flows ?? []).filter((flow) => !now.has(flow.id)).map((flow) => ({ id: flow.id, name: flow.name, reason: 'gone from the code' }));
  return set;
}
