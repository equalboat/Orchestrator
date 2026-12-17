'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  validateProject, validateTask, loadProjectFile, loadTaskFile,
} = require('../config');
const {
  LowCostRunner, SimulatedStop, NORMAL_STEPS, PLAN_STEPS, allRequiredPassed, reportFromResults,
} = require('../runner');
const { BudgetLedger, BudgetStop, reportUsage } = require('../budget');
const { ScopedWorkspace } = require('../tools');
const { runConfiguredCheck } = require('../checks');
const { worktreeFingerprint } = require('../git');
const { MockProvider } = require('../provider');
const demo = require('../demo');

const LOWCOST_DIR = path.join(__dirname, '..');
const REPO_ROOT = path.join(LOWCOST_DIR, '..', '..');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function withTemp(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); }
  finally { await fsp.rm(dir, { recursive: true, force: true }); }
}

function loadFixture(projectId, taskId) {
  return {
    project: loadProjectFile(demo.projectFile(projectId)),
    task: loadTaskFile(demo.taskFile(taskId)),
  };
}

function coderProvider(taskId, { wrong = false, ...extraHandlers } = {}) {
  return new MockProvider({
    handlers: { coder: () => demo.coderResponse(taskId, { wrong }), ...extraHandlers },
  });
}

function replaceOnce(source, oldText, newText) {
  assert.equal(source.split(oldText).length - 1, 1, 'fixture edit must match once');
  return source.replace(oldText, newText);
}

test('project configs validate and point the two fixtures at different fixed commands', () => {
  const a = loadProjectFile(demo.projectFile('rounding-utils'));
  const b = loadProjectFile(demo.projectFile('slug-utils'));
  assert.equal(a.checks[0].command.join(' '), 'node tests/rounding.test.js');
  assert.equal(b.checks[0].command.join(' '), 'node tests/verify-slug.js --strict');
  assert.notEqual(a.checks[0].command.join(' '), b.checks[0].command.join(' '));
  for (const project of [a, b]) {
    assert.ok(project.allowedPaths.length > 0);
    assert.ok(Number.isInteger(project.budgets.maxCalls));
    assert.ok(Number.isInteger(project.budgets.maxInputTokens));
    assert.ok(Number.isInteger(project.budgets.maxOutputTokens));
    assert.ok(Number.isInteger(project.budgets.maxElapsedMs));
    assert.ok(Number.isFinite(project.budgets.maxEstimatedSpendUsd));
    assert.equal(project.maxFixAttempts, 2);
  }
  assert.throws(() => validateProject({
    ...a, checks: [{ ...a.checks[0], command: ['sh', '-c', 'echo hi'] }],
  }), /only preconfigured Node/);
  assert.throws(() => validateProject({ ...a, allowedPaths: ['../outside'] }), /stay inside/);
  assert.throws(() => validateProject({ ...a, maxFixAttempts: 3 }), /between 1 and 2/);
  assert.throws(() => validateProject({
    ...a, checks: [{ ...a.checks[0], command: ['node', '--allow-fs-write=/', 'tests/x.js'] }],
  }), /sandbox/);
  assert.throws(() => validateProject({
    ...a, checks: [{ ...a.checks[0], successIncludes: [] }],
  }), /successIncludes/);
  assert.throws(() => validateProject({
    ...a, checks: [{ ...a.checks[0], successIncludes: ['ok\nextra'] }],
  }), /successIncludes/);
  assert.throws(() => validateProject({ ...a, budgets: { ...a.budgets, maxCalls: -1 } }), /between 0 and 10/);
  const task = loadTaskFile(demo.taskFile('rounding-fix'));
  assert.throws(() => validateTask({
    ...task, relevantFiles: [{ path: '.ENV', startLine: 1, endLine: 1 }],
  }), /protected/);
});

test('reports never treat skipped, missing, or unrun required checks as passing', () => {
  const names = ['one', 'two'];
  assert.equal(allRequiredPassed({ passed: ['one'], failed: [], skipped: [], notRun: [] }, names), false);
  assert.equal(allRequiredPassed({ passed: ['one'], failed: [], skipped: ['two'], notRun: [] }, names), false);
  assert.equal(allRequiredPassed({ passed: ['one'], failed: [], skipped: [], notRun: ['two'] }, names), false);
  assert.equal(allRequiredPassed({ passed: ['one', 'two'], failed: [], skipped: [], notRun: [] }, names), true);
  const report = reportFromResults([{ name: 'one', status: 'passed' }], names);
  assert.deepEqual(report, { passed: ['one'], failed: [], skipped: [], notRun: ['two'] });
});

