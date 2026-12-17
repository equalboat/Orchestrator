'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('node:util');

const { ROLE_PROMPTS } = require('./roles');
const { planRoute } = require('./routing');
const { GuardStore } = require('./guards');
const { GuardedWorkspace } = require('./workspace');

class SimulatedStop extends Error {
  constructor(step) {
    super(`Simulated interruption after completed step: ${step}`);
    this.name = 'SimulatedStop';
    this.code = 'SIMULATED_STOP';
    this.step = step;
  }
}

class HarnessStateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HarnessStateError';
    this.code = code;
  }
}

// Policy bound, not a default. The constructor may lower it but never raise it.
const MAX_FIX_ATTEMPTS = 2;

const STEP_ORDER = [
  'intake', 'route', 'financial_verifier', 'failing_regression',
  'fix_loop', 'verify', 'commit', 'review', 'checkpoint',
];

const NEXT_STEPS = {
  intake: 'Validate routes and model availability; if one is unavailable, stop rather than substitute.',
  route: 'Ask Gemini 4 Neon to write synthetic expected results before implementation.',
  financial_verifier: 'Capture the failing regression before making any source change.',
  failing_regression: 'Give the builder the failing evidence; allow at most two fix attempts.',
  fix_loop: 'Run all required checks after the fix.',
  verify: 'Commit the verified changes on the task branch.',
  commit: 'Ask Sonnet for a read-only independent review.',
  review: 'Write the final checkpoint; release is not attempted without explicit approval.',
  checkpoint: 'Request explicit owner approval before letting the release role publish a draft PR.',
};

