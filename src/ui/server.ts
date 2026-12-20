import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Project } from '../config/project.ts';
import { loadFlows } from '../engine/store.ts';
import { flowViews } from '../engine/views.ts';

export type Ui = { url: string; close(): Promise<void> };

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// The tests saved by "flows agent": flows-regression/<name>.spec.ts.
export const savedTests = (project: Project): string[] => {
  const dir = join(project.root, 'flows-regression');
  return existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.spec.ts')).sort() : [];
};

// One page, no script: what Flows found in the code, in plain words, and the tests you have saved. It only reads, and
// listens on this machine alone; a request that names another host (a web page trying to reach it) is refused.
export function page(project: Project): string {
  const flows = project.config.repos.flatMap((repo) => loadFlows(project, repo)?.flows ?? []).filter((flow) => flow.enabled && flow.status !== 'rejected');
  const tests = savedTests(project);
  const body = flows.length === 0 ? '<p>No flows yet. Run <code>flows scan</code>, or <code>flows agent &lt;url&gt;</code> and tell it what to do.</p>' : flowViews(flows).map((flow) => `<details><summary>${escape(flow.name)}</summary><pre>${escape(flow.steps.join('\n'))}</pre></details>`).join('');
  return (
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Flows · ${escape(project.config.name)}</title>` +
    '<style>body{font:16px/1.5 system-ui;max-width:48rem;margin:2rem auto;padding:0 1rem}summary{cursor:pointer;padding:.3rem 0}pre{white-space:pre-wrap;background:#f4f4f5;padding:.7rem;border-radius:6px;font-size:13px}@media(prefers-color-scheme:dark){body{background:#18181b;color:#e4e4e7}pre{background:#27272a}}</style>' +
    `<h1>${escape(project.config.name)}</h1><h2>Flows (${flows.length})</h2>${body}<h2>Saved tests (${tests.length})</h2>` +
    (tests.length === 0 ? '<p>None yet. In <code>flows agent</code>, say "save it as &lt;name&gt;".</p>' : `<ul>${tests.map((test) => `<li><code>${escape(test)}</code></li>`).join('')}</ul>`)
  );
}

export async function startUi(project: Project, port = 0): Promise<Ui> {
  const server = createServer((req, res) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== '127.0.0.1' && host !== 'localhost') return void res.writeHead(403).end('forbidden');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(project));
  });
  await new Promise<void>((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => server.close(() => done())) };
}
