import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Flow } from '../model/flow.ts';

type Step = Flow['steps'][number];
import { firstId, runApiFlows } from './api-runner.ts';

const ev = [{ type: 'code' as const, node_id: 'n', ref: 'a.ts:1' }];
const api = (method: 'GET' | 'POST', path: string, extra: Partial<Step> = {}): Step => ({ id: 's2', kind: 'api', claim: 'c', request: { method, path, ...(method === 'POST' ? { body: { schema: 's', fields: [{ name: 'email', type: 'string', required: true, rules: [] }], evidence: ev, example: { email: 'a@b.test' } } } : {}) }, evidence: ev, check: { kind: 'api', status: 200, fields: ['success'], evidence: ev }, enabled: true, ...extra } as Step);
const flow = (id: string, steps: Step[]): Flow => ({ schema_version: 0, id, name: id, category: 'x', kind: 'api', origin: 'source', status: 'verified', confidence: 1, enabled: true, destructive: 'no', priority: 'medium', tags: [], version: 1, steps });
const loginStep = { id: 's1', kind: 'subflow', claim: 'Log in', evidence: [], check: null, enabled: true, subflow_ref: 'login', session: { header: 'Authorization', scheme: 'Bearer', token: 'data.t' } } as Step;
const login = flow('login', [{ ...api('POST', '/login'), request: { method: 'POST', path: '/login', body: { schema: 's', fields: [{ name: 'email', type: 'string', required: true, rules: [] }, { name: 'password', type: 'string', required: true, rules: [] }], evidence: ev } } } as Step]);

// A fake app: /me needs the bearer token, /ideas lists, /ideas/:id needs login, POST /ideas validates.
const app: typeof fetch = async (url, init) => {
  const path = new URL(String(url)).pathname;
  const auth = (init?.headers as Record<string, string>).Authorization === 'Bearer tok';
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  if (path === '/login') return reply(200, { success: true, data: { t: 'tok' } });
  if (!auth) return reply(401, { success: false });
  if (path === '/ideas' && init?.method === 'GET') return reply(200, { success: true, data: [{ id: 7 }] });
  if (path === '/ideas/7') return reply(200, { success: true });
  if (path === '/ideas' && init?.method === 'POST') return reply(init.body === '{}' ? 400 : 200, { success: true });
  return reply(404, {});
};
const flows = [login, flow('list', [loginStep, api('GET', '/ideas')]), flow('one', [loginStep, api('GET', '/ideas/:id', { setup: [{ param: 'id', list: 'GET /ideas' }] })]), flow('make', [loginStep, api('POST', '/ideas')])];
const credentials = { user: 'u', password: 'p' };

test('run: happy, unauthenticated and bad-body cases pass against a conforming app; writes are skipped by default', async () => {
  const results = await runApiFlows({ baseUrl: 'http://x.test', flows, credentials, allowWrites: false, fetch: app });
  const mine = (id: string) => results.filter((one) => one.flow === id).map((one) => `${one.kind}:${one.outcome}`);
  assert.deepEqual(mine('list'), ['happy:pass', 'unauthenticated:pass']);
  assert.deepEqual(mine('one'), ['happy:pass', 'unauthenticated:pass'], 'the id came from the list route');
  assert.deepEqual(mine('make'), ['happy:skip']);
  const written = await runApiFlows({ baseUrl: 'http://x.test', flows, credentials, allowWrites: true, fetch: app });
  assert.deepEqual(written.filter((one) => one.flow === 'make').map((one) => `${one.kind}:${one.outcome}`), ['happy:pass', 'bad-body:pass']);
});

test('run: a wrong status fails, and without credentials the logged-in flows are skipped with the reason', async () => {
  const broken: typeof fetch = async (url, init) => (new URL(String(url)).pathname === '/ideas' && init?.method === 'GET' && (init.headers as Record<string, string>).Authorization !== undefined ? new Response('{}', { status: 500 }) : app(url, init));
  const failed = await runApiFlows({ baseUrl: 'http://x.test', flows: [login, flows[1] as Flow], credentials, allowWrites: false, fetch: broken });
  assert.equal(failed.find((one) => one.kind === 'happy')?.outcome, 'fail');
  const bare = await runApiFlows({ baseUrl: 'http://x.test', flows: [login, flows[1] as Flow], allowWrites: false, fetch: app });
  assert.equal(bare.find((one) => one.kind === 'happy')?.outcome, 'skip');
  assert.match(bare[0]?.note ?? '', /no login credentials/);
});

test('firstId: the first id in a list answer, whether data is the list or holds it', () => {
  assert.equal(firstId({ data: [{ id: 'a' }] }, 'x'), 'a');
  assert.equal(firstId({ data: { items: [{ id: 3 }] } }, 'x'), '3');
  assert.equal(firstId({ data: [] }, 'x'), undefined);
});

test('run: a 403 the code can send is a skip for this login, and an optionalAuth route gets no 401 case', async () => {
  const forbidden: typeof fetch = async (url, init) => (new URL(String(url)).pathname === '/ideas' && (init?.headers as Record<string, string>).Authorization !== undefined ? new Response('{}', { status: 403 }) : app(url, init));
  const guarded = api('GET', '/ideas', { errors: [{ kind: 'api', status: 403, by: 'requireAdmin', evidence: ev }] });
  const skipped = await runApiFlows({ baseUrl: 'http://x.test', flows: [login, flow('admin', [loginStep, guarded])], credentials, allowWrites: false, fetch: forbidden });
  assert.deepEqual(skipped.map((one) => `${one.kind}:${one.outcome}`), ['happy:skip', 'unauthenticated:pass']);
  const optional = await runApiFlows({ baseUrl: 'http://x.test', flows: [login, flow('feed', [{ ...loginStep, claim: 'Log in first: guarded by optionalAuth' }, api('GET', '/ideas')])], credentials, allowWrites: false, fetch: app });
  assert.deepEqual(optional.map((one) => `${one.kind}:${one.outcome}`), ['happy:pass']);
});

test('run: a write that would end the run\'s own login is never sent', async () => {
  const seen: string[] = [];
  const spy: typeof fetch = async (url, init) => (seen.push(`${init?.method} ${new URL(String(url)).pathname}`), app(url, init));
  const out = await runApiFlows({ baseUrl: 'http://x.test', flows: [login, flow('bye', [loginStep, api('POST', '/api/v1/auth/logout-all')])], credentials, allowWrites: true, fetch: spy });
  assert.equal(out[0]?.outcome, 'skip');
  assert.equal(seen.some((line) => line.includes('logout-all')), false);
});
