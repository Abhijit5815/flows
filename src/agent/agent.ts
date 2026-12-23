import type { Locator, Page } from 'playwright-core';
import { FlowsError } from '../shared/errors.ts';
import { genValue, KINDS, type Gen, type Kind } from './testdata.ts';

// A person tells Flows what to do in a browser window, one line at a time. Every line that works is kept as a step,
// and "save" writes the steps as a Playwright test for the regression suite. The words the person used are the
// locators (a field's label, a button's text), so the test finds things the way they described them.
// shortcut: a fixed grammar, no free-form language; a coding assistant turns plain words into these lines.

// A request the app made because of a step: what a page did, which a test can't see from the page alone.
export type Call = { method: string; path: string; status: number };
// How a control was found: by its label, placeholder or name (fields), or by its ARIA role or text (things to click).
export const HOWS = ['label', 'placeholder', 'name', 'button', 'link', 'radio', 'tab', 'menuitem', 'checkbox', 'option', 'switch', 'text'] as const;
export type How = (typeof HOWS)[number];
const ROLES = ['radio', 'tab', 'menuitem', 'checkbox', 'option', 'switch'] as const;
export type Step =
  | { do: 'open'; path: string }
  | { do: 'wait'; ms: number }
  | { do: 'waitText'; text: string }
  | { do: 'fill'; how: How; text: string; value: string; secret: boolean; key?: string; gen?: Gen }
  | { do: 'click'; how: How; text: string; within?: string; first?: boolean; calls?: Call[] }
  | { do: 'scroll'; dir?: 'down' | 'up' | 'top' | 'bottom'; px?: number; to?: string }
  | { do: 'hover'; how: How; text: string }
  | { do: 'press'; key: string }
  | { do: 'select'; how: How; text: string; value: string }
  | { do: 'check'; how: How; text: string; on: boolean }
  | { do: 'expectText'; text: string; auto?: boolean }
  | { do: 'expectGone'; text: string }
  | { do: 'expectField'; how: How; text: string; value?: string; state?: 'checked' | 'unchecked' | 'selected' }
  | { do: 'expectUrl'; path: string };

export type Command = { kind: 'step'; step: Step; url?: string } | { kind: 'save' | 'undo' | 'show' | 'look' | 'quit'; arg: string };

const unquote = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, '$2');
// A key press ("press Enter"), as opposed to "press Sign in", which is a click.
const KEYS = /^(?:enter|escape|esc|tab|backspace|delete|space|home|end|pageup|pagedown|arrow(?:up|down|left|right)|f\d{1,2}|(?:control|shift|alt|meta)\+\S+)$/i;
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
      if (parts === null) return undefined;
      const value = unquote(parts[2] ?? '');
      const made = /^\{(\w+)\}$/.exec(value)?.[1] as Kind | undefined; // {email}: make one up
      if (made !== undefined && !KINDS.includes(made)) return undefined;
      return { kind: 'step', step: { do: 'fill', how: 'label', text: unquote(parts[1] ?? ''), value, secret: false, ...(made === undefined ? {} : { gen: { kind: made } }) } };
    }
    case 'scroll': {
      const word = rest.trim().toLowerCase().replace(/^(?:the )?page\s*/, '');
      const to = /^to\s+(?:the\s+)?(.+)$/i.exec(rest.trim());
      if (to !== null && !/^(top|bottom)( of the page)?$/i.test(to[1] ?? '')) return { kind: 'step', step: { do: 'scroll', to: unquote(to[1] ?? '') } };
      const dir = /^(?:to\s+(?:the\s+)?)?(top|bottom)/.exec(word)?.[1] ?? (/^(down|up)\b/.exec(word)?.[1] || (word === '' || /^\d/.test(word) ? 'down' : undefined));
      if (dir === undefined) return undefined;
      const px = /(\d{2,5})\s*(?:px)?$/.exec(word)?.[1];
      return { kind: 'step', step: { do: 'scroll', dir: dir as 'down' | 'up' | 'top' | 'bottom', ...(px === undefined ? {} : { px: Number(px) }) } };
    }
    case 'hover': {
      const target = rest.replace(/^(?:over|on)\s+/i, '');
      return target === '' ? undefined : { kind: 'step', step: { do: 'hover', how: 'button', text: unquote(target) } };
    }
    case 'select': {
      const parts = /^(.+?)\s+(?:in|from|for|on)\s+(.+)$/s.exec(rest);
      return parts === null ? undefined : { kind: 'step', step: { do: 'select', how: 'label', text: unquote(parts[2] ?? ''), value: unquote(parts[1] ?? '') } };
    }
    case 'check':
    case 'uncheck':
      return rest === '' ? undefined : { kind: 'step', step: { do: 'check', how: 'label', text: unquote(rest), on: verb.toLowerCase() === 'check' } };
    case 'click':
    case 'press':
    case 'tap':
    {
      const key = KEYS.exec(rest.trim());
      if (verb.toLowerCase() === 'press' && key !== null) return { kind: 'step', step: { do: 'press', key: rest.trim().replace(/^esc$/i, 'Escape').replace(/^(\w)/, (c) => c.toUpperCase()).replace(/^Pageup$/i, 'PageUp').replace(/^Pagedown$/i, 'PageDown') } };
      // "click Add to cart within Desk lamp": the one in the row, card or section that mentions Desk lamp.
      const [target, within] = rest.split(/\s+within\s+/i);
      return target === undefined || target === '' ? undefined : { kind: 'step', step: { do: 'click', how: 'button', text: unquote(target), ...(within === undefined ? {} : { within: unquote(within) }) } };
    }
    case 'expect':
    case 'see':
    case 'assert': {
      const gone = /^(?:no|not|gone|hidden)\s+(\S.*)$/i.exec(rest);
      if (gone !== null) return { kind: 'step', step: { do: 'expectGone', text: unquote(gone[1] ?? '') } };
      const url = /^url\s+(\S.*)$/i.exec(rest);
      return url !== null ? { kind: 'step', step: { do: 'expectUrl', path: unquote(url[1] ?? '') } } : rest === '' ? undefined : { kind: 'step', step: { do: 'expectText', text: unquote(rest) } };
    }
    case 'save':
    case 'undo':
    case 'show':
    case 'look':
    case 'quit':
    case 'exit':
      return { kind: verb.toLowerCase() === 'exit' ? 'quit' : (verb.toLowerCase() as 'save'), arg: unquote(rest) };
  }
  return undefined;
}