test('budget ledger enforces every cap before a call and reports measured vs estimated vs unknown', () => {
  const base = {
    maxCalls: 2, maxInputTokens: 1000, maxOutputTokens: 100, maxElapsedMs: 1000,
    maxEstimatedSpendUsd: null,
  };
  let clock = 0;
  const make = (overrides = {}, pricing = {}) => new BudgetLedger({
    caps: { ...base, ...overrides }, pricing, now: () => clock,
  });
  const preflightArgs = { role: 'coder', modelId: 'm', promptBytes: 40 };

  assert.throws(() => make({ maxCalls: 0 }).preflight(preflightArgs),
    error => error instanceof BudgetStop && error.cap === 'maxCalls');
  assert.throws(() => make({ maxInputTokens: 10 }).preflight({ ...preflightArgs, promptBytes: 400 }),
    error => error.cap === 'maxInputTokens');

  const outputLedger = make({ maxOutputTokens: 50 });
  outputLedger.preflight(preflightArgs);
  outputLedger.recordCall({
    role: 'coder', modelId: 'm', usage: { inputTokens: 1, outputTokens: 50 },
  });
  assert.throws(() => outputLedger.preflight(preflightArgs), error => error.cap === 'maxOutputTokens');

  clock = 0;
  const timeLedger = make({ maxElapsedMs: 1000 });
  clock = 1000;
  assert.throws(() => timeLedger.preflight(preflightArgs), error => error.cap === 'maxElapsedMs');
  clock = 0;

  // Synthetic test prices; these are not claimed real provider prices.
  const spendLedger = new BudgetLedger({
    caps: { ...base, maxOutputTokens: 100, maxEstimatedSpendUsd: 0.0001 },
    pricing: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    now: () => clock,
  });
  assert.throws(() => spendLedger.preflight({ ...preflightArgs, promptBytes: 400 }),
    error => error.cap === 'maxEstimatedSpendUsd');

  const unpricedLedger = make({ maxEstimatedSpendUsd: 0.0001 });
  const allowed = unpricedLedger.preflight({ ...preflightArgs, promptBytes: 400 });
  assert.equal(allowed.maxOutputTokens, 100);
  unpricedLedger.recordCall({
    role: 'coder', modelId: 'm', usage: null,
    fallbackInputTokens: 100, fallbackOutputTokens: 10,
  });
  const unpricedReport = reportUsage(unpricedLedger.exportUsage());
  assert.equal(unpricedReport.measured.inputTokens, 0);
  assert.equal(unpricedReport.estimated.inputTokens, 100);
  assert.equal(unpricedReport.unknown.unmeasuredCalls, 1);
  assert.equal(unpricedReport.unknown.unpricedCalls, 1);
  assert.equal(unpricedReport.estimated.spendComplete, false);
  assert.equal(unpricedLedger.postCallViolation(), null);

  const measuredLedger = new BudgetLedger({
    caps: base,
    pricing: { m: { inputUsdPerMillion: 2, outputUsdPerMillion: 3 } },
    now: () => clock,
  });
  measuredLedger.recordCall({
    role: 'coder', modelId: 'm', usage: { inputTokens: 10, outputTokens: 5 },
    fallbackInputTokens: 999, fallbackOutputTokens: 999,
  });
  const measuredReport = reportUsage(measuredLedger.exportUsage());
  assert.equal(measuredReport.measured.inputTokens, 10);
  assert.equal(measuredReport.measured.outputTokens, 5);
  assert.equal(measuredReport.estimated.inputTokens, 0);
  assert.equal(measuredReport.estimated.spendUsd, 0.000035);
  assert.equal(measuredReport.estimated.spendComplete, true);
  assert.equal(measuredReport.unknown.unmeasuredCalls, 0);
  assert.equal(measuredReport.unknown.unpricedCalls, 0);
});

test('a verified no-op stops at the baseline with zero model calls and reuses the checkpoint', async () => {
  await withTemp('lowcost-noop-', async root => {
    const fixture = path.join(LOWCOST_DIR, 'fixtures', 'rounding-utils', 'repo');
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const edit = demo.coderResponse('rounding-fix').edits[0];
    const fixed = replaceOnce(fs.readFileSync(path.join(fixture, 'src', 'round.js'), 'utf8'),
      edit.oldText, edit.newText);
    demo.commitFile(repo, 'src/round.js', fixed, 'Synthetic already-fixed baseline');
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const provider = new MockProvider({
      handlers: { coder: () => { throw new Error('The model must not be called for a verified no-op.'); } },
    });
    const stateDir = path.join(root, 'state');
    const runner = new LowCostRunner({ repoDir: repo, project, task, stateDir, provider });
    const result = await runner.run();
    assert.equal(result.status, 'noop');
    assert.equal(result.reason, 'baseline_checks_passed');
    assert.equal(provider.calls.length, 0);
    assert.equal(result.usage.calls, 0);
    assert.equal(result.checkpoint.usage.calls, 0);
    assert.equal(result.checkpoint.commit, null);
    assert.equal(result.checkpoint.review, null);
    assert.deepEqual(result.checkpoint.tests.passed, ['rounding-unit']);
    assert.equal(result.checkpoint.completedSteps.includes('fix_loop'), false);
    assert.equal(result.checkpoint.baseline.allPassed, true);
    assert.equal(result.checkpoint.testEvidence.every(entry => entry.stage === 'baseline'), true);

    const again = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider,
    }).run();
    assert.equal(again.status, 'noop');
    assert.equal(again.resumed, true);
    assert.equal(provider.calls.length, 0);
    assert.ok(again.events.some(event => event.action === 'skip' && event.step === 'all'));
  });
});

