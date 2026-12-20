import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { tempProject } from '../shared/testing/project.ts';
import { browserSkip } from '../shared/testing/browser.ts';
import { lineOf, parseCommand, perform, type Step } from './agent.ts';
import { launchBrowser } from '../live/browser.ts';
import { runAgent } from './session.ts';
import { emit, regressionDir } from './suite.ts';
import { STANDARD } from './dialect.ts';

test('lines become commands', () => {
  assert.deepEqual(parseCommand('open /login', 'http://x.test')?.kind, 'step');
  assert.deepEqual(parseCommand('wait 2'), { kind: 'step', step: { do: 'wait', ms: 2000 } });
  assert.deepEqual(parseCommand('wait 500ms'), { kind: 'step', step: { do: 'wait', ms: 500 } });
  assert.deepEqual(parseCommand('wait for Welcome back'), { kind: 'step', step: { do: 'waitText', text: 'Welcome back' } });
  assert.deepEqual(parseCommand('fill "Email" with a@b.c'), { kind: 'step', step: { do: 'fill', how: 'label', text: 'Email', value: 'a@b.c', secret: false } });
  assert.deepEqual(parseCommand('click Sign in'), { kind: 'step', step: { do: 'click', how: 'button', text: 'Sign in' } });
  assert.deepEqual(parseCommand('save my flow'), { kind: 'save', arg: 'my flow' });
  assert.equal(parseCommand('dance'), undefined);
});

test('a password never reaches the test file', () => {
  const spec = emit('login', [{ do: 'open', path: '/' }, { do: 'fill', how: 'label', text: 'Password', value: 'hunter2', secret: true }], 'http://x.test', STANDARD, '/p/login.spec.ts').code;
  assert.ok(!spec.includes('hunter2'));
  assert.match(spec, /process\.env\.FLOWS_PASSWORD/);
});

const page = (body: string) => `<!doctype html><title>t</title>${body}`;
test('a session drives a real page and saves what worked as a test', { skip: browserSkip }, async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url?.startsWith('/home') ? page('<h1>Welcome back</h1>') : page('<form action="/home"><label>Email <input name="email"></label><label>Password <input type="password" name="pw"></label><button>Sign in</button></form>'));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const project = tempProject(mkdtempSync(join(tmpdir(), 'flows-agent-')));
  const input = new PassThrough();
  const out: string[] = [];
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const run = runAgent(project, `${url}/login`, { input, log: (line) => out.push(line) });
    input.end(['fill Email with me@x.test', 'fill Password with hunter2', 'click Nope', 'click Sign in', 'wait 0.1', 'expect Welcome back', 'save login flow', 'quit'].join('\n'));
    await run;
    assert.ok(out.some((line) => line.includes("did not record it")), out.join("\n"));
    const spec = readFileSync(`${regressionDir(project)}/login-flow.spec.ts`, 'utf8');
    assert.ok(!spec.includes('hunter2') && !spec.includes('Nope'));
    for (const line of ['getByLabel("Email", { exact: true })', 'name: "Sign in", exact: true', 'waitForTimeout(100)', 'toHaveURL', 'Welcome back']) assert.ok(spec.includes(line), `${line}\n${spec}`);
  } finally {
    server.close();
    rmSync(project.root, { recursive: true, force: true });
  }
});

test('a session understands a person talking, and saves the same test', { skip: browserSkip }, async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url?.startsWith('/home') ? page('<h1>Welcome back</h1>') : page('<form action="/home"><label>Email <input name="email"></label><label>Password <input type="password" name="pw"></label><button>Sign in</button></form>'));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const project = tempProject(mkdtempSync(join(tmpdir(), 'flows-agent-')));
  const input = new PassThrough();
  const out: string[] = [];
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const run = runAgent(project, `${url}/`, { input, log: (line) => out.push(line) });
    input.end(
      [
        'okay so go to slash login please',
        'um type me at x dot test in the email box, and put hunter2 into the password field',
        'then hit the sine in button and wait a couple of seconds',
        'make sure I see welcome back',
        'that looks like a reusable flow, save it as spoken login',
        'quit',
      ].join('\n'),
    );
    await run;
    const spec = readFileSync(`${regressionDir(project)}/spoken-login.spec.ts`, 'utf8');
    assert.ok(!spec.includes('hunter2'), out.join('\n'));
    for (const line of ['getByLabel("Email", { exact: true }).fill("me@x.test")', 'name: "Sign in"', 'waitForTimeout(2000)', 'toHaveURL', 'elcome back']) assert.ok(spec.includes(line), `${line}\n${out.join('\n')}\n${spec}`);
  } finally {
    server.close();
    rmSync(project.root, { recursive: true, force: true });
  }
});

test('a value written as $FLOWS_NAME is read from the environment and never kept as text', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<label>Password <input type="password" name="p"></label>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    process.env.FLOWS_TEST_SECRET = 'hunter2';
    const [step] = await perform(page, { do: 'fill', how: 'label', text: 'Password', value: '$FLOWS_TEST_SECRET', secret: false }, origin);
    assert.equal(await page.getByLabel('Password').inputValue(), 'hunter2');
    assert.equal(step?.do === 'fill' && step.secret, true);
    await assert.rejects(perform(page, { do: 'fill', how: 'label', text: 'Password', value: '$FLOWS_NOT_SET', secret: false }, origin), /FLOWS_NOT_SET is not set/);
  } finally {
    delete process.env.FLOWS_TEST_SECRET;
    await browser.close();
    server.close();
  }
});

test('a custom radio, tab or menu item (a button with an ARIA role) can be clicked by its name', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<button type="button" role="radio" onclick="document.title=\'picked\'">Welcome it</button><button role="tab">Details</button>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const [step] = await perform(page, { do: 'click', how: 'button', text: 'Welcome it' }, origin);
    assert.equal(step?.do === 'click' && step.how, 'radio');
    assert.equal(await page.title(), 'picked');
    assert.match(lineOf(step as Step), /getByRole\('radio', \{ name: "Welcome it", exact: true \}\)\.click\(\)/);
    const [tab] = await perform(page, { do: 'click', how: 'button', text: 'Details' }, origin);
    assert.equal(tab?.do === 'click' && tab.how, 'tab');
  } finally {
    await browser.close();
    server.close();
  }
});

test('a control said loosely is found under its full name, and recorded under it', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<button aria-label="Account menu VC">VC</button>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const [click] = await perform(page, { do: 'click', how: 'button', text: 'Account menu' }, origin);
    assert.equal(click?.do === 'click' && click.text, 'Account menu VC');
  } finally {
    await browser.close();
    server.close();
  }
});

test('a secret goes only into a password field, and a loose name never clicks a button that changes data', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<label>Search <input name="q"></label><label>Password <input type="password"></label><button>Delete account</button><button>Account menu VC</button>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    process.env.FLOWS_TEST_SECRET = 'hunter2';
    await assert.rejects(perform(page, { do: 'fill', how: 'label', text: 'Search', value: '$FLOWS_TEST_SECRET', secret: false }, origin), /not a password field/);
    assert.equal(await page.getByLabel('Search').inputValue(), '');
    await perform(page, { do: 'fill', how: 'label', text: 'Password', value: '$FLOWS_TEST_SECRET', secret: false }, origin);
    await assert.rejects(perform(page, { do: 'click', how: 'button', text: 'Delete' }, origin), /changes data: say its full name/);
    await perform(page, { do: 'click', how: 'button', text: 'Account menu' }, origin); // a harmless loose name still works
  } finally {
    delete process.env.FLOWS_TEST_SECRET;
    await browser.close();
    server.close();
  }
});
