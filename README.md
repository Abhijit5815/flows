# Flows

Flows finds the **user flows and API flows** of an app ("User can sign in", "POST /orders") and turns them into
automated Playwright tests. Two ways in:

- **Scan** your repo: Flows reads the source (it never runs your code) and lists every flow, each step with the code
  behind it.
- **Tell it**: open the running app and say what to do in your own words: typed, or spoken to Claude (below). When the flow looks
  reusable, say "save it as checkout" and it becomes a regression test.

Supported for scanning: Next.js 14–16 (App Router) for the web app; Express 4/5 (including routing-controllers),
NestJS, and a Next.js app's own `app/**/route.ts` for the API (register that folder as an API too).

Flows needs Node.js 24.12 or newer and an installed Chrome, Edge or Playwright Chromium. It downloads nothing and
calls no AI service itself; when you talk to it through Claude, Claude is the one that listens and plans.

```bash
git clone https://github.com/Abhijit5815/flows.git && cd flows
npm install && npm run build && npm link
```

## Use it

```bash
cd my-app
flows scan                           # sets itself up: finds the Next.js / Express / NestJS apps here, then the flows
flows gaps                           # which flows your saved tests cover, which they don't
flows ui                             # the flows and your saved tests, on one page
flows agent http://localhost:3000    # tell it what to do
```

| Command | What it does |
|---|---|
| `flows init`, `flows repo add <path> --role web\|api` | Optional: `scan`, `ui` and `agent` register the apps in the folder (and subfolders up to two deep) themselves. Use these to point at one somewhere else. |
| `flows scan` | Find the flows in each repo's code. Run it again after changes: it says which flows are new or changed. |
| `flows show flows [--json]` | The flows, each step with its evidence, request fields, errors and selectors. |
| `flows heal [name]` | Replay your saved flows against the running app. A button or field that was renamed is found under its new name, and the flow and its test are rewritten. What it cannot fix is listed for a person. |
| `flows gaps` | Which found flows a saved flow covers (pages visited, buttons pressed, requests made), which are not covered, and pages your saved flows visit that the code doesn't have. |
| `flows ui` | One local page: the flows in plain words and the tests you have saved. |
| `flows agent <url> [--as <name>] [--auto] [--speak] [--claude]` | Open the app in a visible browser and tell it what to do (below). `--claude` starts a Claude of its own so you can talk to it from the browser itself (see "Stay in the browser"). |
| `flows mcp` | Let Claude (terminal or desktop) drive the agent as tools (see "Talk to it through Claude"). |
| `flows login <url> --as <name>` | Log in by hand once; `agent --as <name>` reuses the session. |
| `flows export [--format plan] [--out file]` | The flows as JSON, or as a Markdown test plan for Playwright's planner agents. |

## Telling the agent what to do

```
> go to slash login, type me at x dot test in the email box, hit sign in, then wait a couple of seconds
  I understood:
click Sign in; ...            <- shown in the box; fix it if it is wrong, clear it to skip, Enter to run
> make sure I see welcome back
> that looks like a reusable flow, save it as login
  saved e2e/login.spec.ts
  reused: LoginPage.login()
  ran it once: it passes
```

- It understands how people talk (fillers, run-ons, "dot com", mis-hearings like "sine in") and does what you said in a
  visible browser. Anything it did not understand, you write as a command (`click Sign in`, `fill Email with a@b.c`,
  `expect Welcome back`) and it remembers that phrase. Corrections stay on your machine, per project.
- Once it has been right 20 times running it suggests `--auto`, which runs what it is sure of and still asks about
  the rest.
- Each step that works is recorded, with the requests the app made when a button was pressed. `save <name>` writes
  `flows-regression/<name>.flow.json` (what was done) and a Playwright test made from it. If the project already has
  Playwright tests, the new one is written their way: its `test` import (a fixtures file, say), `.test.ts` or
  `.spec.ts`, its test folder, relative `goto`s, `test.describe`, and its page-object methods and helpers wherever one
  does what the recorded steps did. If `@playwright/test` is installed it is run once, and a test that fails is not
  kept. Passwords are never written to it: the test reads `FLOWS_<FIELD>`.
