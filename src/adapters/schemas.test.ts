import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Project } from 'ts-morph';
import { zodFields } from './schemas.ts';

const fieldsOf = (source: string, name: string) => {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { strict: true } });
  const file = project.createSourceFile('a.ts', source);
  return zodFields(file.getVariableDeclarationOrThrow(name));
};

test('zod fields: a field built on a schema defined in the file keeps its type and rules, and constants become values', () => {
  const fields = fieldsOf(
    `import { z } from 'zod';
const LIMITS = { MIN: 5, MAX: 20 } as const;
const SECTORS = ['FOOD', 'RETAIL'] as const;
const terms = z.boolean().refine((v) => v === true);
const mail = z.string().email().max(100);
export const body = z.object({ accepted: terms, email: mail.optional(), qty: z.number().int().min(LIMITS.MIN).max(LIMITS.MAX), sector: z.enum(SECTORS), yes: z.literal(true, { error: 'You must agree to the long message here please' }) });`,
    'body',
  );
  const by = Object.fromEntries((fields ?? []).map((field) => [field.name, field]));
  assert.equal(by.accepted?.type, 'boolean');
  assert.equal(by.email?.type, 'string');
  assert.equal(by.email?.required, false);
  assert.deepEqual(by.email?.rules, ['email', 'max(100)']);
  assert.deepEqual(by.qty?.rules, ['int', 'min(5)', 'max(20)']);
  assert.deepEqual(by.sector?.rules, ['enum(["FOOD","RETAIL"])']);
  assert.deepEqual(by.yes?.rules, ['literal(true)']);
});
