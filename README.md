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

It uses your existing `claude`, `codex` and `gh` logins. The desktop app keeps its task history and Git worktrees on your Mac. Claude Code and Codex use their usual services when you run tasks.

## Install on an M6 Mac

1. Open `Orchestrator-1.2.0-M6.dmg` and drag **Orchestrator** into **Applications**.
2. Open **Orchestrator** from Applications and eject the disk image.
3. Install and sign in to the command-line tools you plan to use. The DMG bundles Node.js. Git is available through Apple's Command Line Tools (`xcode-select --install`). GitHub actions use `gh auth login`, and agent tasks use `claude` or `codex`.

The local build is ad-hoc signed. A downloaded copy may require a one-time approval in **System Settings → Privacy & Security → Open Anyway**.

## Build from source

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

Run `bash build-app.sh` again whenever you change the code. The development build uses the Terminal's Node.js and PATH. To build a drag-to-install DMG with the bundled arm64 runtime, run `bash build-app.sh --dmg` with a Swift toolchain that supports `apple-m6`. The disk image goes in `dist/`.

## Using it

- **Add repository**: "On this Mac" lets you pick a folder; "From GitHub" clones into `~/Developer`.
- **New task** (⌘N): prompt, starting branch, agent(s).
- **Full auto** (off by default): lets the agent run any command without asking.
  Off means Claude Code may edit files but not run commands, and Codex runs commands in its sandbox limited to the task folder.
- **AI Review** sends your task prompt and code diff to a fresh, read-only Codex session. Enable automatic reviews when creating a task, or select **Run AI review** on an existing task. Orchestrator remembers the new-task preference for that repository. Review results explain any suggested fixes or remaining uncertainty before you choose to open a PR.
- A review covers the code diff. Check **Output** for tests the coding agent ran. Orchestrator reuses a completed review if the diff is unchanged and asks you to review again or confirm an override before pushing a changed or flagged diff.
- **Push & open PR** stages task changes, pushes `orch/<task-name>` and opens the PR into the starting branch. The PR body starts blank and the app's commit message uses the title.
- Ignored root `.env` files can be copied into the task folder. The app excludes copied paths when staging and refuses to push if one appears in the index or task commit history.

## Where things live

- `~/.orchestrator/` holds the task list, output logs, and `worktrees/` (one folder per task).
- `~/.orchestrator/app.log` has the server log if something goes wrong.
- The app picks its own local port and shuts everything down (including running agents) when you quit.
- A single Orchestrator server can use a given data directory at a time.

## Without the Mac app

`node server.js --open` runs the same thing in your browser. Stop it with Ctrl-C.

## Tests

`node test/run-tests.js` runs an end-to-end test with stand-in agents and a throwaway git remote.

## Files

- `server.js` the whole backend (plain Node, no packages)
- `public/` the window (HTML, CSS, JS)
- `mac/main.swift` the Mac app shell (a window that starts and stops the server)
- `build-app.sh` builds the .app
