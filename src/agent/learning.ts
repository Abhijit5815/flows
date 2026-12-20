import { join } from 'node:path';
import { z } from 'zod';
import { projectDataDir, type Project } from '../config/project.ts';
import { appendJsonLine, readJsonLines } from '../shared/json-file.ts';
import { SECRET } from './agent.ts';
import { clausesOf, normalize, type Lesson } from './understand.ts';

// What the agent learns from being corrected, kept in the project's local data folder (never in .flows/, never
// exported): the person's own words and values stay on their machine.
const Line = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('lesson'), heard: z.string(), commands: z.array(z.string()) }),
  z.object({ kind: z.literal('outcome'), at: z.string(), outcome: z.enum(['accepted', 'edited', 'taught', 'skipped']) }),
]);
type Outcome = Extract<z.infer<typeof Line>, { kind: 'outcome' }>['outcome'];

const file = (project: Project) => join(projectDataDir(project), 'agent-learning.jsonl');

export const loadLessons = (project: Project): Lesson[] => readJsonLines(file(project), Line).flatMap((line) => (line.kind === 'lesson' ? [{ heard: line.heard, commands: line.commands }] : []));

export const record = (project: Project, outcome: Outcome): void => appendJsonLine(file(project), { kind: 'outcome', at: new Date().toISOString(), outcome });

// The last `window` times the person was asked: how many went through unedited.
export function accuracy(project: Project, window = 20): { asked: number; accepted: number } {
  const recent = readJsonLines(file(project), Line).flatMap((line) => (line.kind === 'outcome' && line.outcome !== 'skipped' ? [line.outcome] : [])).slice(-window);
  return { asked: recent.length, accepted: recent.filter((outcome) => outcome === 'accepted').length };
}

// Learns a correction: clause by clause when the person's commands line up with what they said, else the whole
// utterance. A command that fills a secret is never kept.
export function learn(project: Project, heard: string, proposed: readonly string[], final: readonly string[]): void {
  if (final.some((command) => SECRET.test(command) && /^fill\b/i.test(command))) return;
  const clauses = clausesOf(heard);
  if (clauses.length === final.length) {
    clauses.forEach((clause, index) => {
      if (proposed[index] !== final[index]) appendJsonLine(file(project), { kind: 'lesson', heard: normalize(clause), commands: [final[index]] });
    });
  } else appendJsonLine(file(project), { kind: 'lesson', heard: normalize(heard), commands: [...final] });
}

// What a person (or Claude) did with a reading Flows proposed: counted, and when they changed it and it worked,
// learned. Returns true when something was learned.
export function corrected(project: Project, heard: string, proposed: readonly string[], final: readonly string[], outcome: 'ok' | 'failed' | 'quit'): boolean {
  const same = final.join('; ') === proposed.join('; ');
  record(project, same ? 'accepted' : proposed.length === 0 ? 'taught' : 'edited');
  if (same || outcome === 'failed') return false;
  learn(project, heard, proposed, final);
  return true;
}
