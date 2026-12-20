import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { FlowsError } from '../shared/errors.ts';

// A person tells Flows what to do in a browser window, one line at a time. Every line that works is kept as a step,
// and "save" writes the steps as a Playwright test for the regression suite. The words the person used are the
// locators (a field's label, a button's text), so the test finds things the way they described them.
// shortcut: a fixed grammar, no free-form language; a coding assistant turns plain words into these lines.

export type How = 'label' | 'placeholder' | 'name' | 'button' | 'link' | 'text';
export type Step =
  | { do: 'open'; path: string }
  | { do: 'wait'; ms: number }
  | { do: 'waitText'; text: string }
  | { do: 'fill'; how: How; text: string; value: string; secret: boolean }
  | { do: 'click'; how: How; text: string }
  | { do: 'expectText'; text: string }
  | { do: 'expectUrl'; path: string };

export type Command = { kind: 'step'; step: Step; url?: string } | { kind: 'save' | 'undo' | 'show' | 'quit'; arg: string };

const unquote = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, '$2');
const DURATION = /^(?:for\s+)?(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?)?$/i;

// One line to one command, or undefined when it is not one.
export function parseCommand(line: string, origin?: string): Command | undefined {
  const text = line.trim();
  const word = /^(\S+)\s*(.*)$/s.exec(text);
  if (word === null) return undefined;
  const [, verb = '', rest = ''] = word;
  switch (verb.toLowerCase()) {
    case 'open':
    case 'goto':
    case 'go': {
      const target = unquote(rest.replace(/^to\s+/i, ''));
      // A place, not a sentence: "open the login page" is for the interpreter, not a path with spaces in it.
      if (!/^(https?:\/\/\S+|\/\S*|localhost\S*|[\w-]+(\.[\w-]+)+\S*)$/i.test(target)) return undefined;
      try {
        const url = new URL(target, origin);
        return { kind: 'step', step: { do: 'open', path: url.pathname + url.search }, url: url.href };
      } catch {
        return undefined;
      }
    }
    case 'wait': {
      const time = DURATION.exec(rest.trim());
      if (time !== null) return { kind: 'step', step: { do: 'wait', ms: Math.round(Number(time[1]) * (time[2]?.toLowerCase() === 'ms' ? 1 : 1000)) } };
      const target = /^for\s+(.+)$/i.exec(rest);
      return target === null ? undefined : { kind: 'step', step: { do: 'waitText', text: unquote(target[1] ?? '') } };
    }
    case 'fill':
    case 'type':
    case 'enter': {
      const parts = /^(.+?)\s+(?:with|=)\s+(.+)$/s.exec(rest);
      return parts === null ? undefined : { kind: 'step', step: { do: 'fill', how: 'label', text: unquote(parts[1] ?? ''), value: unquote(parts[2] ?? ''), secret: false } };
    }
    case 'click':
    case 'press':
    case 'tap':
      return rest === '' ? undefined : { kind: 'step', step: { do: 'click', how: 'button', text: unquote(rest) } };
    case 'expect':
    case 'see':
    case 'assert': {
      const url = /^url\s+(\S.*)$/i.exec(rest);
      return url !== null ? { kind: 'step', step: { do: 'expectUrl', path: unquote(url[1] ?? '') } } : rest === '' ? undefined : { kind: 'step', step: { do: 'expectText', text: unquote(rest) } };
    }
    case 'save':
    case 'undo':
    case 'show':
    case 'quit':
    case 'exit':
      return { kind: verb.toLowerCase() === 'exit' ? 'quit' : (verb.toLowerCase() as 'save'), arg: unquote(rest) };
  }
  return undefined;
}

const NAMED: Record<How, (page: Page, text: string) => Locator> = {
  label: (page, text) => page.getByLabel(text),
  placeholder: (page, text) => page.getByPlaceholder(text),
  name: (page, text) => page.locator(`[name=${JSON.stringify(text)}]`),
  button: (page, text) => page.getByRole('button', { name: text }),
  link: (page, text) => page.getByRole('link', { name: text }),
  text: (page, text) => page.getByText(text, { exact: true }),
};
const FIELD: How[] = ['label', 'placeholder', 'name'];
const CLICKABLE: How[] = ['button', 'link', 'text'];

// The first way of finding it that matches exactly one element (Playwright's strict mode would refuse more).
async function find(page: Page, tries: How[], text: string): Promise<{ how: How; locator: Locator }> {
  for (const how of tries) {
    const locator = NAMED[how](page, text);
    if ((await locator.count()) === 1) return { how, locator };
  }
  throw new FlowsError(`no single element on the page matches "${text}" (tried ${tries.join(', ')})`);
}

