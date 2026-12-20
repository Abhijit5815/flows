# Flows

Flows finds the **user flows and API flows** of an app ("User can sign in", "POST /orders") and turns them into
automated Playwright tests. Two ways in:

- **Scan** your repo: Flows reads the source (it never runs your code) and lists every flow, each step with the code
  behind it.
- **Tell it**: open the running app and say what to do, in your own words, typed or spoken. When the flow looks
  reusable, say "save it as checkout" and it becomes a regression test.

Supported for scanning: Next.js 14–16 (App Router) for the web app; Express 4/5 (including routing-controllers),
NestJS, and a Next.js app's own `app/**/route.ts` for the API (register that folder as an API too).

Flows needs Node.js 24.12 or newer and an installed Chrome, Edge or Playwright Chromium. It downloads nothing and
calls no AI service.

```bash
git clone https://github.com/Abhijit5815/flows.git && cd flows
npm install && npm run build && npm link
```

## Use it

```bash
cd my-app
flows init
flows repo add . --role web          # and: flows repo add ../api --role api
flows scan                           # the flows found in the code
flows ui                             # the flows and your saved tests, on one page
flows agent http://localhost:3000    # tell it what to do
```

| Command | What it does |
|---|---|
| `flows init`, `flows repo add <path> --role web\|api` | Set up the project (`.flows/config.json`). |
| `flows scan` | Find the flows in each repo's code. Run it again after changes: it says which flows are new or changed. |
| `flows show flows [--json]` | The flows, each step with its evidence, request fields, errors and selectors. |
| `flows ui` | One local page: the flows in plain words and the tests you have saved. |
| `flows agent <url> [--as <name>] [--auto]` | Open the app in a visible browser and tell it what to do (below). |
| `flows login <url> --as <name>` | Log in by hand once; `agent --as <name>` reuses the session. |
| `flows export [--format plan] [--out file]` | The flows as JSON, or as a Markdown test plan for Playwright's planner agents. |

## Telling the agent what to do

```
> go to slash login, type me at x dot test in the email box, hit sign in, then wait a couple of seconds
  I understood:
click Sign in; ...            <- shown in the box; fix it if it is wrong, clear it to skip, Enter to run
> make sure I see welcome back
> that looks like a reusable flow, save it as login
  saved flows-regression/login.spec.ts
```

- It understands how people talk (fillers, run-ons, "dot com", mis-hearings like "sine in") and does what you said in a
  visible browser. Anything it did not understand, you write as a command (`click Sign in`, `fill Email with a@b.c`,
  `expect Welcome back`) and it remembers that phrase. Corrections stay on your machine, in Flows' cache.
- Once it has been right 20 times running it suggests `--auto`, which runs what it is sure of and still asks about
  the rest.
- Each step that works is recorded. `save <name>` writes `flows-regression/<name>.spec.ts`, a Playwright test (your
  project needs `@playwright/test`; run `npx playwright test`). Passwords are never written to it: the test reads
  `FLOWS_<FIELD>` from the environment.
- The agent is not read-only: it does what you say, on the one site you started on.

## What a flow is

A flow has steps (open a page, fill and submit a form, call an API route, run another flow such as "Log in first").
Each step cites the file and line it comes from, and Flows checks every claim against the code. Flows that delete,
cancel or reset something are held for your say-so. `flows export` carries, per step: the request body's fields and
rules, an example body that passes them, the errors it can return, path parameters, how a session is carried, and
selectors.

## Develop

```bash
npm test         # unit tests and the answer keys in ground-truth/
npm run typecheck
```