test('routine fixes pass on both fixtures with different commands and no reviewer call', async () => {
  const cases = [
    {
      fixture: 'rounding-utils', task: 'rounding-fix', file: 'src/round.js',
      check: 'rounding-unit', testSnippet: 'assert.equal(roundRatio(4, 2), 2);',
    },
    {
      fixture: 'slug-utils', task: 'slug-fix', file: 'lib/slug.js',
      check: 'slug-verify', testSnippet: "assert.equal(slugify('Hello, World!'), 'hello-world');",
    },
  ];
  for (const item of cases) {
    await withTemp(`lowcost-routine-${item.task}-`, async root => {
      const repo = await demo.createFixtureRepo(item.fixture, root);
      const headBefore = git(repo, 'rev-parse', 'HEAD');
      const { project, task } = loadFixture(item.fixture, item.task);
      const provider = coderProvider(item.task);
      const stateDir = path.join(root, 'state');
      const result = await new LowCostRunner({
        repoDir: repo, project, task, stateDir, provider,
      }).run();

      assert.equal(result.status, 'complete');
      assert.equal(result.usage.calls, 1);
      assert.deepEqual(result.usage.callsByRole, { coder: 1 });
      assert.equal(result.usage.callsByRole.reviewer || 0, 0);
      assert.equal(provider.calls.length, 1);
      assert.equal(provider.calls[0].role, 'coder');
      assert.equal(provider.calls[0].modelId, 'deepseek/deepseek-flash');
      assert.equal(provider.calls[0].effort, 'low');
      assert.equal(provider.calls[0].stage, 'fix-1');
      assert.equal(provider.calls[0].prompt.includes('RELEVANT FILE RANGES'), true);
      assert.equal(provider.calls[0].prompt.includes(item.testSnippet), false,
        'bounded context should not include unrelated test-file source');

      assert.deepEqual(result.checkpoint.tests.passed, [item.check]);
      assert.deepEqual(result.checkpoint.tests.failed, []);
      assert.deepEqual(result.checkpoint.tests.skipped, []);
      assert.deepEqual(result.checkpoint.tests.notRun, []);
      assert.equal(result.checkpoint.review.required, false);
      assert.equal(result.checkpoint.review.called, false);
      assert.equal(result.checkpoint.completedSteps.includes('oracle'), true);
      assert.equal(result.checkpoint.baseline.allPassed, false);
      assert.equal(result.checkpoint.verification.reused, true);
      assert.equal(result.checkpoint.testEvidence.some(entry => entry.stage === 'verify'), false);
      assert.ok(result.checkpoint.testEvidence.some(entry =>
        entry.stage === 'baseline' && entry.status === 'failed'));
      assert.equal(result.checkpoint.changedFiles.includes(item.file), true);
      assert.equal(result.checkpoint.changedFiles.length, 1);
      assert.equal(result.checkpoint.branch, `harness/${item.task}`);
      assert.match(result.checkpoint.commit, /^[0-9a-f]{40}$/);
      assert.equal(result.checkpoint.usage.calls, 1);
      assert.ok(result.usage.measured.inputTokens > 0);
      assert.ok(result.usage.measured.outputTokens > 0);
      assert.equal(result.usage.unknown.unpricedCalls, 1);
      assert.equal(result.usage.estimated.spendComplete, false);

      // The main checkout is untouched; the worktree is clean and contains all changes in one commit.
      assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
      assert.equal(git(repo, 'status', '--porcelain'), '');
      assert.equal(git(result.checkpoint.worktreePath, 'status', '--porcelain'), '');
      assert.equal(git(result.checkpoint.worktreePath, 'rev-parse', 'HEAD'), result.checkpoint.commit);
      assert.equal(result.checkpoint.worktreePath === repo, false);
      const show = git(result.checkpoint.worktreePath, 'show', '--stat', '--oneline', 'HEAD');
      assert.match(show, new RegExp(item.file.replace('.', '\\.')));

      // Calls are logged without prompt text or test secrets.
      const callLogText = fs.readFileSync(path.join(stateDir, 'logs', 'calls.jsonl'), 'utf8');
      const callEntries = callLogText.trim().split('\n').map(line => JSON.parse(line));
      assert.equal(callEntries.length, 1);
      assert.equal(callEntries[0].role, 'coder');
      assert.equal(callEntries[0].outcome, 'ok');
      assert.equal(Object.prototype.hasOwnProperty.call(callEntries[0], 'prompt'), false);
      assert.equal(callLogText.includes(task.instructions), false);
      assert.equal(callLogText.includes('oldText'), false);
      assert.equal(callLogText.includes('newText'), false);
      assert.equal(typeof callEntries[0].promptSha256, 'string');
      assert.ok(callEntries[0].latencyMs >= 0);
      assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'checks',
        result.checkpoint.testEvidence.at(-1).log.split('/').slice(-1)[0])), true);
    });
  }
});

test('a failed fix retries once at most, and caps stop retries before the call', async () => {
  await withTemp('lowcost-budget-stop-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');

    // No cap hit: two failed attempts stop the loop. A third attempt never happens.
    const provider = coderProvider('rounding-fix', { wrong: true });
    const stopped = await new LowCostRunner({
      repoDir: repo, project, task, stateDir: path.join(root, 'state-two'),
      provider,
    }).run();
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.reason, 'two_failed_fix_attempts');
    assert.equal(provider.calls.length, 2);
    assert.equal(stopped.checkpoint.attempts.length, 2);
    assert.deepEqual(stopped.checkpoint.attempts.map(attempt => attempt.attempt), [1, 2]);
    assert.equal(stopped.usage.calls, 2);
    assert.equal(stopped.usage.callsByRole.reviewer || 0, 0);
    assert.equal(stopped.checkpoint.review, null);
    assert.equal(stopped.checkpoint.commit, null);
    assert.equal(stopped.checkpoint.failureEvidence.length, 2);

    // Calls cap: attempt one runs, then the retry preflight stops before calling again.
    const repoTwo = await demo.createFixtureRepo('rounding-utils', root);
    const limited = validateProject({
      ...project, budgets: { ...project.budgets, maxCalls: 1 },
    });
    const providerTwo = coderProvider('rounding-fix', { wrong: true });
    const stateTwo = path.join(root, 'state-limited');
    const limitedResult = await new LowCostRunner({
      repoDir: repoTwo, project: limited, task, stateDir: stateTwo, provider: providerTwo,
    }).run();
    assert.equal(limitedResult.status, 'budget_exhausted');
    assert.equal(limitedResult.reason, 'maxCalls');
    assert.equal(providerTwo.calls.length, 1);
    assert.equal(limitedResult.usage.calls, 1);
    assert.equal(limitedResult.checkpoint.attempts.length, 1);
    assert.equal(limitedResult.checkpoint.budgetStop.cap, 'maxCalls');
    assert.equal(limitedResult.checkpoint.budgetStop.used, 1);
    assert.equal(limitedResult.checkpoint.budgetStop.limit, 1);
    assert.equal(limitedResult.checkpoint.budgetStop.afterCall, false);
    assert.equal(limitedResult.checkpoint.completedSteps.includes('fix_loop'), false);
    assert.ok(limitedResult.events.some(event => event.action === 'budget_stop'));
    assert.equal(limitedResult.checkpoint.tests.failed.includes('rounding-unit'), true);

    // A terminal budget stop resumes with no extra call.
    const resumed = await new LowCostRunner({
      repoDir: repoTwo, project: limited, task, stateDir: stateTwo, provider: providerTwo,
    }).run();
    assert.equal(resumed.status, 'budget_exhausted');
    assert.equal(resumed.resumed, true);
    assert.equal(providerTwo.calls.length, 1);

    // Token cap: the prompt estimate is checked before the first coder call.
    const repoThree = await demo.createFixtureRepo('rounding-utils', root);
    const tokenLimited = validateProject({
      ...project, budgets: { ...project.budgets, maxInputTokens: 10 },
    });
    const providerThree = coderProvider('rounding-fix');
    const tokenResult = await new LowCostRunner({
      repoDir: repoThree, project: tokenLimited, task,
      stateDir: path.join(root, 'state-token-limited'), provider: providerThree,
    }).run();
    assert.equal(tokenResult.status, 'budget_exhausted');
    assert.equal(tokenResult.reason, 'maxInputTokens');
    assert.equal(providerThree.calls.length, 0);
    assert.equal(tokenResult.usage.calls, 0);
  });
});

