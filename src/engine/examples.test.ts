import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exampleValue } from './examples.ts';

const field = (name: string, type: string, rules: string[] = []) => ({ name, type, required: true, rules });

test('example: a literal is its value, an email-named string is an email, an enum is its first value', () => {
  assert.equal(exampleValue(field('accepted', 'literal', ['literal(true)'])), true);
  assert.equal(exampleValue(field('nda', 'literal', ['literal(…)'])), undefined, 'an unreadable literal is left out');
  assert.equal(exampleValue(field('new_email', 'string', ['max(254)', 'refine(isPlausible)'])), 'test.user@example.com');
  assert.equal(exampleValue(field('sector', 'enum', ['enum(["A", "B"])'])), 'A');
});

test('example: a list that must hold items is built only when its items can be read from the rule', () => {
  assert.deepEqual(exampleValue(field('xs', 'array', ['array(z.string())'])), []);
  assert.deepEqual(exampleValue(field('perms', 'array', ['array(z.enum(["P", "Q"]))', 'min(1)'])), ['P']);
  assert.deepEqual(exampleValue(field('ids', 'array', ['array(z.string().uuid())', 'min(2)'])), ['123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001']);
  assert.equal(exampleValue(field('answers', 'array', ['array(…)', 'min(1)'])), undefined);
});
