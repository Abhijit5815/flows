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

test('made-up data fits the field, is fresh in the test, and one kind is one value within a flow', async () => {
  const { genCode, genConst, genValue, spokenGen } = await import('./testdata.ts');
  assert.match(genValue({ kind: 'email' }), /^flows-[a-z0-9]+@example\.test$/);
  assert.match(genValue({ kind: 'phone' }), /^9\d{9}$/);
  assert.ok(genValue({ kind: 'text', limit: 8 }).length <= 8);
  const n = Number(genValue({ kind: 'number', min: 5, max: 7 }));
  assert.ok(n >= 5 && n <= 7);
  assert.match(genValue({ kind: 'date' }), /^\d{4}-\d\d-\d\d$/);
  assert.notEqual(genValue({ kind: 'name' }), genValue({ kind: 'name' }));
  assert.equal(genConst([{ kind: 'email' }, { kind: 'email' }, { kind: 'name' }])?.match(/email:/g)?.length, 1);
  assert.match(genCode({ kind: 'email' }), /example\.test/);
  assert.equal(spokenGen('a random email address'), 'email');
  assert.equal(spokenGen('some dummy name'), 'name');
  assert.equal(spokenGen('hunter2'), undefined);
  process.env.FLOWS_MARKER = 'off'; // the switch: unique, but without the word that makes them findable
  try {
    assert.doesNotMatch(genValue({ kind: 'email' }), /flows/);
    assert.doesNotMatch(genValue({ kind: 'name' }), /Flows/);
  } finally {
    delete process.env.FLOWS_MARKER;
  }
});

test('flows.env keeps a value once, never from the environment, and a quote it cannot store is refused', async () => {
  const { keep, loadEnv } = await import('./testdata.ts');
  const p = project();
  delete process.env.FLOWS_T_ONE;
  assert.match(keep(p.root, 'FLOWS_T_ONE', 'a b') ?? '', /Saved FLOWS_T_ONE in flows\.env/);
  assert.match(readFileSync(join(p.root, 'flows.env'), 'utf8'), /FLOWS_T_ONE="a b"/);
  assert.equal(keep(p.root, 'FLOWS_T_ONE', 'other'), undefined); // already known
  delete process.env.FLOWS_T_ONE;
  loadEnv(p.root);
  assert.equal(process.env.FLOWS_T_ONE, 'a b');
  process.env.FLOWS_T_TWO = 'from the shell';
  assert.equal(keep(p.root, 'FLOWS_T_TWO', 'from the shell'), undefined);
  assert.ok(!readFileSync(join(p.root, 'flows.env'), 'utf8').includes('FLOWS_T_TWO'));
  assert.match(keep(p.root, 'FLOWS_T_THREE', 'has "quote"') ?? '', /cannot store safely/);
  delete process.env.FLOWS_T_ONE; delete process.env.FLOWS_T_TWO; delete process.env.FLOWS_T_THREE;
  rmSync(p.root, { recursive: true, force: true });
});

test('test logins come from seed and e2e files, not from a unit test or a real address', async () => {
  const { knownLogins } = await import('./logins.ts');
  const p = project();
  mkdirSync(join(p.root, 'scripts'));
  mkdirSync(join(p.root, 'src'));
  writeFileSync(join(p.root, 'scripts', 'seed-personas.ts'), "const a = 'ann@shop.test'; const b = 'bob@shop.test'; const real = 'person@gmail.com';\n");
  writeFileSync(join(p.root, 'src', 'form.test.ts'), "render('asha@example.test'); render('asha@example.test');\n");
  assert.deepEqual(knownLogins(p), ['ann@shop.test', 'bob@shop.test']);
  rmSync(p.root, { recursive: true, force: true });
});