test('plan mode is read-only: a proposed edit is denied and the repository is unchanged', async () => {
  await withTemp('lowcost-plan-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const provider = coderProvider('rounding-fix');
    const stateDir = path.join(root, 'state');
    const fileBefore = fs.readFileSync(path.join(repo, 'src', 'round.js'), 'utf8');
    const headBefore = git(repo, 'rev-parse', 'HEAD');
    const refsBefore = git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads');
    const result = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider, planMode: true,
    }).run();

    assert.equal(result.status, 'planned');
    assert.equal(result.reason, 'plan_ready');
    assert.equal(result.usage.calls, 1);
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0].role, 'coder');
    assert.equal(provider.calls[0].stage, 'plan');
    assert.equal(provider.calls[0].modelId, 'deepseek/deepseek-flash');
    assert.equal(provider.calls[0].effort, 'low');
    assert.equal(result.checkpoint.plan.writeDenied, true);
    assert.equal(result.checkpoint.plan.denial.code, 'plan_mode_write_denied');
    assert.deepEqual(result.checkpoint.plan.proposedPaths, ['src/round.js']);
    assert.equal(result.checkpoint.worktreePath, null);
    assert.equal(result.checkpoint.branch, null);
    assert.equal(result.checkpoint.commit, null);
    assert.equal(fs.existsSync(path.join(stateDir, 'worktree')), false);
    assert.deepEqual([...result.checkpoint.completedSteps], [...PLAN_STEPS]);

    assert.equal(fs.readFileSync(path.join(repo, 'src', 'round.js'), 'utf8'), fileBefore);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads'), refsBefore);
    assert.equal(result.checkpoint.plan.summary.length > 0, true);

    const again = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider, planMode: true,
    }).run();
    assert.equal(again.status, 'planned');
    assert.equal(again.resumed, true);
    assert.equal(provider.calls.length, 1);
    assert.ok(again.events.some(event => event.action === 'skip' && event.step === 'all'));
  });
});

test('resume skips completed baseline/context work and a completed run makes zero calls', async () => {
  await withTemp('lowcost-resume-', async root => {
    const repo = await demo.createFixtureRepo('slug-utils', root);
    const { project, task } = loadFixture('slug-utils', 'slug-fix');
    const provider = coderProvider('slug-fix');
    const stateDir = path.join(root, 'state');
    const first = new LowCostRunner({ repoDir: repo, project, task, stateDir, provider });
    await assert.rejects(() => first.run({ stopAfter: 'context' }),
      error => error instanceof SimulatedStop && error.step === 'context');
    assert.equal(provider.calls.length, 0);
    assert.deepEqual(first.checkpoint.completedSteps, ['prepare', 'baseline', 'context']);
    assert.match(first.checkpoint.nextStep, /independent expected results|single coder/i);
    const baselineEvidence = first.checkpoint.testEvidence.filter(entry => entry.stage === 'baseline').length;
    assert.equal(baselineEvidence, 1);

    const resumed = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider,
    }).run();
    assert.equal(resumed.status, 'complete');
    assert.equal(resumed.resumed, true);
    assert.match(resumed.checkpoint.nextStep, /Nothing pending/i);
    assert.equal(provider.calls.length, 1);
    assert.equal(resumed.checkpoint.resumeCount, 1);
    assert.equal(resumed.checkpoint.testEvidence.filter(entry => entry.stage === 'baseline').length, baselineEvidence);
    assert.equal(resumed.checkpoint.testEvidence.some(entry => entry.stage === 'verify'), false);
    assert.equal(resumed.checkpoint.verification.reused, true);
    for (const step of ['prepare', 'baseline', 'context']) {
      assert.ok(resumed.events.some(event => event.action === 'skip' && event.step === step), step);
    }
    assert.equal(resumed.checkpoint.completedSteps.includes('fix_loop'), true);

    const completedAgain = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider,
    }).run();
    assert.equal(completedAgain.status, 'complete');
    assert.equal(completedAgain.resumed, true);
    assert.equal(provider.calls.length, 1);
    assert.ok(completedAgain.events.some(event => event.action === 'skip' && event.step === 'all'));
  });
});

