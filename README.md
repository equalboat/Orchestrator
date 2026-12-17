# Orchestrator

A model-routed coding-agent harness for the Mac. Each task gets its own git worktree and branch,
so agents never touch your main checkout or each other. Choose a **task type**, then use the
**model** and **reasoning** dropdowns beside it to decide exactly what runs that task.

## What it does

- Add a repository from your Mac, or clone one from GitHub (`owner/repo`).
- Start a task with a prompt, task type, model, and reasoning level.
- Watch each agent work live, send follow-ups, stop it.
- Review the changes as a diff, push the branch, and open a pull request (draft by default).
- Save a routing table: each task type has a default model + reasoning level. Override it for
  any individual task without changing the saved default.
- Connect a private phone / remote link over Tailscale. Your iPhone and other Macs see the same
  repos, tasks, and routing table.

It uses your existing OpenCode logins and `gh` login. No API keys live in this repo or in
Orchestrator's own state. The app runs locally, but hosted coding agents send prompts, selected
code and tool results to their configured providers. Git pushes, PRs and agent network activity
may also transmit data. Worktrees are not security sandboxes; avoid sensitive data and credentials.

## Model routing

**New task → Task type / Model / Reasoning.** Changing the task type fills in its saved default.
You can still change the model or reasoning for that one task.

**Sidebar → Model routing…** edits the saved defaults. You can rename rows, add task types,
remove them, and pick a different model or any reasoning level that the model supports. The order
is the order the starter table was created with; drag-and-drop is not needed. Drag the lower-right
corner to make the routing window taller (the height is remembered), or use Up/Down arrows on the
handle; Home or a double-click resets its height.

The starter routes include the two examples from the original brief:

| Task type | Default model | Reasoning |
| --- | --- | --- |
| Orchestrator | GPT-6.3 Astra | Max |
| Architecture & planning | GPT-6.3 Astra | Extra high |
| Implementation | GPT-6.3 Astra | High |
| Debugging | Claude Opus 5.5 | High |
| Code review | Claude Opus 5.5 | High |
| Frontend & UI | Claude Sonnet 5.5 | High |
| Backend & APIs | DeepSeek V4 Pro | High |
| Tests & QA | Claude Sonnet 5.5 | High |
| DevOps & release | Claude Opus 5.5 | High |
| Research | Gemini 4 Neon | High |
| Financial analysis | Gemini 4 Neon | High |
| Math | Gemini 4 Neon | High |
| Accounting | Gemini 4 Neon | High |
| Tax | Gemini 4 Neon | High |
| Quick edits | DeepSeek V4.1 Flash | Low |
| Data analysis | DeepSeek V4 Pro | High |

Reasoning names are the real provider variants, not one universal scale: **None**, **Low**,
**Medium**, **High**, **Extra high**, **Max**, **Ultra**. The dropdown only offers levels the
selected model supports. For example, OpenAI GPT-6.x offers Low–Max, Gemini 4 Neon offers
Low–Extra high, and DeepSeek offers None/Low/High/Max. The catalog lives in
[`model-catalog.js`](./model-catalog.js) and is the single place to add models or adjust the
starter routes.

## Provider settings

**Sidebar → Settings…** opens the provider connection page. It shows the account status for each
supported provider and lets you add or remove a connection without editing config files:

- **OpenAI** — sign in with ChatGPT, or add an OpenAI API key.
- **Claude** — connect the Claude Code login installed on the Mac. If Claude Code is not signed in,
  the page can open Terminal with `claude auth login`; return and connect the existing login.
- **Google Gemini**, **DeepSeek**, **OpenCode Go** — add an API key.
- **OpenCode** — sign in with your OpenCode account, or add an OpenCode API key.

Sign-in uses OpenCode's integration flow: clicking a sign-in button opens an authorization attempt
and the page polls until it completes. Some providers ask for a code or redirect URL; the page
shows the appropriate field. Closing the settings dialog cancels a pending attempt.

API keys are sent from the local settings page straight to the local OpenCode integration API,
which stores them in its own credential store alongside `opencode auth login`. Orchestrator never
returns saved keys to the browser or writes them into its state file. Connected account rows show
only their labels and can be disconnected. These are the same credentials used by **Model routing**
when tasks run through `opencode`.

The **OpenCode** card manages your OpenCode account as well. It currently exposes no
`opencode/*` models for this account (`opencode models` lists none), so that connection is
available for account management but does not add a new model to the task dropdown by itself. If
your plan later exposes `opencode/*` models, add their IDs to `model-catalog.js` to make them
selectable. A `needs_auth` connection reported by OpenCode is shown as **Needs sign-in** rather
than Connected, and environment-provided credentials are shown alongside saved credentials.

## How models are connected

New tasks run through the installed **OpenCode CLI**:

```
opencode run --format json --model <provider/model>#<variant> ...
```

OpenCode is already the account hub for this setup. Its model picker shows these provider groups:

