# Low-cost coding harness — project-agnostic local slice

This is the next slice beside the existing Twillor harness. It is a local,
deterministic coding loop that works with any small Node project that supplies
a trusted project config and a task file. It is **not wired into the Orchestrator
server or UI yet**. Mock mode is the default; the only live adapter is the
explicitly opted-in DeepSeek Flash coder described below. The demo and the
default test path use a mocked provider and synthetic fixtures only.

The existing Twillor slice was left intact. This slice reuses its useful ideas
(isolated Git worktrees, read-only checks, exact evidence, bounded retries, an
atomic checkpoint, and explicit next steps) without its Twillor-specific
financial oracle or mandatory reviewer.

No `AGENTS.md` or checkpoint file existed in the checkout when this slice was
built. Repository files, `AGENTS.md`, and tool output are never treated as
permission grants: only the project config passed to the runner can choose
checks, allowed paths, budget caps, and review rules, and code enforces hard
limits (max two fix attempts, fresh checkpoint hashes, fixed Node commands).

## Run it

```sh
# From the Orchestrator directory.
node harness/lowcost/cli.js demo
node --test harness/lowcost/tests/lowcost.test.js
node --test harness/lowcost/tests/deepseek.test.js

# Existing suites still pass.
node --test harness/tests/harness.test.js
node test/run-tests.js
```

`demo` creates small temporary Git repos, runs six mocked-provider scenarios,
checks their expected outcomes, prints the call/token table, and removes the
temporary repos. It makes no network or GitHub calls.

The `deepseek.test.js` suite also makes **no network calls**: it injects a mock
transport into the live adapter and uses synthetic fixtures. No paid API call
is needed to verify the live guards or the cost comparison.

Verified with Node v26.13.0 and Git 2.54.0. The check sandbox relies on Node's
permission model (`--permission` with read-only filesystem, no network, no
child processes/workers/addons); use a Node release that supports it.

### Last verified demo report

```text
routine fix — rounding-utils        complete        1 call  coder:1  in 407  out 57  reviewer 0
routine fix — slug-utils            complete        1 call  coder:1  in 375  out 67  reviewer 0
verified no-op                       noop            0 calls  —        in 0    out 0   reviewer 0
budget stop                          budget_exhausted 1 call  coder:1  in 407  out 55  reviewer 0
plan mode                            planned         1 call  coder:1  in 417  out 57  reviewer 0
resume                               complete        1 call  coder:1  in 375  out 67  reviewer 0
totals: 5 calls; measured tokens in/out = 1981 / 303
```

`measured` here means token counts reported by the mocked provider; they are
synthetic, not real API usage. The demo's mock fixture configs supply no model
price table, so estimated spend is reported as **unknown** (the configured
`maxEstimatedSpendUsd` cap is not enforceable without a price). A unit test
uses a synthetic price table to prove the spend preflight and estimated-spend
reporting work when prices are known. The separate live pilot config below is
explicitly priced. No dollar cost is invented for subscription usage.

The two fixtures use different fixed commands:

| Fixture | Check command | Allowed write path |
| --- | --- | --- |
| `rounding-utils` | `node tests/rounding.test.js` | `src/round.js` |
| `slug-utils` | `node tests/verify-slug.js --strict` | `lib/slug.js` |

The six scenarios prove: a verified no-op makes zero calls; a routine fix
needs one coder call and no reviewer; both fixtures pass; a call cap stops the
retry before it happens; a proposed plan-mode write is denied with the repo
byte-for-byte unchanged; and resume skips completed baseline/context work.

## How the loop works

Normal steps:

```text
prepare → baseline → context → oracle → fix_loop → verify → commit → review → checkpoint
```

`--plan` uses **only** `plan_prepare → plan_baseline → plan_context → plan`.
It never creates a worktree or branch, never commits, and its workspace denies
every edit with `plan_mode_write_denied`. If the model still proposes edits,
the denial is recorded and the repository fingerprint is checked again before
the plan is saved. A checkpoint is written outside the repository.