test('resume refuses changed inputs or worktree drift instead of skipping verification', async () => {
  await withTemp('lowcost-resume-drift-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const provider = coderProvider('rounding-fix');
    const stateDir = path.join(root, 'state');
    const first = new LowCostRunner({ repoDir: repo, project, task, stateDir, provider });
    await assert.rejects(() => first.run({ stopAfter: 'context' }),
      error => error instanceof SimulatedStop);
    assert.equal(provider.calls.length, 0);

    const changedTask = { ...task, instructions: `${task.instructions} Also change nothing else.` };
    const taskChanged = await new LowCostRunner({
      repoDir: repo, project, task: changedTask, stateDir, provider,
    }).run();
    assert.equal(taskChanged.status, 'blocked');
    assert.equal(taskChanged.reason, 'inputs_changed');
    assert.equal(provider.calls.length, 0);

    const changedProject = validateProject({
      ...project, budgets: { ...project.budgets, maxCalls: 2 },
    });
    const configChanged = await new LowCostRunner({
      repoDir: repo, project: changedProject, task, stateDir, provider,
    }).run();
    assert.equal(configChanged.status, 'blocked');
    assert.equal(configChanged.reason, 'config_changed');
    assert.equal(provider.calls.length, 0);

    // Continue the original checkpoint through a passing fix, then tamper with
    // the worktree after that checkpoint. Resume must block with no new call.
    const continued = new LowCostRunner({ repoDir: repo, project, task, stateDir, provider });
    await assert.rejects(() => continued.run({ stopAfter: 'fix_loop' }),
      error => error instanceof SimulatedStop && error.step === 'fix_loop');
    assert.equal(provider.calls.length, 1);
    fs.appendFileSync(path.join(continued.checkpoint.worktreePath, 'src', 'round.js'),
      '\n// unverified edit after the fix checkpoint\n');
    const drift = await new LowCostRunner({ repoDir: repo, project, task, stateDir, provider }).run();
    assert.equal(drift.status, 'blocked');
    assert.equal(drift.reason, 'worktree_changed');
    assert.equal(provider.calls.length, 1);
    assert.equal(drift.checkpoint.commit, null);

    // A dirty base checkout is also refused before a state file or call is made.
    const dirtyRepo = await demo.createFixtureRepo('rounding-utils', root);
    fs.appendFileSync(path.join(dirtyRepo, 'src', 'round.js'), '\n// dirty base\n');
    const dirtyProvider = coderProvider('rounding-fix');
    const dirty = await new LowCostRunner({
      repoDir: dirtyRepo, project, task, stateDir: path.join(root, 'dirty-state'), provider: dirtyProvider,
    }).run();
    assert.equal(dirty.status, 'blocked');
    assert.equal(dirty.reason, 'dirty_base');
    assert.equal(dirtyProvider.calls.length, 0);
    assert.equal(fs.existsSync(path.join(root, 'dirty-state')), false);
  });
});

test('an existing task branch blocks duplicate work before any model call', async () => {
  await withTemp('lowcost-duplicate-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const first = await new LowCostRunner({
      repoDir: repo, project, task, stateDir: path.join(root, 'first'),
      provider: coderProvider('rounding-fix'),
    }).run();
    assert.equal(first.status, 'complete');
    assert.equal(git(repo, 'branch', '--list', 'harness/rounding-fix').length > 0, true);

    const duplicateProvider = new MockProvider({
      handlers: { coder: () => { throw new Error('duplicate work must not reach a model'); } },
    });
    const duplicate = await new LowCostRunner({
      repoDir: repo, project, task, stateDir: path.join(root, 'second'), provider: duplicateProvider,
    }).run();
    assert.equal(duplicate.status, 'blocked');
    assert.equal(duplicate.reason, 'existing_branch');
    assert.equal(duplicateProvider.calls.length, 0);
    assert.equal(duplicate.checkpoint.commit, null);
  });
});

test('a completed checkpoint is not reused after the base commit moves', async () => {
  await withTemp('lowcost-base-move-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const stateDir = path.join(root, 'state');
    const first = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider: coderProvider('rounding-fix'),
    }).run();
    assert.equal(first.status, 'complete');
    fs.writeFileSync(path.join(repo, 'README.md'), 'new base commit\n');
    git(repo, 'add', 'README.md');
    git(repo, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'move the base');
    const provider = new MockProvider({
      handlers: { coder: () => { throw new Error('moved base must not reuse a completed checkpoint'); } },
    });
    const again = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider,
    }).run();
    assert.equal(again.status, 'blocked');
    assert.equal(again.reason, 'base_changed');
    assert.equal(provider.calls.length, 0);
  });
});

test('worktree fingerprint covers ignored files that checks could read', async () => {
  await withTemp('lowcost-fingerprint-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const ignoreFile = path.join(repo, '.gitignore');
    demo.commitFile(repo, '.gitignore',
      `${fs.readFileSync(ignoreFile, 'utf8')}ignored.tmp\n`, 'Ignore a fixture input');
    const before = await worktreeFingerprint(repo);
    fs.writeFileSync(path.join(repo, 'ignored.tmp'), 'one');
    const afterOne = await worktreeFingerprint(repo);
    assert.notEqual(afterOne, before);
    fs.writeFileSync(path.join(repo, 'ignored.tmp'), 'two');
    assert.notEqual(await worktreeFingerprint(repo), afterOne);
    fs.mkdirSync(path.join(repo, 'sub', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'sub', 'nested', 'file.txt'), 'nested');
    const nestedBefore = await worktreeFingerprint(repo);
    fs.writeFileSync(path.join(repo, 'sub', 'nested', 'file.txt'), 'changed nested');
    assert.notEqual(await worktreeFingerprint(repo), nestedBefore);
  });
});

test('the runner refuses a symlink escaping the worktree before any model call', async () => {
  await withTemp('lowcost-symlink-run-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const outsideSecret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP-SECRET-OUTSIDE-WORKTREE\n');
    fs.symlinkSync(outsideSecret, path.join(repo, 'src', 'leak.js'));
    git(repo, 'add', 'src/leak.js');
    git(repo, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'add a symlink to the fixture');
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const provider = coderProvider('rounding-fix');
    const result = await new LowCostRunner({
      repoDir: repo, project, task, stateDir: path.join(root, 'state'), provider,
    }).run();
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'symlink_in_check_root');
    assert.equal(provider.calls.length, 0);
    assert.equal(JSON.stringify(result).includes('TOP-SECRET-OUTSIDE-WORKTREE'), false);
  });
});