const SETTLE_MS = 5_000;
const settle = (page: Page) => page.waitForLoadState('load', { timeout: SETTLE_MS }).catch(() => undefined);

// Does one step in the page. Returns what to record (the way it was found is filled in) and the path the page ended
// on, so a click that moved the person to another page records that page as an expectation.
export async function perform(page: Page, step: Step, origin: string): Promise<Step[]> {
  switch (step.do) {
    case 'open':
      await page.goto(new URL(step.path, origin).href);
      await settle(page);
      return [step];
    case 'wait':
      await page.waitForTimeout(step.ms);
      return [step];
    case 'waitText':
      await page.getByText(step.text).first().waitFor({ timeout: 30_000 });
      return [step];
    case 'fill': {
      const { how, locator } = await find(page, FIELD, step.text);
      await locator.fill(step.value);
      // A password is never written to the test; it comes from the environment when the test runs.
      return [{ ...step, how, secret: (await locator.getAttribute('type')) === 'password' }];
    }
    case 'click': {
      const { how, locator } = await find(page, CLICKABLE, step.text);
      const before = new URL(page.url()).pathname;
      await locator.click();
      await settle(page);
      const after = new URL(page.url()).pathname;
      return [{ ...step, how }, ...(after === before ? [] : [{ do: 'expectUrl' as const, path: after }])];
    }
    case 'expectText':
      await page.getByText(step.text).first().waitFor({ timeout: 5_000 });
      return [step];
    case 'expectUrl':
      await page.waitForURL((url) => url.pathname === step.path || url.pathname + url.search === step.path, { timeout: 5_000 });
      return [step];
  }
}

const q = (text: string) => JSON.stringify(text);
const ENV = (text: string) => `FLOWS_${text.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

const CODE: Record<How, (text: string) => string> = {
  label: (text) => `page.getByLabel(${q(text)})`,
  placeholder: (text) => `page.getByPlaceholder(${q(text)})`,
  name: (text) => `page.locator(${q(`[name=${q(text)}]`)})`,
  button: (text) => `page.getByRole('button', { name: ${q(text)} })`,
  link: (text) => `page.getByRole('link', { name: ${q(text)} })`,
  text: (text) => `page.getByText(${q(text)}, { exact: true })`,
};

export function lineOf(step: Step): string {
  switch (step.do) {
    case 'open':
      return `await page.goto(base + ${q(step.path)});`;
    case 'wait':
      return `await page.waitForTimeout(${step.ms});`;
    case 'waitText':
      return `await page.getByText(${q(step.text)}).first().waitFor();`;
    case 'fill':
      return `await ${CODE[step.how](step.text)}.fill(${step.secret ? `process.env.${ENV(step.text)} ?? ''` : q(step.value)});`;
    case 'click':
      return `await ${CODE[step.how](step.text)}.click();`;
    case 'expectText':
      return `await expect(page.getByText(${q(step.text)}).first()).toBeVisible();`;
    case 'expectUrl':
      return `await expect(page).toHaveURL((url) => url.pathname === ${q(step.path)} || url.pathname + url.search === ${q(step.path)});`;
  }
}

export const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// The steps as a Playwright Test file. It needs @playwright/test in the project; the app's address comes from
// FLOWS_BASE_URL, else the one it was recorded on.
export function specOf(name: string, steps: readonly Step[], origin: string): string {
  const secrets = [...new Set(steps.flatMap((step) => (step.do === 'fill' && step.secret ? [ENV(step.text)] : [])))];
  return [
    `// Recorded by "flows agent". Run it: npx playwright test`,
    ...(secrets.length === 0 ? [] : [`// Set before running: ${secrets.join(', ')} (passwords are never written to this file)`]),
    `import { test, expect } from '@playwright/test';`,
    ``,
    `const base = process.env.FLOWS_BASE_URL ?? ${q(origin)};`,
    ``,
    `test(${q(name)}, async ({ page }) => {`,
    ...steps.map((step) => `  ${lineOf(step)}`),
    `});`,
    ``,
  ].join('\n');
}

// Writes <dir>/<name>.spec.ts, the project's regression suite.
export function saveSpec(dir: string, name: string, steps: readonly Step[], origin: string): string {
  const file = join(dir, `${slug(name)}.spec.ts`);
  if (slug(name) === '') throw new FlowsError('give the flow a name: save <name>');
  if (!steps.some((step) => step.do !== 'open')) throw new FlowsError('nothing to save yet: do something on the page first');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, specOf(name, steps, origin));
  return file;
}

export const shown = (step: Step): string => (step.do === 'fill' && step.secret ? `fill ${step.text} with ****` : lineOf(step));
