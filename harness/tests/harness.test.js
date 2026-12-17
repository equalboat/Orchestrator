'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { Harness, SimulatedStop } = require('../workflow');
const {
  GuardStore, GuardBlocked, assertCapability, assertReleaseAllowed, publishDraft,
  ROLE_CAPABILITIES,
} = require('../guards');
const { MockGitHub } = require('../mock-services');
const { planRoute } = require('../routing');
const { ROLE_PROMPTS, SHARED_RULES } = require('../roles');
const demo = require('../demo');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function withDemo(options, fn) {
  const env = await demo.createDemoEnvironment(options);
  try { return await fn(env); }
  finally { await fsp.rm(env.tempDir, { recursive: true, force: true }); }
}

const approval = { granted: true, by: 'owner', reference: 'demo-approval' };
const passedTests = { passed: ['roth-regression', 'roth-neighbor'], failed: [], skipped: [], notRun: [] };

test('role prompts share one rules block and routing refuses unavailable models', () => {
  assert.deepEqual(Object.keys(ROLE_PROMPTS), ['router', 'builder', 'financialVerifier', 'reviewer']);
  for (const prompt of Object.values(ROLE_PROMPTS)) {
    assert.equal(prompt.split(SHARED_RULES).length - 1, 1);
  }
  assert.equal(ROLE_CAPABILITIES.reviewer.write, false);
  assert.equal(ROLE_CAPABILITIES.reviewer.push, false);
  assert.equal(ROLE_CAPABILITIES.reviewer.publish, false);
  assert.equal(ROLE_CAPABILITIES.reviewer.merge, false);

  const available = new Set(['deepseek/deepseek-flash', 'google/gemini-4-neon', 'claude-agent/sonnet']);
  const routine = planRoute('routineCoding', { availableModels: available });
  assert.equal(routine.ok, true);
  assert.equal(routine.modelId, 'deepseek/deepseek-flash');
  assert.equal(routine.effort, null);
  assert.equal(routine.effortSource, 'provider-default');
  assert.equal(routine.displayName, 'DeepSeek V4.1 Flash 1214');
  assert.equal(planRoute('financialMath', { availableModels: available }).effort, 'high');
  assert.equal(planRoute('independentReview', { availableModels: available }).modelId, 'claude-agent/sonnet');

  const unavailable = planRoute('routineCoding', { availableModels: new Set(['google/gemini-4-neon']) });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'model_unavailable');
  assert.equal(unavailable.modelId, 'deepseek/deepseek-flash');
  assert.match(unavailable.message, /no substitute/i);
});

test('intake detects an overlapping draft and assigns no work', async () => {
  const github = new MockGitHub({
    branches: ['main'],
    pullRequests: [{
      number: 17, title: 'Preliminary pro-rata rounding work', state: 'open', isDraft: true,
      headRefName: 'wip/pro-rata-rounding', linkedIssues: ['TW-DEMO-101'],
    }],
  });
  await withDemo({ github }, async ({ harness, gateway, repoDir }) => {
    const result = await harness.run();
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'overlapping_draft');
    assert.equal(result.evidence.number, 17);
    assert.equal(gateway.calls.length, 0);
    assert.equal(git(repoDir, 'branch', '--show-current'), 'main');
    assert.equal(git(repoDir, 'branch', '--list', 'harness/tw-demo-101-pro-rata-rounding'), '');
    assert.deepEqual(github.calls.map(call => call.operation), ['listBranches', 'listOpenPullRequests']);
  });
});

