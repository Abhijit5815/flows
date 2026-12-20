import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Project } from '../config/project.ts';

// Test logins the app's own code already names (seed scripts, fixtures, e2e helpers), so "log in with seed data"
// needs nothing typed. Only addresses on test-only domains: a real person's address in the code is never offered.
const TEST_EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.(?:test|example|invalid|local|localhost)\b|[\w.+-]+@example\.(?:com|org|net)\b/gi;
const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.flows', 'flows-regression']);
// Only where real test accounts live: seed and persona files, then e2e helpers and fixtures. A unit test's made-up
// address (asha@example.test) is not an account.
const weight = (path: string): number => (/seed|persona/i.test(path) ? 20 : /e2e|helper|fixture/i.test(path) ? 5 : 0);

export function knownLogins(project: Project, limit = 12): string[] {
  const found = new Map<string, number>();
  let files = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || files > 800) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) walk(path, depth + 1);
      } else if (/\.(ts|tsx|js|mjs|json|sql)$/.test(entry.name) && weight(path) > 0 && statSync(path).size < 200_000) {
        files++;
        for (const email of readFileSync(path, 'utf8').match(TEST_EMAIL) ?? []) found.set(email.toLowerCase(), (found.get(email.toLowerCase()) ?? 0) + weight(path));
      }
    }
  };
  // The project, its repos, and the git folder around each (the seed scripts often sit above the apps).
  const around = (dir: string): string => {
    for (let here = dir; dirname(here) !== here; here = dirname(here)) if (existsSync(join(here, '.git'))) return here;
    return dir;
  };
  const roots = [project.root, ...project.config.repos.map((repo) => resolve(project.root, repo.path))];
  for (const root of new Set([...roots, ...roots.map(around)])) if (existsSync(root)) walk(root, 0);
  // The app's own test domain is the one whose accounts sit in the seed and persona files (not a unit test's stray address).
  const domainOf = (email: string) => email.split('@')[1] ?? '';
  const crowd = new Map<string, number>();
  for (const [email, score] of found) crowd.set(domainOf(email), (crowd.get(domainOf(email)) ?? 0) + score);
  return [...found].sort((a, b) => (crowd.get(domainOf(b[0])) ?? 0) - (crowd.get(domainOf(a[0])) ?? 0) || b[1] - a[1]).slice(0, limit).map(([email]) => email);
}
