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

// One file per app address, so working on localhost:3000 one day and :3001 the next forgets nothing.
const file = (project: Project, origin: string) => join(projectDataDir(project), `agent-site-${origin.replace(/[^a-z0-9]+/gi, '-')}.json`);
const key = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');

export const loadSite = (project: Project, origin: string): Site => readCache(file(project, origin), SiteSchema) ?? { origin, pages: {}, sessions: 0, healed: 0 };
export const saveSite = (project: Project, site: Site): void => writeJsonAtomic(file(project, site.origin), site, 2);

export const learnPage = (site: Site, name: string, path: string): void => {
  if (name.trim() !== '' && path.startsWith('/')) site.pages[key(name)] = path;
};
