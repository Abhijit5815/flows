import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { launchBrowser } from '../live/browser.ts';
import { browserSkip } from '../shared/testing/browser.ts';
import { perform } from './agent.ts';
import { CURSOR, PILL } from './pill.ts';

test('the pill can be dragged, stays inside the window, and keeps its place when the page changes', { skip: browserSkip !== false && browserSkip, timeout: 60_000 }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<p>hi</p>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 600 } });
    await context.addInitScript(PILL);
    const page = await context.newPage();
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    // The pill's shadow root is closed, so read where its host element sits.
    const where = () => page.evaluate(() => { const host = [...document.documentElement.children].find((e) => (e as HTMLElement).style.zIndex === '2147483647') as HTMLElement; return { x: host.offsetLeft, y: host.offsetTop }; });
    await page.goto(url);
    await page.waitForFunction(() => [...document.documentElement.children].some((e) => (e as HTMLElement).style.zIndex === '2147483647'));
    const start = await where();
    const grab = { x: start.x + 60, y: start.y + 10 }; // the bar is the top strip of the panel
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x - 300, grab.y - 200, { steps: 5 });
    await page.mouse.up();
    const moved = await where();
    assert.ok(moved.x < start.x - 250 && moved.y < start.y - 150, `moved from ${start.x},${start.y} to ${moved.x},${moved.y}`);
    await page.mouse.move(moved.x + 60, moved.y + 10);
    await page.mouse.down();
    await page.mouse.move(-500, -500, { steps: 3 });
    await page.mouse.up();
    assert.deepEqual(await where(), { x: 0, y: 0 });
    await page.goto(url);
    await page.waitForFunction(() => [...document.documentElement.children].some((e) => (e as HTMLElement).style.zIndex === '2147483647'));
    assert.deepEqual(await where(), { x: 0, y: 0 });
  } finally {
    await browser.close();
    server.close();
    server.closeAllConnections();
  }
});

test('the pill asks for a value in a masked box and hands it only to the caller', { skip: browserSkip !== false && browserSkip, timeout: 60_000 }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<p>hi</p>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const context = await browser.newContext();
    await context.addInitScript(PILL);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    await page.waitForFunction(() => typeof (window as unknown as { __flowsAsk?: unknown }).__flowsAsk === 'function');
    const asked = page.evaluate(() => (window as unknown as { __flowsAsk: (label: string) => Promise<string | null> }).__flowsAsk('Password'));
    await page.keyboard.type('s3cret');
    await page.keyboard.press('Enter');
    assert.equal(await asked, 's3cret');
    const cancelled = page.evaluate(() => (window as unknown as { __flowsAsk: (label: string) => Promise<string | null> }).__flowsAsk('Password'));
    await page.keyboard.press('Escape');
    assert.equal(await cancelled, null);
  } finally {
    await browser.close();
    server.close();
    server.closeAllConnections();
  }
});

test('the cursor glides to what Flows clicks, and the click still goes through it', { skip: browserSkip !== false && browserSkip, timeout: 60_000 }, async () => {
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<button style="margin:200px 300px" onclick="this.textContent=\'Done\'">Go on</button>'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { browser } = await launchBrowser(undefined, true);
  try {
    const context = await browser.newContext();
    await context.addInitScript(CURSOR);
    const page = await context.newPage();
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin + '/');
    const box = await page.locator('button').boundingBox();
    await perform(page, { do: 'click', how: 'button', text: 'Go on' }, origin);
    assert.equal(await page.locator('button').textContent(), 'Done');
    const at = await page.evaluate(() => JSON.parse(sessionStorage.getItem('flowsCursor') ?? 'null') as { x: number; y: number });
    assert.ok(box !== null && Math.abs(at.x - (box.x + box.width / 2)) < 1 && Math.abs(at.y - (box.y + box.height / 2)) < 1, JSON.stringify({ at, box }));
  } finally {
    await browser.close();
    server.close();
    server.closeAllConnections();
  }
});
