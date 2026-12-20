import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_CATEGORIES } from '../model/category.ts';
import { classify } from './classify.ts';

const labels = JSON.parse(readFileSync(new URL('./flow-labels.json', import.meta.url), 'utf8')) as { category: [string, string][]; destructive: [string, string][] };
const share = (rows: [string, string][], pick: (text: string) => string) => rows.filter(([text, label]) => pick(text) === label).length / rows.length;

// A floor, not a goal: the rules were written looking at these, so unseen apps will score lower. A rule change that
// drops either number is a worse rule.
test('category: the word rules sort the hand-labelled flows', () => {
  const score = share(labels.category, (text) => classify(text, DEFAULT_CATEGORIES).category);
  assert.ok(score >= 0.95, `category ${(score * 100).toFixed(0)}%`);
});

test('destructive: deleting and changing records is held, opening a page is not', () => {
  const score = share(labels.destructive, (text) => (classify(text, DEFAULT_CATEGORIES).destructive === 'yes' ? 'destructive' : 'safe'));
  assert.ok(score >= 0.95, `destructive ${(score * 100).toFixed(0)}%`);
  assert.equal(classify('Open the edit page', DEFAULT_CATEGORIES).destructive, 'no');
  assert.equal(classify('Delete my account', DEFAULT_CATEGORIES).destructive, 'yes');
});

test('a project without the default categories falls back, never invents one', () => {
  const only = DEFAULT_CATEGORIES.filter((category) => category.id === 'auth' || category.id === 'uncategorized');
  assert.equal(classify('View the products', only).category, 'uncategorized');
  assert.equal(classify('Sign in', only).category, 'auth');
});
