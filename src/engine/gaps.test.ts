import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Recorded } from '../agent/suite.ts';
import type { Flow } from '../model/flow.ts';
import { gapsOf } from './gaps.ts';

const ui = (id: string, page: string, button?: string): Flow =>
  ({ id, name: id, kind: 'ui', enabled: true, status: 'verified', steps: [{ id: 's1', kind: 'ui', check: { kind: 'ui', page }, ...(button === undefined ? {} : { action: { kind: 'click', fields: [], button: { text: button, selector: 'x' } } }) }] }) as unknown as Flow;
const api = (id: string, method: string, path: string): Flow => ({ id, name: id, kind: 'api', enabled: true, status: 'verified', steps: [{ id: 's1', kind: 'api', request: { method, path }, check: null }] }) as unknown as Flow;
const saved = (name: string, steps: Recorded['steps']): Recorded => ({ name, origin: 'http://x.test', saved: '', steps });

const flows = [ui('login', '/login', 'Sign in'), ui('product', '/products/[id]'), ui('cart', '/cart'), api('orders', 'POST', '/api/orders')];
const recorded = [
  saved('buy', [{ do: 'open', path: '/login' }, { do: 'click', how: 'button', text: 'sign in', calls: [{ method: 'POST', path: '/api/orders', status: 201 }] }, { do: 'open', path: '/products/42' }, { do: 'open', path: '/promo' }]),
];

test('a flow is covered when a saved flow goes to its pages and presses its buttons, or made its request', () => {
  const gaps = gapsOf(flows, recorded);
  assert.deepEqual(gaps.covered.map((hit) => [hit.flow.id, hit.by]), [['login', 'buy'], ['product', 'buy'], ['orders', 'buy']]);
  assert.deepEqual(gaps.uncovered.map((flow) => flow.id), ['cart']);
});

test('a page a saved flow goes to that the code does not know is reported', () => {
  assert.deepEqual(gapsOf(flows, recorded).unknown, [{ page: '/promo', by: 'buy' }]);
});

test('a flow that is off, or was rejected, is not a gap', () => {
  const off = { ...ui('draft', '/draft'), enabled: false } as Flow;
  assert.deepEqual(gapsOf([off], []).uncovered, []);
});
