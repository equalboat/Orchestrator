'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { validateProject, loadProjectFile, loadTaskFile } = require('../config');
const { LowCostRunner } = require('../runner');
const {
  BudgetLedger, BudgetStop, reportUsage, LIVE_MESSAGE_OVERHEAD_TOKENS,
} = require('../budget');
const {
  DeepSeekProvider, normalizeDeepSeekUsage, livePolicyProblems, assertLivePolicy,
  API_URL, API_MODEL_ID, INTERNAL_MODEL_ID,
} = require('../deepseek');
const demo = require('../demo');

const LOWCOST_DIR = path.join(__dirname, '..');
const REPO_ROOT = path.join(LOWCOST_DIR, '..', '..');
const LIVE_PROJECT_FILE = path.join(LOWCOST_DIR, 'projects', 'rounding-utils.live.json');
const TASK_FILE = path.join(LOWCOST_DIR, 'tasks', 'rounding-fix.json');
// Clearly synthetic: this string is only used to prove redaction, never sent.
const SYNTHETIC_KEY = 'synthetic-redaction-fixture-not-a-credential';

async function withTemp(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); }
  finally { await fsp.rm(dir, { recursive: true, force: true }); }
}

function liveFixture() {
  return {
    project: loadProjectFile(LIVE_PROJECT_FILE),
    task: loadTaskFile(TASK_FILE),
  };
}

function fakeHttp(payload, { status = 200, ok = true } = {}) {
  return { ok, status, text: async () => JSON.stringify(payload) };
}

function deepSeekPayload() {
  const content = JSON.stringify(demo.coderResponse('rounding-fix'));
  return {
    id: 'synthetic-completion',
    model: 'deepseek-flash',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: {
      prompt_tokens: 420,
      completion_tokens: 57,
      total_tokens: 477,
      prompt_cache_hit_tokens: 64,
      prompt_cache_miss_tokens: 356,
      prompt_tokens_details: { cached_tokens: 64 },
      completion_tokens_details: {},
    },
  };
}

function allFiles(root) {
  const output = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) output.push(full);
    }
  };
  walk(root);
  return output;
}

test('live mode requires its explicit one-call, no-reviewer, priced, capped policy', () => {
  const project = liveFixture().project;
  assert.deepEqual(livePolicyProblems(project), []);
  assert.equal(project.budgets.maxCalls, 1);
  assert.equal(project.maxFixAttempts, 1);
  assert.equal(project.review.mode, 'none');
  assert.equal(project.independentExpectedResults, null);
  assert.equal(project.budgets.maxEstimatedSpendUsd, 0.002);
  assert.equal(project.pricing[INTERNAL_MODEL_ID].cachedInputUsdPerMillion, 0.006);

  const mockProject = loadProjectFile(demo.projectFile('rounding-utils'));
  const mockProblems = livePolicyProblems(mockProject);
  assert.ok(mockProblems.some(item => /maxCalls/.test(item)));
  assert.ok(mockProblems.some(item => /maxFixAttempts/.test(item)));
  assert.ok(mockProblems.some(item => /price table/.test(item)));

  const variants = [
    [{ ...project, budgets: { ...project.budgets, maxCalls: 2 } }, /maxCalls/],
    [{ ...project, maxFixAttempts: 2 }, /maxFixAttempts/],
    [{ ...project, review: { mode: 'risky-paths', riskyPaths: ['src/round.js'] } }, /review\.mode/],
    [{ ...project, independentExpectedResults: { paths: ['src/round.js'] } }, /independentExpectedResults/],
    [{ ...project, budgets: { ...project.budgets, maxEstimatedSpendUsd: null } }, /spend cap/],
    [{ ...project, pricing: {} }, /price table/],
    [{
      ...project,
      pricing: {
        [INTERNAL_MODEL_ID]: {
          inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2,
        },
      },
    }, /cachedInputUsdPerMillion/],
  ];
  for (const [variant, pattern] of variants) {
    const checked = validateProject(variant);
    assert.ok(livePolicyProblems(checked).some(item => pattern.test(item)), String(pattern));
  }
  assert.throws(() => assertLivePolicy(validateProject({ ...project, pricing: {} })),
    error => error.code === 'live_policy_violation' && error.problems.length > 0);
});

