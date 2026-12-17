'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { MockModelGateway, MockGitHub } = require('./mock-services');
const { Harness } = require('./workflow');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'twillor-mini');
const FIXTURE_REPO = path.join(FIXTURE_DIR, 'repo');

function readIssue() {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'issue.json'), 'utf8'));
}

function originalRothSource() {
  return fs.readFileSync(path.join(FIXTURE_REPO, 'src', 'roth.js'), 'utf8');
}

function fixedRothSource() {
  return `'use strict';

function taxableConversionBasisCents({ conversionCents, yearEndBasisCents, yearEndTotalCents }) {
  for (const [name, value] of Object.entries({
    conversionCents, yearEndBasisCents, yearEndTotalCents,
  })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(\`\${name} must be a non-negative safe integer number of cents\`);
    }
  }
  if (yearEndTotalCents === 0) return 0;
  const numerator = BigInt(conversionCents) * BigInt(yearEndBasisCents);
  const denominator = BigInt(yearEndTotalCents);
  const rounded = (2n * numerator + denominator) / (2n * denominator);
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('result exceeds safe integer cents');
  }
  return Number(rounded);
}

module.exports = { taxableConversionBasisCents };
`;
}

function halfUpQuotient(conversionCents, yearEndBasisCents, yearEndTotalCents) {
  if (yearEndTotalCents === 0) return 0;
  const numerator = BigInt(conversionCents) * BigInt(yearEndBasisCents);
  const denominator = BigInt(yearEndTotalCents);
  return Number((2n * numerator + denominator) / (2n * denominator));
}

// Stand-in for the Gemini 4 Neon financial-verifier call. It uses only the
// synthetic inputs supplied by the issue and returns a deterministic oracle.
function expectedResultsHandler(request) {
  return {
    cases: request.syntheticInputs.map(testCase => ({
      name: testCase.name,
      input: testCase.input,
      expectedCents: halfUpQuotient(
        testCase.input.conversionCents,
        testCase.input.yearEndBasisCents,
        testCase.input.yearEndTotalCents,
      ),
    })),
    validationCases: (request.validationInputs || []).map(testCase => ({
      name: testCase.name, input: testCase.input, expectedError: testCase.expectedError,
    })),
    assumptions: [
      'All inputs are synthetic, non-negative whole cents.',
      'Half-up means an exact half-cent rounds upward.',
      'A zero year-end total returns zero.',
    ],
  };
}

function defaultBuilderHandler() {
  return { files: { 'src/roth.js': fixedRothSource() }, summary: 'Use exact BigInt half-up rounding.' };
}

function defaultReviewerHandler(request) {
  const allPassed = request.tests.failed.length === 0
    && request.tests.skipped.length === 0
    && request.tests.notRun.length === 0;
  return allPassed
    ? { verdict: 'pass', findings: [] }
    : { verdict: 'changes_requested', findings: ['Required verification is incomplete.'] };
}

function createHandlers(overrides = {}) {
  return {
    financial_verifier: expectedResultsHandler,
    builder: defaultBuilderHandler,
    reviewer: defaultReviewerHandler,
    ...overrides,
  };
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function createSyntheticRepo(baseDir) {
  const repoDir = path.join(baseDir, 'repo');
  await fsp.cp(FIXTURE_REPO, repoDir, { recursive: true });
  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'add', '-A');
  git(repoDir, '-c', 'user.name=Twillor Harness', '-c', 'user.email=harness@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic fixture baseline');
  return repoDir;
}

async function createDemoEnvironment({
  builderHandler, reviewerHandler, github, availableModels, maxFixAttempts = 2,
  runId = 'twillor-local-demo',
} = {}) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'twillor-harness-'));
  const repoDir = await createSyntheticRepo(tempDir);
  const issue = readIssue();
  const gateway = new MockModelGateway({
    availableModels: availableModels || [
      'deepseek/deepseek-flash', 'google/gemini-4-neon', 'claude-agent/sonnet',
    ],
    handlers: createHandlers({
      ...(builderHandler ? { builder: builderHandler } : {}),
      ...(reviewerHandler ? { reviewer: reviewerHandler } : {}),
    }),
  });
  const fakeGithub = github || new MockGitHub({ branches: ['main'], pullRequests: [] });
  const harness = new Harness({
    repoDir, issue, gateway, github: fakeGithub, maxFixAttempts, runId,
  });
  return { tempDir, repoDir, issue, gateway, github: fakeGithub, harness };
}

async function runDryRun() {
  const env = await createDemoEnvironment();
  try {
    const result = await env.harness.run();
    const checkpoint = result.checkpoint;
    console.log('Twillor harness — local dry run (mocked models and GitHub; synthetic data only)');
    console.log(`Issue: ${checkpoint.task.id} — ${checkpoint.task.title}`);
    console.log(`Intake: ${checkpoint.decisions.find(d => d.step === 'intake').decision}`);
    console.log(`Builder: ${checkpoint.routes.builder.displayName} (${checkpoint.routes.builder.effort || 'provider default'})`);
    console.log(`Financial verifier: ${checkpoint.routes.financialVerifier.displayName} (${checkpoint.routes.financialVerifier.effort || 'provider default'})`);
    console.log(`Reviewer: ${checkpoint.routes.reviewer.displayName} (${checkpoint.routes.reviewer.effort || 'provider default'})`);
    console.log(`Expected results: ${checkpoint.expected.cases} synthetic cases and ${checkpoint.expected.validationCases} validation contracts written before implementation`);
    console.log(`Failing regression captured first: ${checkpoint.regressionProof.status}`);
    console.log(`Fix attempts: ${checkpoint.attempts.length}; final regression: ${checkpoint.attempts.at(-1).check.status}`);
    console.log(`Review: ${checkpoint.review.verdict}`);
    console.log(`Checks passed: ${checkpoint.tests.passed.join(', ') || 'none'}`);
    console.log(`Checks failed: ${checkpoint.tests.failed.join(', ') || 'none'}`);
    console.log(`Checks skipped: ${checkpoint.tests.skipped.join(', ') || 'none'}`);
    console.log(`Checks not run: ${checkpoint.tests.notRun.join(', ') || 'none'}`);
    console.log(`Branch: ${checkpoint.branch}`);
    console.log(`Commit: ${checkpoint.commit}`);
    console.log(`Changed files: ${checkpoint.changedFiles.join(', ')}`);
    console.log(`Checkpoint: ${env.harness.checkpointFile}`);
    console.log(`Next step: ${checkpoint.nextStep}`);
    console.log('Release: not attempted — explicit owner approval is required.');
    return result;
  } finally {
    await fsp.rm(env.tempDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runDryRun().catch(error => {
    console.error(error.stack || error);
    process.exit(1);
  });
}

module.exports = {
  readIssue, originalRothSource, fixedRothSource, expectedResultsHandler,
  defaultBuilderHandler, defaultReviewerHandler, createHandlers,
  createSyntheticRepo, createDemoEnvironment, runDryRun,
};