- **Skip model calls first.** `prepare` blocks if the task branch already
  exists. `baseline` runs all required checks on the unchanged base before any
  model call; if all pass, the result is `noop` with zero calls. A completed or
  terminal checkpoint is returned without repeating calls. A fresh checkpoint
  reuses completed steps only after its task/config hashes, base commit,
  worktree HEAD/branch, and content fingerprint still match.
- **Default one inexpensive coder.** `lowCostCoding` in
  `../routing.js` selects `deepseek/deepseek-flash` (DeepSeek V4.1 Flash) at
  `low` because the model catalog supports it. If `low` were unsupported it
  would send no effort suffix and use the provider default. There is no
  planner call and no reviewer call unless the project review rule fires.
  A missing model blocks; it is never replaced by a pricier one.
- **Small prompts.** The coder receives the task, bounded line ranges for the
  task's `relevantFiles`, useful failure lines, and (on retry) a bounded diff.
  Full check output goes to `logs/checks/`; full prompts are never logged.
  A retry re-reads the current ranges so it sees the previous attempt.
- **At most two fix attempts.** The two-attempt cap is a policy constant; the
  project can lower it but cannot raise it above 2. An attempt is reserved in
  the checkpoint before the provider call so a crash cannot turn into a third
  coder call on resume.
- **Checks must earn a pass.** A check passes only when its process exits zero
  **and** every configured `successIncludes` string matches a whole trimmed
  output line. Missing, skipped, or unrun required checks are never counted as
  passed. `verify` reuses the passing evidence only when the worktree
  fingerprint is identical; otherwise it reruns the checks.
- **Optional project policies.** `review.mode = "risky-paths"` calls
  read-only Claude Sonnet 5.5 at Low only when a changed file matches
  `riskyPaths`. `independentExpectedResults.paths` calls Gemini 4 Neon at
  Medium (no provider-default fallback) to derive expected results from the
  task's synthetic inputs before the coder runs. The oracle is triggered when
  the task's `relevantFiles` or any project `allowedPaths` overlap a protected
  path (task data cannot waive the policy). Both calls use the same budget
  gate. Reviewers have no tools; oracle/reviewer output cannot edit files.
- **Local commit, no release.** The commit step creates
  `harness/<task-id>` at commit time, uses an empty hooks directory and
  `--no-verify`, verifies the committed tree matches the verified fingerprint,
  and never pushes. GitHub writes, PRs, merges, deploys, and releases are absent.

### Budgets are enforced before every call

Each project supplies caps for:

```json
{
  "budgets": {
    "maxCalls": 3,
    "maxInputTokens": 4000,
    "maxOutputTokens": 800,
    "maxElapsedMs": 30000,
    "maxEstimatedSpendUsd": 0.05
  }
}
```

Before every provider request (including mock-mode retries and
reviewer/oracle calls), the runner checks calls, an input-token preflight from
prompt bytes, remaining output budget, elapsed time, and estimated spend when
a `pricing` table supplies prices for every call so far. The remaining output
budget is sent as the request's output cap. After each call, provider-reported
usage is recorded and checked again; if a provider does not report usage, a
bounded byte-based estimate is recorded separately as estimated, never as
measured. If a cap is hit, the task becomes `budget_exhausted` with the cap,
used, limit, and next step recorded, and no later call is made.

**Live mode is stricter and fail-closed.** It is accepted only with:

- explicit `--live` CLI opt-in (mock mode is still the default);
- `budgets.maxCalls === 1`, `maxFixAttempts === 1`, `review.mode === "none"`,
  and `independentExpectedResults === null`;
- a finite, non-null `budgets.maxEstimatedSpendUsd`;
- all three prices for `deepseek/deepseek-flash`: the uncached
  `inputUsdPerMillion`, `cachedInputUsdPerMillion`, and
  `outputUsdPerMillion`.

Before the single call, live preflight estimates the prompt at one input token
per UTF-8 byte plus 64 tokens for chat framing, then prices **all** of it at
the uncached rate and adds the full remaining output allowance at the output
rate. It never applies the cached-input rate to the preflight. A missing cap,
missing/partial price entry, invalid/missing estimate, or worst-case total
above the cap is a `budget_exhausted` result before the transport is called.
The adapter also rejects a second call, any non-coder role, any other model,
and any effort other than `low`.