const NAMED: Record<How, (page: Page | Locator, text: string) => Locator> = {
  label: (page, text) => page.getByLabel(text, { exact: true }),
  placeholder: (page, text) => page.getByPlaceholder(text),
  name: (page, text) => page.locator(`[name=${JSON.stringify(text)}]`),
  button: (page, text) => page.getByRole('button', { name: text, exact: true }),
  link: (page, text) => page.getByRole('link', { name: text, exact: true }),
  ...(Object.fromEntries(ROLES.map((role) => [role, (page: Page | Locator, text: string) => page.getByRole(role, { name: text, exact: true })])) as Record<(typeof ROLES)[number], (page: Page | Locator, text: string) => Locator>),
  text: (page, text) => page.getByText(text, { exact: true }),
};
const FIELD: How[] = ['label', 'placeholder', 'name'];
const CLICKABLE: How[] = ['button', 'link', ...ROLES, 'text'];

// The first way of finding it that matches exactly one element (Playwright's strict mode would refuse more).
// The row, card or section that mentions `within` (the innermost one), to look for a control inside it.
// Words that mean a click changes or removes data: said loosely, such a button is not guessed at.
const DESTRUCTIVE = /\b(delete|remove|cancel|reset|erase|destroy|pay|purchase|buy|deactivate|unsubscribe|log ?out)\b/i;
// A field or value that holds a secret.
// A field that says who the person is: kept in flows.env like a secret, so a test is not tied to one account.
const IDENTITY = /\b(e-?mail|phone|mobile|username|user name|login)\b/i;
export const SECRET = /pass(word|code)?|secret|token|\bpin\b|otp|\bcvv\b/i;
const SCOPE = 'li, tr, article, section, form, td, p, div';
const scopeOf = (page: Page, within: string | undefined): Page | Locator => (within === undefined ? page : page.locator(SCOPE).filter({ hasText: within }).last());

