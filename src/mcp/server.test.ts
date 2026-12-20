import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { startDemo } from '../../poc/demo-app.ts';
import { browserSkip } from '../shared/testing/browser.ts';
import { tempProject } from '../shared/testing/project.ts';
import { openSession } from '../agent/session.ts';
import { serve, serveHttp } from './server.ts';

// A client the way Claude is one: newline-delimited JSON-RPC over the server's pipes.
function client() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = new Map<number, (message: any) => void>();
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(message.id)?.(message);
    }
  });
  let id = 0;
  const call = (method: string, params: unknown = {}) => new Promise<any>((done) => {
    waiting.set(++id, done);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { input, output, call, tool: async (name: string, args: unknown = {}) => (await call('tools/call', { name, arguments: args })).result as { isError?: boolean; content: { text: string }[] } };
}

test('Claude can list the tools and drive a session in plain sentences', { skip: browserSkip !== false && browserSkip, timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-mcp-'));
  const demo = await startDemo(4195);
  const c = client();
  const done = serve(tempProject(root), { input: c.input, output: c.output });
  try {
    const init = await c.call('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'flows');
    const listed = await c.call('tools/list');
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['start', 'do', 'look', 'save', 'heal', 'logins', 'gaps', 'end']);

    assert.match((await c.tool('do', { commands: ['open /x'] })).content[0]?.text ?? '', /No browser is open/);
    const started = (await c.tool('start', { url: `${demo.url}/products` })).content[0]?.text ?? '';
    assert.match(started, /Opened \/products\./);
    assert.match(started, /Buttons and links: .*Add to cart/);

    // Claude says what the person said; Flows is unsure about a made-up name and does nothing.
    const unsure = (await c.tool('do', { say: 'click the zorblat' })).content[0]?.text ?? '';
    assert.match(unsure, /I am not sure|did not understand/);
    const moved = (await c.tool('do', { commands: ['click Add to cart within Desk lamp', 'expect Added'] })).content[0]?.text ?? '';
    assert.match(moved, /Clicked Add to cart on "Desk lamp", then Checked that "Added" shows|Clicked Add to cart on "Desk lamp"/);
    assert.match(moved, /You are on \/products\./);
    const failed = (await c.tool('do', { commands: ['click Nothing here'] })).content[0]?.text ?? '';
    assert.match(failed, /I can't find exactly one "Nothing here" on this page\. Stopped there\./);

    assert.match((await c.tool('look')).content[0]?.text ?? '', /Text on the page: .*Desk lamp/);
    // Asking to heal does not replay anything until the person says which flows (or all).
    assert.match((await c.tool('heal')).content[0]?.text ?? '', /There are no saved flows yet/);
    // Data the person never has to say: made up, or asked for later in a masked box.
    const made = (await c.tool('do', { commands: ['open /login', 'fill Email with {email}'] })).content[0]?.text ?? '';
    assert.match(made, /Typed made-up an email into Email/);
    assert.match((await c.tool('save', { name: 'add a lamp' })).content[0]?.text ?? '', /Saved as a test/);
    assert.match((await c.tool('end')).content[0]?.text ?? '', /Closed the browser\. 5 steps/);
    assert.equal((await c.call('nonsense')).error.code, -32601);
    // One garbled line gets an error, and the server keeps answering.
    c.input.write('{not json\n');
    assert.equal((await c.call('ping')).result !== undefined, true);
  } finally {
    c.input.end();
    await done;
    demo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the HTTP side (for the Claude Flows starts itself) needs the token and drives the window it was given', { skip: browserSkip !== false && browserSkip, timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-mcp-'));
  const demo = await startDemo(4196);
  const project = tempProject(root);
  const session = await openSession(project, `${demo.url}/products`, { headless: true, log: () => undefined });
  const http = await serveHttp(project, session, 'tok');
  const post = (body: unknown, token = 'tok') => fetch(http.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong')).status, 401);
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const listed = (await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()) as { result: { tools: unknown[] } };
    assert.equal(listed.result.tools.length, 8);
    const call = async (name: string, args: unknown) => ((await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })).json()) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? '';
    assert.match(await call('do', { commands: ['click Add to cart within Desk lamp'] }), /Clicked Add to cart on "Desk lamp"/);
    assert.match(await call('start', { url: 'http://example.org/' }), /This window is on/);
    assert.match(await call('end', {}), /stays open for you/);
    assert.ok(session.steps.length >= 2); // the window it drives is the one it was given
  } finally {
    http.close();
    await session.end();
    demo.close();
    rmSync(root, { recursive: true, force: true });
  }
});
