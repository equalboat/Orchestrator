#!/usr/bin/env node
// Stand-in for `claude -p ... --output-format stream-json` used by the tests.
const fs = require('fs');
const a = process.argv.slice(2);
const prompt = a[a.indexOf('-p') + 1];
if (prompt.includes('IGNORE-TERM')) process.on('SIGTERM', () => {});
const resume = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : null;
const sid = resume || 'sess-' + Math.random().toString(16).slice(2, 10);
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
if (process.env.FAKE_ARGS_LOG) fs.appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify({ cwd: process.cwd(), a }) + '\n');
out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake-model' });
const delay = (process.argv.join(' ').includes('SLOW') ? 30000 : Number(process.env.FAKE_DELAY || 1500));
setTimeout(() => {
  out({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: `Working on: ${prompt}` }, { type: 'tool_use', name: 'Write', input: { file_path: process.cwd() + '/hello.txt' } }] } });
  fs.writeFileSync('hello.txt', `claude ${resume ? 'follow-up' : 'first'}: ${prompt}\n`);
  if (fs.existsSync('README.md')) fs.appendFileSync('README.md', 'Edited by fake claude\n');
}, delay / 2);
setTimeout(() => {
  if (prompt.includes('FAIL')) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: sid }); process.exit(1); }
  out({ type: 'result', subtype: 'success', result: 'done', num_turns: 2, total_cost_usd: 0.0123, session_id: sid });
}, delay);
