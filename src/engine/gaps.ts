import type { Flow } from '../model/flow.ts';
import type { Recorded } from '../agent/suite.ts';
import { pageRegex, routeRegex } from './paths.ts';

export type Gaps = {
  covered: { flow: Flow; by: string }[];
  uncovered: Flow[];
  // Pages a saved flow goes to that no page in the code answers: the code changed, was not scanned, or the page is new.
  unknown: { page: string; by: string }[];
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// What scanning the code found against what people have recorded. A UI flow is covered when one saved flow opens all
// its pages and presses its buttons; an API flow when a saved flow's clicks made that request. Nothing here runs a
// test: a saved flow whose page or button has since gone shows up when it is run.
export function gapsOf(flows: readonly Flow[], recorded: readonly Recorded[]): Gaps {
  const live = flows.filter((flow) => flow.enabled && flow.status !== 'rejected');
  const visited = (saved: Recorded) => saved.steps.flatMap((step) => (step.do === 'open' || step.do === 'expectUrl' ? [step.path.split('?')[0] as string] : []));
  const clicked = (saved: Recorded) => saved.steps.flatMap((step) => (step.do === 'click' ? [step.text] : []));
  const requests = (saved: Recorded) => saved.steps.flatMap((step) => (step.do === 'click' ? (step.calls ?? []) : []));
  const out: Gaps = { covered: [], uncovered: [], unknown: [] };
  for (const flow of live) {
    const pages = flow.steps.flatMap((step) => (step.check?.kind === 'ui' && step.check.page !== undefined ? [step.check.page] : []));
    const buttons = flow.steps.flatMap((step) => (step.action?.button === undefined ? [] : [step.action.button.text]));
    const api = flow.steps.find((step) => step.kind === 'api' && step.request !== undefined)?.request;
    const by = recorded.find((saved) => {
      if (flow.kind === 'api') return api !== undefined && requests(saved).some((call) => call.method === api.method && routeRegex(api.path).test(call.path));
      return pages.length > 0 && pages.every((page) => visited(saved).some((path) => pageRegex(page).test(path))) && buttons.every((text) => clicked(saved).some((each) => same(each, text)));
    });
    if (by === undefined) out.uncovered.push(flow);
    else out.covered.push({ flow, by: by.name });
  }
  const patterns = live.filter((flow) => flow.kind === 'ui').flatMap((flow) => flow.steps.flatMap((step) => (step.check?.kind === 'ui' && step.check.page !== undefined ? [step.check.page] : [])));
  for (const saved of recorded) {
    for (const path of new Set(visited(saved))) if (patterns.length > 0 && !patterns.some((pattern) => pageRegex(pattern).test(path))) out.unknown.push({ page: path, by: saved.name });
  }
  return out;
}