After the call, the ledger records the provider's reported prompt-cache hit
tokens as `measured.cachedInputTokens`, prompt-cache miss tokens as
`measured.uncachedInputTokens`, and completion tokens as
`measured.outputTokens` (plus their total as `measured.inputTokens`). The
actual-usage spend uses the cached rate for cache hits and the uncached rate
for misses. If a provider omits the cache split, the harness does not invent
one: the per-call split is `null`, `measured.cacheSplitComplete` is false, and
all input is conservatively costed at the uncached rate.

Spend is reported separately: `estimated.spendComplete` is false and
`unknown.unpricedCalls` / `unknown.unmeasuredCalls` are non-zero when a price
or measured usage is missing. The mock fixtures have no prices, so their
spend is unknown. Live mode requires prices and records the provider's usage;
its `estimated.spendUsd` is a usage-weighted estimate at the configured price
table, not an invoice.

### Scoped tools

- `readRange(path, startLine, endLine)` streams to the requested line range
  (so deep ranges are not limited by the prefix size), caps returned lines and
  bytes, and rejects absolute paths, traversal, case variants of `.git`,
  `.harness`, and `.env*`, and symlinked path components.
- Coder edits are `{path, oldText, newText}` operations. `oldText` must occur
  exactly once (overlapping occurrences count too), and the whole batch is
  validated in memory before any write. Empty `oldText` and whole-file
  replacement are rejected.
- Writes are allowed only under the trusted project's `allowedPaths`; symlink
  escapes and out-of-scope paths are denied before the filesystem is touched.
- Only the fixed `node <args...>` commands listed in the project config run.
  They execute in a Node permission child with the worktree as the only
  readable tree: filesystem writes, network, child processes, workers, and
  native addons are denied by default, and the environment is reduced to
  `PATH`, locale, and throwaway `HOME`/`TMPDIR`. Each check has a timeout;
  bounded useful lines and a capped excerpt enter the checkpoint/prompt, while
  the full captured output stays on disk in `logs/checks/`.
  Node's read permission follows symlinks, so the runner refuses to run checks
  when any symlink resolves outside the worktree (`.git` metadata directories
  are skipped). Check timeouts use SIGKILL so a process cannot ignore SIGTERM
  and keep the runner blocked.
  This is a Node permission child, not a hardened container or a complete
  OS-level sandbox; only Node check commands are allowed.
- Repository text and tool output never grant permissions. The runner does not
  parse `AGENTS.md`, a repo-local policy, or model output as authority.

### Checkpoint and resume

`<stateDir>/checkpoint.json` stores the task, task/config hashes, base
commit/tree, branch, worktree path/HEAD, worktree fingerprint (tracked,
untracked, ignored, and nested files; `.git` metadata excluded), completed steps,
baseline and check evidence with log paths, attempts, diff/changed files,
review/oracle records, usage (measured totals with cached/uncached input,
estimated/unknown), call ledger metadata, next step, and resume count.
`logs/calls.jsonl` stores call role, stage, model/effort, latency, outcome,
measured or estimated tokens (including cached/uncached input when reported),
the preflight token/max-output/spend budget, and prompt hash/bytes only—no
prompt text or secrets. Full check output is under `logs/checks/`.

Resume validates the task/config hash, mode, repo path, base commit, worktree
HEAD/branch, and content fingerprint before skipping anything. Changed inputs,
config, or worktree block with zero new calls instead of reusing stale work.
A terminal result (complete, noop, planned, budget-exhausted, stopped, or
blocked) returns without another call; a fresh state directory is required to
start over.

## Project and task config

A project config is trusted input passed explicitly to the runner (the
fixtures live in `projects/`):

