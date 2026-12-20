import type { Flow } from '../model/flow.ts';

type Step = Flow['steps'][number];

// `flows run`: the API flows of an export, run against a live app as pass/fail cases. Flows itself still decides nothing
// here: every expectation comes from the flow (the status and fields of its `check`, the login it runs first, the errors
// the code can send). Three cases per flow:
//   happy            the example request answers the check's status and carries its fields
//   unauthenticated  the same request with no token answers 401 (only flows that run a login first)
//   bad-body         an empty body answers 400 (only flows whose request has a body, and only when writes are allowed)
// A request that changes data (POST, PUT, PATCH, DELETE) runs only with allowWrites; the caller checks the host is a test host.

export type Outcome = 'pass' | 'fail' | 'skip';
export type CaseKind = 'happy' | 'unauthenticated' | 'bad-body';
export type CaseResult = { flow: string; name: string; kind: CaseKind; outcome: Outcome; status?: number; note?: string };

export type RunInput = {
  baseUrl: string;
  flows: readonly Flow[];
  credentials?: { user: string; password: string };
  allowWrites: boolean;
  fetch?: typeof fetch; // for tests
  log?: (line: string) => void;
};

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Routes that end or change the login the run itself uses (log out, change the password or email, two-step settings, deleting
// the account): a run that called them would sign itself out or lock the member out, so they are never run.
const OWN_SESSION = /\/(auth\/(logout|logout-all|refresh|change-password|change-email|two-factor|reset-password|confirm-email-change)|users\/me\/(delete|deletion|account))(\/|$)/;
const dig = (value: unknown, path: string): unknown => path.split('.').reduce<unknown>((at, key) => (at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), value);

type Reply = { status: number; json: unknown };

async function send(run: typeof fetch, baseUrl: string, method: string, path: string, token: { header: string; value: string } | undefined, body: unknown): Promise<Reply> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token !== undefined) headers[token.header] = token.value;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await run(new URL(path, baseUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual' });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

const apiStep = (flow: Flow): Step | undefined => flow.steps.find((step) => step.kind === 'api' && step.enabled);

// The first id in a list answer: the answer's data, or the first array inside it.
export function firstId(json: unknown, param: string): string | undefined {
  const data = dig(json, 'data');
  const items = Array.isArray(data) ? data : data !== null && typeof data === 'object' ? Object.values(data).find(Array.isArray) : undefined;
  const first = Array.isArray(items) ? items[0] : undefined;
  if (first === null || typeof first !== 'object') return undefined;
  const found = (first as Record<string, unknown>).id ?? (first as Record<string, unknown>)[param];
  return typeof found === 'string' || typeof found === 'number' ? String(found) : undefined;
}

// What the app said was wrong, when it says: the error's code or message.
const why = (json: unknown): string => {
  const error = dig(json, 'error');
  const text = typeof error === 'string' ? error : typeof dig(error, 'message') === 'string' ? (dig(error, 'message') as string) : typeof dig(error, 'code') === 'string' ? (dig(error, 'code') as string) : '';
  return text === '' ? '' : `: ${text.slice(0, 80)}`;
};

export async function runApiFlows(input: RunInput): Promise<CaseResult[]> {
  const run = input.fetch ?? fetch;
  const log = input.log ?? (() => undefined);
  const byId = new Map(input.flows.map((flow) => [flow.id, flow]));
  const results: CaseResult[] = [];
  let token: { header: string; value: string } | undefined;
  let loginNote: string | undefined;

  const login = async (flow: Flow, session: NonNullable<Step['session']>): Promise<void> => {
    const target = session.token === undefined ? undefined : byId.get(flow.steps.find((step) => step.kind === 'subflow')?.subflow_ref ?? '');
    const request = target === undefined ? undefined : apiStep(target)?.request;
    if (input.credentials === undefined || request === undefined || session.token === undefined) return void (loginNote = 'no login credentials given (--as and the explorer.logins variables)');
    const fields = request.body?.fields ?? [];
    const body: Record<string, unknown> = { ...request.body?.example };
    for (const field of fields) {
      if (/mail|user/i.test(field.name)) body[field.name] = input.credentials.user;
      else if (/pass/i.test(field.name)) body[field.name] = input.credentials.password;
    }
    const reply = await send(run, input.baseUrl, request.method, request.path, undefined, body);
    const value = dig(reply.json, session.token);
    if (typeof value !== 'string') return void (loginNote = `login answered ${reply.status} with no ${session.token}`);
    token = { header: session.header ?? 'Authorization', value: session.scheme === undefined ? value : `${session.scheme} ${value}` };
  };

  const add = (flow: Flow, kind: CaseKind, outcome: Outcome, status?: number, note?: string) => {
    const entry: CaseResult = { flow: flow.id, name: flow.name, kind, outcome, ...(status === undefined ? {} : { status }), ...(note === undefined ? {} : { note }) };
    results.push(entry);
    log(`${outcome.padEnd(4)} ${kind.padEnd(15)} ${flow.name}${status === undefined ? '' : `  (${status})`}${note === undefined ? '' : `  ${note}`}`);
  };

  // The flow a session's login step runs is the setup of the others, not a case of its own.
  const setups = new Set(input.flows.flatMap((one) => one.steps.filter((step) => step.session !== undefined).map((step) => step.subflow_ref)));
  let tried = false;
  for (const flow of input.flows.filter((one) => one.kind === 'api' && one.enabled && !setups.has(one.id))) {
    const step = apiStep(flow);
    const request = step?.request;
    if (step === undefined || request === undefined) continue;
    const loginStep = flow.steps.find((one) => one.kind === 'subflow' && one.session !== undefined);
    const writes = WRITES.has(request.method);
    if (/\/webhooks\//.test(request.path)) {
      add(flow, 'happy', 'skip', undefined, 'a provider calls this with a signature the run cannot make');
      continue;
    }
    if (writes && OWN_SESSION.test(request.path)) {
      add(flow, 'happy', 'skip', undefined, 'would end or change the login the run uses');
      continue;
    }
    if (loginStep?.session !== undefined && !tried) {
      tried = true;
      await login(flow, loginStep.session);
    }
    if (writes && !input.allowWrites) {
      add(flow, 'happy', 'skip', undefined, `${request.method} changes data: needs --allow-writes on a test host`);
      continue;
    }
    if (loginStep !== undefined && token === undefined) {
      add(flow, 'happy', 'skip', undefined, loginNote ?? 'not logged in');
      continue;
    }

    // Path parameters: an id taken from the list route the flow names in its setup. No id, no case.
    let path = request.path;
    let missing: string | undefined;
    for (const param of path.match(/:\w+/g) ?? []) {
      const name = param.slice(1);
      const how = step.setup?.find((one) => one.param === name)?.list;
      const listPath = how?.replace(/^[A-Z]+\s+/, '');
      const id = listPath === undefined || listPath.includes(':') ? undefined : firstId((await send(run, input.baseUrl, 'GET', listPath, token, undefined)).json, name);
      if (id === undefined) missing = name;
      else path = path.replace(param, encodeURIComponent(id));
    }
    if (missing !== undefined) {
      add(flow, 'happy', 'skip', undefined, `no ${missing} to use: its list route returned none`);
      continue;
    }

    if ((request.body?.example_missing?.length ?? 0) > 0) {
      add(flow, 'happy', 'skip', undefined, `no valid example for ${request.body?.example_missing?.join(', ')}`);
      continue;
    }
    const wantStatus = (step.check?.kind === 'api' ? step.check.status : undefined) ?? 200;
    const body = request.body === undefined ? undefined : (request.body.example ?? {});
    const reply = await send(run, input.baseUrl, request.method, path, token, body);
    const fields = (step.check?.kind === 'api' ? step.check.fields : undefined) ?? [];
    const lacking = fields.filter((field) => reply.json === undefined || typeof reply.json !== 'object' || reply.json === null || !(field in (reply.json as object)));
    // A 403 the code can send, for a login that isn't allowed here (a Funder's room, an admin screen), is the guard working.
    if (reply.status === 403 && wantStatus !== 403 && step.errors?.some((error) => error.kind === 'api' && error.status === 403)) add(flow, 'happy', 'skip', 403, 'this login is not allowed here (another persona may be)');
    else if (reply.status !== wantStatus) add(flow, 'happy', 'fail', reply.status, `expected ${wantStatus}${why(reply.json)}`);
    else if (lacking.length > 0) add(flow, 'happy', 'fail', reply.status, `answer lacks ${lacking.join(', ')}`);
    else add(flow, 'happy', 'pass', reply.status);

    // optionalAuth routes answer a visitor too, so no 401 is expected of them.
    if (loginStep !== undefined && request.method === 'GET' && !/optionalAuth/.test(loginStep.claim)) {
      const bare = await send(run, input.baseUrl, request.method, path, undefined, undefined);
      add(flow, 'unauthenticated', bare.status === 401 ? 'pass' : 'fail', bare.status, bare.status === 401 ? undefined : 'expected 401 without a token');
    }
    if (request.body !== undefined && writes) {
      const bad = await send(run, input.baseUrl, request.method, path, token, {});
      if (bad.status === 403) add(flow, 'bad-body', 'skip', 403, 'this login is not allowed here');
      else add(flow, 'bad-body', bad.status === 400 ? 'pass' : 'fail', bad.status, bad.status === 400 ? undefined : 'expected 400 for an empty body');
    }
  }
  return results;
}

export function summary(results: readonly CaseResult[]): string {
  const count = (outcome: Outcome) => results.filter((one) => one.outcome === outcome).length;
  return `${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped`;
}