async function find(page: Page | Locator, tries: How[], text: string, mayBeFirst = false): Promise<{ how: How; locator: Locator; first?: boolean; text?: string }> {
  // Like Playwright itself, give the page a moment to show it (a replay is faster than a person speaking).
  for (let waited = 0; waited < 5_000; waited += 250) {
    const counts = await Promise.all(tries.map((how) => NAMED[how](page, text).count()));
    if (counts.some((count) => count > 0)) break;
    await new Promise((done) => setTimeout(done, 250));
  }
  for (const how of tries) {
    const locator = NAMED[how](page, text);
    if ((await locator.count()) === 1) return { how, locator };
  }
  // Said loosely ("account menu" for "Account menu VC"): the one control whose name contains it, found under its full name.
  for (const how of tries) {
    if (how === 'text' || how === 'name' || how === 'placeholder' || how === 'label') continue; // fields: no way to read the full label back
    const loose = page.getByRole(how, { name: text });
    if ((await loose.count()) !== 1) continue;
    const full = ((await loose.evaluate((element) => element.getAttribute('aria-label') || (element as HTMLInputElement).value || element.textContent || '')) as string).trim().replace(/\s+/g, ' ');
    if (DESTRUCTIVE.test(full)) throw new FlowsError(`"${text}" is close to "${full}", which changes data: say its full name to be sure`);
    if (full !== '' && (await NAMED[how](page, full).count()) === 1) return { how, locator: NAMED[how](page, full), text: full };
  }
  // Header and footer often both carry "Explore Ideas": a person means the first one, so say so and take it.
  if (mayBeFirst) for (const how of tries) if ((await NAMED[how](page, text).count()) > 1) return { how, locator: NAMED[how](page, text).first(), first: true };
  throw new FlowsError(`no single element on the page matches "${text}" (tried ${tries.join(', ')})`);
}

const SETTLE_MS = 5_000;
// A click in a single-page app navigates without a page load, so also wait (briefly) for the network to go quiet.
export const settle = async (page: Page): Promise<void> => {
  await page.waitForLoadState('load', { timeout: SETTLE_MS }).catch(() => undefined);
  await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => undefined);
};

const WHEEL = { down: 700, up: -700, top: -100_000, bottom: 100_000 };
const wheelOf = (step: { dir?: keyof typeof WHEEL; px?: number }): number => (step.px === undefined ? WHEEL[step.dir ?? 'down'] : step.dir === 'up' ? -step.px : step.px);
// The page's main heading, if it has a short one: a check that it is the page the person meant.
const headingOf = async (page: Page): Promise<string | undefined> => {
  const text = await page.locator('h1:visible, h2:visible').first().innerText({ timeout: 1_500 }).catch(() => '');
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length >= 3 && line.length <= 80 ? line : undefined;
};

const stateOf = async (locator: Locator, how: How): Promise<'checked' | 'unchecked' | 'selected' | undefined> => {
  if (how === 'radio' || how === 'checkbox' || how === 'switch') return locator.isChecked({ timeout: 1_000 }).then((on) => (on ? 'checked' : 'unchecked'), () => undefined);
  if (how === 'tab') return (await locator.getAttribute('aria-selected', { timeout: 1_000 }).catch(() => null)) === 'true' ? 'selected' : undefined;
  return undefined;
};

// Does one step in the page. Returns what to record (the way it was found is filled in) and the path the page ended
// on, so a click that moved the person to another page records that page as an expectation.
// `ask` is how a value that is not known yet is requested from the person (a masked box in the browser).
export type Ask = (key: string, label: string) => Promise<string | undefined>;
const made = new WeakMap<Page, Map<Kind, string>>();
// In a Flows browser (the CURSOR script is there), shows the person where the next action lands before it happens.
const point = async (page: Page, locator: Locator, text: string, click = false): Promise<void> => {
  if (!(await page.evaluate(() => '__flowsCursor' in window).catch(() => false))) return;
  await locator.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
  const box = await locator.boundingBox({ timeout: 2_000 }).catch(() => null);
  if (box === null) return;
  const at = [box.x + box.width / 2, box.y + box.height / 2, box, text, click] as const;
  await page.evaluate(([x, y, edges, label, tap]) => (window as unknown as { __flowsCursor: (...args: unknown[]) => Promise<void> }).__flowsCursor(x, y, edges, label, tap), at).catch(() => undefined);
};