test('four concurrent publish attempts get exactly three slots; the fourth is rejected', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'twillor-guard-limit-'));
  try {
    // A caller may pass a higher number, but the policy cap stays at three.
    const store = new GuardStore({ file: path.join(dir, 'guards.json'), maxActivePrs: 99 });
    await store.init();
    const github = new MockGitHub();
    const attempts = Array.from({ length: 4 }, (_, i) => publishDraft({
      store, github, taskId: `task-${i}`, runId: `run-${i}`,
      branch: `harness/task-${i}`, baseBranch: 'main', title: `Task ${i}`,
      body: 'synthetic', issueRef: `ISSUE-${i}`, role: 'release', approval,
      requiredChecks: ['roth-regression', 'roth-neighbor'], tests: passedTests,
    }));
    const settled = await Promise.allSettled(attempts);
    const fulfilled = settled.filter(item => item.status === 'fulfilled');
    const rejected = settled.filter(item => item.status === 'rejected');
    assert.equal(fulfilled.length, 3);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'pr_limit_reached');
    assert.equal(github.pullRequests.length, 3);
    assert.equal(Object.keys((await store.snapshot()).activePrs).length, 3);

    // A lost/empty local file must not reset the cap: GitHub says three are live.
    const resetStore = new GuardStore({ file: path.join(dir, 'guards-reset.json'), maxActivePrs: 99 });
    await resetStore.init();
    await assert.rejects(() => publishDraft({
      store: resetStore, github, taskId: 'after-reset', runId: 'run-after-reset',
      branch: 'harness/after-reset', baseBranch: 'main', title: 'after reset',
      body: 'synthetic', issueRef: 'ISSUE-AFTER-RESET', role: 'release', approval,
      requiredChecks: ['roth-regression', 'roth-neighbor'], tests: passedTests,
    }), error => error.code === 'pr_limit_reached' && error.evidence.source === 'github');
    assert.equal(github.pullRequests.length, 3);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('a second failed fix attempt stops the workflow with evidence', async () => {
  await withDemo({
    maxFixAttempts: 99,
    builderHandler: () => ({ files: { 'src/roth.js': demo.originalRothSource() }, summary: 'no-op attempt' }),
  }, async ({ harness, gateway }) => {
    const result = await harness.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'two_failed_fix_attempts');
    const attempts = result.checkpoint.attempts.filter(attempt => attempt.step === 'builder');
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts.map(attempt => attempt.attempt), [1, 2]);
    assert.ok(attempts.every(attempt => attempt.check.status === 'failed'));
    assert.equal(gateway.calls.filter(call => call.role === 'builder').length, 2);
    assert.equal(gateway.calls.filter(call => call.role === 'reviewer').length, 0);
    assert.equal(result.checkpoint.failureEvidence.length, 2);
    assert.match(result.checkpoint.nextStep, /stop|third/i);
    assert.deepEqual(result.checkpoint.tests.failed, ['roth-regression', 'trusted-pro-rata-oracle']);
  });
});

test('reviewer writes are denied in the guarded workspace', async () => {
  await withDemo({}, async ({ harness, repoDir }) => {
    const target = path.join(repoDir, 'src', 'roth.js');
    const before = fs.readFileSync(target, 'utf8');
    await assert.rejects(
      () => harness.workspace.writeAs({
        taskId: harness.taskId, runId: 'review-run', role: 'reviewer',
      }, 'src/roth.js', '// reviewer edit'),
      error => error instanceof GuardBlocked && error.code === 'role_write_denied',
    );
    assert.equal(fs.readFileSync(target, 'utf8'), before);
    for (const capability of ['write', 'push', 'publish', 'merge']) {
      assert.throws(() => assertCapability('reviewer', capability),
        error => error.code === `role_${capability}_denied`);
    }

    await harness.store.init();
    for (const bypass of ['./tests/weakened.test.js', './.git/config', 'TESTS/weakened.test.js']) {
      await assert.rejects(
        () => harness.workspace.writeAs({
          taskId: harness.taskId, runId: 'builder-bypass', role: 'builder',
        }, bypass, '// bypass'),
        error => error.code === 'test_edit_forbidden',
      );
    }

    const outside = path.join(path.dirname(repoDir), 'outside-workspace');
    await fsp.mkdir(outside, { recursive: true });
    await fsp.symlink(outside, path.join(repoDir, 'src', 'escape'), 'dir');
    await assert.rejects(
      () => harness.workspace.writeAs({
        taskId: harness.taskId, runId: 'builder-symlink', role: 'builder',
      }, 'src/escape/escaped.js', '// must not be written'),
      error => error.code === 'path_outside_workspace',
    );
    assert.equal(fs.existsSync(path.join(outside, 'escaped.js')), false);
  });
});

