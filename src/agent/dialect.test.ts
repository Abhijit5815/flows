import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempProject } from '../shared/testing/project.ts';
import type { Step } from './agent.ts';
import { profileOf, STANDARD } from './dialect.ts';
import { emit, loadRecorded, saveFlow, verify } from './suite.ts';

// A project that already has a Playwright suite: its own `test`, a page object, and a helper.
function suite(): string {
  const root = mkdtempSync(join(tmpdir(), 'flows-dialect-'));
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('playwright.config.ts', "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './e2e', use: { baseURL: 'http://localhost:3000' } });\n");
  write('e2e/fixtures.ts', "import { test as base, expect } from '@playwright/test';\nexport const test = base;\nexport { expect };\n");
  write('e2e/pages/login.page.ts', `import type { Page } from '@playwright/test';
export class LoginPage {
  readonly email;
  constructor(private readonly page: Page) { this.email = page.getByLabel('Email'); }
  async login(email: string, password: string) {
    await this.email.fill(email);
    await this.page.getByLabel('Password').fill(password);
    await this.page.getByRole('button', { name: 'Sign in' }).click();
  }
}
`);
  write('e2e/helpers.ts', "import type { Page } from '@playwright/test';\nexport async function addToCart(page: Page) {\n  await page.getByRole('button', { name: 'Add to cart' }).click();\n}\n");
  write('e2e/home.test.ts', "import { test, expect } from './fixtures';\ntest.describe('home', () => {\n  test('shows', async ({ page }) => {\n    await page.goto('/');\n    await expect(page.getByText('Welcome')).toBeVisible();\n  });\n});\n");
  write('e2e/other.test.ts', "import { test, expect } from './fixtures';\ntest.describe('other', () => {\n  test('x', async ({ page }) => { await page.goto('/other'); });\n});\n");
  return root;
}

const steps: Step[] = [
  { do: 'open', path: '/login' },
  { do: 'fill', how: 'label', text: 'Email', value: 'me@x.test', secret: false },
  { do: 'fill', how: 'label', text: 'Password', value: 'hunter2', secret: true },
  { do: 'click', how: 'button', text: 'Sign in' },
  { do: 'expectUrl', path: '/home' },
  { do: 'click', how: 'button', text: 'Add to cart' },
];