export async function perform(page: Page, step: Step, origin: string, ask?: Ask): Promise<Step[]> {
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
      // "$FLOWS_PASSWORD" is read from the environment, so a secret never has to be said, typed or sent anywhere.
      const type = await locator.getAttribute('type');
      if (step.gen !== undefined) {
        // Made up here, within what the field allows; the test makes its own, fresh, on every run.
        const limit = Number(await locator.getAttribute('maxlength')) || undefined;
        const [min, max] = [Number(await locator.getAttribute('min')), Number(await locator.getAttribute('max'))];
        const gen: Gen = { kind: step.gen.kind, ...(limit === undefined ? {} : { limit }), ...(Number.isFinite(min) && Number.isFinite(max) && (await locator.getAttribute('max')) !== null && (await locator.getAttribute('min')) !== null ? { min, max } : {}) };
        const once = made.get(page) ?? new Map<Kind, string>();
        made.set(page, once);
        const value = once.get(gen.kind) ?? genValue(gen);
        once.set(gen.kind, value);
        await point(page, locator, `typing into ${step.text}`);
        await locator.fill(value);
        return [{ ...step, value, how, gen, secret: false }];
      }
      // "$FLOWS_PASSWORD" (or "?") is read from the environment, so a secret never has to be said, typed or sent anywhere.
      const named = step.value === '?' ? ENV(step.text) : /^\$(FLOWS_[A-Z0-9_]+)$/.exec(step.value)?.[1];
      const value = named === undefined ? step.value : process.env[named] ?? (await ask?.(named, step.text));
      if (value === undefined) throw new FlowsError(`${named} is not known: put it in flows.env as ${named}=...`);
      const password = type === 'password';
      // A secret goes only into a field that holds one: a page cannot talk Flows into typing it somewhere visible.
      if (named !== undefined && !password && !SECRET.test(step.text) && type !== 'email' && !IDENTITY.test(step.text)) throw new FlowsError(`${named} is a secret, and "${step.text}" is not a password field`);
      await point(page, locator, `typing into ${step.text}`);
      await locator.fill(value);
      // Passwords and who-you-log-in-as are never written to the test: it reads them from flows.env when it runs.
      return [{ ...step, value, how, ...(named === undefined ? {} : { key: named }), secret: named !== undefined || password || type === 'email' || IDENTITY.test(step.text) }];
    }
    case 'click': {
      const { how, locator, first, text: full } = await find(scopeOf(page, step.within), CLICKABLE, step.text, true);
      const before = new URL(page.url()).pathname;
      // A click that sends data (a login, a form) usually ends in a redirect that lands after the response: wait for it.
      let sent = false;
      const note = (request: { resourceType(): string; method(): string }) => void (sent ||= ['fetch', 'xhr'].includes(request.resourceType()) && request.method() !== 'GET');
      page.on('request', note);
      try {
        await point(page, locator, `clicking ${full ?? step.text}`, true);
        await locator.click();
        await settle(page);
      } finally {
        page.off('request', note);
      }
      // A link to another page of a single-page app changes the address a moment after the click, too. A short wait:
      // a click that goes nowhere (add to cart) pays it every time.
      if (sent || how === 'link') await page.waitForURL((url) => url.pathname !== before, { timeout: sent ? 1_500 : 600 }).catch(() => undefined);
      const after = new URL(page.url()).pathname;
      // Choosing a radio, ticking a box, flipping a switch or opening a tab: the new state is checked too.
      const state = after !== before ? undefined : await stateOf(locator, how);
      // A page the click led to is checked twice, without being asked: its address, and its main heading.
      const heading = after === before ? undefined : await headingOf(page);
      return [{ ...step, ...(full === undefined ? {} : { text: full }), how, ...(first ? { first: true } : {}) }, ...(after === before ? [] : [{ do: 'expectUrl' as const, path: after }]), ...(heading === undefined ? [] : [{ do: 'expectText' as const, text: heading, auto: true }]), ...(state === undefined ? [] : [{ do: 'expectField' as const, how, text: full ?? step.text, state }])];
    }
    case 'scroll': {
      if (step.to !== undefined) await page.getByText(step.to).first().scrollIntoViewIfNeeded({ timeout: 5_000 });
      else {
        // The wheel over the middle of the window: scrolls the page, or whatever list is under it.
        const { width, height } = page.viewportSize() ?? { width: 1280, height: 720 };
        await page.mouse.move(width / 2, height / 2);
        await page.mouse.wheel(0, wheelOf(step));
      }
      await page.waitForTimeout(400); // lazy-loaded content
      await settle(page);
      return [step];
    }
    case 'hover': {
      const { how, locator } = await find(page, CLICKABLE, step.text, true);
      await point(page, locator, `hovering ${step.text}`);
      await locator.hover();
      await page.waitForTimeout(300);
      return [{ ...step, how }];
    }
    case 'press':
      await page.keyboard.press(step.key);
      await settle(page);
      return [step];
    case 'select': {
      const { how, locator } = await find(page, FIELD, step.text);
      await point(page, locator, `choosing ${step.value}`, true);
      await locator.selectOption({ label: step.value }).catch(() => locator.selectOption(step.value));
      // What was chosen is itself a checkpoint: the test fails if the control does not end up holding it.
      return [{ ...step, how }, { do: 'expectField' as const, how, text: step.text, value: await locator.inputValue() }];
    }
    case 'check': {
      const { how, locator } = await find(page, ['label', 'checkbox', 'switch', 'radio'], step.text);
      await point(page, locator, `${step.on ? 'ticking' : 'unticking'} ${step.text}`, true);
      await (step.on ? locator.check() : locator.uncheck());
      return [{ ...step, how }, { do: 'expectField' as const, how, text: step.text, state: step.on ? ('checked' as const) : ('unchecked' as const) }];
    }
    case 'expectGone':
      await page.getByText(step.text).first().waitFor({ state: 'hidden', timeout: 5_000 });
      return [step];
    case 'expectField': {
      const { locator } = await find(page, [step.how], step.text);
      for (let waited = 0; ; waited += 200) {
        const [value, state] = await Promise.all([step.value === undefined ? undefined : locator.inputValue().catch(() => undefined), step.state === undefined ? undefined : stateOf(locator, step.how)]);
        if ((step.value === undefined || value === step.value) && (step.state === undefined || state === step.state || (step.state === 'selected' && state === 'selected'))) return [step];
        if (waited >= 3_000) throw new FlowsError(step.value !== undefined ? `${step.text} holds "${value ?? ''}", not "${step.value}"` : `${step.text} is ${state ?? 'not in that state'}, not ${step.state}`);
        await page.waitForTimeout(200);
      }
    }
    case 'expectText':
      await page.getByText(step.text).first().waitFor({ timeout: 5_000 });
      return [step];
    case 'expectUrl':
      await page.waitForURL((url) => url.pathname === step.path || url.pathname + url.search === step.path, { timeout: 5_000 });
      return [step];
  }
}

