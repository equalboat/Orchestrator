#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadProjectFile, loadTaskFile } = require('./config');
const { LowCostRunner } = require('./runner');
const { createScriptedMockProvider } = require('./provider');
const { DeepSeekProvider, assertLivePolicy } = require('./deepseek');
const { runDemo, formatDemoReport } = require('./demo');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i += 1;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(item);
    }
  }
  return args;
}

function formatUsage(usage) {
  const roles = Object.entries(usage.callsByRole).map(([role, count]) => `${role}:${count}`).join(' ') || 'none';
  const spend = usage.estimated.spendComplete
    ? `$${usage.estimated.spendUsd}` : 'unknown (no complete model price table)';
  const unknown = [];
  if (usage.unknown.unpricedCalls) unknown.push(`${usage.unknown.unpricedCalls} unpriced call(s)`);
  if (usage.unknown.unmeasuredCalls) unknown.push(`${usage.unknown.unmeasuredCalls} call(s) without provider token usage; fallback estimates used`);
  return [
    `calls=${usage.calls} [${roles}]`,
    `measured tokens in/out=${usage.measured.inputTokens}/${usage.measured.outputTokens}`,
    `measured cached/uncached input=${usage.measured.cachedInputTokens}/${usage.measured.uncachedInputTokens} (split reported for ${usage.measured.cacheSplitReportedCalls}/${usage.calls} calls)`,
    `fallback-estimated tokens in/out=${usage.estimated.inputTokens}/${usage.estimated.outputTokens}`,
    `estimated spend=${spend}`,
    `unknown=${unknown.join('; ') || 'none'}`,
  ].join('; ');
}

async function demoCommand(args) {
  const report = await runDemo();
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatDemoReport(report));
  if (typeof args.report === 'string') {
    fs.writeFileSync(path.resolve(args.report), `${JSON.stringify(report, null, 2)}\n`);
  }
  return 0;
}

async function runCommand(args) {
  const live = args.live === true;
  for (const required of ['project', 'task', 'repo']) {
    if (typeof args[required] !== 'string') {
      throw new Error(`run requires --${required} <path>. See harness/lowcost/README.md.`);
    }
  }
  if (live) {
    if (args.mock !== undefined) {
      throw new Error('Use either --live or --mock, not both. Mock mode remains the default.');
    }
    if (args['api-key'] !== undefined || args.apiKey !== undefined || args.key !== undefined) {
      throw new Error('Do not pass API keys on the command line; export DEEPSEEK_API_KEY in the process environment for live mode.');
    }
  } else if (typeof args.mock !== 'string') {
    throw new Error('Mock mode is the default and requires --mock <file>. Use --live only for an explicitly approved paid pilot. See harness/lowcost/README.md.');
  }

  const project = loadProjectFile(args.project);
  const task = loadTaskFile(args.task);
  let provider;
  if (live) {
    // Validate every live guard before reading the credential or touching the
    // network. The adapter's key comes only from process.env.DEEPSEEK_API_KEY.
    assertLivePolicy(project);
    provider = new DeepSeekProvider({ live: true });
  } else {
    const mockSpec = JSON.parse(fs.readFileSync(path.resolve(args.mock), 'utf8'));
    provider = createScriptedMockProvider(mockSpec);
  }
  const stateDir = typeof args['state-dir'] === 'string'
    ? args['state-dir']
    : path.join(os.homedir(), '.orchestrator', 'lowcost', project.id, task.id);
  const runner = new LowCostRunner({
    repoDir: args.repo, project, task, stateDir, provider,
    planMode: args.plan === true, stopAfter: typeof args['stop-after'] === 'string' ? args['stop-after'] : null,
    live,
  });
  const result = await runner.run();
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`status: ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
    if (result.message) console.log(`message: ${result.message}`);
    console.log(`mode: ${live ? 'live DeepSeek Flash coder (explicit opt-in; one call max)' : 'mock (default)'}`);
    console.log(formatUsage(result.usage));
    if (result.checkpoint) {
      console.log(`checks: passed=${result.checkpoint.tests.passed.join(', ') || 'none'}; failed=${result.checkpoint.tests.failed.join(', ') || 'none'}; skipped=${result.checkpoint.tests.skipped.join(', ') || 'none'}; notRun=${result.checkpoint.tests.notRun.join(', ') || 'none'}`);
      if (result.checkpoint.commit) console.log(`commit: ${result.checkpoint.commit} on ${result.checkpoint.branch}`);
      console.log(`next: ${result.checkpoint.nextStep}`);
    }
    console.log(`checkpoint: ${result.checkpointFile}`);
    if (result.callsLogFile) console.log(`calls log: ${result.callsLogFile}`);
  }
  return ['complete', 'noop', 'planned'].includes(result.status) ? 0 : 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (command === 'demo') return demoCommand(args);
  if (command === 'run' || command === 'resume') return runCommand(args);
  console.error([
    'Usage:',
    '  node harness/lowcost/cli.js demo [--json] [--report <file>]',
    '  node harness/lowcost/cli.js run --project <file> --task <file> --repo <dir> --mock <file> [--state-dir <dir>] [--plan] [--json]',
    '  node harness/lowcost/cli.js resume --project <file> --task <file> --repo <dir> --mock <file> [--state-dir <dir>] [--json]',
    '  # with DEEPSEEK_API_KEY exported only in your shell:',
    '  node harness/lowcost/cli.js run --live --project <file> --task <file> --repo <dir> [--state-dir <dir>] [--json]',
  ].join('\n'));
  return 2;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    if (error && ['live_policy_violation', 'live_opt_in_required', 'missing_api_key'].includes(error.code)) {
      console.error(error.message);
    } else {
      console.error(error.stack || error);
    }
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, formatUsage, main };