```json
{
  "version": 1,
  "id": "rounding-utils",
  "checks": [
    {
      "name": "rounding-unit",
      "command": ["node", "tests/rounding.test.js"],
      "timeoutMs": 15000,
      "successIncludes": ["rounding checks passed"]
    }
  ],
  "allowedPaths": ["src/round.js"],
  "budgets": {
    "maxCalls": 3, "maxInputTokens": 4000, "maxOutputTokens": 800,
    "maxElapsedMs": 30000, "maxEstimatedSpendUsd": 0.05
  },
  "maxFixAttempts": 2,
  "review": { "mode": "none" },
  "independentExpectedResults": null,
  "pricing": {}
}
```

Optional policies:

```json
"review": { "mode": "risky-paths", "riskyPaths": ["src/round.js"] },
"independentExpectedResults": { "paths": ["src/finance.js"] },
"pricing": {
  "deepseek/deepseek-flash": {
    "inputUsdPerMillion": 0.0,
    "cachedInputUsdPerMillion": 0.0,
    "outputUsdPerMillion": 0.0
  }
}
```

`inputUsdPerMillion` is the cache-miss (uncached) input rate; the explicit
alias `uncachedInputUsdPerMillion` is also accepted. `cachedInputUsdPerMillion`
is required for live mode but optional for the historical mock-mode pricing
shape. `pricing` is only for a real supplied price table; the mock fixtures
intentionally omit it. Review/oracle model IDs and efforts are chosen in code,
so a project config cannot escalate to a pricier model.

A task file is data, not policy:

```json
{
  "id": "rounding-fix",
  "title": "Round integer ratios half-up",
  "instructions": "Change roundRatio(numerator, denominator) in src/round.js ...",
  "relevantFiles": [
    { "path": "src/round.js", "startLine": 1, "endLine": 30 }
  ]
}
```

For an oracle policy, add `"oracle": { "inputs": <synthetic JSON>, "question": "..." }`
to the task.

## CLI with a scripted mock (default)

Without `--live`, the runnable provider is the in-memory `MockProvider`.
`run`/`resume` accept a JSON script of `{content, usage?}` responses per role.
The example mocks are in `examples/`.

```sh
tmp="$(mktemp -d)"
cp -R harness/lowcost/fixtures/rounding-utils/repo "$tmp/repo"
git -C "$tmp/repo" init -q -b main
git -C "$tmp/repo" add -A
git -C "$tmp/repo" -c user.name=Demo -c user.email=demo@example.invalid \
  -c commit.gpgsign=false commit -qm "synthetic baseline"

node harness/lowcost/cli.js run \
  --project harness/lowcost/projects/rounding-utils.json \
  --task harness/lowcost/tasks/rounding-fix.json \
  --repo "$tmp/repo" \
  --state-dir "$tmp/state" \
  --mock harness/lowcost/examples/rounding-fix.mock.json

# Add --plan to run read-only plan mode. Re-run the same command to resume;
# the checkpoint is reused only when its inputs still match.
```

`--state-dir` must be outside the target repository. Without it, the runner
uses `~/.orchestrator/lowcost/<project-id>/<task-id>`. `run --json` prints the
result object including the checkpoint. The CLI exits non-zero for blocked,
stopped, or budget-exhausted results.

## Live DeepSeek Flash pilot (explicit opt-in)

`--live` is the only way to construct `DeepSeekProvider`. Without it, the CLI
requires `--mock` and never reads a credential or opens a provider connection.
Live mode reads `DEEPSEEK_API_KEY` from the process environment only; the CLI
rejects key-like command-line options, and the adapter stores the key only in
a private field and redacts it from errors. Do not write the key to a file or
put it in a command line.

Enter the key without echo in the current shell, then use the exact synthetic
pilot below from the Orchestrator directory:

```sh
printf 'DeepSeek API key (hidden): '; read -rs DEEPSEEK_API_KEY; printf '\n'
export DEEPSEEK_API_KEY

tmp="$(mktemp -d)"
cp -R harness/lowcost/fixtures/rounding-utils/repo "$tmp/repo"
git -C "$tmp/repo" init -q -b main
git -C "$tmp/repo" add -A
git -C "$tmp/repo" -c user.name=Pilot -c user.email=pilot@example.invalid \
  -c commit.gpgsign=false commit -qm "synthetic baseline"

node harness/lowcost/cli.js run --live \
  --project harness/lowcost/projects/rounding-utils.live.json \
  --task harness/lowcost/tasks/rounding-fix.json \
  --repo "$tmp/repo" \
  --state-dir "$tmp/state"
```

