---
name: flows
description: Find the user (UI) and API flows of this app from its source with the Flows CLI, drive the running app by what the user says and save the flow as a Playwright regression test. Use when the user asks for the app's flows, wants a flow tested, or wants to record one.
---

# Flows

If `flows` isn't on the PATH, run it as `node <flows checkout>/src/cli/main.ts`.

1. `flows scan` sets the project up itself (it finds the apps in the folder); `flows repo add <folder> --role web|api` only to point at another.
2. `flows scan` finds the flows from source; `flows show flows` lists them, each step with the code behind it;
   `flows ui` shows them and the saved tests on a page.
3. **Preferred, when Flows is registered as MCP tools** (`claude mcp add flows -- node <flows checkout>/src/cli/main.ts mcp`,
   run from the project): use the tools `start`, `do`, `look`, `save`, `heal`, `gaps`, `end`. The user speaks (or types) to you; you plan and
   call them; Flows drives a visible browser. Call `look` before guessing names, send exact `commands` to `do`, and answer in one to
   three short plain sentences, because your reply may be read aloud. Speech transcripts mishear ("sine in"): use the page's real names.
   For a password or who the user logs in as, write `fill Password with ?`: Flows uses the value in `flows.env`, or asks the user to type it in a masked box in the browser (never ask for or say it). To make data up write `fill Email with {email}` (`{name}` `{phone}` `{text}` `{number}` `{date}` `{password}`).
   Otherwise, to record a flow by what the user says: run `flows agent <url>` (optionally `--as <login>` after
   `flows login <url> --as <login>`), turn what the user says into its commands one per line
   (`open /login`, `fill Email with a@b.c`, `click Sign in`, `wait 2`, `wait for Welcome`, `expect Welcome back`,
   `look` (lists the page's fields and buttons: use it to plan), `save <name>`, `undo`, `quit`) and read its replies. A line that fails is not recorded, so say so and ask.
   `save <name>` writes the test in the project's own Playwright style, reusing its page objects. Never put a password in a command: the saved test reads it
   from `FLOWS_<FIELD>`.
   `flows gaps` says which found flows no saved flow covers: record those next.
4. `flows export --format plan` writes the flows as a test plan Playwright's planner and generator read.

The agent is not read-only. Do not point it at a site the user has not named, and tell the user before an action that
writes.