export const q = (text: string) => JSON.stringify(text);
export const ENV = (text: string) => `FLOWS_${text.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
// The key a fill's value is kept under in flows.env: its own when two fields of one name held different values.
export const keyOf = (step: { text: string; key?: string }): string => step.key ?? ENV(step.text);

const CODE: Record<How, (text: string) => string> = {
  label: (text) => `page.getByLabel(${q(text)}, { exact: true })`,
  placeholder: (text) => `page.getByPlaceholder(${q(text)})`,
  name: (text) => `page.locator(${q(`[name=${q(text)}]`)})`,
  button: (text) => `page.getByRole('button', { name: ${q(text)}, exact: true })`,
  link: (text) => `page.getByRole('link', { name: ${q(text)}, exact: true })`,
  ...(Object.fromEntries(ROLES.map((role) => [role, (text: string) => `page.getByRole('${role}', { name: ${q(text)}, exact: true })`])) as Record<(typeof ROLES)[number], (text: string) => string>),
  text: (text) => `page.getByText(${q(text)}, { exact: true })`,
};

export function lineOf(step: Step, relative = false): string {
  switch (step.do) {
    case 'open':
      return relative ? `await page.goto(${q(step.path)});` : `await page.goto(base + ${q(step.path)});`;
    case 'wait':
      return `await page.waitForTimeout(${step.ms});`;
    case 'waitText':
      return `await page.getByText(${q(step.text)}).first().waitFor();`;
    case 'fill':
      return `await ${CODE[step.how](step.text)}.fill(${step.gen ? `generated.${step.gen.kind}` : step.secret ? `process.env.${keyOf(step)} ?? ''` : q(step.value)});`;
    case 'click':
      return `await ${step.within === undefined ? CODE[step.how](step.text) : CODE[step.how](step.text).replace(/^page\./, `page.locator(${q(SCOPE)}).filter({ hasText: ${q(step.within)} }).last().`)}${step.first === true ? '.first()' : ''}.click();`;
    case 'scroll':
      return step.to !== undefined ? `await page.getByText(${q(step.to)}).first().scrollIntoViewIfNeeded();` : `await page.mouse.move(640, 360); await page.mouse.wheel(0, ${wheelOf(step)}); await page.waitForTimeout(400);`;
    case 'hover':
      return `await ${CODE[step.how](step.text)}.hover();`;
    case 'press':
      return `await page.keyboard.press(${q(step.key)});`;
    case 'select':
      return `await ${CODE[step.how](step.text)}.selectOption({ label: ${q(step.value)} });`;
    case 'check':
      return `await ${CODE[step.how](step.text)}.${step.on ? 'check' : 'uncheck'}();`;
    case 'expectGone':
      return `await expect(page.getByText(${q(step.text)}).first()).toBeHidden();`;
    case 'expectField':
      return `await expect(${CODE[step.how](step.text)})${step.value !== undefined ? `.toHaveValue(${q(step.value)})` : step.state === 'unchecked' ? '.not.toBeChecked()' : step.state === 'selected' ? `.toHaveAttribute('aria-selected', 'true')` : '.toBeChecked()'};`;
    case 'expectText':
      return `await expect(page.getByText(${q(step.text)}).first()).toBeVisible();`;
    case 'expectUrl':
      return `await expect(page).toHaveURL((url) => url.pathname === ${q(step.path)} || url.pathname + url.search === ${q(step.path)});`;
  }
}

export const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const shown = (step: Step): string => (step.do === 'fill' && step.secret ? `fill ${step.text} with ****` : step.do === 'click' && step.first === true ? `${lineOf(step)}   // several matched: the first` : lineOf(step));