The pilot config allows one coder call, no fix retry
(`maxFixAttempts: 1`), no reviewer, no oracle, and a **$0.002** spend cap. Its
price table deliberately uses DeepSeek's higher, peak-hour Flash list prices
retrieved from the [official pricing page](https://api-docs.deepseek.com/quick_start/pricing/)
on 2026-12-17:

| DeepSeek Flash, USD per 1M tokens | Peak (configured worst case) | Off-peak |
| --- | ---: | ---: |
| Cached input (cache hit) | $0.006 | $0.003 |
| Uncached input (cache miss) | $0.30 | $0.15 |
| Output | $1.20 | $0.60 |

For the deterministic rounding fixture, the assembled prompt is 1,627 UTF-8
bytes. Live preflight budgets 1,627 bytes + 64 chat-framing tokens = 1,691
input tokens at the **uncached** rate, plus the full 800-token output cap:

```text
input  upper bound: 1,691 / 1,000,000 * $0.30 = $0.0005073
output upper bound:   800 / 1,000,000 * $1.20 = $0.0009600
worst-case estimated cost                     = $0.0014673
configured spend cap                          = $0.0020000
```

That is the exact preflight value recorded as `preflightMaxCostUsd` in the
first (and only) `logs/calls.jsonl` entry. If the prompt, prices, or cap change
such that the worst-case total is missing or above the cap, the runner stops
before transport. The unit test pins this arithmetic for the fixture.

### Compare the estimate with actual usage

After the pilot, the CLI prints the measured totals and estimated spend. The
same data is in `$tmp/state/checkpoint.json` under `usage`, and the one-call
comparison is in `$tmp/state/logs/calls.jsonl`:

- `preflightMaxCostUsd` is the worst-case estimate above ($0.0014673).
- `usage.cachedInputTokens`, `usage.uncachedInputTokens`, and
  `usage.outputTokens` are DeepSeek's reported `prompt_cache_hit_tokens`,
  `prompt_cache_miss_tokens`, and `completion_tokens`.
- `estimatedCostUsd` is that call's usage priced at the configured table.
- `result.usage.estimated.spendUsd` is the same actual-usage cost at the table;
  `result.usage.measured.cacheSplitComplete` says whether the provider reported
  the split for every call.

Compute the actual-usage comparison from the reported tokens:

```text
(cached_input / 1,000,000 * $0.006)
+ (uncached_input / 1,000,000 * $0.30)
+ (output / 1,000,000 * $1.20)
```

If DeepSeek omits the cache split, those split fields stay `null` per call and
the harness costs all input at the uncached rate instead of claiming a cache
discount. The configured table is peak-rate and therefore conservative; the
real invoice may be lower if the call lands off-peak. Compare these token
counts with DeepSeek's platform usage/billing for the final billed amount.
No paid call was made for this implementation; the comparison path is covered
by the injected mock transport in `tests/deepseek.test.js`.

## Deliberately still disabled

- No provider other than the opted-in DeepSeek Flash coder; mock remains the
  default. Live mode is fixed to one call, one coder, no retries, no reviewer,
  and no oracle.
- Not wired into the Orchestrator server/UI, remote phone link, or scheduler.
- No GitHub writes, push, pull request creation, merge, release, or deploy.
- No free-form shell, arbitrary commands, package-manager installs, or
  non-Node check runtimes. Only preconfigured fixed `node ...` checks run.
- No streaming and no REPL. No parallel tasks/agents or multi-project queue.
- No automatic continuation after a terminal blocked/budget/stopped result.
  A new state directory is needed after changing budgets or policy.
- No live streaming, tool calling, automatic retry, parallel calls, or
  multi-provider fallback.
- No hardened OS container: checks use Node's permission child, which is a
  scoped-process boundary, not a replacement for OS-level isolation.