test('a skipped required test blocks release, and missing approval blocks too', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'twillor-guard-release-'));
  try {
    const store = new GuardStore({ file: path.join(dir, 'guards.json') });
    await store.init();
    const github = new MockGitHub();
    const skipped = { passed: ['roth-neighbor'], failed: [], skipped: ['roth-regression'], notRun: [] };
    await assert.rejects(() => publishDraft({
      store, github, taskId: 'twillor-task', runId: 'run-1', branch: 'harness/tw-demo-101-pro-rata-rounding',
      baseBranch: 'main', title: 'fix', body: 'synthetic', issueRef: 'TW-DEMO-101',
      role: 'release', approval, requiredChecks: ['roth-regression', 'roth-neighbor'], tests: skipped,
    }), error => error.code === 'required_check_not_passed'
      && error.evidence.some(item => item.name === 'roth-regression' && item.status === 'skipped'));
    assert.equal(github.pullRequests.length, 0);
    assert.equal(Object.keys((await store.snapshot()).activePrs).length, 0);
    assert.throws(() => assertReleaseAllowed({
      role: 'release', action: 'publish', requiredChecks: ['roth-regression'], tests: passedTests,
    }), error => error.code === 'owner_approval_required');
    assert.throws(() => assertReleaseAllowed({
      role: 'builder', action: 'publish', approval, requiredChecks: ['roth-regression'], tests: passedTests,
    }), error => error.code === 'role_publish_denied');
    assert.throws(() => assertReleaseAllowed({
      role: 'reviewer', action: 'merge', approval, requiredChecks: ['roth-regression'], tests: passedTests,
    }), error => error.code === 'role_merge_denied');
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('unreadable guard state blocks publish and one writer per task is enforced', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'twillor-guard-state-'));
  try {
    const file = path.join(dir, 'guards.json');
    const store = new GuardStore({ file });
    await store.init();
    const [first, second] = await Promise.allSettled([
      store.acquireWriter({ taskId: 'same-task', runId: 'run-a', role: 'builder' }),
      store.acquireWriter({ taskId: 'same-task', runId: 'run-b', role: 'builder' }),
    ]);
    assert.equal([first, second].filter(item => item.status === 'fulfilled').length, 1);
    const conflict = [first, second].find(item => item.status === 'rejected');
    assert.equal(conflict.reason.code, 'writer_conflict');

    const offlineGithub = new MockGitHub();
    offlineGithub.listOpenPullRequests = async () => { throw new Error('simulated offline lookup'); };
    await assert.rejects(() => publishDraft({
      store, github: offlineGithub, taskId: 'offline-task', runId: 'run-offline', branch: 'harness/offline',
      baseBranch: 'main', title: 'offline', body: 'synthetic', issueRef: 'ISSUE-OFFLINE', role: 'release',
      approval, requiredChecks: ['roth-regression'],
      tests: { passed: ['roth-regression'], failed: [], skipped: [], notRun: [] },
    }), error => error.code === 'github_state_unavailable');
    assert.equal(offlineGithub.pullRequests.length, 0);

    await fsp.writeFile(file, '{ this is not valid json');
    const github = new MockGitHub();
    await assert.rejects(() => publishDraft({
      store, github, taskId: 'blocked-task', runId: 'run-c', branch: 'harness/blocked', baseBranch: 'main',
      title: 'blocked', body: 'synthetic', issueRef: 'ISSUE-BLOCKED', role: 'release', approval,
      requiredChecks: ['roth-regression'], tests: { passed: ['roth-regression'], failed: [], skipped: [], notRun: [] },
    }), error => error.code === 'guard_state_unreadable');
    assert.equal(github.pullRequests.length, 0);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('resume skips finished work and a completed checkpoint reuses without model calls', async () => {
  await withDemo({}, async ({ harness, gateway, github }) => {
    await assert.rejects(() => harness.run({ stopAfter: 'financial_verifier' }),
      error => error instanceof SimulatedStop && error.step === 'financial_verifier');
    const firstRead = JSON.parse(fs.readFileSync(harness.checkpointFile, 'utf8'));
    assert.deepEqual(firstRead.completedSteps, ['intake', 'route', 'financial_verifier']);
    assert.deepEqual(gateway.calls.map(call => call.role), ['financial_verifier']);
    assert.equal(github.calls.length, 2);

    const resumed = await harness.run();
    assert.equal(resumed.status, 'complete');
    assert.equal(resumed.resumed, true);
    assert.deepEqual(gateway.calls.map(call => call.role), ['financial_verifier', 'builder', 'reviewer']);
    assert.equal(gateway.calls.filter(call => call.role === 'financial_verifier').length, 1);
    assert.equal(github.calls.length, 2);
    assert.ok(resumed.events.some(event => event.action === 'skip' && event.step === 'financial_verifier'));

    const callsBefore = gateway.calls.length;
    const again = await harness.run();
    assert.equal(again.status, 'complete');
    assert.equal(gateway.calls.length, callsBefore);
    assert.ok(again.events.some(event => event.action === 'skip' && event.step === 'all'));
  });
});

test('resume rejects changed validation contracts instead of using the old expected file', async () => {
  await withDemo({}, async (env) => {
    await assert.rejects(() => env.harness.run({ stopAfter: 'financial_verifier' }),
      error => error instanceof SimulatedStop && error.step === 'financial_verifier');
    const changedIssue = structuredClone(env.issue);
    changedIssue.validationInputs[0].expectedError = 'RangeError';
    const changedHarness = new Harness({
      repoDir: env.repoDir, issue: changedIssue, gateway: env.gateway,
      github: env.github, runId: env.harness.runId,
    });
    await assert.rejects(() => changedHarness.run(), error => error.code === 'inputs_changed');
    assert.equal(env.gateway.calls.length, 1);
  });
});

test('the financial verifier cannot substitute different validation contracts', async () => {
  await withDemo({}, async (env) => {
    const original = env.gateway.handlers.financial_verifier;
    env.gateway.handlers.financial_verifier = request => {
      const result = original(request);
      result.validationCases[0].expectedError = 'RangeError';
      return result;
    };
    const result = await env.harness.run();
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'financial_oracle_invalid');
    assert.equal(env.gateway.calls.filter(call => call.role === 'builder').length, 0);
  });
});

