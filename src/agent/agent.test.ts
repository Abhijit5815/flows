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
  for (const key of ['FLOWS_EMAIL', 'FLOWS_PASSWORD']) delete process.env[key]; // one test's typed values are not the next one's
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
  for (const key of ['FLOWS_EMAIL', 'FLOWS_PASSWORD']) delete process.env[key]; // one test's typed values are not the next one's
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
    assert.ok(!spec.includes('hunter2') && !spec.includes('me@x.test'), out.join('\n'));
    // What was typed lives in flows.env (kept out of git), and the test reads it by key.
    const env = readFileSync(`${project.root}/flows.env`, 'utf8');
    assert.match(env, /FLOWS_EMAIL=me@x\.test/);
    assert.match(env, /FLOWS_PASSWORD=hunter2/);
    assert.match(readFileSync(`${project.root}/.gitignore`, 'utf8'), /^flows\.env$/m);
    assert.equal(readFileSync(`${project.root}/flows.env.example`, 'utf8'), 'FLOWS_EMAIL=\nFLOWS_PASSWORD=\n');
    for (const line of ['getByLabel("Email", { exact: true }).fill(process.env.FLOWS_EMAIL ?? \'\')', 'name: "Sign in"', 'waitForTimeout(2000)', 'toHaveURL', 'elcome back']) assert.ok(spec.includes(line), `${line}\n${out.join('\n')}\n${spec}`);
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
    await assert.rejects(perform(page, { do: 'fill', how: 'label', text: 'Password', value: '$FLOWS_NOT_SET', secret: false }, origin), /FLOWS_NOT_SET is not known/);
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

test('{email} fills a made-up value within the field limits, "?" asks, and the saved test makes fresh data', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<label>Email <input type="email"></label><label>Title <input maxlength="10"></label><label>Password <input type="password"></label>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const [email] = await perform(page, parseCommand('fill Email with {email}')?.kind === 'step' ? (parseCommand('fill Email with {email}') as { step: Step }).step : (undefined as never), origin);
    assert.match(email?.do === 'fill' ? email.value : '', /^flows-.+@example\.test$/);
    assert.equal(lineOf(email as Step), 'await page.getByLabel("Email", { exact: true }).fill(generated.email);');
    const [title] = await perform(page, { do: 'fill', how: 'label', text: 'Title', value: '', secret: false, gen: { kind: 'text' } }, origin);
    assert.equal((await page.getByLabel('Title').inputValue()).length <= 10, true);
    assert.equal(title?.do === 'fill' && title.gen?.limit, 10);
    assert.equal(parseCommand('fill Email with {bogus}'), undefined);
    // "?" with nothing known asks, and the answer is used.
    delete process.env.FLOWS_PASSWORD;
    const [pw] = await perform(page, { do: 'fill', how: 'label', text: 'Password', value: '?', secret: false }, origin, async (key, label) => (key === 'FLOWS_PASSWORD' && label === 'Password' ? 's3cret' : undefined));
    assert.equal(await page.getByLabel('Password').inputValue(), 's3cret');
    assert.equal(pw?.do === 'fill' && pw.secret, true);
    await assert.rejects(perform(page, { do: 'fill', how: 'label', text: 'Password', value: '?', secret: false }, origin), /not known/);
  } finally {
    await browser.close();
    server.close();
  }
});

