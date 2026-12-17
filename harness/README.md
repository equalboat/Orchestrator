# Twillor coding harness — first slice

This is a local, deterministic dry run of one small Twillor workflow. It runs
inside the existing Orchestrator repo and reuses its model catalog, but it is
not wired into the Orchestrator server/UI yet. There are no live model or
GitHub calls in this slice.

The later project-agnostic, budgeted slice lives in
[`lowcost/README.md`](./lowcost/README.md). It reuses the same catalog and
guarded-worktree ideas while adding per-task budgets, bounded exact-match
edits, plan mode, and two fixture projects. This Twillor slice is unchanged.

```
intake → route → financial verifier → failing regression → fix loop
       → verify → commit → independent review → checkpoint
```

## Run it

```sh
node harness/demo.js
node --test harness/tests/harness.test.js
```

The demo copies `fixtures/twillor-mini/repo` into a temporary Git repo, uses
only synthetic inputs, fake model responses, and an in-memory GitHub stub. It
cleans up the temporary repo when it finishes.

## What is in this slice

- **Intake:** checks branches and open PRs before creating a task branch. An
  overlapping branch or draft PR blocks intake with no model calls or writes.
- **Routing:** routine coding uses `deepseek/deepseek-flash` (DeepSeek V4.1
  Flash 1214) at Medium when the model supports it, otherwise it sends no
  effort suffix and uses the provider default. Finance/tax/accounting/planning
  math goes to Gemini 4 Neon first, at high effort, to write expected results
  from the fixture's synthetic inputs. Independent review uses Sonnet. A
  missing configured model blocks the run; there is no paid/model substitution.
  The harness never borrows a model's higher default effort as a substitute for
  an unavailable Medium effort.
- **Failing first:** the regression check runs after the synthetic expected
  results are written and before any source edit. A passing check stops the run
  instead of producing a speculative fix. A check is green only when it exits
  zero **and** prints the configured expected evidence lines; a bare
  `process.exit(0)` from model-written code does not pass. The fixture also has
  a trusted oracle check: a separate Node child runs under `--permission` with
  no filesystem, network, worker, or child-process grants. It receives only
  source plus synthetic inputs and returns structured answers; expected values
  stay in the parent and are compared there, along with hidden random property
  cases. The oracle covers every acceptance criterion: valid results including
  zero-total, hidden random half-up cases, and the invalid-input `TypeError`
  contracts. Acceptance behavior cannot rely only on a plain test's printed
  success lines. Printed test output cannot make the oracle green.
- **Fix loop:** the builder gets at most two attempts. Each failed attempt is
  checkpointed with its file list and check output; attempt two failing stops
  the run. The builder's only write path is the guarded workspace. Paths are
  resolved and canonicalized before the scope check, so `./tests/...`, case
  variants, and symlink escapes are blocked. Test-tree hashes are checked
  before and after every run and before commit; an edit during a check blocks.
  Plain Node checks run in their own `--permission` children with read access
  to the repo but no write access, so model code cannot edit tests, source, or
  install a git hook. The whole worktree fingerprint is compared before and
  after each check run, and a fingerprint is never overwritten after drift.
  After a candidate fix, all required checks run, including the trusted oracle,
  before an attempt can count as successful.
- **Verify and review:** required checks are reported separately as passed,
  failed, skipped, and not run. The independent reviewer call is read-only by
  role capability, receives the committed diff, and can only return `pass` or
  `changes_requested`. The workflow does not proceed to release.
- **Checkpoint:** `checkpoint.json` records the task and acceptance criteria,
  branch, base commit, fix commit, changed files, check evidence, decisions,
  retry attempts, review, and one next step. A resume reads this file and the
  current Git branch/HEAD first; completed steps are skipped without making
  their model or GitHub calls again. A content fingerprint of the verified
  worktree is rechecked on resume, so an edit made after verification cannot be
  skipped past the tests and committed. A fingerprint is never overwritten when
  a check detects drift. Harness commits use an empty hooks directory and
  `--no-verify`, then compare the post-commit worktree fingerprint (and require
  a clean status) before recording the commit or running the reviewer.

### Shared role prompts

`roles.js` is the single source for the shared rules; it prepends that exact
block to the short router, builder, financial-verifier, and reviewer prompts.
Policy lives in code too: `guards.js` and `workspace.js` enforce role
capabilities and writer leases, and `workflow.js` enforces routing, retry, and
resume behavior.

## Guard state

`GuardStore` uses one JSON file per run area plus an atomic directory lock. It
tracks:

- active harness-created PR slots — a hard maximum of three per state file,
  shared by all concurrent runs;
- the single writer lease per task.

Every guard read validates the state. A missing, malformed, locked-out, or
unreadable state file throws `GuardBlocked` before the protected action. A
writer's lease is re-checked before every write. Before reserving a PR slot the
release path also asks GitHub for open harness-created PRs and blocks if that
lookup fails, so a missing local file cannot reset the cross-run limit.
The two-attempt fix budget and three-PR cap are policy constants; constructors
may lower them but cannot raise them above 2 and 3.

The release gate (`publishDraft`) requires the `release` role, explicit owner
approval (`{granted: true, by: ...}`), and every listed required check in the
`passed` bucket. Missing approval, non-passing or missing required checks, the
fourth concurrent PR, and unreadable guard state all block before the mocked
GitHub write. Reviewers have no write, push, publish, or merge capability.

## Deliberately still missing

- No real model adapter, provider OAuth, or Orchestrator server/UI integration.
- No real GitHub adapter, draft PR creation, or merge implementation; only an
  in-memory write stub is wired into the tests.
- No real GitHub adapter for that live PR lookup yet, and no stale-lease/slot
  cleanup. The first slice blocks when it cannot check either state source.
- No real Twillor issue or client data was used. The flow runs only on the
  synthetic fixture and a temporary repo; it does not touch the dirty Twillor
  checkout.
- No general worktree-management or arbitrary-repo runner yet. The fixture
  covers one small Node calculation and one required regression plus one
  neighboring check.
- The Node permission model gives these checks a restricted child process, but
  it is not a complete OS-level security boundary for arbitrary untrusted
  programs. Only `node` check commands are allowed right now; a real runner
  still needs a reviewed test-command policy and stronger isolation.
- No human approval UI and no merge/publish action. The next step in the
  checkpoint is to request owner approval; release remains a separate flow.
