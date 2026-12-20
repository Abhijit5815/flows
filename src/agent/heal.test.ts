import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { startDemo } from '../../poc/demo-app.ts';
import { loadProject } from '../config/project.ts';
import { browserSkip } from '../shared/testing/browser.ts';
import { tempProject } from '../shared/testing/project.ts';
import { healFlows } from './heal.ts';
import { loadSite } from './knowledge.ts';
import { runAgent } from './session.ts';
import { loadRecorded } from './suite.ts';

const skip = browserSkip !== false && browserSkip;

test('a saved flow whose button was renamed is healed, its test rewritten; one that lost its page is reported', { skip, timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-heal-'));
  const demo = await startDemo(4191);
  try {
    const project = tempProject(root);
    await runAgent(project, `${demo.url}/products`, { input: Readable.from(['click Add to cart within Desk lamp\n', 'make sure I see Added\n', 'save add lamp\n']), log: () => undefined });
    assert.equal(loadRecorded(project).length, 1);

    assert.deepEqual((await healFlows(project, { run: async () => ({ status: 0, output: '' }) })).map((each) => each.status), ['fine']);

    demo.setAddLabel('Add to basket'); // a release renames the button
    const [healed] = await healFlows(loadProject(root), { run: async () => ({ status: 0, output: '' }) });
    assert.equal(healed?.status, 'healed');
    assert.equal(healed?.changes[0], 'click "Add to cart" is now "Add to basket"');
    assert.match(healed?.changes[1] ?? '', /^test rewritten/);
    assert.match(readFileSync(join(root, 'flows-regression', 'add-lamp.spec.ts'), 'utf8'), /Add to basket/);
    assert.equal(loadSite(project, demo.url).healed, 1);

    demo.setAddLabel('Purchase'); // nothing like the old name: a person has to look
    const [broken] = await healFlows(loadProject(root), { run: async () => ({ status: 0, output: '' }) });
    assert.equal(broken?.status, 'broken');
    assert.match(broken?.why ?? '', /Add to basket|no single element/);
  } finally {
    demo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a click that moves the page is remembered, so a later session can go there from anywhere', { skip, timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-site-'));
  const demo = await startDemo(4192);
  try {
    const project = tempProject(root);
    await runAgent(project, `${demo.url}/products`, { input: Readable.from(['click Cart\n']), log: () => undefined });
    assert.equal(loadSite(project, demo.url).pages.cart, '/cart');
    assert.equal(loadSite(project, demo.url).sessions, 1);
    // From a page with no Cart link at all, "go to the cart" still knows where it is.
    const lines: string[] = [];
    await runAgent(project, `${demo.url}/bare`, { input: Readable.from(['go to the cart\n']), log: (line) => lines.push(line) });
    assert.ok(lines.some((line) => line.includes('Opened /cart')), lines.join('\n'));
  } finally {
    demo.close();
    rmSync(root, { recursive: true, force: true });
  }
});