test('two different values for one field name get their own keys, and the saved test loads flows.env itself', { skip: browserSkip !== false && browserSkip }, async () => {
  for (const key of ['FLOWS_EMAIL', 'FLOWS_EMAIL_2', 'FLOWS_PASSWORD']) delete process.env[key];
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(page('<label>Email <input name="email"></label><label>Password <input type="password"></label><button>Go</button>')));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const project = tempProject(mkdtempSync(join(tmpdir(), 'flows-agent-')));
  const input = new PassThrough();
  const out: string[] = [];
  try {
    const run = runAgent(project, `http://127.0.0.1:${(server.address() as { port: number }).port}/`, { input, log: (line) => out.push(line) });
    input.end(['fill Email with first@x.test', 'fill Email with second@x.test', 'fill Password with hunter2', 'click Go', 'save two emails', 'quit'].join('\n'));
    await run;
    assert.match(readFileSync(`${project.root}/flows.env`, 'utf8'), /FLOWS_EMAIL=first@x\.test\nFLOWS_EMAIL_2=second@x\.test\n/);
    const spec = readFileSync(`${regressionDir(project)}/two-emails.spec.ts`, 'utf8');
    assert.ok(spec.includes('process.env.FLOWS_EMAIL ??') && spec.includes('process.env.FLOWS_EMAIL_2 ??'), spec);
    assert.ok(!spec.includes('first@x.test') && !spec.includes('second@x.test') && !spec.includes('hunter2'));
    assert.match(spec, /process\.loadEnvFile\("\.\.\/flows\.env"\)|process\.loadEnvFile\("flows\.env"\)/); // Playwright does not read it by itself
  } finally {
    for (const key of ['FLOWS_EMAIL', 'FLOWS_EMAIL_2', 'FLOWS_PASSWORD']) delete process.env[key];
    server.close();
    rmSync(project.root, { recursive: true, force: true });
  }
});

test('what Flows does for Claude shows up live in the pill, not only what is typed there', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(page('<button>Go</button>')));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const project = tempProject(mkdtempSync(join(tmpdir(), 'flows-agent-')));
  const { openSession } = await import('./session.ts');
  const session = await openSession(project, `http://127.0.0.1:${(server.address() as { port: number }).port}/`, { headless: true, log: () => undefined });
  try {
    await session.execute(['click Go']);
    const shown = (await session.page.evaluate(() => (window as unknown as { flowsLog: () => Promise<[string, boolean][]> }).flowsLog())).map(([text]) => text);
    assert.ok(shown.includes('Clicked Go.'), shown.join(' | '));
  } finally {
    await session.end();
    server.close();
    rmSync(project.root, { recursive: true, force: true });
  }
});

test('a person moves around a page: scroll, hover, press, select, tick, and checks that something is gone', { skip: browserSkip !== false && browserSkip }, async () => {
  const html = `<style>body{margin:0}.tall{height:3000px}</style><h1>Shop</h1><button onmouseover="document.title='hovered'">Menu</button>
    <label for="size">Size</label><select id="size"><option>Small</option><option>Large</option></select><label><input type="checkbox"> Remember me</label>
    <input aria-label="Search" onkeydown="if(event.key==='Enter')document.title='entered'"><p id="gone">Loading…</p><div class="tall">tall</div><p id="end">The end</p>
    <script>setTimeout(()=>document.getElementById('gone').remove(),300)</script>`;
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext({ viewport: { width: 800, height: 500 } })).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const run = async (line: string) => {
      const command = parseCommand(line, origin);
      assert.equal(command?.kind, 'step', line);
      return perform(page, (command as { step: Step }).step, origin);
    };
    await run('scroll down');
    assert.ok((await page.evaluate(() => window.scrollY)) > 300);
    await run('scroll to the top');
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    await run('scroll to The end');
    assert.ok((await page.evaluate(() => window.scrollY)) > 300);
    await run('scroll up');
    await run('hover Menu');
    assert.equal(await page.title(), 'hovered');
    await run('select Large in Size');
    assert.equal(await page.getByLabel('Size').inputValue(), 'Large');
    await run('check Remember me');
    assert.equal(await page.getByLabel('Remember me').isChecked(), true);
    await run('uncheck Remember me');
    assert.equal(await page.getByLabel('Remember me').isChecked(), false);
    await page.getByLabel('Search').focus();
    await run('press Enter');
    assert.equal(await page.title(), 'entered');
    await run('expect no Loading…');
    assert.match(lineOf((await run('scroll down'))[0] as Step), /mouse\.wheel\(0, 700\)/);
    assert.equal(lineOf({ do: 'select', how: 'label', text: 'Size', value: 'Large' }), 'await page.getByLabel("Size", { exact: true }).selectOption({ label: "Large" });');
    assert.equal(lineOf({ do: 'expectGone', text: 'x' }), 'await expect(page.getByText("x").first()).toBeHidden();');
    assert.equal((parseCommand('press Sign in') as { step: Step }).step.do, 'click'); // a button, not a key
  } finally {
    await browser.close();
    server.close();
  }
});