| Provider group | Account | Example IDs |
| --- | --- | --- |
| `openai` | ChatGPT/Codex subscription | `openai/gpt-6.3-astra` |
| `claude-agent` | Claude Code login | `claude-agent/opus` |
| `google` | Gemini API key | `google/gemini-4-neon` |
| `deepseek` | DeepSeek API key | `deepseek/deepseek-v4-pro` |
| `opencode-go` | OpenCode Go subscription | `opencode-go/kimi-k3.1-pro` |
| `opencode` | OpenCode account or API key | IDs shown by `opencode models` for your plan |

To refresh or verify what OpenCode can actually reach:

```
opencode models
```

If a new model appears there, add its `provider/model` ID, display name, and supported variants to
`model-catalog.js`. The exact variant IDs can be read from OpenCode's model picker or its model
catalog; an invalid variant will be rejected rather than silently downgraded.

Orchestrator sends exactly the model and reasoning level you pick. It does not silently fall back
to another provider or spend an API key you did not select. If a provider rejects a call (for
example, its usage limit is exhausted), the task shows **Failed** and the provider's message in
Output; pick a different model and start a new task.

The old native Claude Code and Codex paths are still supported for existing tasks and the legacy
`agents: ["claude", "codex"]` API. They are not shown in the new task dialog; every new task uses
OpenCode so routing is consistent.

## Proposed next direction

See [provider routing and T3 evaluation](docs/provider-routing.md) for the original T3 evaluation,
cost-aware routing proposal and hook inventory. `t3.json` adds worktree and test settings for this
repository when opened in T3. Orchestrator now implements local model routing; T3 is an upstream
evaluation, not a dependency of this app.

## Install on an M6 Mac

1. Open `Orchestrator-1.2.0-M6.dmg` and drag **Orchestrator** into **Applications**.
2. Open **Orchestrator** from Applications and eject the disk image.
3. Install and sign in to the command-line tools you plan to use. The DMG bundles Node.js. Git is
   available through Apple's Command Line Tools (`xcode-select --install`). GitHub actions use
   `gh auth login`. New tasks use OpenCode and the provider you choose in **Settings…**; **AI
   Review** needs Codex.

The local build is ad-hoc signed. A downloaded copy may require a one-time approval in **System
Settings → Privacy & Security → Open Anyway**.

## Build from source

1. These commands should work in Terminal:
   - `node --version` (18 or newer)
   - `gh auth status`
   - `opencode models` (should list your OpenAI, Claude Agent, Google, DeepSeek and OpenCode Go models)
   - `git --version`
2. Open **Settings…** in Orchestrator to connect a provider by sign-in or API key, then verify with
   `opencode models`. `opencode auth login` still works as a terminal fallback. No keys are copied
   into this repository.
3. From this folder:
   ```
   bash build-app.sh
   ```
   That builds **Orchestrator.app** in `~/Applications` and opens it. The app runs `node server.js`.
4. Without the Mac app: `node server.js --open` opens the same thing in your browser. Ctrl-C stops it.

Run `bash build-app.sh` again whenever you change the code. The development build uses the
Terminal's Node.js and PATH. To build the drag-to-install DMG with the bundled arm64 runtime, run
`bash build-app.sh --dmg` with a Swift toolchain that supports `apple-m6`. The disk image goes in
`dist/`.

On this machine OpenCode's catalog currently includes GPT-6.3 Astra (with `max`), Claude Opus,
Sonnet and Fable, Gemini 4 Neon, DeepSeek V4 Pro/Flash, and OpenCode Go models.

### First task

1. Add a repository (local folder or GitHub `owner/repo`).
2. Press **New task**.
3. Pick a task type — e.g. **Financial analysis** applies Gemini 4 Neon + High.
4. Change the model/reasoning if needed, write a prompt, and press **Start**.
5. Use the **Changes** tab to review, then **Push & open PR**.

**AI Review** sends your task prompt and code diff to a fresh, read-only Codex session. Enable
automatic reviews when creating a task, or select **Run AI review** on an existing task.
Orchestrator remembers the new-task preference for that repository. Review results explain any
suggested fixes or remaining uncertainty before you choose to open a PR. A review covers the code
diff; check **Output** for tests the coding agent ran. Orchestrator reuses a completed review if
the diff is unchanged and asks you to review again or confirm an override before pushing a changed
or flagged diff.

**Push & open PR** stages task changes, pushes `orch/<task-name>` and opens the PR into the
starting branch. The PR body starts blank and the app's commit message uses the title.

## Safety modes

With **Full auto** off (the default), an OpenCode task gets a generated safe config:
`~/.orchestrator/opencode-safe.json`, a dedicated `orchestrator-safe` agent, and an inline copy of
the same policy. That default-deny allowlist lets the agent read/search/edit inside its worktree,
but blocks `shell`, external directories, network tools, subagents, Code Mode, browser tools, and
OpenCode's own worktree/session management. Repository-level OpenCode config is disabled for these
runs so a repo cannot loosen the policy. This is a tool-policy restriction, not an OS-level sandbox
or a secret-safe environment; allowed search tools can still surface content in the worktree.