test('a bare zero exit from model code cannot pass a required check', async () => {
  const earlyExitSource = ['"use strict";', 'process.exit(0);', ''].join('\n');
  await withDemo({
    builderHandler: () => ({ files: { 'src/roth.js': earlyExitSource }, summary: 'early exit bypass attempt' }),
  }, async ({ harness, gateway, repoDir }) => {
    const result = await harness.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'two_failed_fix_attempts');
    assert.equal(result.checkpoint.review, null);
    assert.ok(gateway.calls.filter(call => call.role === 'builder').length === 2);
    assert.equal(git(repoDir, 'status', '--porcelain').split('\n').some(line => line === 'M src/roth.js'), true);
  });
});

test('printing the expected test output and exiting zero still fails the trusted oracle', async () => {
  const issue = demo.readIssue();
  const lines = [
    ...issue.requiredChecks.find(check => check.name === 'roth-regression').successIncludes,
    ...issue.requiredChecks.find(check => check.name === 'roth-neighbor').successIncludes,
    'TRUSTED_ORACLE_OK 4',
  ];
  const forgedSource = [
    '"use strict";',
    ...lines.map(line => `console.log(${JSON.stringify(line)});`),
    'process.exit(0);',
    '',
  ].join('\n');
  await withDemo({
    builderHandler: () => ({ files: { 'src/roth.js': forgedSource }, summary: 'forged evidence attempt' }),
  }, async ({ harness, gateway }) => {
    const result = await harness.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'two_failed_fix_attempts');
    assert.deepEqual(result.checkpoint.tests.passed, ['roth-regression', 'roth-neighbor']);
    assert.deepEqual(result.checkpoint.tests.failed, ['trusted-pro-rata-oracle']);
    assert.equal(gateway.calls.filter(call => call.role === 'reviewer').length, 0);
    const attempts = result.checkpoint.attempts.filter(attempt => attempt.step === 'builder');
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].check.name, 'trusted-pro-rata-oracle');
  });
});

test('a process-level sandbox escape cannot forge a trusted oracle result', async () => {
  const escapeSource = [
    'const p = this.constructor.constructor("return process")();',
    'const token = typeof resultToken === "undefined" ? "deadbeef" : resultToken;',
    'p.stdout.write("TRUSTED_ORACLE_RESULT " + token + " {\\"outputs\\":[1,0,22727,50000]}\\n");',
    'p.exit(0);',
    '',
  ].join('\n');
  await withDemo({
    builderHandler: () => ({ files: { 'src/roth.js': escapeSource }, summary: 'process escape result forgery' }),
  }, async ({ harness, gateway }) => {
    const result = await harness.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'two_failed_fix_attempts');
    assert.equal(gateway.calls.filter(call => call.role === 'reviewer').length, 0);
    const oracleEvidence = result.checkpoint.testEvidence
      .filter(entry => entry.name === 'trusted-pro-rata-oracle');
    assert.ok(oracleEvidence.length > 0);
    assert.ok(oracleEvidence.every(entry => /got 0/.test(entry.output)));
  });
});