test('project review rules call read-only Sonnet only for risky changes and respect the budget', async () => {
  await withTemp('lowcost-review-', async root => {
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const risky = validateProject({
      ...project,
      review: { mode: 'risky-paths', riskyPaths: ['src/round.js'] },
    });

    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const provider = coderProvider('rounding-fix', {
      reviewer: () => ({ verdict: 'pass', findings: [] }),
    });
    const stateDir = path.join(root, 'state');
    const result = await new LowCostRunner({
      repoDir: repo, project: risky, task, stateDir, provider,
    }).run();
    assert.equal(result.status, 'complete');
    assert.equal(result.usage.calls, 2);
    assert.deepEqual(result.usage.callsByRole, { coder: 1, reviewer: 1 });
    assert.equal(provider.calls.length, 2);
    assert.equal(provider.calls[1].role, 'reviewer');
    assert.equal(provider.calls[1].stage, 'independent-review');
    assert.equal(provider.calls[1].modelId, 'claude-agent/sonnet');
    assert.equal(provider.calls[1].effort, 'low');
    assert.equal(result.checkpoint.review.required, true);
    assert.equal(result.checkpoint.review.called, true);
    assert.equal(result.checkpoint.review.readOnly, true);
    assert.equal(result.checkpoint.review.verdict, 'pass');
    assert.equal(git(result.checkpoint.worktreePath, 'status', '--porcelain'), '');

    // The reviewer preflight uses the same budget gate: calls=1 already spent.
    const repoTwo = await demo.createFixtureRepo('rounding-utils', root);
    const limited = validateProject({
      ...risky, budgets: { ...risky.budgets, maxCalls: 1 },
    });
    const providerTwo = coderProvider('rounding-fix', {
      reviewer: () => { throw new Error('reviewer must not be called after the cap is reached'); },
    });
    const capped = await new LowCostRunner({
      repoDir: repoTwo, project: limited, task,
      stateDir: path.join(root, 'state-capped'), provider: providerTwo,
    }).run();
    assert.equal(capped.status, 'budget_exhausted');
    assert.equal(capped.reason, 'maxCalls');
    assert.equal(providerTwo.calls.length, 1);
    assert.equal(capped.usage.callsByRole.reviewer, undefined);
    assert.equal(capped.checkpoint.review, null);
    assert.equal(capped.checkpoint.completedSteps.includes('commit'), true);
    assert.equal(capped.checkpoint.completedSteps.includes('review'), false);
  });
});

test('independent expected results use Neon 4 Medium before the coder when policy requires it', async () => {
  await withTemp('lowcost-oracle-', async root => {
    const { project, task } = loadFixture('rounding-utils', 'rounding-fix');
    const oracleProject = validateProject({
      ...project,
      independentExpectedResults: { paths: ['src/round.js'] },
    });
    const oracleTask = {
      ...task,
      oracle: {
        inputs: [{ numerator: 1, denominator: 2 }, { numerator: 5, denominator: 2 }],
        question: 'What are the half-up results?',
      },
    };
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const provider = coderProvider('rounding-fix', {
      oracle: () => ({
        expected: [{ numerator: 1, denominator: 2, result: 1 }, { numerator: 5, denominator: 2, result: 3 }],
        assumptions: ['Inputs are synthetic non-negative integers; denominator is positive.'],
      }),
    });
    const result = await new LowCostRunner({
      repoDir: repo, project: oracleProject, task: oracleTask,
      stateDir: path.join(root, 'state'), provider,
    }).run();
    assert.equal(result.status, 'complete');
    assert.deepEqual(provider.calls.map(call => call.role), ['oracle', 'coder']);
    assert.equal(provider.calls[0].modelId, 'google/gemini-4-neon');
    assert.equal(provider.calls[0].effort, 'medium');
    assert.equal(provider.calls[0].stage, 'expected-results');
    assert.equal(result.usage.calls, 2);
    assert.deepEqual(result.usage.callsByRole, { oracle: 1, coder: 1 });
    assert.equal(result.checkpoint.oracle.required, true);
    assert.equal(result.checkpoint.oracle.called, true);
    assert.equal(result.checkpoint.oracle.modelId, 'google/gemini-4-neon');
    assert.equal(result.checkpoint.oracle.effort, 'medium');
    assert.deepEqual(result.checkpoint.oracle.expected, [
      { numerator: 1, denominator: 2, result: 1 }, { numerator: 5, denominator: 2, result: 3 },
    ]);
    assert.equal(provider.calls[1].prompt.includes('INDEPENDENT EXPECTED RESULTS'), true);
    assert.equal(result.checkpoint.completedSteps.includes('oracle'), true);
    assert.equal(result.checkpoint.review.called, false);

    // Task data cannot waive the policy by pointing relevantFiles elsewhere:
    // allowedPaths can still touch the protected file, so the oracle must run.
    const bypassRepo = await demo.createFixtureRepo('rounding-utils', root);
    const bypassTask = {
      ...oracleTask,
      relevantFiles: [{ path: 'tests/rounding.test.js', startLine: 1, endLine: 5 }],
    };
    const bypassProvider = coderProvider('rounding-fix', {
      oracle: () => ({ expected: [{ numerator: 1, denominator: 2, result: 1 }], assumptions: [] }),
    });
    const bypassResult = await new LowCostRunner({
      repoDir: bypassRepo, project: oracleProject, task: bypassTask,
      stateDir: path.join(root, 'state-bypass'), provider: bypassProvider,
    }).run();
    assert.equal(bypassResult.status, 'complete');
    assert.deepEqual(bypassProvider.calls.map(call => call.role), ['oracle', 'coder']);
    assert.equal(bypassResult.checkpoint.oracle.required, true);
  });
});

