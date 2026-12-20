import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionFile } from '../live/login.ts';
import { tempProject } from '../shared/testing/project.ts';
import { corrected, loadLessons } from './learning.ts';
import { loadSite, saveSite, learnPage } from './knowledge.ts';
import { saveFlow } from './suite.ts';

const project = () => tempProject(mkdtempSync(join(tmpdir(), 'flows-safe-')));

test('saving never replaces (or deletes) a test the person wrote, but does rewrite its own', async () => {
  const p = project();
  mkdirSync(join(p.root, 'e2e'));
  writeFileSync(join(p.root, 'playwright.config.ts'), "export default { testDir: './e2e' };\n");
  writeFileSync(join(p.root, 'e2e', 'smoke.spec.ts'), '// MINE\n');
  const steps = [{ do: 'open', path: '/' }, { do: 'expectText', text: 'x' }] as const;
  await assert.rejects(saveFlow(p, 'smoke', steps, 'http://127.0.0.1:1'), /not made by Flows/);
  assert.equal(readFileSync(join(p.root, 'e2e', 'smoke.spec.ts'), 'utf8'), '// MINE\n');
  await saveFlow(p, 'mine', steps, 'http://127.0.0.1:1');
  await saveFlow(p, 'mine', steps, 'http://127.0.0.1:1'); // its own file: saved again without complaint
  assert.ok(existsSync(join(p.root, 'e2e', 'mine.spec.ts')));
  rmSync(p.root, { recursive: true, force: true });
});

test('a correction is learned only when it worked', () => {
  const p = project();
  assert.equal(corrected(p, 'hit the big button', ['click big'], ['click Go'], 'failed'), false);
  assert.equal(loadLessons(p).length, 0);
  assert.equal(corrected(p, 'hit the big button', ['click big'], ['click Go'], 'ok'), true);
  assert.deepEqual(loadLessons(p).map((lesson) => lesson.commands), [['click Go']]);
  assert.equal(corrected(p, 'same', ['click a'], ['click a'], 'ok'), false); // not a correction
  rmSync(p.root, { recursive: true, force: true });
});

test('what is learned about one address is kept when you work on another', () => {
  const p = project();
  const a = loadSite(p, 'http://localhost:3000');
  learnPage(a, 'Explore Ideas', '/ideas');
  saveSite(p, a);
  saveSite(p, loadSite(p, 'http://localhost:3001'));
  assert.deepEqual(loadSite(p, 'http://localhost:3000').pages, { 'explore ideas': '/ideas' });
  rmSync(p.root, { recursive: true, force: true });
});

test('a login name cannot point outside the sessions folder', () => {
  const p = project();
  assert.throws(() => sessionFile(p, '../../etc/x'), /letters, digits/);
  assert.match(sessionFile(p, 'ananya_1'), /sessions/);
  rmSync(p.root, { recursive: true, force: true });
});