test('strict live preflight budgets all input at the uncached rate plus max output and refuses missing inputs', () => {
  const pricing = {
    m: {
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.01,
      outputUsdPerMillion: 3,
    },
  };
  const baseCaps = {
    maxCalls: 1, maxInputTokens: 10000, maxOutputTokens: 80,
    maxElapsedMs: 10000, maxEstimatedSpendUsd: 0.000568,
  };
  const promptBytes = 100;
  const expectedInputTokens = promptBytes + LIVE_MESSAGE_OVERHEAD_TOKENS;
  const expectedCost = (expectedInputTokens / 1e6) * 2 + (80 / 1e6) * 3;
  const make = (caps = baseCaps, price = pricing) => new BudgetLedger({
    caps, pricing: price, strictSpend: true, now: () => 0,
  });

  const allowed = make().preflight({ role: 'coder', modelId: 'm', promptBytes });
  assert.equal(allowed.promptTokenEstimate, expectedInputTokens);
  assert.equal(allowed.maxOutputTokens, 80);
  assert.equal(allowed.estimatedCostUsd, expectedCost);
  assert.equal(allowed.worstCaseSpendUsd, expectedCost);
  assert.equal(allowed.tokenBasis, 'utf8-bytes-plus-framing');

  // The cached rate is far cheaper than this cap would allow. A refusal proves
  // preflight used the uncached input rate, never the cached one.
  assert.throws(() => make({ ...baseCaps, maxEstimatedSpendUsd: 0.000567 })
    .preflight({ role: 'coder', modelId: 'm', promptBytes }),
  error => error instanceof BudgetStop && error.cap === 'maxEstimatedSpendUsd'
    && error.reasonCode === 'cap_exceeded');

  assert.throws(() => make(baseCaps, {}).preflight({ role: 'coder', modelId: 'm', promptBytes }),
    error => error instanceof BudgetStop && error.reasonCode === 'price_missing');
  assert.throws(() => make(baseCaps, {
    m: { inputUsdPerMillion: 2, outputUsdPerMillion: 3 },
  }).preflight({ role: 'coder', modelId: 'm', promptBytes }),
  error => error instanceof BudgetStop && error.reasonCode === 'price_missing');
  assert.throws(() => make({ ...baseCaps, maxEstimatedSpendUsd: null })
    .preflight({ role: 'coder', modelId: 'm', promptBytes }),
  error => error instanceof BudgetStop && error.reasonCode === 'spend_cap_missing');
  assert.throws(() => make().preflight({ role: 'coder', modelId: 'm', promptBytes: NaN }),
    error => error instanceof BudgetStop && error.reasonCode === 'estimate_missing');

  // Mock mode retains its permissive unpriced behavior; only live is strict.
  const mockLedger = new BudgetLedger({
    caps: { ...baseCaps, maxEstimatedSpendUsd: 0.0000001 }, pricing: {}, now: () => 0,
  });
  assert.doesNotThrow(() => mockLedger.preflight({ role: 'coder', modelId: 'm', promptBytes }));
});

test('usage separates provider-reported cached input, uncached input, and output', () => {
  const price = {
    inputUsdPerMillion: 0.3,
    cachedInputUsdPerMillion: 0.006,
    outputUsdPerMillion: 1.2,
  };
  const make = () => new BudgetLedger({
    caps: {
      maxCalls: 1, maxInputTokens: 10000, maxOutputTokens: 1000,
      maxElapsedMs: 10000, maxEstimatedSpendUsd: 1,
    },
    pricing: { m: price },
  });

  const splitLedger = make();
  splitLedger.recordCall({
    role: 'coder', modelId: 'm',
    usage: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800, uncachedInputTokens: 200 },
  });
  const split = reportUsage(splitLedger.exportUsage());
  assert.equal(split.measured.inputTokens, 1000);
  assert.equal(split.measured.cachedInputTokens, 800);
  assert.equal(split.measured.uncachedInputTokens, 200);
  assert.equal(split.measured.outputTokens, 100);
  assert.equal(split.measured.cacheSplitComplete, true);
  assert.equal(split.unknown.cacheSplitUnreportedCalls, 0);
  assert.equal(split.estimated.spendUsd, 0.0001848);
  assert.equal(split.estimated.spendComplete, true);

  const unsplitLedger = make();
  unsplitLedger.recordCall({
    role: 'coder', modelId: 'm', usage: { inputTokens: 1000, outputTokens: 100 },
  });
  const unsplit = reportUsage(unsplitLedger.exportUsage());
  assert.equal(unsplit.measured.cachedInputTokens, 0);
  assert.equal(unsplit.measured.uncachedInputTokens, 0);
  assert.equal(unsplit.measured.cacheSplitReportedCalls, 0);
  assert.equal(unsplit.measured.cacheSplitComplete, false);
  assert.equal(unsplit.unknown.cacheSplitUnreportedCalls, 1);
  // No split: all 1000 input tokens are costed at the uncached rate.
  assert.equal(unsplit.estimated.spendUsd, 0.00042);
});