- It moves around a page like a person: `scroll down` (or `up`, `to the bottom`, `to <text>`), `hover Menu`,
  `press Enter`, `select Large in Size`, `check Remember me` / `uncheck ...`. Say them any way you like ("scroll down a
  bit", "tick the remember me box").
- Choosing is a checkpoint too: a selected option, a ticked box, a chosen radio or an opened tab each adds a check
  of the state it left, so the saved test fails if the control ever stops holding it. "A bit" of scrolling is about
  300 pixels, "a lot" about 1600.
- Saved tests verify things. `expect Welcome` (text is shown), `expect no Loading` (it is gone) and `expect url /home`
  become assertions, and a page a click leads to gets its address and its main heading checked without being asked.
  Ask Claude to check what a user would check, and it adds them.
- `look` lists the page's headings, fields and buttons, so you (or Claude, below) can plan the next step. Flows itself
  plans nothing.
- It keeps improving on the project it is pointed at. Per project it remembers your corrected phrases and where each
  link you clicked led ("go to explore ideas" then works from any page). When the code has moved since the last session
  it says so and points at `flows heal`. Everything is learned by rules from what you did, not by a model, and kept on
  your machine.
- The agent is not read-only: it does what you say, on the one site you started on.

## What a flow is

A flow has steps (open a page, fill and submit a form, call an API route, run another flow such as "Log in first").
Each step cites the file and line it comes from, and Flows checks every claim against the code. Flows that delete,
cancel or reset something are held for your say-so. `flows export` carries, per step: the request body's fields and
rules, an example body that passes them, the errors it can return, path parameters, how a session is carried, and
selectors.

## Talk to it through Claude

Voice goes to Claude (terminal or desktop), Claude plans, and Flows is the tool that acts and answers in plain sentences.
Flows has no microphone and no model of its own: speech-to-text is Claude's job.

```bash
cd my-app
flows setup        # once: connects Claude in this folder to Flows (it runs `claude mcp add flows ...` for you
                   # and adds the skill sheet to .claude/skills/flows)
```

Then say "open the app, log in as Ananya, open Explore Ideas, and save that as a flow". Claude calls these tools:

| Tool | What it does |
|---|---|
| `start` | Open the app in a visible browser and say what is on the page. |
| `do` | Do something: `say` (what the person said, acted on only when Flows is sure) or exact `commands`. A correction teaches Flows the phrase. |
| `look` | The page's headings, fields, buttons and links, and the start of its text. |
| `save` | Write the recorded steps as a test in the project's own Playwright style, and run it once. |
| `heal`, `gaps` | The same as the commands above. `heal` replays flows for real, so it asks which flows (or "all") first. |
| `end` | Close the browser. |

Flows never overwrites a test it did not write, only types `$FLOWS_*` secrets into password fields, and will not
guess at a button whose full name says delete, remove, pay and the like.

`flows agent <url> --speak` reads replies aloud with the OS voice instead.

## Stay in the browser

`flows agent <url> --claude` opens the app with the Flows panel and starts a Claude for you in the background (your own
`claude` command and login; Flows holds no model or key). Type in the panel's box, or dictate into it with your computer's
dictation (macOS: the dictation key; Windows: Win+H), and that Claude drives the very window you are watching and answers
in the panel (add `--speak` to hear the answers). The **Claude / Commands** button in the panel switches to typing exact
commands. You never need the terminal. It is a separate Claude conversation from any other you have open, and each
request is billed to your Claude account like any other.

## Test data

A test never holds the values you typed. Two kinds:

- **Yours: passwords, and who you log in as.** They live in `flows.env` in the project, plain `KEY=value` lines that are
  added to `.gitignore` the first time. The saved flow and the test hold only the key (`process.env.FLOWS_EMAIL`).
  Flows lists the keys in `flows.env.example` (no values) so someone cloning the repo knows what to fill in. Write
  `fill Password with ?` and, if the value is not known yet, the Flows box in the browser asks for it, masked: it goes to
  the page and `flows.env` and never to the chat or Claude. A value you type outright (`fill Email with me@x.test`) is
  moved into `flows.env` too. Another file for another environment: `FLOWS_ENV_FILE=flows.staging.env`.
  The saved test loads `flows.env` itself (Playwright does not read env files), so `npx playwright test` just works.
  Two different values for fields of one name (a sign-up email, then a login email) get keys of their own
  (`FLOWS_EMAIL`, `FLOWS_EMAIL_2`).
- **Made up by Flows: a new email, a name, a number.** `fill Email with {email}` (also `{name}`, `{phone}`, `{text}`,
  `{number}`, `{date}`, `{password}`; or say "a random email"). The value fits the field (type, `maxlength`, `min`/`max`),
  carries a `flows` marker and uses the reserved `example.test` domain, so nothing is sent to a real address. The test
  makes a fresh value on every run, and one kind is one value within a flow (sign up with it, then log in with it).
  Each run leaves such rows in the app's database: use a local or test database, and clear them out now and then.
  `FLOWS_MARKER=off` drops the `flows` word from the values (they stay unique, but are harder to find).

Text you only check on screen ("Welcome back") stays as written: it is an expectation, not data.

Controls are found by label, button, link, or ARIA role (radio, tab, menu item, checkbox, option, switch), and
said loosely ("account menu" finds "Account menu VC").

## Try it

`npm run poc` starts a small demo shop and the agent in a temporary project. The floating panel (Alt+T to type) shows
what Flows understood and runs it on Enter.

## Develop

```bash
npm test         # unit tests and the answer keys in ground-truth/
npm run typecheck
```
