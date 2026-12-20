import type { Flow } from '../model/flow.ts';
import { withExamples } from './examples.ts';

type Step = Flow['steps'][number];

// For each :param in a path, how a test gets one: the route that creates the thing (POST on the path before the
// param) and the one that lists it, when the flows have them.
function setupFor(path: string, creates: ReadonlyMap<string, NonNullable<NonNullable<Step['request']>['body']>>, lists: ReadonlySet<string>): NonNullable<Step['setup']> {
  const out: NonNullable<Step['setup']> = [];
  const segments = path.split('/');
  segments.forEach((segment, i) => {
    if (!segment.startsWith(':')) return;
    const before = segments.slice(0, i).join('/');
    const body = creates.get(before);
    if (body === undefined && !lists.has(before)) return;
    out.push({ param: segment.slice(1), ...(body === undefined ? {} : { create: `POST ${before}`, ...(body.example === undefined ? {} : { body: body.example }) }), ...(lists.has(before) ? { list: `GET ${before}` } : {}) });
  });
  return out;
}

// A copy of the flows for a test tool: each action's selectors marked as from source, an example body for every
// request that has one, and for every step whose path needs an id, the requests that make one (setup).
export function forTests(flows: readonly Flow[], prefix = ''): Flow[] {
  const base = withExamples(flows, prefix);
  const creates = new Map<string, NonNullable<NonNullable<Step['request']>['body']>>();
  const lists = new Set<string>();
  for (const flow of base) {
    for (const step of flow.steps) {
      if (step.request?.method === 'POST') creates.set(step.request.path, step.request.body ?? { schema: '', fields: [], evidence: [] });
      if (step.request?.method === 'GET') lists.add(step.request.path);
    }
  }
  return base.map((flow) => ({
    ...flow,
    steps: flow.steps.map((step): Step => {
      const action = step.action;
      const out: Step = action === undefined ? step : { ...step, action: { ...action, fields: action.fields.map((field) => ({ ...field, locator: 'source' as const })), ...(action.button === undefined ? {} : { button: { ...action.button, locator: 'source' as const } }) } };
      const setup = step.request === undefined ? [] : setupFor(step.request.path, creates, lists);
      return setup.length > 0 ? { ...out, setup } : out;
    }),
  }));
}