// The same step as a sentence, for a person (or Claude reading it aloud) rather than for the test file.
export function plain(step: Step): string {
  switch (step.do) {
    case 'open':
      return `Opened ${step.path}`;
    case 'wait':
      return `Waited ${step.ms >= 1000 ? `${step.ms / 1000} seconds` : `${step.ms} milliseconds`}`;
    case 'waitText':
      return `Waited for "${step.text}"`;
    case 'fill':
      return step.gen ? `Typed made-up ${step.gen.kind === 'text' ? 'text' : `${'aeiou'.includes(step.gen.kind[0] ?? '') ? 'an' : 'a'} ${step.gen.kind}`} into ${step.text}` : step.secret ? `Typed a saved value into ${step.text}` : `Typed "${step.value}" into ${step.text}`;
    case 'click':
      return `Clicked ${step.text}${step.within === undefined ? '' : ` on "${step.within}"`}${step.first === true ? ' (the first of several)' : ''}`;
    case 'scroll':
      return step.to !== undefined ? `Scrolled to "${step.to}"` : `Scrolled ${step.dir === 'top' ? 'to the top' : step.dir === 'bottom' ? 'to the bottom' : (step.dir ?? 'down')}`;
    case 'hover':
      return `Moved the mouse over ${step.text}`;
    case 'press':
      return `Pressed ${step.key}`;
    case 'select':
      return `Chose "${step.value}" in ${step.text}`;
    case 'check':
      return `${step.on ? 'Ticked' : 'Unticked'} ${step.text}`;
    case 'expectGone':
      return `Checked that "${step.text}" is not shown`;
    case 'expectField':
      return step.value !== undefined ? `Checked that ${step.text} holds "${step.value}"` : `Checked that ${step.text} is ${step.state === 'unchecked' ? 'not ticked' : step.state === 'selected' ? 'selected' : 'ticked'}`;
    case 'expectText':
      return step.auto === true ? `Checked the page heading "${step.text}"` : `Checked that "${step.text}" shows`;
    case 'expectUrl':
      return `Landed on ${step.path}`;
  }
}

// What went wrong, without Playwright's wording.
export function explain(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
  const none = /no single element on the page matches "(.+)" \(tried/.exec(text);
  if (none !== null) return `I can't find exactly one "${none[1]}" on this page.`;
  if (/Timeout \d+ms exceeded/.test(text) && /waitFor/.test(text)) return 'that text did not appear in time.';
  if (/net::ERR_CONNECTION_REFUSED/.test(text)) return 'the app is not reachable. Is it running?';
  return text;
}

// What the page offers, as a short paragraph.
export function describe(url: string, page: { fields: string[]; clickables: string[]; headings?: string[] }): string {
  const names = (list: string[]) => [...new Set(list)].slice(0, 25).join(', ');
  return `You are on ${new URL(url).pathname}. ${(page.headings ?? []).length > 0 ? `Headings: ${names(page.headings ?? [])}. ` : ''}${page.fields.length > 0 ? `Fields: ${names(page.fields)}. ` : ''}${page.clickables.length > 0 ? `Buttons and links: ${names(page.clickables)}.` : 'Nothing to click.'}`;
}