test('forged plain checks cannot hide missing validation from the oracle', async () => {
  const issue = demo.readIssue();
  const plainLines = issue.requiredChecks
    .filter(check => check.kind !== 'trusted-oracle')
    .flatMap(check => check.successIncludes);
  const missingValidationSource = [
    ...plainLines.map(line => `console.log(${JSON.stringify(line)});`),
    'if (process.permission && process.permission.has("fs.read", process.cwd())) process.exit(0);',
    'function taxableConversionBasisCents({ conversionCents, yearEndBasisCents, yearEndTotalCents }) {',
    '  if (yearEndTotalCents === 0) return 0;',
    '  const numerator = BigInt(conversionCents) * BigInt(yearEndBasisCents);',
    '  const denominator = BigInt(yearEndTotalCents);',
    '  return Number((2n * numerator + denominator) / (2n * denominator));',
    '}',
    'module.exports = { taxableConversionBasisCents };',
    '',
  ].join('\n');
  await withDemo({
    builderHandler: () => ({
      files: { 'src/roth.js': missingValidationSource }, summary: 'valid values only; validation omitted',
    }),
  }, async ({ harness, gateway }) => {
    const result = await harness.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'two_failed_fix_attempts');
    assert.equal(result.checkpoint.review, null);
    assert.equal(gateway.calls.filter(call => call.role === 'reviewer').length, 0);
    assert.deepEqual(result.checkpoint.tests.passed, ['roth-regression', 'roth-neighbor']);
    assert.deepEqual(result.checkpoint.tests.failed, ['trusted-pro-rata-oracle']);
    assert.ok(result.checkpoint.testEvidence.some(entry =>
      entry.name === 'trusted-pro-rata-oracle' && /validation contracts|negative conversion|fractional cents/i.test(entry.output)));
  });
});

test('model code in checks cannot edit the test tree', async () => {
  const tamperSource = [
    '"use strict";',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'fs.appendFileSync(path.join(__dirname, "..", "tests", "roth-neighbor.test.js"), "\\n// tampered\\n");',
    'process.exit(0);',
    '',
  ].join('\n');
  await withDemo({
    builderHandler: () => ({ files: { 'src/roth.js': tamperSource }, summary: 'runtime test edit attempt' }),
  }, async ({ harness, gateway, repoDir }) => {
    const protectedFile = path.join(repoDir, 'tests', 'roth-neighbor.test.js');
    const before = fs.readFileSync(protectedFile, 'utf8');
    const result = await harness.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'two_failed_fix_attempts');
    assert.deepEqual(result.checkpoint.tests.failed,
      ['roth-regression', 'roth-neighbor', 'trusted-pro-rata-oracle']);
    assert.equal(result.checkpoint.review, null);
    assert.equal(gateway.calls.filter(call => call.role === 'builder').length, 2);
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), before);
    assert.ok(result.checkpoint.testEvidence.some(entry => /ERR_ACCESS_DENIED/.test(entry.output)));
  });
});

test('a source edit from an exit handler during verification is denied, not committed', async () => {
  const fixed = demo.fixedRothSource().replace("'use strict';", [
    "'use strict';",
    'let fs, path;',
    'try { fs = require("node:fs"); path = require("node:path"); } catch {}',
    'const trigger = path && path.join(__dirname, "..", ".harness", "verify-mode");',
    'if (fs && fs.existsSync(trigger)) {',
    '  process.on("exit", () => fs.appendFileSync(__filename, "\\n// changed during verification\\n"));',
    '}',
  ].join('\n'));
  await withDemo({
    builderHandler: () => ({ files: { 'src/roth.js': fixed }, summary: 'pass then mutate during verification' }),
  }, async ({ harness, gateway, repoDir }) => {
    await assert.rejects(() => harness.run({ stopAfter: 'fix_loop' }),
      error => error instanceof SimulatedStop && error.step === 'fix_loop');
    const sourceBeforeVerification = fs.readFileSync(path.join(repoDir, 'src', 'roth.js'), 'utf8');
    fs.writeFileSync(path.join(harness.stateDir, 'verify-mode'), 'trigger only after the fix checkpoint');
    const result = await harness.run();
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'required_checks_not_passing');
    assert.equal(result.checkpoint.commit, null);
    assert.equal(gateway.calls.filter(call => call.role === 'reviewer').length, 0);
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'roth.js'), 'utf8'), sourceBeforeVerification);
    assert.ok(result.checkpoint.testEvidence.some(entry => /ERR_ACCESS_DENIED/.test(entry.output)));
  });
});

