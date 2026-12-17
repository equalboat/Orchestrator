#!/usr/bin/env node
// Stand-in for `opencode run --format json ...` used by the tests.
const fs = require('fs');
const a = process.argv.slice(2);
const prompt = a[a.length - 1];
const mi = a.indexOf('--model');
const model = mi >= 0 ? a[mi + 1] : '';
const si = a.indexOf('--session');
const resume = si >= 0 ? a[si + 1] : null;
const sid = resume || 'ses_' + Math.random().toString(16).slice(2, 14);
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
if (process.env.FAKE_ARGS_LOG) fs.appendFileSync(process.env.FAKE_ARGS_LOG,
  JSON.stringify({
    cwd: process.cwd(), a, opencode: true,
    safeConfig: process.env.OPENCODE_CONFIG || null,
    configContent: process.env.OPENCODE_CONFIG_CONTENT || null,
    projectConfigDisabled: process.env.OPENCODE_DISABLE_PROJECT_CONFIG || null,
  }) + '\n');

out({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } });
const delay = (process.argv.join(' ').includes('SLOW') ? 30000 : Number(process.env.FAKE_DELAY || 1500));
setTimeout(() => {
  out({ type: 'tool_use', sessionID: sid, part: { tool: 'bash', state: { status: 'completed', input: { command: 'echo hello' }, output: 'hello\n' } } });
  fs.writeFileSync('opencode.txt', `opencode ${model} ${resume ? 'follow-up' : 'first'}: ${prompt}\n`);
  out({ type: 'tool_use', sessionID: sid, part: { tool: 'edit', state: { status: 'completed', input: { file_path: process.cwd() + '/opencode.txt' } } } });
  out({ type: 'text', sessionID: sid, part: { type: 'text', text: `OpenCode did: ${prompt}` } });
}, delay / 2);
setTimeout(() => {
  out({ type: 'step_finish', sessionID: sid, part: { type: 'step-finish', tokens: { input: 123, output: 45 }, cost: 0.0012, reason: 'stop' } });
}, delay);
