import { join } from 'node:path';
import { z } from 'zod';
import { projectDataDir, type Project } from '../config/project.ts';
import { readCache, writeJsonAtomic } from '../shared/json-file.ts';

// What Flows has learned about this project's running app, kept between sessions in the project's local data folder:
// where each page you have clicked to leads ("explore ideas" -> /ideas), the code state it last saw (so the next
// session can say the code moved and saved flows need a check), and how often it has healed a saved flow.
const SiteSchema = z.object({
  origin: z.string(),
  pages: z.record(z.string(), z.string()), // what the link or button is called -> the path it led to
  head: z.string().optional(), // the commit the code was at when the last session ended
  sessions: z.number(),
  healed: z.number(),
});
export type Site = z.infer<typeof SiteSchema>;

const file = (project: Project) => join(projectDataDir(project), 'agent-site.json');
const key = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');

// A different origin is a different app: it starts empty.
export const loadSite = (project: Project, origin: string): Site => {
  const saved = readCache(file(project), SiteSchema);
  return saved !== undefined && saved.origin === origin ? saved : { origin, pages: {}, sessions: 0, healed: 0 };
};
export const saveSite = (project: Project, site: Site): void => writeJsonAtomic(file(project), site, 2);

export const learnPage = (site: Site, name: string, path: string): void => {
  if (name.trim() !== '' && path.startsWith('/')) site.pages[key(name)] = path;
};
export const knownPages = (site: Site): Record<string, string> => site.pages;
