// Try it: npm run poc   (then talk or type in the pill that appears in the browser)
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initProject, loadProject } from '../src/config/project.ts';
import { runAgent } from '../src/agent/session.ts';
import { startDemo } from './demo-app.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(tmpdir(), 'flows-poc-project');
if (!existsSync(root)) cpSync(join(here, 'project'), root, { recursive: true });
if (!existsSync(join(root, '.flows'))) initProject(root, 'poc');
if (!existsSync(join(root, 'node_modules'))) {
  console.log('First run: installing Playwright into the try-out project (a few seconds)...');
  spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
}
process.env.FLOWS_PASSWORD ??= 'demo'; // the demo shop accepts any password; real apps get theirs from the environment
const demo = await startDemo(4173);
console.log(`\nDemo shop: ${demo.url}\nYour Playwright project: ${root}  (saved tests land in e2e/)\n`);
await runAgent(loadProject(root), `${demo.url}/login`);
demo.close();
