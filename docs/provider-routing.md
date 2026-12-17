# Provider routing and T3 evaluation

Status: historical proposal, 2026-12-08. Orchestrator has since implemented local model routing
through OpenCode; this document records the wider T3 evaluation and the longer-term policy.
Statements below about the app at the time of the proposal are not a description of its current
state.

## Decision

Evaluate upstream T3 Code (https://github.com/pingdotgg/t3code) with OpenCode before adding new provider adapters to this small application. Keep the existing Mac app as a fallback. Prefer project configuration, workflows, and an external policy module to a fork; fork only if a measured requirement cannot be met by upstream extension points.

## Proposed routing policy

| Role | Provider / model | When |
| --- | --- | --- |
| Local | LM Studio, user-selected installed Qwen model | Private tasks, small edits, summaries; require a verified local endpoint |
| Default cloud builder | DeepSeek V4.1 Flash, API ID deepseek-flash | Ordinary implementation, tests, debugging |
| Escalation | Alibaba Model Studio Qwen4 Max, API ID qwen4-max | Complex architecture, multi-file work, or failed bounded repair |
| Independent reviewer | Claude Code or Codex, existing authenticated subscription | High-risk changes, failed escalation, independent security/code review |
| Optional cheap worker | Qwen Flash | Narrow independent tasks after measured evaluation |

Configure provider/model IDs, deployment regions, credentials, capabilities, quotas and budget limits outside source control. OpenCode provider-qualified model IDs must be discovered from the installed catalog, not assumed from raw API model IDs. Verify account-specific prices against https://api-docs.deepseek.com/quick_start/pricing/ and https://www.alibabacloud.com/help/en/model-studio/model-pricing before enabling paid execution. Do not hardcode rate cards as routing truth. Record input/cache/output/reasoning usage when exposed, actual or estimated cost with its basis, wall time and verified task outcome. Compare cost per passing task, not just per token.

## Hooks and execution loop

Existing server.js provides worktree creation, ignored environment-file copying, child process launch, stdout/stderr parsing, session IDs, process exit handling, cancellation, changed-file counts, state persistence, manual follow-up and push/PR actions. Codex token usage appears in logs, but no aggregate billing ledger exists. The actual inner agent/tool loop belongs to Claude Code or Codex. A zero exit status currently marks a task done without proving the requested behavior works. No custom autonomous repair/validation loop or cross-provider delegation is implemented.

Proposed outer loop:
1. Classify scope, allowed data destinations, budget and risk using deterministic rules; choose a model only from an explicitly enabled provider.
2. Prepare an isolated worktree and record base SHA. Allowlist environment inputs; do not copy secrets by default.
3. Run the selected agent in the permitted mode. No automatic full-access or permission bypass.
4. Execute explicit repository-approved checks (build, lint, tests) using command allowlists and timeouts. Record results and changed paths.
5. If checks fail, perform at most one same-model repair, then at most one approved escalation with a sanitized handoff. Stop if budget, elapsed-time or retry cap is reached; never escalate local-only data to cloud.
6. For high-risk changes, run an independent review against the diff and check results. Fix material findings, rerun checks within the remaining cap, then present results to the user.
7. Require explicit approval before push, PR, merge or deployment. Cancellation, invalid configuration, unavailable checks and uncertain state must stop safely.

Hooks: before task (permissions and budget); worktree ready (setup); before tool use (provider-enforced permissions where supported); after run (tests and usage capture); on failure (bounded repair/escalation); before push (diff and secret scan plus approval); on finish (audit, persist and cleanup). Use hooks for deterministic controls, not repeated AI reasoning. Use separate subagents only for independent review or genuinely separable work. No unbounded retry, automatic consensus debate, or full transcript transfer.

## T3 trial

T3's upstream documentation describes OpenCode support, provider switching, delegated subagents, worktrees, project scripts, MCP, usage tracking and optional durable workflows. Try upstream first with its native Claude/Codex adapters and OpenCode configured for DeepSeek, Qwen and LM Studio. Local model suitability, exact provider capabilities, sandbox behavior and usage reporting still need end-to-end verification. T3 workflows are currently a Labs feature and should be evaluated before depending on them.

References:
- https://github.com/pingdotgg/t3code/blob/main/docs/user/README.md
- https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-opencode.md
- https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-json.md
- https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md
- https://opencode.ai/docs/providers/

Acceptance tests: same Swift/SwiftUI tasks on local Qwen, DeepSeek, Qwen Max and existing subscription agents; compare build/test pass rate, cost, elapsed time and required interventions. Verify cancellation, resumed execution, no silent provider switch, budget enforcement and no secret disclosure. Keep local/private data strictly separate from cloud-eligible tasks. Do not use real client data in trials.

## Security gaps in the existing app

The existing app inherits the host process environment, copies git-ignored .env files, logs prompts/tool output and embeds task prompts in commit messages/default PR bodies. Git ignore does not prevent an agent from reading or transmitting a secret. A worktree isolates Git changes, not process privileges. Before enabling additional hosted providers, require explicit per-project data and secret rules, minimize inherited environment variables, avoid putting prompts in commit metadata, and validate permissions. Never assume a local UI means inference stays local. Do not use this coding control plane for client financial records.

## Implementation boundaries

The accompanying t3.json configures this repository for isolated worktrees and exposes its existing stand-in-agent test command. It does not install T3, configure credentials, execute a model or implement routing. No runtime behavior of server.js changes in this proposal. Verify the config against the installed T3 version and run the tests on the host before adoption.
