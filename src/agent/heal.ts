import type { Page } from 'playwright-core';
import type { Project } from '../config/project.ts';
import { launchBrowser, newContext } from '../live/browser.ts';
import { gitState } from '../ingest/gitstate.ts';
import { ENV, perform, shown, type Step } from './agent.ts';
import { loadSite, saveSite } from './knowledge.ts';
import { snapshotOf } from './session.ts';
import { loadRecorded, saveFlow, type Recorded, type Runner } from './suite.ts';
import { loadEnv } from './testdata.ts';
import { ground } from './understand.ts';

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

// The page's name for what a step used to call "text": a close spelling (what live speech accepts), else the one name
// sharing at least half its words and clearly more than any other ("Add to cart" -> "Add to basket").
function renamed(text: string, names: readonly string[]): string | undefined {
  const close = ground(text, names);
  if (close.how !== 'unknown') return close.text;
  const mine = words(text);
  const ranked = [...new Set(names)]
    .map((name) => ({ name, value: [...words(name)].filter((word) => mine.has(word)).length / new Set([...mine, ...words(name)]).size }))
    .sort((a, b) => b.value - a.value);
  const [best, next] = ranked;
  return best !== undefined && best.value >= 0.5 && (next === undefined || best.value - next.value >= 0.15) ? best.name : undefined;
}

// Saved flows against the app as it is now. Each is replayed; a step that no longer finds its button or field is
// tried again under the closest name the page has today ("Add to cart" became "Add to basket"), and when that works
// the flow and its test are rewritten. What cannot be repaired is said, with the step, and left alone. Nothing here
// guesses past a name: a page that is gone, or text that is no longer shown, is a change a person has to look at.
export type Healed = { name: string; status: 'fine' | 'healed' | 'broken' | 'skipped'; changes: string[]; why?: string };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

async function replay(page: Page, saved: Recorded): Promise<{ steps: Step[]; changes: string[]; broke?: string }> {
  const steps: Step[] = [];
  const changes: string[] = [];
  for (const step of saved.steps) {
    try {
      steps.push({ ...(await perform(page, step, saved.origin))[0], ...(step.do === 'click' && step.calls !== undefined ? { calls: step.calls } : {}) } as Step);
      continue;
    } catch (error) {
      if (step.do !== 'click' && step.do !== 'fill') return { steps, changes, broke: `${shown(step)}: ${message(error)}` };
      const here = await snapshotOf(page);
      const found = renamed(step.text, step.do === 'fill' ? here.fields : here.clickables);
      if (found === undefined || found === step.text) return { steps, changes, broke: `${shown(step)}: ${message(error)}` };
      const patched = { ...step, text: found } as Step;
      try {
        steps.push({ ...(await perform(page, patched, saved.origin))[0], ...(patched.do === 'click' && patched.calls !== undefined ? { calls: patched.calls } : {}) } as Step);
        changes.push(`${step.do} "${step.text}" is now "${found}"`);
      } catch (again) {
        return { steps, changes, broke: `${shown(step)}: ${message(again)}` };
      }
    }
  }
  return { steps, changes };
}

export async function healFlows(project: Project, opts: { names?: readonly string[]; show?: boolean; run?: Runner; log?: (line: string) => void } = {}): Promise<Healed[]> {
  const log = opts.log ?? (() => undefined);
  loadEnv(project.root);
  const all = loadRecorded(project).filter((saved) => opts.names === undefined || opts.names.length === 0 || opts.names.includes(saved.name));
  const out: Healed[] = [];
  if (all.length === 0) return out;
  const { browser } = await launchBrowser(project.config.browser, opts.show !== true);
  try {
    for (const saved of all) {
      // The password was never saved with the flow: it comes from the environment, as it does in the test.
      const missing = saved.steps.flatMap((step) => (step.do === 'fill' && step.secret && process.env[ENV(step.text)] === undefined ? [ENV(step.text)] : []));
      if (missing.length > 0) {
        out.push({ name: saved.name, status: 'skipped', changes: [], why: `${[...new Set(missing)].join(', ')} not set` });
        continue;
      }
      const withSecrets: Recorded = { ...saved, steps: saved.steps.map((step) => (step.do === 'fill' && step.secret ? { ...step, value: process.env[ENV(step.text)] ?? '' } : step)) };
      const page = await (await newContext(browser)).newPage();
      log(`  replaying "${saved.name}"...`);
      const { steps, changes, broke } = await replay(page, withSecrets);
      await page.context().close();
      if (broke !== undefined) out.push({ name: saved.name, status: 'broken', changes, why: broke });
      else if (changes.length === 0) out.push({ name: saved.name, status: 'fine', changes });
      else {
        const rewritten = await saveFlow(project, saved.name, steps, saved.origin, opts.run);
        out.push({ name: saved.name, status: 'healed', changes: [...changes, `test rewritten (${rewritten.lines.at(-1)?.trim() ?? 'done'})`] });
      }
    }
  } finally {
    await browser.close();
  }
  const site = loadSite(project, all[0]?.origin ?? '');
  site.healed += out.filter((each) => each.status === 'healed').length;
  // Checked against the code as it is now, so the next session does not say the code moved again.
  const now = gitState(project.root);
  if (now !== undefined) site.head = now.commit;
  if (site.origin !== '') saveSite(project, site);
  return out;
}
