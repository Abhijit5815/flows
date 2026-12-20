import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Flow } from '../model/flow.ts';
import { exampleValue, withExamples } from './examples.ts';
import { forTests } from './testdata.ts';

// A sign-in flow as the code gives it: open /login, fill the form, call the API.
const flow = {
  id: 'ui-1',
  steps: [
    { id: 's1', kind: 'ui', check: { kind: 'ui', page: '/login' } },
    { id: 's2', kind: 'ui', check: { kind: 'ui', page: '/account' }, action: { kind: 'submit', fields: [{ name: 'email', selector: '[name="email"]' }, { name: 'nick', selector: '[name="nick"]' }], button: { text: 'Sign in', selector: 'role=button[name="Sign in"]' } } },
    { id: 's3', kind: 'api', request: { method: 'POST', path: '/api/login' }, check: null },
    { id: 's4', kind: 'subflow', subflow_ref: 'x', check: null },
  ],
} as unknown as Flow;

test('every selector is marked as coming from source', () => {
  const [out] = forTests([flow]);
  assert.deepEqual(out.steps[1].action?.fields.map((f) => [f.selector, f.locator]), [['[name="email"]', 'source'], ['[name="nick"]', 'source']]);
  assert.deepEqual([out.steps[1].action?.button?.selector, out.steps[1].action?.button?.locator], ['role=button[name="Sign in"]', 'source']);
});

test('a path that needs an id says which requests make one', () => {
  const api = (method: string, path: string, extra = {}) => ({ id: 's', kind: 'api', request: { method, path, ...extra }, check: null });
  const f = { id: 'a', steps: [api('GET', '/api/ideas'), api('POST', '/api/ideas', { body: { schema: 'x', fields: [{ name: 'title', type: 'string', required: true, rules: [] }], evidence: [] } }), api('GET', '/api/ideas/:ideaId/members')] } as unknown as Flow;
  const [out] = forTests([f]);
  assert.deepEqual(out.steps[2].setup, [{ param: 'ideaId', create: 'POST /api/ideas', body: { title: 'test' }, list: 'GET /api/ideas' }]);
});

test('a request body gets an example that passes its rules', () => {
  const f = (name: string, type: string, rules: string[]) => ({ name, type, required: true, rules });
  assert.equal(exampleValue(f('email', 'string', ['email'])), 'test.user@example.com');
  assert.equal(String(exampleValue(f('password', 'string', ['min(12)']))).length >= 12, true);
  assert.equal(exampleValue(f('qty', 'number', ['int', 'positive'])), 1);
  assert.equal(exampleValue(f('qty', 'number', ['default(3)'])), 3);
});

test('examples use the first allowed value, leave out what could not be read', () => {
  const f = (name: string, type: string, rules: string[]) => ({ name, type, required: true, rules });
  assert.equal(exampleValue(f('category', 'enum', ["enum(['tech', 'food'])"])), 'tech');
  assert.equal(exampleValue(f('category', 'enum', ['enum(…)'])), undefined);
  assert.deepEqual(exampleValue(f('criteria', 'record', ['record(z.unknown())'])), {});
  assert.equal(String(exampleValue(f('description', 'string', ['trim', 'min(LIMITS.MIN)']))).length >= 40, true);
  const api = { id: 'a', steps: [{ id: 's', kind: 'api', check: null, request: { method: 'POST', path: '/x', body: { schema: 's', evidence: [], fields: [f('title', 'string', []), f('category', 'enum', ['enum(…)'])] } } }] } as unknown as Flow;
  assert.deepEqual(withExamples([api])[0].steps[0].request?.body?.example_missing, ['category']);
});

test('example text carries the project marker, but a password and an email do not', () => {
  const f = (name: string, type: string, rules: string[]) => ({ name, type, required: true, rules });
  assert.equal(exampleValue(f('title', 'string', ['min(3)']), 'Test Flows '), 'Test Flows test');
  assert.equal(String(exampleValue(f('password', 'string', ['min(8)']), 'Test Flows ')).startsWith('Passw0rd'), true);
  assert.equal(exampleValue(f('email', 'string', ['email']), 'Test Flows '), 'test.user@example.com');
});