test('landing on a page by a click checks its address and its main heading without being asked', { skip: browserSkip !== false && browserSkip }, async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(req.url === '/next' ? '<h1>Next page</h1>' : '<a href="/next">Go on</a>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const steps = await perform(page, { do: 'click', how: 'button', text: 'Go on' }, origin);
    assert.deepEqual(steps.map((step) => step.do), ['click', 'expectUrl', 'expectText']);
    assert.deepEqual(steps[2], { do: 'expectText', text: 'Next page', auto: true });
  } finally {
    await browser.close();
    server.close();
  }
});

test('choosing is a checkpoint: select, tick and radio each add a check of the state they left', { skip: browserSkip !== false && browserSkip }, async () => {
  const html = `<label for="size">Size</label><select id="size"><option>Small</option><option>Large</option></select>
    <label><input type="checkbox"> Remember me</label><div role="radio" aria-checked="false" tabindex="0" onclick="this.setAttribute('aria-checked','true')">Express</div>
    <div role="tab" aria-selected="false" tabindex="0" onclick="this.setAttribute('aria-selected','true')">Details</div>`;
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const page = await (await browser.newContext()).newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const lines = async (step: Step) => (await perform(page, step, origin)).map((each) => lineOf(each));
    assert.deepEqual((await lines({ do: 'select', how: 'label', text: 'Size', value: 'Large' })).slice(1), ['await expect(page.getByLabel("Size", { exact: true })).toHaveValue("Large");']);
    assert.deepEqual((await lines({ do: 'check', how: 'label', text: 'Remember me', on: true })).slice(1), ['await expect(page.getByLabel("Remember me", { exact: true })).toBeChecked();']);
    assert.deepEqual((await lines({ do: 'check', how: 'label', text: 'Remember me', on: false })).slice(1), ['await expect(page.getByLabel("Remember me", { exact: true })).not.toBeChecked();']);
    assert.deepEqual((await lines({ do: 'click', how: 'button', text: 'Express' })).slice(1), ['await expect(page.getByRole(\'radio\', { name: "Express", exact: true })).toBeChecked();']);
    assert.deepEqual((await lines({ do: 'click', how: 'button', text: 'Details' })).slice(1), ['await expect(page.getByRole(\'tab\', { name: "Details", exact: true })).toHaveAttribute(\'aria-selected\', \'true\');']);
    // The checkpoint is enforced when replayed: a state that is not there fails.
    await assert.rejects(perform(page, { do: 'expectField', how: 'label', text: 'Size', value: 'Small' }, origin), /holds "Large", not "Small"/);
  } finally {
    await browser.close();
    server.close();
  }
});

test('people ask for controls in their own words and Flows works out which control and how', async () => {
  const { interpret } = await import('./understand.ts');
  const page = { fields: ['Size', 'Remember me', 'Country'], clickables: ['Express', 'Standard', 'Add to cart'] };
  const said = (text: string) => interpret(text, page, []).commands;
  assert.deepEqual(said('click the radio button for express'), ['click Express']);
  assert.deepEqual(said('select the standard option'), ['click Standard']);
  assert.deepEqual(said('tick the remember me box'), ['check Remember me']);
  assert.deepEqual(said('untick remember me'), ['uncheck Remember me']);
  assert.deepEqual(said('change size to large'), ['select large in Size']);
  assert.deepEqual(said('pick india from the country dropdown'), ['select india in Country']);
});
