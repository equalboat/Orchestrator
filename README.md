# Orchestrator

A small Mac app that runs Claude Code and Codex on several coding tasks at once.
Each task gets its own git worktree and branch, so agents never touch your main checkout or each other.

**What it does**
- Add a repo from your Mac, or clone one from GitHub (`owner/repo`).
- Start a task: write a prompt, pick Claude Code, Codex, or both (one task each, to compare).
- Watch each agent work live, send follow-ups, stop it.
- Review the changes as a diff.
- Push the branch and open a pull request (draft by default). Push again to update it.
- Delete a task to remove its folder (and, if you like, its local branch).

It uses your existing `claude`, `codex` and `gh` logins. The app runs locally, but hosted coding agents send prompts, selected code and tool results to their configured providers. Git pushes, PRs and agent network activity may also transmit data. Worktrees are not security sandboxes; avoid sensitive data and credentials.

## Proposed next direction

See [provider routing and T3 evaluation](docs/provider-routing.md) for the DeepSeek/Qwen/Claude/Codex policy, current hook inventory, validation loop and upstream T3 trial. `t3.json` provides worktree and test settings for this repository when opened in T3. Model routing is proposed, not implemented in this app.

## Setup (once per Mac)

1. Make sure these work in Terminal:
   - `xcode-select --install` (Apple's command line tools, if you don't have them)
   - `node --version` (18 or newer; `brew install node` if missing)
   - `gh auth status` (run `gh auth login` if not signed in)
   - `claude` and `codex` (each signed in once)
2. Unzip this folder somewhere, for example `~/Developer/orchestrator`.
3. In Terminal:
   ```
   cd ~/Developer/orchestrator
   bash build-app.sh
   ```
   This builds **Orchestrator.app** in your `~/Applications` folder and opens it. Drag it to the Dock if you like.

Run `bash build-app.sh` again whenever you change the code. Run it from a Terminal where `which claude` and `which codex` work, because the app remembers that Terminal's PATH.

## Using it

- **Add repository**: "On this Mac" lets you pick a folder; "From GitHub" clones into `~/Developer`.
- **New task** (⌘N): prompt, starting branch, agent(s).
- **Full auto** (off by default): lets the agent run any command without asking.
  Off means Claude Code may edit files but not run commands, and Codex runs commands in its sandbox limited to the task folder.
- **Push & open PR** commits everything in the task folder, pushes `orch/<task-name>` and opens the PR into the starting branch.
- Ignored `.env` files in the repo root are copied into each task folder so the project can run. They are never committed.

## Where things live

- `~/.orchestrator/` holds the task list, output logs, and `worktrees/` (one folder per task).
- `~/.orchestrator/app.log` has the server log if something goes wrong.
- The app picks its own local port and shuts everything down (including running agents) when you quit.

## Without the Mac app

`node server.js --open` runs the same thing in your browser. Stop it with Ctrl-C.

## Tests

`node test/run-tests.js` runs an end-to-end test with stand-in agents and a throwaway git remote.

## Files

- `server.js` the whole backend (plain Node, no packages)
- `public/` the window (HTML, CSS, JS)
- `mac/main.swift` the Mac app shell (a window that starts and stops the server)
- `build-app.sh` builds the .app