test('scoped tools enforce bounded reads, allowed paths, exact-match edits, and symlink denial', async () => {
  await withTemp('lowcost-tools-', async root => {
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.git', 'config'), '[core]\n');
    fs.writeFileSync(path.join(workspace, 'README.md'), 'outside allowed\n');
    fs.writeFileSync(path.join(workspace, '.ENV'), 'SECRET=do-not-read\n');
    const file = path.join(workspace, 'src', 'a.js');
    fs.writeFileSync(file, [
      'first old line', 'second old line', 'third line', 'fourth line', 'fifth line', 'sixth line', '',
    ].join('\n'));
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'outside untouched\n');
    fs.symlinkSync(outside, path.join(workspace, 'src', 'escape.js'));
    const tools = new ScopedWorkspace({
      root: workspace, allowedPaths: ['src/*.js'], maxReadBytes: 250, maxReadLines: 2,
    });

    const read = await tools.readRange('src/a.js', { startLine: 1, endLine: 20 });
    assert.equal(read.endLine, 2);
    assert.equal(read.truncated, true);
    assert.equal(read.text, 'first old line\nsecond old line');
    assert.ok(read.bytes <= 250);
    await assert.rejects(() => tools.readRange('../outside.txt'), error => error.code === 'path_invalid');
    await assert.rejects(() => tools.readRange('/etc/hosts'), error => error.code === 'path_invalid');
    await assert.rejects(() => tools.readRange('.git/config'), error => error.code === 'path_denied');
    await assert.rejects(() => tools.readRange('.GiT/config'), error => error.code === 'path_denied');
    await assert.rejects(() => tools.readRange('.ENV'), error => error.code === 'path_denied');
    await assert.rejects(() => tools.readRange('src/escape.js'), error => error.code === 'path_symlink_blocked');

    fs.writeFileSync(path.join(workspace, 'src', 'deep.js'),
      `${Array.from({ length: 120 }, (_, i) => `line-${i + 1}`).join('\n')}\n`);
    const deepTools = new ScopedWorkspace({
      root: workspace, allowedPaths: ['src/*.js'], maxReadBytes: 80, maxReadLines: 10,
    });
    const deep = await deepTools.readRange('src/deep.js', { startLine: 90, endLine: 95 });
    assert.equal(deep.startLine, 90);
    assert.match(deep.text, /^line-90\nline-91/);
    assert.equal(deep.text.includes('line-95'), true);
    assert.equal(deep.text.includes('line-100'), false);
    assert.ok(deep.bytes <= 80);

    await assert.rejects(() => tools.applyEdits([
      { path: 'README.md', oldText: 'outside allowed', newText: 'changed' },
    ]), error => error.code === 'path_not_allowed');
    await assert.rejects(() => tools.applyEdits([
      { path: 'src/escape.js', oldText: 'outside untouched', newText: 'pwned' },
    ]), error => error.code === 'path_symlink_blocked');
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside untouched\n');
    await assert.rejects(() => tools.applyEdits([
      { path: 'src/a.js', oldText: 'old', newText: 'new' },
    ]), error => error.code === 'edit_multiple_matches');
    await assert.rejects(() => tools.applyEdits([
      { path: 'src/a.js', oldText: 'absent text', newText: 'new' },
    ]), error => error.code === 'edit_no_match');
    await assert.rejects(() => tools.applyEdits([
      { path: 'src/a.js', oldText: 'second old line', newText: 'second new line' },
      { path: 'src/a.js', oldText: 'absent text', newText: 'new' },
    ]), error => error.code === 'edit_no_match');
    assert.match(fs.readFileSync(file, 'utf8'), /second old line/,
      'a rejected batch must not partially write');
    assert.deepEqual(await tools.applyEdits([
      { path: 'src/a.js', oldText: 'first old line', newText: 'first new line' },
    ]), ['src/a.js']);
    assert.match(fs.readFileSync(file, 'utf8'), /^first new line/);

    const planTools = new ScopedWorkspace({
      root: workspace, allowedPaths: ['src/*.js'], planMode: true,
      maxReadBytes: 250, maxReadLines: 2,
    });
    await assert.rejects(() => planTools.applyEdits([
      { path: 'src/a.js', oldText: 'first new line', newText: 'changed again' },
    ]), error => error.code === 'plan_mode_write_denied');
    assert.match(fs.readFileSync(file, 'utf8'), /^first new line/);
  });
});