function git(repoDir, ...args) {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function hashText(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function inputHash(issue) {
  return hashText(JSON.stringify({
    id: issue.id,
    title: issue.title,
    body: issue.body || '',
    acceptanceCriteria: issue.acceptanceCriteria,
    expectedFile: issue.expectedFile,
    syntheticInputs: issue.syntheticInputs,
    validationInputs: issue.validationInputs || [],
    requiredChecks: issue.requiredChecks,
  }));
}

function emptyTestReport(requiredChecks = []) {
  return { passed: [], failed: [], skipped: [], notRun: requiredChecks.map(c => c.name) };
}

function reportFromResults(results, requiredChecks) {
  const byName = new Map(results.map(result => [result.name, result]));
  const report = { passed: [], failed: [], skipped: [], notRun: [] };
  for (const check of requiredChecks) {
    const result = byName.get(check.name);
    if (!result) report.notRun.push(check.name);
    else if (result.status === 'passed') report.passed.push(check.name);
    else if (result.status === 'skipped') report.skipped.push(check.name);
    else if (result.status === 'notRun' || result.status === 'not_run') report.notRun.push(check.name);
    else report.failed.push(check.name);
  }
  return report;
}

function halfUpProRata(input) {
  if (input.yearEndTotalCents === 0) return 0;
  const numerator = BigInt(input.conversionCents) * BigInt(input.yearEndBasisCents);
  const denominator = BigInt(input.yearEndTotalCents);
  return Number((2n * numerator + denominator) / (2n * denominator));
}

function addRandomPropertyCases(check, expectedCases) {
  if (check.randomProperty !== 'halfUpProRata') return;
  const count = Number.isInteger(check.randomCases) ? check.randomCases : 0;
  for (let i = 0; i < count; i += 1) {
    const total = crypto.randomInt(1, 5_000_000);
    const input = {
      conversionCents: crypto.randomInt(0, 5_000_000),
      yearEndBasisCents: crypto.randomInt(0, total + 1),
      yearEndTotalCents: total,
    };
    expectedCases.push({
      name: `random pro-rata property ${i + 1}`,
      input,
      expectedCents: halfUpProRata(input),
    });
  }
}

function runTrustedOracleCheck(repoDir, check) {
  let source;
  let expectedData;
  let expectedCases;
  let validationCases;
  try {
    source = fs.readFileSync(path.resolve(repoDir, check.moduleFile), 'utf8');
    expectedData = JSON.parse(fs.readFileSync(path.resolve(repoDir, check.casesFile), 'utf8'));
    expectedCases = expectedData.cases.map(testCase => ({
      name: testCase.name, input: testCase.input, expectedCents: testCase.expectedCents,
    }));
    if (!Array.isArray(expectedData.validationCases)) {
      throw new Error('expected results do not include validation contracts');
    }
    validationCases = expectedData.validationCases.map(testCase => ({
      name: testCase.name, input: testCase.input, expectedError: testCase.expectedError,
    }));
    addRandomPropertyCases(check, expectedCases);
  } catch (e) {
    return {
      name: check.name, status: 'failed', exitCode: null, evidencePassed: false,
      evidenceRequired: ['trusted oracle structured result'], output: `Trusted oracle setup failed: ${e.message}`,
    };
  }

  const expectedOutcomes = [
    ...expectedCases.map(testCase => ({
      name: testCase.name, input: testCase.input, kind: 'value', expected: testCase.expectedCents,
    })),
    ...validationCases.map(testCase => ({
      name: testCase.name, input: testCase.input, kind: 'error', expected: testCase.expectedError,
    })),
  ];
  const resultToken = crypto.randomBytes(16).toString('hex');
  const filename = path.resolve(repoDir, check.moduleFile);
  const payload = JSON.stringify({
    source,
    exportName: check.exportName,
    filename,
    cases: expectedOutcomes.map(testCase => ({ name: testCase.name, input: testCase.input })),
    resultToken,
  });
  const bootstrap = fs.readFileSync(path.join(__dirname, 'trusted-oracle.js'), 'utf8');
  const result = spawnSync(process.execPath, ['--permission', '--no-warnings', '-e', bootstrap], {
    cwd: repoDir, input: payload, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024,
  });
  const stderr = `${result.stderr || ''}${result.error ? result.error.message : ''}`.trim();
  const prefix = `TRUSTED_ORACLE_RESULT ${resultToken} `;
  const lines = String(result.stdout || '').split(/\r?\n/).filter(line => line.startsWith(prefix));
  let failures = [];
  if (lines.length !== 1) {
    failures.push(`expected one trusted oracle result, got ${lines.length}`);
  } else {
    try {
      const parsed = JSON.parse(lines[0].slice(prefix.length));
      if (!parsed || !Array.isArray(parsed.outcomes) || parsed.outcomes.length !== expectedOutcomes.length) {
        failures.push('trusted oracle returned the wrong number of outcomes');
      } else {
        expectedOutcomes.forEach((testCase, index) => {
          const outcome = parsed.outcomes[index];
          if (!outcome || typeof outcome.ok !== 'boolean') {
            failures.push(`${testCase.name}: malformed trusted outcome`);
          } else if (testCase.kind === 'value') {
            if (!outcome.ok || !Object.is(outcome.value, testCase.expected)) {
              failures.push(`${testCase.name}: expected ${testCase.expected}, got ${outcome.ok ? outcome.value : `error ${outcome.errorName}`}`);
            }
          } else if (outcome.ok || outcome.errorName !== testCase.expected) {
            failures.push(`${testCase.name}: expected ${testCase.expected}, got ${outcome.ok ? `value ${outcome.value}` : `error ${outcome.errorName}`}`);
          }
        });
      }
    } catch (e) {
      failures.push(`trusted oracle result was not valid JSON: ${e.message}`);
    }
  }
  if (result.error || result.status !== 0) {
    failures.unshift(`trusted oracle process ${result.error ? result.error.message : `exited ${result.status}`}`);
  }
  const passed = failures.length === 0;
  return {
    name: check.name,
    status: passed ? 'passed' : 'failed',
    exitCode: result.status,
    evidencePassed: passed,
    evidenceRequired: ['structured trusted oracle result', `${expectedOutcomes.length} outcome(s)`],
    output: (passed
      ? `Trusted oracle matched ${expectedCases.length} value cases (including hidden random property cases) and ${validationCases.length} validation contracts.`
      : `Trusted oracle failed: ${failures.slice(0, 5).join('; ')}`) + (stderr ? `\n${stderr}` : ''),
  };
}

function runCheck(repoDir, check) {
  if (check.kind === 'trusted-oracle') return runTrustedOracleCheck(repoDir, check);
  const [command, ...args] = check.command;
  if (command !== 'node') {
    return {
      name: check.name, status: 'failed', exitCode: null, evidencePassed: false,
      evidenceRequired: [], output: `Unsupported unisolated check command: ${command}`,
    };
  }
  const repoReal = fs.realpathSync(repoDir);
  const result = spawnSync(process.execPath, [
    '--permission', '--no-warnings', `--allow-fs-read=${repoReal}`, ...args,
  ], {
    cwd: repoReal, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}${result.error ? result.error.message : ''}`.trim();
  const evidence = Array.isArray(check.successIncludes) ? check.successIncludes : [];
  const evidencePassed = evidence.length > 0 && evidence.every(line => output.includes(line));
  return {
    name: check.name,
    status: !result.error && result.status === 0 && evidencePassed ? 'passed' : 'failed',
    exitCode: result.status,
    evidencePassed,
    evidenceRequired: evidence,
    output: output.slice(-3000),
  };
}

async function hashTests(repoDir) {
  const files = [];
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  await walk(path.join(repoDir, 'tests'));
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(path.relative(repoDir, file).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(await fsp.readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function worktreeFingerprint(repoDir) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const files = listed.split('\0').filter(Boolean).sort();
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update('\0');
    try { hash.update(await fsp.readFile(path.join(repoDir, file))); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      hash.update('<missing>');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function issueRefs(issue) {
  const id = String(issue.id).toLowerCase();
  return [id, `#${id}`];
}

class Harness {
  constructor({
    repoDir, issue, gateway, github, checkpointFile, store, workspace,
    runId = `twillor-harness-${issue.id}`, maxFixAttempts = 2,
  }) {
    this.repoDir = path.resolve(repoDir);
    this.issue = issue;
    this.gateway = gateway;
    this.github = github;
    this.runId = runId;
    this.maxFixAttempts = Math.max(1, Math.min(
      MAX_FIX_ATTEMPTS, Number.isInteger(maxFixAttempts) ? maxFixAttempts : MAX_FIX_ATTEMPTS,
    ));
    this.taskId = issue.id;
    this.branch = issue.suggestedBranch || `harness/${String(issue.id).toLowerCase()}`;
    this.stateDir = checkpointFile ? path.dirname(checkpointFile) : path.join(this.repoDir, '.harness');
    this.checkpointFile = checkpointFile || path.join(this.stateDir, 'checkpoint.json');
    this.store = store || new GuardStore({ file: path.join(this.stateDir, 'guards.json'), maxActivePrs: 3 });
    this.workspace = workspace || new GuardedWorkspace({ root: this.repoDir, store: this.store });
    this.requiredChecks = issue.requiredChecks || [];
    this.requiredCheckNames = this.requiredChecks.map(check => check.name);
    this.inputHash = inputHash(issue);
    this.events = [];
  }

  _git(...args) { return git(this.repoDir, ...args); }

  _gitState() {
    return {
      branch: this._git('branch', '--show-current'),
      head: this._git('rev-parse', 'HEAD'),
      status: this._git('status', '--porcelain'),
    };
  }

  async _readCheckpoint() {
    try { return JSON.parse(await fsp.readFile(this.checkpointFile, 'utf8')); }
    catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new HarnessStateError('checkpoint_unreadable', `Cannot read checkpoint: ${e.message}`);
    }
  }

  async _saveCheckpoint(checkpoint) {
    await fsp.mkdir(path.dirname(this.checkpointFile), { recursive: true });
    const tmp = this.checkpointFile + '.' + process.pid + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(checkpoint, null, 2) + '\n');
    await fsp.rename(tmp, this.checkpointFile);
  }

  _setNextStep(checkpoint, step) {
    checkpoint.nextStep = NEXT_STEPS[step] || checkpoint.nextStep;
  }

  async run({ stopAfter = null } = {}) {
    await this.store.init();
    const observedGit = this._gitState();
    this.events = [];
    let checkpoint = await this._readCheckpoint();
    const resumed = !!checkpoint;

    if (checkpoint) {
      if (checkpoint.inputHash !== this.inputHash) {
        throw new HarnessStateError('inputs_changed',
          'The issue or acceptance criteria changed; refusing to resume stale work.');
      }
      if (checkpoint.branch && observedGit.branch !== checkpoint.branch) {
        throw new HarnessStateError('git_branch_mismatch',
          `Checkpoint expects branch ${checkpoint.branch}, but Git is on ${observedGit.branch || 'detached HEAD'}.`);
      }
      const expectedHead = checkpoint.commit || checkpoint.baseCommit;
      if (expectedHead && observedGit.head !== expectedHead) {
        throw new HarnessStateError('git_head_mismatch',
          `Checkpoint expects HEAD ${expectedHead}, but Git is at ${observedGit.head}; refusing to continue.`);
      }
      if (checkpoint.worktreeFingerprint) {
        const currentFingerprint = await worktreeFingerprint(this.repoDir);
        if (currentFingerprint !== checkpoint.worktreeFingerprint) {
          throw new HarnessStateError('worktree_changed',
            'The working tree differs from the checkpoint; refusing to skip verification or commit unverified work.');
        }
      }
      checkpoint.resumeCount = (checkpoint.resumeCount || 0) + 1;
      this.events.push({
        action: 'resume', branch: observedGit.branch, head: observedGit.head,
        dirty: !!observedGit.status, resumeCount: checkpoint.resumeCount,
      });
    } else {
      if (observedGit.status) {
        return {
          status: 'blocked', reason: 'dirty_worktree',
          message: 'The target checkout has uncommitted changes; refusing to touch it.',
          evidence: observedGit.status, gitAtStart: observedGit, events: this.events,
        };
      }
      checkpoint = {
        version: 1, taskId: this.taskId, inputHash: this.inputHash,
        task: { id: this.issue.id, title: this.issue.title, acceptanceCriteria: this.issue.acceptanceCriteria },
        branch: null, baseBranch: observedGit.branch, baseCommit: observedGit.head,
        commit: null, changedFiles: [], status: 'in_progress', reason: null, blocked: null,
        completedSteps: [], decisions: [], attempts: [], routes: null, expected: null,
        tests: emptyTestReport(this.requiredChecks), testEvidence: [], regressionProof: null,
        review: null, nextStep: NEXT_STEPS.intake, resumeCount: 0,
        worktreeFingerprint: null,
      };
    }

    if (checkpoint.status === 'complete') {
      this.events.push({ action: 'skip', step: 'all', reason: 'checkpoint is complete' });
      return { status: 'complete', checkpoint, events: this.events, gitAtStart: observedGit, resumed };
    }
    if (checkpoint.status === 'stopped') {
      this.events.push({ action: 'skip', step: 'all', reason: 'checkpoint is stopped after the retry budget was exhausted' });
      return { status: 'stopped', reason: checkpoint.reason, checkpoint, events: this.events, gitAtStart: observedGit, resumed };
    }
    if (checkpoint.status === 'blocked') checkpoint.status = 'in_progress';

    for (const step of STEP_ORDER) {
      if (checkpoint.completedSteps.includes(step)) {
        this.events.push({ action: 'skip', step, reason: 'completed checkpoint step with unchanged inputs' });
        continue;
      }
      const outcome = await this[`_${step}`](checkpoint);
      if (outcome && outcome.blocked) {
        checkpoint.status = 'blocked';
        checkpoint.blocked = {
          code: outcome.code, message: outcome.message, evidence: outcome.evidence || null,
        };
        checkpoint.nextStep = outcome.nextStep || checkpoint.nextStep;
        await this._saveCheckpoint(checkpoint);
        this.events.push({ action: 'blocked', step, reason: outcome.code });
        return {
          status: 'blocked', reason: outcome.code, message: outcome.message,
          evidence: outcome.evidence || null, checkpoint, events: this.events,
          gitAtStart: observedGit, resumed,
        };
      }
      if (outcome && outcome.stopped) {
        checkpoint.status = 'stopped';
        checkpoint.reason = outcome.reason;
        checkpoint.nextStep = outcome.nextStep || checkpoint.nextStep;
        await this._saveCheckpoint(checkpoint);
        this.events.push({ action: 'stopped', step, reason: outcome.reason });
        return {
          status: 'stopped', reason: outcome.reason, checkpoint, events: this.events,
          gitAtStart: observedGit, resumed,
        };
      }
      checkpoint.completedSteps.push(step);
      this._setNextStep(checkpoint, step);
      checkpoint.worktreeFingerprint = await worktreeFingerprint(this.repoDir);
      await this._saveCheckpoint(checkpoint);
      this.events.push({ action: 'complete', step });
      if (stopAfter === step) throw new SimulatedStop(step);
    }

    return { status: checkpoint.status, checkpoint, events: this.events, gitAtStart: observedGit, resumed };
  }

  async _intake(checkpoint) {
    let branches, pullRequests;
    try {
      [branches, pullRequests] = await Promise.all([
        this.github.listBranches(), this.github.listOpenPullRequests(),
      ]);
    } catch (e) {
      return {
        blocked: true, code: 'github_state_unavailable',
        message: 'Could not check GitHub branches and PRs; refusing to assign work.',
        evidence: e.message,
        nextStep: 'Restore the GitHub lookup and rerun intake; do not create a duplicate.',
      };
    }
    const refs = issueRefs(this.issue);
    const branchNames = branches.map(branch => typeof branch === 'string' ? branch : branch.name);
    const overlappingBranches = branchNames.filter(name => refs.some(ref => name.toLowerCase().includes(ref)));
    const overlappingPr = pullRequests.find(pr => pr && pr.state !== 'closed'
      && (pr.headRefName === this.branch
        || overlappingBranches.includes(pr.headRefName)
        || (pr.linkedIssues || []).some(issueId => String(issueId).toLowerCase() === String(this.issue.id).toLowerCase())
        || refs.some(ref => `${pr.title || ''} ${pr.body || ''}`.toLowerCase().includes(ref))));

    if (overlappingPr) {
      return {
        blocked: true,
        code: overlappingPr.isDraft ? 'overlapping_draft' : 'overlapping_pr',
        message: `Stop: ${overlappingPr.isDraft ? 'draft ' : ''}PR #${overlappingPr.number} already overlaps ${this.issue.id}.`,
        evidence: overlappingPr,
        nextStep: 'Wait for or coordinate on the overlapping PR; do not create a duplicate.',
      };
    }
    if (overlappingBranches.length) {
      return {
        blocked: true, code: 'existing_branch',
        message: `Stop: existing branch overlaps ${this.issue.id}: ${overlappingBranches.join(', ')}`,
        evidence: overlappingBranches,
        nextStep: 'Continue the existing branch or close it first; do not create a duplicate.',
      };
    }
    const state = this._gitState();
    if (checkpoint.branch) {
      if (state.branch !== checkpoint.branch) {
        return {
          blocked: true, code: 'git_branch_mismatch',
          message: `Expected branch ${checkpoint.branch}, found ${state.branch || 'detached HEAD'}.`,
          nextStep: 'Restore the recorded task branch before resuming.',
        };
      }
      return null;
    }
    if (state.branch !== checkpoint.baseBranch) {
      return {
        blocked: true, code: 'unexpected_branch',
        message: `Expected clean base branch ${checkpoint.baseBranch}, found ${state.branch || 'detached HEAD'}.`,
        nextStep: 'Return to the recorded base branch; do not touch unrelated work.',
      };
    }
    try { this._git('switch', '-c', this.branch); }
    catch (e) {
      return {
        blocked: true, code: 'branch_create_failed', message: `Could not create ${this.branch}: ${e.message}`,
        nextStep: 'Resolve the local Git error before assigning work.',
      };
    }
    checkpoint.branch = this.branch;
    checkpoint.decisions.push({
      step: 'intake', decision: `No overlapping branch or PR; created ${this.branch}.`,
      evidence: { checkedBranches: branchNames.length, checkedOpenPullRequests: pullRequests.length },
    });
    return null;
  }

  async _route(checkpoint) {
    const available = this.gateway.availableModels instanceof Set
      ? this.gateway.availableModels : new Set(this.gateway.availableModels || []);
    const builder = planRoute('routineCoding', { availableModels: available });
    const financialVerifier = planRoute('financialMath', { availableModels: available });
    const reviewer = planRoute('independentReview', { availableModels: available });
    const failed = [builder, financialVerifier, reviewer].filter(route => !route.ok);
    if (failed.length) {
      return {
        blocked: true, code: 'model_unavailable',
        message: failed.map(route => route.message).join(' '),
        evidence: failed,
        nextStep: 'Configure or unlock the exact routed model, or update the routing policy explicitly; do not substitute.',
      };
    }
    checkpoint.routes = { builder, financialVerifier, reviewer };
    checkpoint.decisions.push({
      step: 'route',
      decision: `Builder=${builder.modelId} (${builder.effort || 'provider default'}); financial verifier=${financialVerifier.modelId} (${financialVerifier.effort || 'provider default'}); reviewer=${reviewer.modelId} (${reviewer.effort || 'provider default'}).`,
      evidence: checkpoint.routes,
    });
    return null;
  }

  async _financial_verifier(checkpoint) {
    const route = checkpoint.routes.financialVerifier;
    let result;
    try {
      result = await this.gateway.complete({
        role: 'financial_verifier', stage: 'expected-results',
        prompt: ROLE_PROMPTS.financialVerifier,
        modelId: route.modelId, effort: route.effort,
        task: checkpoint.task, syntheticInputs: this.issue.syntheticInputs,
        validationInputs: this.issue.validationInputs || [],
      });
    } catch (e) {
      return {
        blocked: true, code: 'financial_verifier_failed',
        message: `Gemini 4 Neon could not produce expected results: ${e.message}`,
        nextStep: 'Fix the financial verifier failure; do not implement without expected results.',
      };
    }
    const validationInputs = this.issue.validationInputs || [];
    const casesMatch = result && Array.isArray(result.cases)
      && result.cases.length === this.issue.syntheticInputs.length
      && result.cases.every((testCase, index) => testCase.name === this.issue.syntheticInputs[index].name
        && isDeepStrictEqual(testCase.input, this.issue.syntheticInputs[index].input));
    const validationMatch = result && Array.isArray(result.validationCases)
      && result.validationCases.length === validationInputs.length
      && result.validationCases.every((testCase, index) => testCase.name === validationInputs[index].name
        && isDeepStrictEqual(testCase.input, validationInputs[index].input)
        && testCase.expectedError === validationInputs[index].expectedError);
    if (!casesMatch || !validationMatch) {
      return {
        blocked: true, code: 'financial_oracle_invalid',
        message: 'The financial verifier expected cases do not match the issue inputs and validation contracts.',
        nextStep: 'Rerun the financial verifier; do not implement without a complete oracle.',
      };
    }
    const content = JSON.stringify(result, null, 2) + '\n';
    await this.workspace.withWriter({
      taskId: this.taskId, runId: this.runId, role: 'financial_verifier',
    }, lease => lease.write(this.issue.expectedFile, content));
    checkpoint.expected = {
      file: this.issue.expectedFile, sha256: hashText(content), cases: result.cases.length,
      validationCases: result.validationCases.length,
      modelId: route.modelId, effort: route.effort, assumptions: result.assumptions || [],
    };
    checkpoint.testHashes = await hashTests(this.repoDir);
    checkpoint.decisions.push({
      step: 'financial_verifier',
      decision: `Wrote ${result.cases.length} synthetic expected-result cases and ${result.validationCases.length} validation contracts with ${route.displayName} (${route.effort || 'provider default'}) before implementation.`,
    });
    return null;
  }

  _regressionCheck() {
    return this.requiredChecks.find(check => /regression|repro|proof/i.test(check.name))
      || this.requiredChecks[0];
  }

  async _failing_regression(checkpoint) {
    const check = this._regressionCheck();
    if (!check) {
      return {
        blocked: true, code: 'required_checks_not_defined',
        message: 'No required regression check is defined.', nextStep: 'Define required checks before fixing.',
      };
    }
    const beforeFingerprint = await worktreeFingerprint(this.repoDir);
    const result = runCheck(this.repoDir, check);
    if (checkpoint.testHashes && await hashTests(this.repoDir) !== checkpoint.testHashes) {
      return {
        blocked: true, code: 'test_integrity_violation',
        message: 'Tests or expected results changed while the regression check ran; refusing to continue.',
        nextStep: 'Restore the protected test files and investigate; never weaken tests to go green.',
      };
    }
    if (await worktreeFingerprint(this.repoDir) !== beforeFingerprint) {
      return {
        blocked: true, code: 'worktree_changed_during_check',
        message: 'The working tree changed while the regression check ran; refusing to continue.',
        nextStep: 'Restore the verified tree and investigate what changed it before retrying.',
      };
    }
    checkpoint.testEvidence.push({ stage: 'regression-proof', ...result });
    checkpoint.regressionProof = { ...result, capturedBeforeFix: true };
    checkpoint.tests = reportFromResults([result], this.requiredChecks);
    if (result.status === 'passed') {
      return {
        blocked: true, code: 'problem_not_reproduced',
        message: 'The regression check passed before any fix; refusing to make a speculative change.',
        evidence: result,
        nextStep: 'Correct the reproduction/acceptance criteria before assigning implementation.',
      };
    }
    checkpoint.decisions.push({
      step: 'failing_regression',
      decision: `Captured failing regression ${check.name} before the fix (exit ${result.exitCode}).`,
    });
    return null;
  }

  async _fix_loop(checkpoint) {
    const route = checkpoint.routes.builder;
    const checks = this.requiredChecks;
    const existingBuilderAttempts = checkpoint.attempts.filter(attempt => attempt.step === 'builder');
    if (existingBuilderAttempts.some(attempt => attempt.check.status === 'passed')) return null;

    while (checkpoint.attempts.filter(attempt => attempt.step === 'builder').length < this.maxFixAttempts) {
      const attemptNumber = checkpoint.attempts.filter(attempt => attempt.step === 'builder').length + 1;
      let fix;
      try {
        fix = await this.workspace.withWriter({
          taskId: this.taskId, runId: this.runId, role: 'builder',
        }, async lease => {
          const response = await this.gateway.complete({
            role: 'builder', stage: 'fix', prompt: ROLE_PROMPTS.builder,
            modelId: route.modelId, effort: route.effort,
            task: checkpoint.task, attempt: attemptNumber,
            expected: checkpoint.expected,
            priorFailures: checkpoint.attempts.filter(a => a.step === 'builder').map(a => a.check),
          });
          const files = response && response.files;
          if (!files || typeof files !== 'object') throw new Error('Builder returned no files map.');
          for (const [file, content] of Object.entries(files)) await lease.write(file, content);
          return { files: Object.keys(files), summary: response.summary || '' };
        });
      } catch (e) {
        if (e && e.name === 'GuardBlocked') {
          return {
            blocked: true, code: e.code, message: e.message, evidence: e.evidence,
            nextStep: 'Stop: a guard blocked the builder action. Do not bypass or weaken the guard.',
          };
        }
        return {
          blocked: true, code: 'builder_failed',
          message: `Builder attempt ${attemptNumber} failed before a write: ${e.message}`,
          nextStep: 'Restore the builder and rerun; the attempt is not counted as a failed fix.',
        };
      }
      if (checkpoint.testHashes && await hashTests(this.repoDir) !== checkpoint.testHashes) {
        return {
          blocked: true, code: 'test_integrity_violation',
          message: 'Tests or expected results changed during the builder attempt; refusing to continue.',
          nextStep: 'Restore the protected test files and investigate; never weaken tests to go green.',
        };
      }
      const beforeFingerprint = await worktreeFingerprint(this.repoDir);
      const results = checks.map(check => runCheck(this.repoDir, check));
      if (checkpoint.testHashes && await hashTests(this.repoDir) !== checkpoint.testHashes) {
        return {
          blocked: true, code: 'test_integrity_violation',
          message: 'Tests or expected results changed while the fix check ran; refusing to continue.',
          nextStep: 'Restore the protected test files and investigate; never weaken tests to go green.',
        };
      }
      const afterFingerprint = await worktreeFingerprint(this.repoDir);
      if (afterFingerprint !== beforeFingerprint) {
        return {
          blocked: true, code: 'worktree_changed_during_check',
          message: 'The working tree changed while the fix checks ran; refusing to continue.',
          nextStep: 'Restore the verified tree and investigate what changed it before retrying.',
        };
      }
      const failed = results.find(result => result.status !== 'passed') || null;
      const primary = failed || results[0];
      const attempt = {
        step: 'builder', attempt: attemptNumber, role: 'builder',
        modelId: route.modelId, effort: route.effort, changedFiles: fix.files,
        check: {
          name: primary.name, status: primary.status, exitCode: primary.exitCode, output: primary.output,
        },
        checks: results.map(result => ({
          name: result.name, status: result.status, exitCode: result.exitCode,
          evidencePassed: result.evidencePassed,
        })),
      };
      checkpoint.attempts.push(attempt);
      checkpoint.testEvidence.push(...results.map(result => ({ stage: `fix-attempt-${attemptNumber}`, ...result })));
      checkpoint.tests = reportFromResults(results, this.requiredChecks);
      checkpoint.decisions.push({
        step: 'fix_loop',
        decision: `Builder attempt ${attemptNumber} changed ${fix.files.length} file(s); passed: ${checkpoint.tests.passed.join(', ') || 'none'}; failed: ${checkpoint.tests.failed.join(', ') || 'none'}.`,
      });
      checkpoint.worktreeFingerprint = afterFingerprint;
      await this._saveCheckpoint(checkpoint);
      if (!failed) return null;
      if (checkpoint.attempts.filter(a => a.step === 'builder').length >= this.maxFixAttempts) {
        checkpoint.failureEvidence = checkpoint.attempts
          .filter(a => a.step === 'builder')
          .map(a => ({ attempt: a.attempt, check: a.check, checks: a.checks }));
        return {
          stopped: true, reason: 'two_failed_fix_attempts',
          nextStep: 'Stop with the recorded failure evidence; do not start a third blind fix attempt.',
        };
      }
    }
    return null;
  }

  async _verify(checkpoint) {
    const beforeFingerprint = await worktreeFingerprint(this.repoDir);
    const results = this.requiredChecks.map(check => runCheck(this.repoDir, check));
    if (checkpoint.testHashes && await hashTests(this.repoDir) !== checkpoint.testHashes) {
      return {
        blocked: true, code: 'test_integrity_violation',
        message: 'Tests or expected results changed while verification ran; refusing to continue.',
        evidence: results,
        nextStep: 'Restore the protected test files and investigate; never weaken tests to go green.',
      };
    }
    if (await worktreeFingerprint(this.repoDir) !== beforeFingerprint) {
      return {
        blocked: true, code: 'worktree_changed_during_check',
        message: 'The working tree changed while verification ran; refusing to accept the checks.',
        evidence: results,
        nextStep: 'Restore the verified tree and investigate what changed it before retrying.',
      };
    }
    checkpoint.testEvidence.push(...results.map(result => ({ stage: 'verify', ...result })));
    checkpoint.tests = reportFromResults(results, this.requiredChecks);
    const notPassing = this.requiredCheckNames.filter(name => !checkpoint.tests.passed.includes(name));
    if (notPassing.length) {
      return {
        blocked: true, code: 'required_checks_not_passing',
        message: `Required checks are not all passing: ${notPassing.join(', ')}.`,
        evidence: results,
        nextStep: 'Resolve the failed or skipped required checks with real evidence; do not weaken tests.',
      };
    }
    checkpoint.decisions.push({
      step: 'verify',
      decision: `All required checks passed: ${checkpoint.tests.passed.join(', ')}.`,
    });
    return null;
  }

  async _commit(checkpoint) {
    if (checkpoint.worktreeFingerprint
      && await worktreeFingerprint(this.repoDir) !== checkpoint.worktreeFingerprint) {
      return {
        blocked: true, code: 'worktree_changed',
        message: 'The working tree changed after verification; refusing to commit unverified work.',
        nextStep: 'Restore the verified tree or rerun verification before committing.',
      };
    }
    const verifiedFingerprint = checkpoint.worktreeFingerprint;
    try {
      this._git('add', '-A');
      const staged = this._git('diff', '--cached', '--name-only');
      if (!staged) {
        return {
          blocked: true, code: 'no_changes_to_commit',
          message: 'Verification passed but there are no changes to commit.', nextStep: 'Investigate the missing fix.',
        };
      }
      // Hooks are repository code and are not part of the verified tree. Use
      // an empty hook directory and skip verification hooks for this harness
      // commit, then check the resulting tree below.
      const safeHooksDir = path.join(this.stateDir, 'no-hooks');
      fs.mkdirSync(safeHooksDir, { recursive: true });
      this._git(
        '-c', `core.hooksPath=${safeHooksDir}`,
        '-c', 'user.name=Twillor Harness', '-c', 'user.email=harness@example.invalid',
        '-c', 'commit.gpgsign=false',
        'commit', '--no-verify', '-m', `Fix ${this.issue.id}: ${this.issue.title}`,
      );
    } catch (e) {
      return {
        blocked: true, code: 'commit_failed', message: `Could not create the local task commit: ${e.message}`,
        nextStep: 'Inspect Git state and rerun the commit step; do not push.',
      };
    }
    const newHead = this._git('rev-parse', 'HEAD');
    const afterCommitFingerprint = await worktreeFingerprint(this.repoDir);
    if (afterCommitFingerprint !== verifiedFingerprint || this._git('status', '--porcelain')) {
      return {
        blocked: true, code: 'post_commit_integrity_failed',
        message: 'The committed tree or worktree differs from the verified tree; refusing to record the commit.',
        evidence: { commit: newHead, before: verifiedFingerprint, after: afterCommitFingerprint },
        nextStep: 'Inspect the local commit and restore the verified tree; do not push.',
      };
    }
    checkpoint.commit = newHead;
    checkpoint.changedFiles = this._git('diff', '--name-only', checkpoint.baseCommit, checkpoint.commit)
      .split('\n').filter(Boolean);
    checkpoint.decisions.push({
      step: 'commit',
      decision: `Committed the verified slice as ${checkpoint.commit} on ${checkpoint.branch}; no push or PR was performed.`,
    });
    return null;
  }

  async _review(checkpoint) {
    const route = checkpoint.routes.reviewer;
    const diff = this._git('diff', checkpoint.baseCommit, checkpoint.commit);
    let review;
    try {
      review = await this.gateway.complete({
        role: 'reviewer', stage: 'independent-review', prompt: ROLE_PROMPTS.reviewer,
        modelId: route.modelId, effort: route.effort,
        task: checkpoint.task, commit: checkpoint.commit,
        changedFiles: checkpoint.changedFiles, tests: checkpoint.tests, diff,
      });
    } catch (e) {
      return {
        blocked: true, code: 'reviewer_failed', message: `Sonnet review could not complete: ${e.message}`,
        nextStep: 'Retry the read-only review; do not release without it.',
      };
    }
    if (!review || !['pass', 'changes_requested'].includes(review.verdict)) {
      return {
        blocked: true, code: 'review_result_invalid',
        message: 'The reviewer returned no valid verdict.',
        nextStep: 'Rerun the independent review; do not release without a verdict.',
      };
    }
    checkpoint.review = {
      role: 'reviewer', modelId: route.modelId, effort: route.effort, readOnly: true,
      verdict: review.verdict, findings: review.findings || [],
    };
    if (review.verdict !== 'pass') {
      return {
        blocked: true, code: 'review_changes_requested',
        message: 'The independent reviewer requested changes.',
        evidence: checkpoint.review,
        nextStep: 'Address the review findings in a new, scoped attempt; do not release.',
      };
    }
    checkpoint.decisions.push({
      step: 'review',
      decision: `Independent read-only review with ${route.displayName} returned pass.`,
    });
    return null;
  }

  async _checkpoint(checkpoint) {
    checkpoint.status = 'complete';
    checkpoint.nextStep = 'Request explicit owner approval before letting the release role publish a draft PR; this dry run does not publish.';
    checkpoint.decisions.push({
      step: 'checkpoint',
      decision: 'Recorded the completed local slice; release was not attempted.',
    });
    return null;
  }
}

module.exports = {
  Harness, HarnessStateError, MAX_FIX_ATTEMPTS, SimulatedStop, STEP_ORDER,
  hashTests, inputHash, reportFromResults, runCheck, worktreeFingerprint,
};
