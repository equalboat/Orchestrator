#!/usr/bin/env node
// Stand-in for `codex exec --json ...` used by the tests.
const fs = require('fs');
const a = process.argv.slice(2);
if (a.includes('--output-schema')) {
  const input = fs.readFileSync(0, 'utf8');
  const { patch } = JSON.parse(input.split('\n').at(-1));
  const findings = patch.includes('BLOCKING_FIXTURE')
    ? [{ file: 'src/codex.txt', impact: 'fix', problem: 'The new output includes a fixture marker.' }]
    : [];
  if (process.env.FAKE_REVIEW_LOG) fs.appendFileSync(process.env.FAKE_REVIEW_LOG, JSON.stringify({ a, cwd: process.cwd() }) + '\n');
  fs.writeFileSync(a[a.indexOf('--output-last-message') + 1], JSON.stringify({ summary: 'Fixture review finished.', findings, uncertainties: [] }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 } }));
  process.exit(0);
}
const prompt = a[a.length - 1];
const ri = a.indexOf('resume');
const tid = ri >= 0 ? a[ri + 1] : 'thread-' + Math.random().toString(16).slice(2, 10);
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
if (process.env.FAKE_ARGS_LOG) fs.appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify({ cwd: process.cwd(), a }) + '\n');
process.stderr.write('codex progress on stderr\n');
out({ type: 'thread.started', thread_id: tid });
out({ type: 'turn.started' });
out({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'bash -lc ls', status: 'in_progress' } });
const delay = (process.argv.join(' ').includes('SLOW') ? 30000 : Number(process.env.FAKE_DELAY || 1500));
setTimeout(() => {
  out({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'bash -lc ls', exit_code: 0, aggregated_output: 'README.md' } });
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/codex.txt', `codex: ${prompt}\n`);
  out({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'src/codex.txt', kind: 'add' }], status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: `Codex did: ${prompt}` } });
}, delay / 2);
setTimeout(() => { out({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }); }, delay);