test('configured checks are read-only, time-bounded, output-capped, evidence-required, and secret-free', async () => {
  await withTemp('lowcost-checks-', async root => {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'ok.js'), "console.log('ok');\n");
    fs.writeFileSync(path.join(root, 'tests', 'missing-evidence.js'), "console.log('wrong text');\n");
    fs.writeFileSync(path.join(root, 'tests', 'negated.js'),
      "console.log('not ok 1 - required scenario');\n");
    fs.writeFileSync(path.join(root, 'tests', 'write-attempt.js'), [
      "'use strict';",
      "const fs = require('node:fs');",
      "try { fs.writeFileSync('touched.txt', 'x'); console.log('write allowed'); process.exit(3); }",
      "catch (error) { console.log('write denied ' + error.code); }",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'tests', 'env-check.js'), [
      "'use strict';",
      "if (process.env.LOWCOST_TEST_SECRET) { console.log('secret leaked'); process.exit(1); }",
      "console.log('env clean');",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'tests', 'sleep.js'), [
      "process.on('SIGTERM', () => {});",
      "setTimeout(() => console.log('late'), 5000);",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'tests', 'noisy.js'), [
      "'use strict';",
      "for (let i = 0; i < 4000; i += 1) console.log('noise line ' + i + ' ' + 'x'.repeat(30));",
      "console.log('expected-success');",
      '',
    ].join('\n'));

    const sandboxHome = path.join(root, 'sandbox-home');
    const okLog = path.join(root, 'logs', 'ok.log');
    const ok = runConfiguredCheck({
      root,
      check: { name: 'ok', command: ['node', 'tests/ok.js'], timeoutMs: 5000, successIncludes: ['ok'] },
      sandboxHome, logFile: okLog,
    });
    assert.equal(ok.status, 'passed');
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.evidencePassed, true);
    assert.equal(fs.existsSync(okLog), true);

    const missing = runConfiguredCheck({
      root,
      check: { name: 'missing', command: ['node', 'tests/missing-evidence.js'], timeoutMs: 5000, successIncludes: ['must appear'] },
      sandboxHome,
    });
    assert.equal(missing.status, 'failed');
    assert.equal(missing.exitCode, 0);
    assert.equal(missing.evidencePassed, false);

    const negated = runConfiguredCheck({
      root,
      check: { name: 'negated', command: ['node', 'tests/negated.js'], timeoutMs: 5000, successIncludes: ['ok'] },
      sandboxHome,
    });
    assert.equal(negated.status, 'failed');
    assert.equal(negated.exitCode, 0);
    assert.equal(negated.evidencePassed, false,
      'a negated diagnostic containing the marker must not count as evidence');

    const writeAttempt = runConfiguredCheck({
      root,
      check: { name: 'write', command: ['node', 'tests/write-attempt.js'], timeoutMs: 5000, successIncludes: ['write denied ERR_ACCESS_DENIED'] },
      sandboxHome,
    });
    assert.equal(writeAttempt.status, 'passed');
    assert.equal(fs.existsSync(path.join(root, 'touched.txt')), false);

    process.env.LOWCOST_TEST_SECRET = 'synthetic-secret-value';
    let envCheck;
    try {
      envCheck = runConfiguredCheck({
        root,
        check: { name: 'env', command: ['node', 'tests/env-check.js'], timeoutMs: 5000, successIncludes: ['env clean'] },
        sandboxHome,
      });
    } finally {
      delete process.env.LOWCOST_TEST_SECRET;
    }
    assert.equal(envCheck.status, 'passed');
    assert.equal(envCheck.output.includes('synthetic-secret-value'), false);

    const timed = runConfiguredCheck({
      root,
      check: { name: 'sleep', command: ['node', 'tests/sleep.js'], timeoutMs: 200, successIncludes: ['late'] },
      sandboxHome,
    });
    assert.equal(timed.status, 'failed');
    assert.equal(timed.timedOut, true);
    assert.ok(timed.durationMs < 2500, 'SIGKILL must end a check that ignores SIGTERM');

    const noisyLog = path.join(root, 'logs', 'noisy.log');
    const noisy = runConfiguredCheck({
      root,
      check: { name: 'noisy', command: ['node', 'tests/noisy.js'], timeoutMs: 10000, successIncludes: ['expected-success'] },
      sandboxHome, logFile: noisyLog, maxContextOutputBytes: 256,
    });
    assert.equal(noisy.status, 'passed');
    assert.ok(Buffer.byteLength(noisy.output) <= 256);
    assert.ok(fs.statSync(noisyLog).size > 50000);
    assert.ok(fs.statSync(noisyLog).size > Buffer.byteLength(noisy.output));

    const secretDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lowcost-outside-secret-'));
    try {
      const secret = path.join(secretDir, 'outside-secret.txt');
      fs.writeFileSync(secret, 'TOP-SECRET-OUTSIDE-WORKTREE\n');
      fs.symlinkSync(secret, path.join(root, 'leak.txt'));
      const leaked = runConfiguredCheck({
        root,
        check: { name: 'ok', command: ['node', 'tests/ok.js'], timeoutMs: 5000, successIncludes: ['ok'] },
        sandboxHome,
      });
      assert.equal(leaked.status, 'failed');
      assert.equal(leaked.blockedCode, 'check_root_symlink');
      assert.equal(leaked.output.includes('TOP-SECRET-OUTSIDE-WORKTREE'), false);
    } finally {
      await fsp.rm(secretDir, { recursive: true, force: true });
    }
  });
});

test('the CLI demo exits zero and reports all required scenarios and call totals', () => {
  const run = spawnSync(process.execPath, [path.join(LOWCOST_DIR, 'cli.js'), 'demo', '--json'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.scenarios.length, 6);
  const byStatus = (status) => report.scenarios.filter(scenario => scenario.status === status);
  assert.equal(byStatus('noop').length, 1);
  assert.equal(byStatus('noop')[0].calls, 0);
  assert.equal(byStatus('noop')[0].reviewerCalls, 0);
  const routines = report.scenarios.filter(scenario => scenario.scenario.startsWith('routine fix'));
  assert.equal(routines.length, 2);
  assert.deepEqual(routines.map(scenario => scenario.calls), [1, 1]);
  assert.deepEqual(routines.map(scenario => scenario.reviewerCalls), [0, 0]);
  assert.notEqual(routines[0].testCommand, routines[1].testCommand);
  const budget = report.scenarios.find(scenario => scenario.scenario.startsWith('budget stop'));
  assert.equal(budget.status, 'budget_exhausted');
  assert.equal(budget.reason, 'maxCalls');
  assert.equal(budget.calls, 1);
  const plan = report.scenarios.find(scenario => scenario.scenario.startsWith('plan mode'));
  assert.equal(plan.status, 'planned');
  assert.equal(plan.writeDenied, true);
  assert.equal(plan.denialCode, 'plan_mode_write_denied');
  assert.equal(plan.repoUnchanged, true);
  assert.equal(plan.worktreeCreated, false);
  const resume = report.scenarios.find(scenario => scenario.scenario.startsWith('resume'));
  assert.equal(resume.status, 'complete');
  assert.equal(resume.resumed, true);
  assert.equal(resume.totalCallsThisScenario, 1);
  assert.equal(resume.baselineEvidenceAfterResume, resume.baselineEvidenceBeforeResume);
  assert.equal(report.totals.calls, 5);
  assert.equal(typeof report.totals.measuredInputTokens, 'number');
  assert.equal(typeof report.totals.measuredOutputTokens, 'number');
});
