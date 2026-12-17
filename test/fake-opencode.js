#!/usr/bin/env node
// Stand-ins for the OpenCode agent runner and its local integration API.
// Provider connectivity is kept in a small JSON file shared by both modes.
'use strict';
const fs = require('fs');
const http = require('http');
const a = process.argv.slice(2);

if (a[0] === 'api') runApi(a.slice(1));
else if (a[0] === 'mock-service') startMockService(a[1]);
else runAgent(a);

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function runAgent(a) {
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
}

function seedState() {
  return {
    integrations: [
      { id: 'openai', name: 'OpenAI', methods: [{ type: 'key' }, { type: 'oauth', id: 'chatgpt-token-sharing', label: 'Sign in with ChatGPT' }, { type: 'oauth', id: 'chatgpt-browser', label: 'Codex browser (legacy)' }], connections: [] },
      { id: 'claude-agent', name: 'Claude Agent', methods: [{ type: 'external', id: 'claude-login', label: 'Claude Code login (claude auth login)' }], connections: [] },
      { id: 'google', name: 'Gemini API key', methods: [{ type: 'key', label: 'Gemini API key' }], connections: [] },
      { id: 'deepseek', name: 'DeepSeek', methods: [{ type: 'key' }], connections: [] },
      { id: 'opencode-go', name: 'OpenCode Go', methods: [{ type: 'key' }], connections: [] },
      { id: 'opencode', name: 'OpenCode', methods: [{ type: 'key', label: 'API key (service account)' }, { type: 'oauth', id: 'device', label: 'OpenCode account' }], connections: [] },
    ],
    attempts: {}, next: 1,
  };
}

function readState(file) {
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { state = seedState(); }
  state.integrations ||= seedState().integrations;
  state.attempts ||= {};
  state.next ||= 1;
  return state;
}
function saveState(file, state) { fs.writeFileSync(file, JSON.stringify(state, null, 2)); }

function addCredential(state, target, how, methodID) {
  target.connections ||= [];
  const label = target.id === 'openai' ? 'OpenAI'
    : target.id === 'google' ? 'Gemini API key'
    : target.id === 'opencode' && how === 'oauth' ? 'Personal' : target.name;
  target.connections.push({
    type: 'credential', id: 'cred_fake_' + (state.next++), label, method: how,
    ...(methodID ? { methodID } : {}),
  });
}

function apiRequest(state, method, endpoint, payload) {
  const integration = id => state.integrations.find(x => x.id === id);
  let m;
  if (method === 'GET' && endpoint === '/api/integration') return state.integrations;

  if (method === 'POST' && (m = endpoint.match(/^\/api\/integration\/([a-z0-9-]+)\/connect\/(key|oauth|external)$/))) {
    const target = integration(m[1]);
    if (!target) throw new Error('Integration not found: ' + m[1]);
    if (m[2] === 'key') {
      if (!payload || !payload.key) throw new Error('API key is required');
      addCredential(state, target, 'key');
      return undefined;
    }
    if (m[2] === 'external') {
      addCredential(state, target, 'external', payload && payload.methodID);
      return undefined;
    }
    const now = Date.now();
    const attemptID = 'con_fake_' + (state.next++);
    state.attempts[attemptID] = {
      providerId: target.id, methodID: payload && payload.methodID,
      polls: 0, status: 'pending', created: now, expires: now + 300000,
    };
    return {
      attemptID, url: 'https://example.test/sign-in/' + attemptID,
      instructions: 'Enter code: FAKE-' + attemptID.slice(-4).toUpperCase(),
      mode: 'auto', paste: true, notice: 'Test sign-in',
      time: { created: now, expires: now + 300000 },
    };
  }

  if ((m = endpoint.match(/^\/api\/integration\/([a-z0-9-]+)\/connect\/oauth\/([A-Za-z0-9_-]+)(?:\/(complete))?$/))) {
    const target = integration(m[1]);
    const attempt = state.attempts[m[2]];
    if (!target || !attempt) throw new Error('Sign-in attempt not found');
    if (method === 'DELETE' && !m[3]) { delete state.attempts[m[2]]; return undefined; }
    if (method === 'POST' && m[3] === 'complete') {
      if (!payload || !payload.code) throw new Error('Authorization code is required');
      attempt.status = 'complete';
      addCredential(state, target, 'oauth', attempt.methodID);
      return undefined;
    }
    if (method === 'GET' && !m[3]) {
      if (attempt.status === 'pending') {
        attempt.polls = (attempt.polls || 0) + 1;
        if (attempt.polls >= 2) { attempt.status = 'complete'; addCredential(state, target, 'oauth', attempt.methodID); }
      }
      return {
        status: attempt.status, time: { created: attempt.created, expires: attempt.expires },
        ...(attempt.status === 'failed' ? { message: 'Test sign-in failed' } : {}),
      };
    }
  }

  if (method === 'DELETE' && (m = endpoint.match(/^\/api\/credential\/([A-Za-z0-9_-]+)$/))) {
    for (const target of state.integrations) target.connections = (target.connections || []).filter(c => c.id !== m[1]);
    return undefined;
  }

  throw new Error('Unsupported fake OpenCode API request: ' + method + ' ' + endpoint);
}

function runApi(rest) {
  const file = process.env.FAKE_OPENCODE_SETTINGS_FILE;
  if (!file) fail('FAKE_OPENCODE_SETTINGS_FILE is required for OpenCode API calls in tests');
  const di = rest.indexOf('--data');
  let payload;
  try { payload = di >= 0 ? JSON.parse(rest[di + 1] || '{}') : null; }
  catch { fail('Invalid JSON payload'); }
  try {
    const state = readState(file);
    const data = apiRequest(state, rest[0], rest[1] || '', payload);
    saveState(file, state);
    if (data !== undefined) process.stdout.write(JSON.stringify({ location: { directory: process.cwd() }, data }));
  } catch (e) { fail(e.message); }
}

function startMockService(file) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : null;
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        const state = readState(file);
        const data = apiRequest(state, req.method, pathname, payload);
        saveState(file, state);
        if (data === undefined) { res.writeHead(204); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ location: { directory: process.cwd() }, data }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  });
  server.listen(0, '127.0.0.1', () => {
    process.stdout.write('MOCK_OPENCODE_READY http://127.0.0.1:' + server.address().port + '\n');
  });
}
