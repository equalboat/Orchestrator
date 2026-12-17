'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { loadProjectFile, loadTaskFile, validateProject } = require('./config');
const { LowCostRunner, SimulatedStop } = require('./runner');
const { MockProvider } = require('./provider');

const FIXTURES = path.join(__dirname, 'fixtures');
const PROJECTS = path.join(__dirname, 'projects');
const TASKS = path.join(__dirname, 'tasks');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fixtureRepos() {
  return {
    'rounding-utils': path.join(FIXTURES, 'rounding-utils', 'repo'),
    'slug-utils': path.join(FIXTURES, 'slug-utils', 'repo'),
  };
}

function projectFile(projectId) {
  return path.join(PROJECTS, `${projectId}.json`);
}

function taskFile(taskId) {
  return path.join(TASKS, `${taskId}.json`);
}

let repoCounter = 0;
async function createFixtureRepo(fixture, tempRoot) {
  repoCounter += 1;
  const repoDir = path.join(tempRoot, `repo-${fixture}-${repoCounter}`);
  await fsp.cp(fixtureRepos()[fixture], repoDir, { recursive: true });
  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'add', '-A');
  git(repoDir, '-c', 'user.name=Synthetic Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic fixture baseline');
  return repoDir;
}

function commitFile(repoDir, relativePath, content, message) {
  fs.writeFileSync(path.join(repoDir, relativePath), content);
  git(repoDir, 'add', '--', relativePath);
  git(repoDir, '-c', 'user.name=Synthetic Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
}

function coderResponse(taskId, { wrong = false } = {}) {
  if (taskId === 'rounding-fix') {
    return {
      summary: wrong ? 'Adjust the floor expression (synthetic wrong fix).' : 'Use exact integer half-up rounding.',
      edits: [{
        path: 'src/round.js',
        oldText: '  return Math.floor(numerator / denominator);',
        newText: wrong
          ? '  return Math.floor(numerator / denominator) + 0;'
          : '  return Math.floor((2 * numerator + denominator) / (2 * denominator));',
      }],
    };
  }
  if (taskId === 'slug-fix') {
    return {
      summary: wrong ? 'Adjust punctuation handling (synthetic wrong fix).' : 'Trim leading and trailing hyphens after collapsing runs.',
      edits: [{
        path: 'lib/slug.js',
        oldText: "  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-');",
        newText: wrong
          ? "  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '';"
          : "  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');",
      }],
    };
  }
  throw new Error(`No synthetic coder response for ${taskId}`);
}

function routineProvider(taskId) {
  return new MockProvider({ handlers: { coder: () => coderResponse(taskId) } });
}

function scenarioSummary(name, result, extra = {}) {
  return {
    scenario: name,
    status: result.status,
    reason: result.reason || null,
    calls: result.usage.calls,
    callsByRole: result.usage.callsByRole,
    reviewerCalls: result.usage.callsByRole.reviewer || 0,
    measuredInputTokens: result.usage.measured.inputTokens,
    measuredOutputTokens: result.usage.measured.outputTokens,
    estimatedSpendUsd: result.usage.estimated.spendUsd,
    spendEstimateComplete: result.usage.estimated.spendComplete,
    unpricedCalls: result.usage.unknown.unpricedCalls,
    unmeasuredCalls: result.usage.unknown.unmeasuredCalls,
    checks: result.checkpoint ? result.checkpoint.tests : null,
    resumed: !!result.resumed,
    ...extra,
  };
}

async function runDemo() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orchestrator-lowcost-demo-'));
  const scenarios = [];
  try {
    const projectA = loadProjectFile(projectFile('rounding-utils'));
    const projectB = loadProjectFile(projectFile('slug-utils'));
    const taskA = loadTaskFile(taskFile('rounding-fix'));
    const taskB = loadTaskFile(taskFile('slug-fix'));

    // 1. Routine fix on fixture A: one coder call, no reviewer.
    const repoA = await createFixtureRepo('rounding-utils', tempRoot);
    const providerA = routineProvider('rounding-fix');
    const runnerA = new LowCostRunner({
      repoDir: repoA, project: projectA, task: taskA,
      stateDir: path.join(tempRoot, 'state-routine-a'), provider: providerA,
    });
    const resultA = await runnerA.run();
    if (resultA.status !== 'complete' || resultA.usage.calls !== 1
      || (resultA.usage.callsByRole.reviewer || 0) !== 0) {
      throw new Error(`Routine fixture A demo failed: ${JSON.stringify(resultA.usage)}`);
    }
    scenarios.push(scenarioSummary('routine fix — rounding-utils', resultA, {
      testCommand: projectA.checks.map(check => check.command.join(' ')).join('; '),
      completedFiles: resultA.checkpoint.changedFiles,
      reviewerCalled: !!(resultA.checkpoint.review && resultA.checkpoint.review.called),
    }));

    // 2. Routine fix on fixture B: different test command, still one coder call.
    const repoB = await createFixtureRepo('slug-utils', tempRoot);
    const providerB = routineProvider('slug-fix');
    const runnerB = new LowCostRunner({
      repoDir: repoB, project: projectB, task: taskB,
      stateDir: path.join(tempRoot, 'state-routine-b'), provider: providerB,
    });
    const resultB = await runnerB.run();
    if (resultB.status !== 'complete' || resultB.usage.calls !== 1
      || (resultB.usage.callsByRole.reviewer || 0) !== 0) {
      throw new Error(`Routine fixture B demo failed: ${JSON.stringify(resultB.usage)}`);
    }
    scenarios.push(scenarioSummary('routine fix — slug-utils', resultB, {
      testCommand: projectB.checks.map(check => check.command.join(' ')).join('; '),
      completedFiles: resultB.checkpoint.changedFiles,
      reviewerCalled: !!(resultB.checkpoint.review && resultB.checkpoint.review.called),
    }));

    // 3. Verified no-op: take the actually fixed source into a fresh base. All
    // required checks pass before a model call, so the provider is never asked.
    const repoNoop = await createFixtureRepo('rounding-utils', tempRoot);
    commitFile(repoNoop, 'src/round.js',
      fs.readFileSync(path.join(resultA.checkpoint.worktreePath, 'src', 'round.js'), 'utf8'),
      'Synthetic already-fixed baseline');
    const providerNoop = new MockProvider({
      handlers: { coder: () => { throw new Error('Model must not be called for a verified no-op.'); } },
    });
    const resultNoop = await new LowCostRunner({
      repoDir: repoNoop, project: projectA, task: taskA,
      stateDir: path.join(tempRoot, 'state-noop'), provider: providerNoop,
    }).run();
    if (resultNoop.status !== 'noop' || providerNoop.calls.length !== 0) {
      throw new Error('Zero-call no-op demo failed.');
    }
    scenarios.push(scenarioSummary('verified no-op — baseline already passes', resultNoop, {
      providerCallsObserved: providerNoop.calls.length,
    }));

    // 4. Budget stop: first coder attempt fails its checks and the per-task
    // call cap of one makes the second (retry) preflight stop before a call.
    const repoBudget = await createFixtureRepo('rounding-utils', tempRoot);
    const budgetProject = validateProject({
      ...projectA, budgets: { ...projectA.budgets, maxCalls: 1 },
    });
    const providerBudget = new MockProvider({
      handlers: { coder: () => coderResponse('rounding-fix', { wrong: true }) },
    });
    const resultBudget = await new LowCostRunner({
      repoDir: repoBudget, project: budgetProject, task: taskA,
      stateDir: path.join(tempRoot, 'state-budget-stop'), provider: providerBudget,
    }).run();
    if (resultBudget.status !== 'budget_exhausted' || resultBudget.reason !== 'maxCalls'
      || resultBudget.usage.calls !== 1) {
      throw new Error(`Budget-stop demo failed: ${resultBudget.status}/${resultBudget.reason}`);
    }
    scenarios.push(scenarioSummary('budget stop — second-fix call preflight', resultBudget, {
      cap: 'maxCalls=1',
      budgetStop: resultBudget.checkpoint.budgetStop,
      stopBeforeReviewer: resultBudget.checkpoint.review === null,
    }));

    // 5. Plan mode: provider proposes real-looking edits, but the tool layer
    // denies the write and the repository's HEAD/files stay unchanged.
    const repoPlan = await createFixtureRepo('rounding-utils', tempRoot);
    const planFileBefore = fs.readFileSync(path.join(repoPlan, 'src', 'round.js'), 'utf8');
    const planHeadBefore = git(repoPlan, 'rev-parse', 'HEAD');
    const providerPlan = routineProvider('rounding-fix');
    const resultPlan = await new LowCostRunner({
      repoDir: repoPlan, project: projectA, task: taskA,
      stateDir: path.join(tempRoot, 'state-plan'), provider: providerPlan, planMode: true,
    }).run();
    const planUnchanged = fs.readFileSync(path.join(repoPlan, 'src', 'round.js'), 'utf8') === planFileBefore
      && git(repoPlan, 'rev-parse', 'HEAD') === planHeadBefore && git(repoPlan, 'status', '--porcelain') === '';
    if (resultPlan.status !== 'planned' || !resultPlan.checkpoint.plan.writeDenied
      || resultPlan.checkpoint.plan.denial.code !== 'plan_mode_write_denied' || !planUnchanged) {
      throw new Error('Plan-mode write-denial demo failed.');
    }
    scenarios.push(scenarioSummary('plan mode — proposed write denied; repo unchanged', resultPlan, {
      writeDenied: resultPlan.checkpoint.plan.writeDenied,
      denialCode: resultPlan.checkpoint.plan.denial.code,
      repoUnchanged: planUnchanged,
      worktreeCreated: resultPlan.checkpoint.worktreePath !== null,
      branchCreated: resultPlan.checkpoint.branch !== null,
      testCommand: projectA.checks.map(check => check.command.join(' ')).join('; '),
    }));

    // 6. Resume: stop after the read-only context step, then resume with fresh
    // runner state. Baseline/context are skipped and only one coder call happens.
    const repoResume = await createFixtureRepo('slug-utils', tempRoot);
    const providerResume = routineProvider('slug-fix');
    const resumeState = path.join(tempRoot, 'state-resume');
    const firstRunner = new LowCostRunner({
      repoDir: repoResume, project: projectB, task: taskB,
      stateDir: resumeState, provider: providerResume,
    });
    let firstRunError = null;
    try { await firstRunner.run({ stopAfter: 'context' }); }
    catch (error) {
      if (!(error instanceof SimulatedStop)) throw error;
      firstRunError = error.code;
    }
    if (firstRunError !== 'SIMULATED_STOP' || providerResume.calls.length !== 0) {
      throw new Error('Resume demo did not stop cleanly after context.');
    }
    const baselineEvidenceBeforeResume = firstRunner.checkpoint.testEvidence
      .filter(entry => entry.stage === 'baseline').length;
    const resumedRunner = new LowCostRunner({
      repoDir: repoResume, project: projectB, task: taskB,
      stateDir: resumeState, provider: providerResume,
    });
    const resultResume = await resumedRunner.run();
    const baselineEvidenceAfterResume = resultResume.checkpoint.testEvidence
      .filter(entry => entry.stage === 'baseline').length;
    if (resultResume.status !== 'complete' || !resultResume.resumed
      || providerResume.calls.length !== 1 || baselineEvidenceAfterResume !== baselineEvidenceBeforeResume) {
      throw new Error('Resume demo failed to skip completed work.');
    }
    scenarios.push(scenarioSummary('resume — skips baseline/context, one coder call', resultResume, {
      resumed: true,
      skippedSteps: resultResume.events.filter(event => event.action === 'skip').map(event => event.step),
      baselineEvidenceBeforeResume,
      baselineEvidenceAfterResume,
      totalCallsThisScenario: providerResume.calls.length,
      testCommand: projectB.checks.map(check => check.command.join(' ')).join('; '),
    }));

    const totals = scenarios.reduce((sum, scenario) => ({
      calls: sum.calls + scenario.calls,
      measuredInputTokens: sum.measuredInputTokens + scenario.measuredInputTokens,
      measuredOutputTokens: sum.measuredOutputTokens + scenario.measuredOutputTokens,
    }), { calls: 0, measuredInputTokens: 0, measuredOutputTokens: 0 });
    return { scenarios, totals, generatedAt: new Date().toISOString() };
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
}

function formatDemoReport(report) {
  const lines = [
    'Orchestrator low-cost harness demo — mocked providers, synthetic fixtures, no network',
    '',
  ];
  for (const scenario of report.scenarios) {
    const roleSummary = Object.entries(scenario.callsByRole || {})
      .map(([role, count]) => `${role}:${count}`).join(' ') || 'none';
    lines.push(`• ${scenario.scenario}`);
    lines.push(`  status=${scenario.status}${scenario.reason ? ` (${scenario.reason})` : ''}; calls=${scenario.calls} [${roleSummary}]; reviewerCalls=${scenario.reviewerCalls}; measured tokens in/out=${scenario.measuredInputTokens}/${scenario.measuredOutputTokens}; spend estimate=${scenario.spendEstimateComplete ? `$${scenario.estimatedSpendUsd}` : 'unknown (no model price supplied)'}`);
    if (scenario.testCommand) lines.push(`  test command: ${scenario.testCommand}`);
    if (scenario.checks) {
      lines.push(`  checks passed=${scenario.checks.passed.join(', ') || 'none'}; failed=${scenario.checks.failed.join(', ') || 'none'}; skipped=${scenario.checks.skipped.join(', ') || 'none'}; notRun=${scenario.checks.notRun.join(', ') || 'none'}`);
    }
    if (scenario.scenario.startsWith('resume')) {
      lines.push(`  skipped steps: ${(scenario.skippedSteps || []).join(', ')}; baseline evidence count ${scenario.baselineEvidenceBeforeResume} -> ${scenario.baselineEvidenceAfterResume}; total calls this scenario: ${scenario.totalCallsThisScenario}`);
    }
    if (scenario.scenario.startsWith('budget stop')) {
      lines.push(`  stop: ${scenario.cap}; used ${scenario.budgetStop.used}/${scenario.budgetStop.limit}; review not started=${scenario.stopBeforeReviewer}`);
    }
    if (scenario.scenario.startsWith('plan mode')) {
      lines.push(`  proposed write denial: ${scenario.denialCode}; repo unchanged=${scenario.repoUnchanged}; worktree created=${scenario.worktreeCreated}; branch created=${scenario.branchCreated}`);
    }
  }
  lines.push('');
  lines.push(`Totals across scenarios: calls=${report.totals.calls}; measured input tokens=${report.totals.measuredInputTokens}; measured output tokens=${report.totals.measuredOutputTokens}; spend=unknown (fixtures supply no model price table)`);
  lines.push('Limits: this demo uses the mocked provider only; no network, GitHub writes, push, PR, merge, deploy, streaming, or REPL. Live DeepSeek Flash is the separate explicit --live pilot.');
  return lines.join('\n');
}

async function runCliDemo() {
  const report = await runDemo();
  console.log(formatDemoReport(report));
  return report;
}

if (require.main === module) {
  runCliDemo().catch(error => {
    console.error(error.stack || error);
    process.exit(1);
  });
}

module.exports = {
  git, createFixtureRepo, commitFile, coderResponse, routineProvider, runDemo, runCliDemo,
  formatDemoReport, projectFile, taskFile,
};