test("the project's own way of writing tests is read from the project", () => {
  const root = suite();
  try {
    const dialect = profileOf(root);
    assert.equal(dialect.testDir, join(root, 'e2e'));
    assert.equal(dialect.extension, '.test.ts');
    assert.equal(dialect.module, join(root, 'e2e', 'fixtures'));
    assert.deepEqual(dialect.names.sort(), ['expect', 'test']);
    assert.equal(dialect.describe, true);
    assert.equal(dialect.relativeGoto, true);
    assert.equal(dialect.baseURL, 'http://localhost:3000');
    assert.deepEqual(dialect.units.map((unit) => `${unit.className ?? ''}.${unit.name}`).sort(), ['.addToCart', 'LoginPage.login']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a recorded flow reuses the page object and helper the project has, and joins its suite', async () => {
  const root = suite();
  try {
    const project = tempProject(root);
    const { spec, lines } = await saveFlow(project, 'buy a lamp', steps, 'http://localhost:3000');
    assert.equal(spec, join(root, 'e2e', 'buy-a-lamp.test.ts'));
    const code = readFileSync(spec as string, 'utf8');
    assert.match(code, /import \{ test, expect \} from '\.\/fixtures';/);
    assert.match(code, /import \{ LoginPage \} from '\.\/pages\/login\.page';/);
    assert.match(code, /import \{ addToCart \} from '\.\/helpers';/);
    assert.match(code, /test\.describe\('Recorded flows'/);
    assert.match(code, /const loginPage = new LoginPage\(page\);/);
    assert.match(code, /await page\.goto\("\/login"\);/);
    assert.match(code, /await loginPage\.login\("me@x\.test", process\.env\.FLOWS_PASSWORD \?\? ''\);/);
    assert.match(code, /await addToCart\(page\);/);
    assert.ok(!code.includes('hunter2') && !code.includes('const base'));
    assert.ok(lines.some((line) => line.includes('reused: LoginPage.login(), addToCart()')), lines.join('\n'));
    assert.equal(loadRecorded(project)[0]?.name, 'buy a lamp');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without a Playwright config the standard test is written, and nothing is reused', () => {
  const code = emit('x', steps, 'http://x.test', STANDARD, '/p/x.spec.ts').code;
  assert.match(code, /from '@playwright\/test'/);
  assert.match(code, /const base = process\.env\.FLOWS_BASE_URL \?\? "http:\/\/x\.test";/);
  assert.match(code, /getByLabel\("Email", \{ exact: true \}\)\.fill\("me@x\.test"\)/);
});

test('a new test is run once; one that fails is not kept, and one that cannot run says why', async () => {
  const root = suite();
  try {
    const project = tempProject(root);
    mkdirSync(join(root, 'node_modules', '@playwright', 'test'), { recursive: true });
    process.env.FLOWS_PASSWORD = 'x';
    const dialect = profileOf(root);
    assert.deepEqual(await verify(dialect, root, 'f', [], async () => ({ status: 0, output: 'ok' })), { ran: true, ok: true, output: 'ok' });
    const failed = await saveFlow(project, 'broken', steps, 'http://localhost:3000', async () => ({ status: 1, output: 'Error: no such element' }));
    assert.equal(failed.spec, undefined);
    assert.ok(!existsSync(join(root, 'e2e', 'broken.test.ts')), 'a failing test is not left in the suite');
    assert.ok(existsSync(join(root, 'flows-regression', 'broken.flow.json')), 'but what was recorded is');
    assert.ok(failed.lines.some((line) => line.includes('no such element')));
    assert.deepEqual(await verify(dialect, root, 'f', [], async () => ({ status: 1, output: "Error: browserType.launch: Executable doesn't exist at /x" })), { ran: false, why: "Playwright's browser is not installed here (run: npx playwright install)" });
    rmSync(join(root, 'node_modules'), { recursive: true });
    assert.deepEqual(await verify(dialect, root, 'f', [], async () => ({ status: 0, output: '' })), { ran: false, why: '@playwright/test is not installed here' });
    delete process.env.FLOWS_PASSWORD;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a Playwright config in a subfolder of a monorepo is found from the repo root', () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-mono-'));
  try {
    mkdirSync(join(root, 'apps', 'web', 'e2e'), { recursive: true });
    writeFileSync(join(root, 'apps', 'web', 'playwright.config.ts'), "export default { testDir: './e2e' };\n");
    writeFileSync(join(root, 'apps', 'web', 'e2e', 'a.spec.ts'), "import { test } from '@playwright/test';\ntest('a', async ({ page }) => { await page.goto('/'); });\n");
    const dialect = profileOf(root);
    assert.equal(dialect.testDir, join(root, 'apps', 'web', 'e2e'));
    assert.equal(dialect.extension, '.spec.ts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a helper that opens the page, takes a module constant and a regex label, and calls another helper is still reused', () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-helper-'));
  try {
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'playwright.config.ts'), "export default { testDir: './e2e' };\n");
    writeFileSync(join(root, 'e2e', 'helpers.ts'), `import type { Page } from '@playwright/test';
const PASSWORD = 'Demo@2026';
export async function clearPrompt(page: Page) { await page.getByRole('button', { name: 'Dismiss' }).click(); }
export async function signInAs(page: Page, email: string) {
  await page.goto('/auth');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await clearPrompt(page);
}
`);
    writeFileSync(join(root, 'e2e', 'a.spec.ts'), "import { test } from '@playwright/test';\ntest('a', async ({ page }) => { await page.goto('/'); });\n");
    const dialect = profileOf(root);
    const mine: Step[] = [
      { do: 'open', path: '/auth' },
      { do: 'fill', how: 'label', text: 'Email', value: 'a@b.test', secret: false },
      { do: 'fill', how: 'label', text: 'Password', value: 'Demo@2026', secret: true },
      { do: 'click', how: 'button', text: 'Log in' },
    ];
    const { code, reused, secrets } = emit('sign in', mine, 'http://x.test', dialect, join(root, 'e2e', 'sign-in.spec.ts'));
    assert.match(code, /await signInAs\(page, "a@b\.test"\);/);
    assert.deepEqual(reused, ['signInAs() (it also calls clearPrompt)']);
    assert.deepEqual(secrets, [], 'the helper has the password, so the test needs no environment variable');
    // A different password is not what the helper types, so it is not reused.
    const other = emit('sign in', mine.map((step) => (step.do === 'fill' && step.secret ? { ...step, value: 'other' } : step)), 'http://x.test', dialect, join(root, 'e2e', 'sign-in.spec.ts'));
    assert.ok(!other.code.includes('signInAs'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