With **Full auto** on, OpenCode runs with `--auto` and without the safe config, so it can run
commands and use its tools without asking. Use that only for tasks/repos you trust.

Ignored `.env` files in the repo root are copied into each task worktree so projects can run.
The app records the copied names, excludes them from staging, and refuses to push if one appears
in the index or in the task's commit history.

## From your iPhone or another Mac (Tailscale)

Use one Mac as the **host**. It runs the agents and owns the repos; your other Macs and iPhone
are control surfaces that open its private link. This is the recommended setup for the existing
Tailscale devices.

1. Connect Tailscale on the host Mac (menu bar Tailscale icon → connect).
2. Start Orchestrator. Once Tailscale is running, the sidebar shows **Phone / remote link…**.
   The server automatically detects the host's Tailscale IPv4 address through Tailscale's bundled
   CLI. If Tailscale is still starting, it retries every 15 seconds.
3. Click **Phone / remote link…**, copy the link, and open it once on the iPhone or other Mac
   (both signed in to the same tailnet). Tailscale handles the encrypted network; the link adds a
   one-year HttpOnly cookie so the device does not have to paste the key again.
4. Unlocked devices share the same tasks, repos, and routing table. Host-only actions such as
   **Show in Finder** and **Open in VS Code** are hidden on remote clients and refused by the server.

The remote listener binds only to the Tailscale address, not to Wi-Fi or all interfaces. The local
UI stays on `127.0.0.1`. The access key is stored at
`~/.orchestrator/remote-access.key` with mode `0600`; treat the link like a password — anyone who
has it and can reach the host can control your tasks. To rotate it, quit Orchestrator, delete that
file, reopen the app, and copy the new link. Set `ORCH_NO_REMOTE=1` (or run with `--no-remote`) to
disable remote access. `ORCH_TAILSCALE_IP` and `ORCH_TAILSCALE_DNS` override automatic discovery
for unusual network setups.

The host must be powered on and awake for the link to work. Remote Macs do not run agents locally
in this version; they control the host. A coordinator with separate worker Macs is a later step.

## Where things live

- `~/.orchestrator/` holds the task list and routes in `state.json`, logs in `logs/`, and
  worktrees in `worktrees/`.
- `~/.orchestrator/app.log` has the server log if something goes wrong.
- `~/.orchestrator/remote-access.key` is the private-link secret (mode `0600`).
- The app picks its own local port and shuts everything down, including running agents, when you
  quit. It remembers the last port and falls back to a fresh one if it is busy.
- A single Orchestrator server can use a given data directory at a time.

## Tests

```
node test/run-tests.js
```

Runs the end-to-end API test with stand-in Claude/Codex/OpenCode agents, a fake GitHub account,
and a simulated Tailscale listener. It covers routing persistence, per-task selection, OpenCode
JSON events, provider sign-in/API-key/disconnect flows, full-auto behavior, session resume, and
the private-link gate. It also covers AI review and stale-report overrides, environment-file
protection, deletion during setup, and the single-server data-directory lock.

Optional UI check (needs `jsdom` installed in the project or `NODE_PATH`):

```
npm install --no-save jsdom
node test/ui-test.js "$PWD"
```

## Low-cost local harness slice

The project-agnostic, budgeted runner lives in [`harness/lowcost/`](./harness/lowcost/README.md).
It runs only with a mocked provider and synthetic fixtures in this slice; it is not wired into the
Orchestrator server or UI yet, and it never pushes, opens PRs, merges, or deploys.

```sh
node harness/lowcost/cli.js demo
node --test harness/lowcost/tests/lowcost.test.js
```

The demo runs two small fixture repos with different fixed test commands and checks a zero-call
no-op, a routine fix with no reviewer, a budget stop, a plan-mode write denial, and a resume that
skips completed work. Per-project caps cover calls, input/output tokens, elapsed time, and
estimated spend where prices are supplied; the full rules and current limits are in
[`harness/lowcost/README.md`](./harness/lowcost/README.md).

## Files

- `server.js` — HTTP API, task/worktree lifecycle, OpenCode + native adapters, AI review, Tailscale remote gate
- `model-catalog.js` — model list, reasoning variants, starter routing table
- `provider-settings.js` — provider labels, descriptions, and the shaped settings response
- `harness/` — first local, dry-run Twillor workflow slice; see [`harness/README.md`](harness/README.md)
- `harness/lowcost/` — project-agnostic budgeted runner, mocked demo, two Node fixture repos, and tests; see [`harness/lowcost/README.md`](harness/lowcost/README.md)
- `public/` — the web UI (task dialog, Model routing dialog, remote link dialog)
- `mac/AppIcon.jpg` — app icon source
- `mac/main.swift` — small Mac app shell
- `build-app.sh` — builds the app bundle; `--dmg` packages an M6-optimized disk image with a bundled Node.js runtime
- `test/` — end-to-end and optional UI tests
