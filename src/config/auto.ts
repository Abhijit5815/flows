import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { detect } from '../ingest/detect.ts';
import { addRepo, configFile, initProject, loadProject, type Project } from './project.ts';

const SKIP = /^(node_modules|dist|build|out|coverage|vendor|\..*)$/;

// Folders with a package.json: the root, and one or two levels down (apps/web, packages/api, web, server).
function packages(root: string, depth = 2): string[] {
  const here = existsSync(join(root, 'package.json')) ? [root] : [];
  if (depth === 0) return here;
  const children = readdirSync(root).filter((name) => !SKIP.test(name) && statSync(join(root, name)).isDirectory());
  return [...here, ...children.flatMap((name) => packages(join(root, name), depth - 1))];
}

// The project in `root`. With none yet, makes one and registers every folder whose dependencies a supported framework
// matches, as web or api, so `flows scan` works in a fresh repo with no setup. The folders it registered are `added`.
export function openProject(root: string): { project: Project; added: string[] } {
  if (existsSync(configFile(root))) return { project: loadProject(root), added: [] };
  let project = initProject(root, basename(root));
  const added: string[] = [];
  for (const dir of packages(root)) {
    for (const { adapter } of detect(dir).matches) {
      const path = relative(root, dir) || '.';
      project = addRepo(project, path, adapter.role);
      added.push(`${adapter.role}  ${path}`);
    }
  }
  return { project, added };
}
