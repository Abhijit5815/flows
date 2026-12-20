import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addRepo, categories } from '../config/project.ts';
import { scanRepo } from '../ingest/pipeline.ts';
import { tempProject } from '../shared/testing/project.ts';
import { refreshFlows } from './engine.ts';

const tmp = mkdtempSync(join(tmpdir(), 'flows-gone-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('a flow the last scan had and this one does not is listed, never dropped silently', async () => {
  const fixture = join(tmp, 'next-basic');
  cpSync(fileURLToPath(new URL('../../fixtures/apps/next-basic/', import.meta.url)), fixture, { recursive: true });
  const project = addRepo(tempProject(join(tmp, 'project')), fixture, 'web');
  const repo = project.config.repos[0];
  const deps = { categories: categories(project.config), config: project.config.engine };
  const scan = async () => {
    const { graph } = await scanRepo(project, repo);
    assert.ok(graph);
    return refreshFlows(project, repo, graph, deps);
  };
  const first = await scan();
  const click = first.flows.find((flow) => flow.name === 'User can add to cart');
  assert.ok(click);
  assert.equal((await scan()).gone.length, 0, 'nothing changed, nothing is gone');
  rmSync(join(fixture, 'components', 'AddToCartButton.tsx'));
  assert.deepEqual((await scan()).gone.map((flow) => [flow.name, flow.reason]), [[click.name, 'gone from the code']]);
});
