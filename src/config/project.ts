import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { CategorySchema, DEFAULT_CATEGORIES, FALLBACK_CATEGORY_ID, type Category } from '../model/category.ts';
import { ConfigError } from '../shared/errors.ts';
import { sha256 } from '../shared/hash.ts';
import { writeJsonAtomic } from '../shared/json-file.ts';
import { parseOrThrow } from '../shared/validate.ts';

const RoleSchema = z.enum(['web', 'api']);

// A login's name ("tester", "admin") names the saved session file, so it is kept to a safe file name.
export const LoginNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'use lowercase letters, digits and dashes');

export const ProjectConfigSchema = z.object({
  schema_version: z.literal(0),
  id: z.uuid(),
  name: z.string().min(1),
  // framework: set by the user when stack detection is wrong; checked against the adapters when used.
  repos: z.array(z.object({ path: z.string().min(1), role: RoleSchema, framework: z.string().min(1).optional() })).superRefine((repos, ctx) => {
    const seen = new Set<string>();
    repos.forEach((repo, i) => {
      const key = `${repo.role}:${repo.path}`;
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [i], message: `${repo.path} is already registered as ${repo.role}` });
      seen.add(key);
    });
  }),
  // The flow engine's judge: the confidence of a flow whose claims are all proven from source, and how deep subflows may nest.
  engine: z.object({ source_only_weight: z.number().min(0).max(1).default(0.9), max_subflow_depth: z.int().min(1).default(3) }).prefault({}),
  // Which installed browser the agent drives: a Playwright channel or a path. By default Chrome, then Edge, then Playwright's Chromium.
  explorer: z.object({ browser: z.string().min(1).optional() }).prefault({}),
  storage_dir: z.string().min(1).optional(),
  categories: z.array(CategorySchema).min(1).optional(),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export type Role = z.infer<typeof RoleSchema>;
export type Repo = ProjectConfig['repos'][number];
export type ExplorerConfig = ProjectConfig['explorer'];

// `raw` is the file as written, so saving keeps only what the user set; defaults stay in the schema.
export type Project = { root: string; config: ProjectConfig; raw: Record<string, unknown> };

export const configFile = (root: string): string => join(root, '.flows', 'config.json');

function validate(root: string, raw: unknown): Project {
  const config = parseOrThrow(ProjectConfigSchema, raw, configFile(root), ConfigError);
  return { root, config, raw: raw as Record<string, unknown> }; // safe: the schema accepted an object
}

const write = (project: Project): void => writeJsonAtomic(configFile(project.root), project.raw, 2);

// storageDir: keep this project's cache somewhere else (a scratch folder for an eval run, say).
export function initProject(root: string, name: string, storageDir?: string): Project {
  if (existsSync(configFile(root))) throw new ConfigError(`${configFile(root)} already exists`);
  const project = validate(root, { schema_version: 0, id: randomUUID(), name, repos: [], ...(storageDir === undefined ? {} : { storage_dir: storageDir }) });
  write(project);
  return project;
}

export function loadProject(root: string): Project {
  const file = configFile(root);
  if (!existsSync(file)) throw new ConfigError(`no Flows project in ${root} (missing .flows/config.json); run "flows init" first`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON`, { cause: error });
  }
  return validate(root, raw);
}

// Stored relative to the project root so the config still works if the folder moves.
const repoPath = (project: Project, path: string): string => relative(project.root, resolve(project.root, path)) || '.';

export function addRepo(project: Project, path: string, role: string): Project {
  const absolute = resolve(project.root, path);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) throw new ConfigError(`${path} is not a directory`);
  if (!RoleSchema.safeParse(role).success) throw new ConfigError(`the role must be web or api, not "${role}"`);
  if (project.config.repos.some((repo) => repo.path === repoPath(project, path) && repo.role === role)) throw new ConfigError(`${path} is already registered as ${role}`);
  const updated = validate(project.root, { ...project.raw, repos: [...project.config.repos, { path: repoPath(project, path), role }] });
  write(updated);
  return updated;
}

// The registered repo at `path`; the role is needed only when the folder is registered under both roles.
export function findRepo(project: Project, path: string, role?: string): Repo {
  const target = repoPath(project, path);
  const found = project.config.repos.filter((repo) => repo.path === target && (role === undefined || repo.role === role));
  if (found.length === 1) return found[0];
  throw new ConfigError(found.length === 0 ? `${path} is not registered${role === undefined ? '' : ` as ${role}`}` : `${path} is registered as both web and api; give the role`);
}

// Pins a repo's framework (the caller checks the name against the adapters), or clears the pin with undefined.
export function setFramework(project: Project, target: Repo, framework: string | undefined): Project {
  const repos = project.config.repos.map(({ framework: current, ...repo }) => {
    const pinned = repo.path === target.path && repo.role === target.role ? framework : current;
    return pinned === undefined ? repo : { ...repo, framework: pinned };
  });
  const updated = validate(project.root, { ...project.raw, repos });
  write(updated);
  return updated;
}

// The project's categories, as edited on the review page. The fallback category must stay, as it was: flows go
// there when nothing decides.
export function setCategories(project: Project, list: readonly Category[]): Project {
  const fallback = DEFAULT_CATEGORIES.find((category) => category.id === FALLBACK_CATEGORY_ID);
  const kept = list.find((category) => category.id === FALLBACK_CATEGORY_ID);
  if (kept === undefined || kept.name !== fallback?.name || kept.color !== fallback.color || kept.editable) throw new ConfigError(`the "${FALLBACK_CATEGORY_ID}" category can't be removed or edited`);
  if (new Set(list.map((category) => category.id)).size !== list.length) throw new ConfigError('category ids must be unique');
  const updated = validate(project.root, { ...project.raw, categories: list });
  write(updated);
  return updated;
}

// The project's LLM, as chosen on the review page.
// Where Flows keeps its cache when no project says otherwise: FLOWS_HOME, then the per-user cache folder.
export const defaultStorageDir = (): string => process.env.FLOWS_HOME ?? join(homedir(), '.cache', 'flows');

// The project's own config wins, then the default.
export function storageDir(project: Project): string {
  if (project.config.storage_dir !== undefined) return resolve(project.root, project.config.storage_dir);
  return defaultStorageDir();
}

// By the folder as well as the id: a copied project (or a second clone) keeps the id in .flows/config.json, and must not
// see the original's flows, runs or saved logins. Moving the folder starts a fresh cache.
export const projectDataDir = (project: Project): string =>
  join(storageDir(project), 'projects', `${project.config.id}-${sha256(realpathSync.native(project.root)).slice(0, 12)}`);

export const categories = (config: ProjectConfig): readonly Category[] => config.categories ?? DEFAULT_CATEGORIES;