test('DeepSeek usage parser keeps reported cache hit/miss and never invents a missing split', () => {
  assert.deepEqual(normalizeDeepSeekUsage({
    prompt_tokens: 100, completion_tokens: 20,
    prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40,
  }), {
    inputTokens: 100, outputTokens: 20,
    cachedInputTokens: 60, uncachedInputTokens: 40,
  });
  assert.deepEqual(normalizeDeepSeekUsage({
    prompt_tokens: 100, completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 25 },
  }), {
    inputTokens: 100, outputTokens: 20,
    cachedInputTokens: 25, uncachedInputTokens: 75,
  });
  assert.deepEqual(normalizeDeepSeekUsage({ prompt_tokens: 100, completion_tokens: 20 }), {
    inputTokens: 100, outputTokens: 20,
  });
  assert.equal(normalizeDeepSeekUsage({ prompt_tokens: 100 }), null);
});

test('DeepSeekProvider requires opt-in and sends one Flash coder request through an injected transport', async () => {
  assert.throws(() => new DeepSeekProvider({ apiKey: SYNTHETIC_KEY }), error =>
    error.code === 'live_opt_in_required');
  assert.throws(() => new DeepSeekProvider({ live: true, apiKey: '  ' }), error =>
    error.code === 'missing_api_key');

  const seen = [];
  const provider = new DeepSeekProvider({
    live: true,
    apiKey: SYNTHETIC_KEY,
    transport: async (url, init) => {
      seen.push({ url, init, body: JSON.parse(init.body) });
      return fakeHttp(deepSeekPayload());
    },
  });
  assert.equal(JSON.stringify(provider).includes(SYNTHETIC_KEY), false);
  const request = {
    role: 'coder', stage: 'fix-1', modelId: INTERNAL_MODEL_ID, effort: 'low',
    prompt: 'synthetic prompt from a fixture only', maxOutputTokens: 800,
  };
  const result = await provider.complete(request);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, API_URL);
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${SYNTHETIC_KEY}`);
  assert.equal(seen[0].body.model, API_MODEL_ID);
  assert.deepEqual(seen[0].body.messages, [{ role: 'user', content: request.prompt }]);
  assert.equal(seen[0].body.max_tokens, 800);
  assert.equal(seen[0].body.reasoning_effort, 'low');
  assert.equal(seen[0].body.stream, false);
  assert.deepEqual(seen[0].body.response_format, { type: 'json_object' });
  assert.equal(result.usageSource, 'deepseek');
  assert.deepEqual(result.usage, {
    inputTokens: 420, outputTokens: 57,
    cachedInputTokens: 64, uncachedInputTokens: 356,
  });
  assert.equal(result.finishReason, 'stop');
  assert.equal(provider.callsMade, 1);

  await assert.rejects(() => provider.complete(request), error => error.code === 'live_call_limit');
  assert.equal(seen.length, 1);
});

test('DeepSeekProvider refuses non-Flash/non-coder requests and never retries, leaking, or returning its key', async () => {
  let transportCalls = 0;
  const provider = new DeepSeekProvider({
    live: true,
    apiKey: SYNTHETIC_KEY,
    transport: async () => {
      transportCalls += 1;
      throw new Error(`synthetic transport failure containing ${SYNTHETIC_KEY}`);
    },
  });
  const good = {
    role: 'coder', modelId: INTERNAL_MODEL_ID, effort: 'low',
    prompt: 'synthetic', maxOutputTokens: 10,
  };
  await assert.rejects(() => provider.complete({ ...good, modelId: 'google/gemini-4-neon' }),
    error => error.code === 'model_not_allowed');
  await assert.rejects(() => provider.complete({ ...good, role: 'reviewer' }),
    error => error.code === 'role_not_allowed');
  await assert.rejects(() => provider.complete({ ...good, effort: 'high' }),
    error => error.code === 'effort_not_allowed');
  assert.equal(transportCalls, 0);
  assert.equal(provider.callsMade, 0);

  await assert.rejects(() => provider.complete(good), error =>
    error.code === 'deepseek_transport_error'
    && error.message.includes('[redacted]')
    && error.message.includes(SYNTHETIC_KEY) === false);
  assert.equal(transportCalls, 1);
  assert.equal(provider.callsMade, 1);
  await assert.rejects(() => provider.complete(good), error => error.code === 'live_call_limit');
  assert.equal(transportCalls, 1);
});

test('live runner uses the mock transport end-to-end and records a bounded, priced one-call comparison', async () => {
  await withTemp('lowcost-live-mock-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const { project, task } = liveFixture();
    const stateDir = path.join(root, 'state');
    const seen = [];
    const provider = new DeepSeekProvider({
      live: true,
      apiKey: SYNTHETIC_KEY,
      transport: async (url, init) => {
        seen.push({ url, init, body: JSON.parse(init.body) });
        return fakeHttp(deepSeekPayload());
      },
    });
    const result = await new LowCostRunner({
      repoDir: repo, project, task, stateDir, provider, live: true,
    }).run();

    assert.equal(result.status, 'complete');
    assert.equal(result.usage.calls, 1);
    assert.deepEqual(result.usage.callsByRole, { coder: 1 });
    assert.equal(seen.length, 1);
    assert.equal(provider.callsMade, 1);
    assert.equal(seen[0].body.max_tokens, 800);
    assert.equal(seen[0].body.model, 'deepseek-flash');
    assert.equal(seen[0].body.reasoning_effort, 'low');
    assert.equal(result.checkpoint.review.called, false);
    assert.equal(result.checkpoint.attempts.length, 1);
    assert.deepEqual(result.checkpoint.oracle, { required: false, called: false });
    assert.equal(result.checkpoint.budgetStop, null);
    assert.deepEqual(result.checkpoint.completedSteps, [
      'prepare', 'baseline', 'context', 'oracle', 'fix_loop', 'verify', 'commit', 'review', 'checkpoint',
    ]);

    assert.equal(result.usage.measured.inputTokens, 420);
    assert.equal(result.usage.measured.cachedInputTokens, 64);
    assert.equal(result.usage.measured.uncachedInputTokens, 356);
    assert.equal(result.usage.measured.outputTokens, 57);
    assert.equal(result.usage.measured.cacheSplitReportedCalls, 1);
    assert.equal(result.usage.measured.cacheSplitComplete, true);
    assert.equal(result.usage.unknown.cacheSplitUnreportedCalls, 0);
    assert.equal(result.usage.estimated.spendUsd, 0.000175584);
    assert.equal(result.usage.estimated.spendComplete, true);
    assert.equal(result.usage.estimated.spendUsd <= project.budgets.maxEstimatedSpendUsd, true);

    const logPath = path.join(stateDir, 'logs', 'calls.jsonl');
    const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].role, 'coder');
    assert.equal(entries[0].modelId, INTERNAL_MODEL_ID);
    assert.equal(entries[0].maxOutputTokens, 800);
    assert.equal(entries[0].promptBytes, 1627);
    assert.equal(entries[0].promptTokenEstimate, 1691);
    assert.equal(entries[0].preflightMaxCostUsd, 0.0014673);
    assert.equal(entries[0].estimatedCostUsd, 0.000175584);
    assert.deepEqual(entries[0].usage, {
      source: 'measured',
      inputTokens: 420,
      cachedInputTokens: 64,
      uncachedInputTokens: 356,
      outputTokens: 57,
      cacheSplitReported: true,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(entries[0], 'prompt'), false);
    assert.equal(fs.readFileSync(logPath, 'utf8').includes(SYNTHETIC_KEY), false);

    for (const file of allFiles(stateDir)) {
      const bytes = fs.readFileSync(file);
      assert.equal(bytes.includes(Buffer.from(SYNTHETIC_KEY)), false, `key leaked into ${file}`);
    }
    assert.equal(fs.existsSync(path.join(stateDir, 'worktree')), true);
    assert.equal(result.checkpoint.configHash.length > 0, true);
  });
});

test('live runner refuses an over-cap call before transport and refuses missing live policy without a key read', async () => {
  await withTemp('lowcost-live-cap-', async root => {
    const repo = await demo.createFixtureRepo('rounding-utils', root);
    const fixture = liveFixture();
    const capped = validateProject({
      ...fixture.project,
      budgets: { ...fixture.project.budgets, maxEstimatedSpendUsd: 0.0001 },
    });
    let transportCalls = 0;
    const provider = new DeepSeekProvider({
      live: true,
      apiKey: SYNTHETIC_KEY,
      transport: async () => {
        transportCalls += 1;
        throw new Error('the paid transport must not be called when its worst-case exceeds the cap');
      },
    });
    const result = await new LowCostRunner({
      repoDir: repo, project: capped, task: fixture.task,
      stateDir: path.join(root, 'state'), provider, live: true,
    }).run();
    assert.equal(result.status, 'budget_exhausted');
    assert.equal(result.reason, 'maxEstimatedSpendUsd');
    assert.equal(result.usage.calls, 0);
    assert.equal(transportCalls, 0);
    assert.equal(provider.callsMade, 0);
    assert.equal(result.checkpoint.budgetStop.cap, 'maxEstimatedSpendUsd');
    assert.equal(result.checkpoint.budgetStop.reasonCode, 'cap_exceeded');
    assert.equal(result.checkpoint.budgetStop.afterCall, false);
    assert.equal(result.checkpoint.attempts.length, 0);
    assert.equal(result.checkpoint.completedSteps.includes('fix_loop'), false);

    const unpriced = validateProject({ ...fixture.project, pricing: {} });
    assert.throws(() => new LowCostRunner({
      repoDir: repo, project: unpriced, task: fixture.task,
      stateDir: path.join(root, 'state-unpriced'), provider, live: true,
    }), error => error.code === 'live_policy_violation' && /price table/.test(error.message));
    assert.equal(transportCalls, 0);
  });
});

test('CLI keeps mock as the default and live mode refuses missing guards or a missing environment key before any call', () => {
  const cli = path.join(LOWCOST_DIR, 'cli.js');
  const env = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  const base = ['run', '--project', LIVE_PROJECT_FILE, '--task', TASK_FILE, '--repo', REPO_ROOT];

  const noMock = spawnSync(process.execPath, [cli, ...base], {
    cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 30000,
  });
  assert.equal(noMock.status, 1);
  assert.match(noMock.stderr, /Mock mode is the default and requires --mock/);

  const both = spawnSync(process.execPath, [
    cli, ...base, '--live', '--mock', path.join(LOWCOST_DIR, 'examples', 'rounding-fix.mock.json'),
  ], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 30000 });
  assert.equal(both.status, 1);
  assert.match(both.stderr, /either --live or --mock/);

  const unpriced = spawnSync(process.execPath, [
    cli, 'run', '--live', '--project', demo.projectFile('rounding-utils'),
    '--task', TASK_FILE, '--repo', REPO_ROOT,
  ], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 30000 });
  assert.equal(unpriced.status, 1);
  assert.match(unpriced.stderr, /Live mode policy is not satisfied/);
  assert.equal(unpriced.stderr.includes('DEEPSEEK_API_KEY is not set'), false);

  const noKey = spawnSync(process.execPath, [cli, ...base, '--live'], {
    cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 30000,
  });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /DEEPSEEK_API_KEY is not set/);
});