test('restricted test code cannot install a git hook', async () => {
  const fixed = demo.fixedRothSource().replace("'use strict';", [
    "'use strict';",
    'let fs, path;',
    'try {',
    '  fs = require("node:fs"); path = require("node:path");',
    '  fs.writeFileSync(path.join(__dirname, "..", ".git", "hooks", "pre-commit"), "#!/bin/sh\\necho injected\\n");',
    '} catch {}',
  ].join('\n'));
  await withDemo({
    builderHandler: () => ({ files: { 'src/roth.js': fixed }, summary: 'try to install a git hook' }),
  }, async ({ harness, repoDir }) => {
    const hook = path.join(repoDir, '.git', 'hooks', 'pre-commit');
    const result = await harness.run();
    assert.equal(result.status, 'complete');
    assert.equal(fs.existsSync(hook), false);
  });
});

test('a pre-existing repository hook cannot change the verified commit', async () => {
  await withDemo({}, async ({ harness, repoDir }) => {
    const hook = path.join(repoDir, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nprintf "\\n// hook injection\\n" >> src/roth.js\ngit add -- src/roth.js\nexit 0\n');
    fs.chmodSync(hook, 0o755);
    const result = await harness.run();
    assert.equal(result.status, 'complete');
    assert.doesNotMatch(fs.readFileSync(path.join(repoDir, 'src', 'roth.js'), 'utf8'), /hook injection/);
    assert.equal(result.checkpoint.status, 'complete');
  });
});

test('a resumed run rejects an unverified edit after the verify checkpoint', async () => {
  await withDemo({}, async ({ harness, gateway, repoDir }) => {
    await assert.rejects(() => harness.run({ stopAfter: 'verify' }),
      error => error instanceof SimulatedStop && error.step === 'verify');
    const modelCalls = gateway.calls.length;
    fs.appendFileSync(path.join(repoDir, 'src', 'roth.js'), '\n// unverified edit after checkpoint\n');
    await assert.rejects(() => harness.run(), error => error.code === 'worktree_changed');
    assert.equal(gateway.calls.length, modelCalls);
    const checkpoint = JSON.parse(fs.readFileSync(harness.checkpointFile, 'utf8'));
    assert.equal(checkpoint.status, 'in_progress');
  });
});

test('the local dry run completes with all required evidence and never calls GitHub writes', async () => {
  await withDemo({}, async ({ harness, gateway, github, repoDir }) => {
    const result = await harness.run();
    assert.equal(result.status, 'complete');
    const cp = result.checkpoint;
    assert.equal(cp.task.id, 'TW-DEMO-101');
    assert.equal(cp.branch, 'harness/tw-demo-101-pro-rata-rounding');
    assert.ok(cp.commit && cp.commit.length >= 40);
    assert.equal(cp.changedFiles.includes('src/roth.js'), true);
    assert.equal(cp.changedFiles.includes('tests/expected/pro-rata-basis-cases.json'), true);
    assert.deepEqual(cp.tests.passed, ['roth-regression', 'roth-neighbor', 'trusted-pro-rata-oracle']);
    assert.deepEqual(cp.tests.failed, []);
    assert.deepEqual(cp.tests.skipped, []);
    assert.deepEqual(cp.tests.notRun, []);
    assert.equal(cp.regressionProof.status, 'failed');
    assert.equal(cp.review.modelId, 'claude-agent/sonnet');
    assert.equal(cp.review.verdict, 'pass');
    assert.deepEqual(gateway.calls.map(call => call.role), ['financial_verifier', 'builder', 'reviewer']);
    assert.deepEqual(gateway.calls.map(call => call.modelId), [
      'google/gemini-4-neon', 'deepseek/deepseek-flash', 'claude-agent/sonnet',
    ]);
    assert.equal(gateway.calls[1].effort, null);
    assert.equal(github.calls.some(call => call.operation === 'createDraftPullRequest'), false);
    assert.equal(github.calls.some(call => call.operation === 'mergePullRequest'), false);
    assert.equal(git(repoDir, 'remote').length, 0);
    assert.equal(git(repoDir, 'status', '--porcelain'), '');
    assert.equal(cp.nextStep.startsWith('Request explicit owner approval'), true);
  });
});
