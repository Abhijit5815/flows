import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addRepo, categories } from '../config/project.ts';
import type { Graph } from '../graph/schema.ts';
import { scanRepo } from '../ingest/pipeline.ts';
import { tempProject } from '../shared/testing/project.ts';
import { buildFlows, type HumanInput } from './engine.ts';
import { FlowSetSchema } from './store.ts';

const fixtures = fileURLToPath(new URL('../../fixtures/apps/', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'flows-engine-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const project = tempProject(join(tmp, 'project'));
let graph: Graph | undefined;
async function nextBasic(): Promise<Graph> {
  if (graph === undefined) {
    graph = (await scanRepo(project, addRepo(project, join(fixtures, 'next-basic'), 'web').config.repos[0])).graph;
    assert.ok(graph);
  }
  return graph;
}

const none: HumanInput = { edits: { schema_version: 0, overrides: {}, added: [] } };


const deps = () => ({ categories: categories(project.config), config: project.config.engine });

test('flows are judged and sorted by plain rules, and destructive ones are held for review', async () => {
  const set = FlowSetSchema.parse(await buildFlows(await nextBasic(), none, deps()));
  const login = set.flows.find((flow) => flow.id === 'ui-082b51bb');
  assert.deepEqual([login?.name, login?.category], ['User can sign in', 'auth']);
  const products = set.flows.find((flow) => flow.id === 'ui-e45ebcf5');
  assert.equal(products?.name, 'User can view the products page');
  assert.equal(products?.category, 'browse');
  // Destructive flows are verified but held for review.
  const cancel = set.flows.find((flow) => flow.id === 'ui-2f589ec9');
  assert.deepEqual([cancel?.status, cancel?.destructive, cancel?.enabled], ['verified', 'yes', false]);
  assert.deepEqual([products?.status, products?.destructive, products?.enabled], ['verified', 'no', true]);
});

test('a folder registered as both web and api: a person-made UI flow stays on the web side only', async () => {
  const project = tempProject(join(tmp, 'both'));
  const api = (await scanRepo(project, addRepo(project, join(fixtures, 'express-basic'), 'api').config.repos[0])).graph;
  assert.ok(api);
  const web = await nextBasic();
  const own = { ...(await buildFlows(web, none, deps())).flows.find((flow) => flow.kind === 'ui')!, id: 'ui-person-made' };
  const shared: HumanInput = { edits: { schema_version: 0, overrides: {}, added: [own] } };
  const onWeb = await buildFlows(web, shared, deps());
  assert.ok(onWeb.flows.some((flow) => flow.id === 'ui-person-made'));
  const onApi = await buildFlows(api, shared, deps());
  assert.ok(!JSON.stringify(onApi).includes('ui-person-made'), 'not among the api flows, nor in their rejected list');
});
