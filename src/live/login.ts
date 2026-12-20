import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import { projectDataDir, type Project } from '../config/project.ts';
import { FlowsError } from '../shared/errors.ts';
import { launchBrowser, newContext } from './browser.ts';

// The person logs in themselves, once, and the session is kept locally for "flows agent --as <name>". Flows invents no
// credentials.

// A saved session can sign someone in, so it lives in the cache, never in .flows/, and is never exported or printed.
export const sessionFile = (project: Project, name: string): string => {
  if (!/^[\w-]+$/.test(name)) throw new FlowsError(`a login name is letters, digits, - and _, not "${name}"`);
  return join(projectDataDir(project), 'sessions', `${name}.json`);
};

// Owner-only where the OS has POSIX modes; on Windows the user folder's own permissions apply.
export async function saveSession(context: BrowserContext, file: string): Promise<void> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  await context.storageState({ path: file });
  try {
    chmodSync(file, 0o600);
  } catch {
    // no POSIX modes here (Windows)
  }
}

// `flows login`: a visible browser at the URL, where the person logs in; when they say they're done, the session is
// saved for `flows agent --as`. Nothing is blocked here: the person is the one acting.
export async function loginByHand(url: string, file: string, configured: string | undefined, done: () => Promise<void>): Promise<void> {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new FlowsError('there is no display to open a browser on');
  }
  const { browser } = await launchBrowser(configured, false);
  try {
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.goto(url);
    await done();
    await saveSession(context, file);
  } finally {
    await browser.close();
  }
}
