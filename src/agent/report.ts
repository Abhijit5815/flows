import type { Project } from '../config/project.ts';
import { gapsOf } from '../engine/gaps.ts';
import { loadFlows } from '../engine/store.ts';
import { FlowsError } from '../shared/errors.ts';
import { loadRecorded } from './suite.ts';

// What the code has that no saved flow covers, as lines a person (or Claude reading aloud) can follow.
export function gapLines(project: Project): string[] {
  const sets = project.config.repos.map((repo) => loadFlows(project, repo));
  if (project.config.repos.length === 0 || sets.some((set) => set === undefined)) throw new FlowsError('nothing has been scanned yet; run "flows scan" first');
  const recorded = loadRecorded(project);
  const gaps = gapsOf(sets.flatMap((set) => set?.flows ?? []), recorded);
  return [
    `${gaps.covered.length} of ${gaps.covered.length + gaps.uncovered.length} flows found in the code are covered by your ${recorded.length} saved flow${recorded.length === 1 ? '' : 's'}.`,
    ...gaps.uncovered.map((flow) => `Not covered: ${flow.name}${flow.destructive === 'no' ? '' : ' (changes data, so it is held for review)'}.`),
    ...gaps.unknown.map(({ page, by }) => `Saved flow "${by}" goes to ${page}, which the code does not have: the code changed, was not scanned, or the page is new.`),
  ];
}
