import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openProject } from './auto.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../../fixtures/apps/${name}/`, import.meta.url));

test('in a folder with no project, one is made and every supported app in it is registered', () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-auto-'));
  try {
    mkdirSync(join(root, 'apps'));
    cpSync(fixture('next-basic'), join(root, 'apps', 'web'), { recursive: true });
    cpSync(fixture('express-basic'), join(root, 'apps', 'api'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
    const { project, added } = openProject(root);
    assert.deepEqual(added.sort(), ['api  apps/api', 'api  apps/web', 'web  apps/web']);
    assert.equal(project.config.repos.length, 3);
    const again = openProject(root);
    assert.deepEqual(again.added, [], 'a second time it only opens what is there');
    assert.equal(again.project.config.id, project.config.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a folder with nothing supported gets a project with no repos, and creates nothing else', () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-auto-'));
  try {
    assert.deepEqual(openProject(root).added, []);
    assert.ok(existsSync(join(root, '.flows', 'config.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
