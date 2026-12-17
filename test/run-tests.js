#!/usr/bin/env node
// End-to-end test with stand-in agents: node test/run-tests.js
// Makes a throwaway git "GitHub" remote in a temp folder; touches nothing else.
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const assert = require('assert');
const { shapeProviderSettings } = require('../provider-settings.js');

const ROOT = path.resolve(__dirname, '..');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-'));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('  ✓ ' + msg); };

// --- a fake GitHub remote and a local clone ---
const origin = path.join(T, 'origin.git');
git(T, 'init', '-q', '--bare', '-b', 'main', origin);
const seed = path.join(T, 'seed');
git(T, 'clone', '-q', origin, seed);
git(seed, 'config', 'user.email', 't@example.com'); git(seed, 'config', 'user.name', 'Test');
fs.writeFileSync(path.join(seed, 'README.md'), '# demo\n');
fs.writeFileSync(path.join(seed, '.gitignore'), '.env\n');
git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'init'); git(seed, 'push', '-q', 'origin', 'main');
git(seed, 'checkout', '-qb', 'develop'); git(seed, 'push', '-q', 'origin', 'develop'); git(seed, 'checkout', '-q', 'main');
const local = path.join(T, 'demo');
git(T, 'clone', '-q', origin, local);
git(local, 'config', 'user.email', 't@example.com'); git(local, 'config', 'user.name', 'Test');
fs.writeFileSync(path.join(local, '.env'), 'SECRET=1\n');      // ignored: should be copied
fs.writeFileSync(path.join(local, '.env.local'), 'X=1\n');     // not ignored: must not be copied

const fakeBin = path.join(T, 'bin');
fs.mkdirSync(fakeBin);
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/sh
case "$1 $2 $5" in
  'worktree add orch/delete-during-setup-'*) touch "$FAKE_SETUP_MARKER"; sleep 1 ;;
esac
exec "$FAKE_REAL_GIT" "$@"
`, { mode: 0o755 });
const reviewLog = path.join(T, 'reviews.log');
const codexFixture = path.join(fakeBin, 'codex');
fs.writeFileSync(codexFixture, `#!/usr/bin/env node
process.env.FAKE_REVIEW_LOG = ${JSON.stringify(reviewLog)};
require(${JSON.stringify(path.join(__dirname, 'fake-codex.js'))});
`, { mode: 0o755 });

const env = {
  ...process.env, ORCH_HOME: path.join(T, 'home'), ORCH_CLONE_DIR: path.join(T, 'clones'),
  PATH: fakeBin + path.delimiter + process.env.PATH, FAKE_REAL_GIT: realGit, FAKE_SETUP_MARKER: path.join(T, 'setup-started'),
  ORCH_CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'), ORCH_CODEX_BIN: codexFixture,
  ORCH_OPENCODE_BIN: path.join(__dirname, 'fake-opencode.js'), OPENCODE_CONFIG: '',
  FAKE_OPENCODE_SETTINGS_FILE: path.join(T, 'opencode-settings.json'),
  ORCH_TAILSCALE_IP: '::1', ORCH_TAILSCALE_DNS: 'orch-test.ts.net',
  ORCH_GH_BIN: path.join(__dirname, 'fake-gh.sh'), FAKE_GH_ORIGIN: origin, FAKE_GH_LOG: path.join(T, 'gh.log'),
  FAKE_ARGS_LOG: path.join(T, 'args.log'), FAKE_DELAY: '1500',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
};

function startServer() {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--exit-with-stdin'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    p.stdout.on('data', d => {
      buf += d; const m = buf.match(/ORCH_READY (http:\/\/127\.0\.0\.1:(\d+)\/)/);
      if (m && !p.url) { p.url = m[1]; p.port = Number(m[2]); resolve(p); }
    });
    p.on('exit', c => { if (!p.url) reject(new Error('server exited ' + c)); });
  });
}
async function getToken(srv) {
  const html = await (await fetch(srv.url)).text();
  return html.match(/name="orch-token" content="([a-f0-9]+)"/)[1];
}
function mkApi(srv, token) {
  return async (method, p, body, expectError) => {
    const r = await fetch(srv.url.replace(/\/$/, '') + p, { method, headers: { 'X-Orch-Token': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json();
    if (!expectError && !r.ok) throw new Error(`${method} ${p}: ${d.error}`);
    if (expectError && r.ok) throw new Error(`${method} ${p} should have failed`);
    return d;
  };
}
function rawRequest(port, headers) {
  return new Promise(res => {
    http.get({ host: '127.0.0.1', port, path: '/api/state', headers }, r => { r.resume(); res(r.statusCode); });
  });
}
async function waitFor(fn, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(150); }
  throw new Error('Timed out waiting for ' + what);
}
const argsLog = () => fs.existsSync(env.FAKE_ARGS_LOG) ? fs.readFileSync(env.FAKE_ARGS_LOG, 'utf8').trim().split('\n').map(JSON.parse) : [];
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function startOpencodeMock() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(__dirname, 'fake-opencode.js'), 'mock-service', env.FAKE_OPENCODE_SETTINGS_FILE], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    proc.stdout.on('data', d => { buf += d; const m = buf.match(/MOCK_OPENCODE_READY (\S+)/); if (m) resolve({ proc, url: m[1] }); });
    proc.once('exit', code => reject(new Error('mock OpenCode service exited ' + code)));
  });
}

(async () => {
  console.log('Temp folder: ' + T);
  const opencodeMock = await startOpencodeMock();
  env.ORCH_OPENCODE_API_URL = opencodeMock.url;
  process.on('exit', () => { try { opencodeMock.proc.kill('SIGTERM'); } catch {} });
  let srv = await startServer();
  let token = await getToken(srv);
  let api = mkApi(srv, token);

  console.log('Security');
  ok(await rawRequest(srv.port, {}) === 401, 'API refuses calls without the token');
  ok(await rawRequest(srv.port, { Host: `evil.example:${srv.port}`, 'X-Orch-Token': token }) === 403, 'API refuses other host names (DNS rebinding)');

  console.log('Repositories');
  const repo = await api('POST', '/api/repos', { path: local });
  ok(repo.name === 'demo' && repo.defaultBranch === 'main' && repo.hasOrigin, 'adds a local repo and finds its default branch');
  ok((await api('POST', '/api/repos', { path: path.join(local) })).id === repo.id, 'adding the same repo twice keeps one entry');
  await api('POST', '/api/repos', { path: T }, true);
  ok(true, 'rejects a folder that is not a git repo');
  const cloned = await api('POST', '/api/repos/clone', { repo: 'https://github.com/example/demo2.git' });
  ok(cloned.path === fs.realpathSync(path.join(env.ORCH_CLONE_DIR, 'demo2')) && fs.existsSync(path.join(cloned.path, 'README.md')), 'clones from GitHub with gh into the clone folder');
  const reused = await api('POST', '/api/repos/clone', { repo: 'EXAMPLE/demo2' });
  ok(reused.id === cloned.id, 'reuses a checkout with the requested GitHub origin');
  const collision = await api('POST', '/api/repos/clone', { repo: 'other/demo2' }, true);
  ok(/already exists/.test(collision.error), 'refuses to reuse a checkout with a different GitHub origin');
  await assert.rejects(startServer(), /server exited 1/);
  ok((await api('GET', '/api/state')).repos.length === 2, 'a second server cannot take over the active state directory');
  const br = await api('GET', `/api/repos/${repo.id}/branches`);
  ok(br.branches.includes('main') && br.branches.includes('develop'), 'lists branches to start from');
  ok((await api('GET', '/api/github/repos')).repos.includes('example/demo'), 'lists GitHub repos for the picker');

  console.log('Live events');
  const events = [];
  const ac = new AbortController();
  fetch(srv.url + `api/events?token=${token}`, { signal: ac.signal }).then(async r => {
    const dec = new TextDecoder();
    for await (const chunk of r.body) events.push(dec.decode(chunk));
  }).catch(() => {});
  await sleep(200);

  console.log('Parallel tasks (Claude Code + Codex on the same prompt)');
  const { tasks } = await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'Add a greeting', agents: ['claude', 'codex'], base: 'main' });
  ok(tasks.length === 2, 'one prompt with both agents makes two tasks');
  const [tc, tx] = tasks;
  let st = await api('GET', '/api/state');
  ok(st.tasks.filter(t => t.status === 'running').length === 2, 'both agents run at the same time');
  ok(tc.branch !== tx.branch && tc.path !== tx.path, 'each task has its own branch and folder');
  ok(fs.existsSync(tc.path) && fs.existsSync(tx.path), 'worktree folders exist');
  ok(git(tc.path, 'rev-parse', '--abbrev-ref', 'HEAD') === tc.branch, 'worktree is on the task branch');
  ok(fs.existsSync(path.join(tc.path, '.env')) && !fs.existsSync(path.join(tc.path, '.env.local')), 'copies git-ignored .env only');
  await waitFor(async () => (await api('GET', '/api/state')).tasks.filter(t => t.status === 'done').length === 2, 15000, 'tasks to finish');
  st = await api('GET', '/api/state');
  const c1 = st.tasks.find(t => t.id === tc.id), x1 = st.tasks.find(t => t.id === tx.id);
  ok(c1.sessionId && c1.sessionId.startsWith('sess-') && x1.sessionId.startsWith('thread-'), 'saves each agent session id');
  ok(c1.changedFiles === 2 && x1.changedFiles === 1, `counts changed files (claude ${c1.changedFiles}, codex ${x1.changedFiles})`);
  ok(git(local, 'status', '--porcelain').split('\n').filter(l => l && !l.includes('.env')).length === 0 && git(local, 'rev-parse', '--abbrev-ref', 'HEAD') === 'main', 'the main checkout is untouched');

  const args = argsLog();
  const ca = args.find(x => x.cwd === fs.realpathSync(tc.path) || x.cwd === tc.path).a;
  const xa = args.find(x => x.cwd === fs.realpathSync(tx.path) || x.cwd === tx.path).a;
  ok(ca.includes('-p') && ca.includes('stream-json') && ca.includes('--permission-mode') && ca.includes('acceptEdits'), 'claude runs headless with acceptEdits by default');
  ok(xa[0] === 'exec' && xa.includes('--json') && xa.includes('workspace-write'), 'codex runs exec --json in the workspace-write sandbox by default');

  const logC = (await api('GET', `/api/tasks/${tc.id}/log`)).lines;
  ok(logC.some(l => l.k === 'tool' && l.s.startsWith('Write')) && logC.some(l => l.k === 'text' && l.s.includes('Working on')), 'Claude output is turned into readable lines');
  const logX = (await api('GET', `/api/tasks/${tx.id}/log`)).lines;
  ok(logX.some(l => l.k === 'tool' && l.s.includes('$ bash -lc ls')) && logX.some(l => l.s.includes('Codex did')) && logX.some(l => l.k === 'dim' && l.s.includes('stderr')), 'Codex output is turned into readable lines');
  ok(events.join('').includes('event: line') && events.join('').includes('event: task'), 'live events stream to the window');

  console.log('Changes');
  const beforeDiff = git(tc.path, 'status', '--porcelain');
  const d = await api('GET', `/api/tasks/${tc.id}/diff`);
  ok(d.patch.includes('hello.txt') && d.patch.includes('+Edited by fake claude'), 'diff shows new and edited files');
  ok(!d.patch.includes('.env'), 'diff leaves out the ignored .env');
  ok(git(tc.path, 'status', '--porcelain') === beforeDiff, 'opening Changes preserves the real Git index');

  console.log('Follow-ups');
  await api('POST', `/api/tasks/${tc.id}/message`, { prompt: 'Now make it louder' });
  await api('POST', `/api/tasks/${tc.id}/message`, { prompt: 'again' }, true);
  ok(true, 'refuses a second message while the agent is running');
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === tc.id).status === 'done', 15000, 'claude follow-up');
  await api('POST', `/api/tasks/${tx.id}/message`, { prompt: 'Codex follow-up' });
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === tx.id).status === 'done', 15000, 'codex follow-up');
  const a2 = argsLog();
  const lastC = a2.filter(x => x.a.includes('-p')).pop().a, lastX = a2.filter(x => x.a[0] === 'exec').pop().a;
  ok(lastC.includes('--resume') && lastC[lastC.indexOf('--resume') + 1] === c1.sessionId, 'Claude follow-up resumes the same session');
  ok(lastX.includes('resume') && lastX[lastX.indexOf('resume') + 1] === x1.sessionId && lastX.indexOf('workspace-write') < lastX.indexOf('resume'), 'Codex follow-up resumes the same thread');
  ok(fs.readFileSync(path.join(tc.path, 'hello.txt'), 'utf8').includes('follow-up'), 'follow-up works in the same folder');

  console.log('Full auto, failures, stop');
  const fa = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'auto run', agents: ['claude', 'codex'], fullAuto: true, base: 'develop' })).tasks;
  await waitFor(async () => (await api('GET', '/api/state')).tasks.filter(t => fa.some(f => f.id === t.id) && t.status === 'done').length === 2, 15000, 'full auto');
  const a3 = argsLog();
  ok(a3.some(x => x.a.includes('--dangerously-skip-permissions')) && a3.some(x => x.a.includes('--dangerously-bypass-approvals-and-sandbox')), 'full auto passes the skip-permission flags');
  ok(git(fa[0].path, 'merge-base', '--is-ancestor', 'origin/develop', 'HEAD') === '', 'starts from the chosen base branch');

  const ft = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'please FAIL', agents: ['claude'] })).tasks[0];
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === ft.id).status === 'failed', 15000, 'failure');
  ok(true, 'a failing agent shows as Failed');

  const sl = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'SLOW job', agents: ['claude'] })).tasks[0];
  await sleep(500);
  const pidLine = execFileSync('pgrep', ['-f', 'fake-claude.js -p SLOW'], { encoding: 'utf8' }).trim();
  ok(pidLine, 'slow agent is running');
  await api('POST', `/api/tasks/${sl.id}/stop`);
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === sl.id).status === 'stopped', 8000, 'stop');
  ok(!pidLine.split('\n').some(p => isAlive(Number(p))), 'Stop ends the agent process');

  console.log('Push and pull request');
  fs.writeFileSync(path.join(tc.path, '.gitignore'), '');
  const changedIgnore = await api('GET', `/api/tasks/${tc.id}/diff`);
  ok(!changedIgnore.patch.includes('diff --git a/.env'), 'diff omits copied environment files after ignore rules change');
  await api('POST', `/api/tasks/${tc.id}/pr`, { title: 'Add greeting', body: 'Body text', draft: true });
  let t = (await api('GET', '/api/state')).tasks.find(x => x.id === tc.id);
  ok(t.prUrl === 'https://github.com/example/demo/pull/7', 'opens a pull request and saves its link');
  ok(git(origin, 'rev-parse', '--verify', tc.branch).length === 40, 'branch is pushed to the remote');
  const ghLog = fs.readFileSync(env.FAKE_GH_LOG, 'utf8');
  ok(/pr create --title Add greeting --body Body text --base main --head orch\/\S+ --draft/.test(ghLog), 'gh pr create gets title, body, base, head and draft');
  ok(!git(origin, 'ls-tree', '-r', '--name-only', tc.branch).split('\n').includes('.env'), 'the secret .env is not committed');
  ok(git(origin, 'log', '-1', '--format=%B', tc.branch) === 'Add greeting', 'the app-generated commit message contains only the chosen title');
  fs.writeFileSync(path.join(tc.path, 'more.txt'), 'more\n');
  await api('POST', `/api/tasks/${tc.id}/pr`, { title: 'More' });
  ok((fs.readFileSync(env.FAKE_GH_LOG, 'utf8').match(/pr create/g) || []).length === 1, 'pushing again updates the same PR without a second one');
  ok(git(origin, 'ls-tree', '-r', '--name-only', tc.branch).includes('more.txt'), 'new commits reach the remote');
  const empty = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'SLOW nothing', agents: ['codex'] })).tasks[0];
  await api('POST', `/api/tasks/${empty.id}/pr`, {}, true);
  ok(true, 'refuses to push while the agent is still running');
  await api('POST', `/api/tasks/${empty.id}/stop`);
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === empty.id).status === 'stopped', 8000, 'stop codex');
  await api('POST', `/api/tasks/${empty.id}/pr`, {}, true);
  ok(true, 'refuses to push when there are no changes');

  console.log('Quit and restart');
  const running = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'SLOW running at quit IGNORE-TERM', agents: ['claude'] })).tasks[0];
  await sleep(600);
  const pids = execFileSync('pgrep', ['-f', 'fake-claude.js -p SLOW running'], { encoding: 'utf8' }).trim().split('\n').map(Number);
  ac.abort();
  srv.stdin.end();   // what happens when the Mac app quits or crashes
  await new Promise(r => srv.on('exit', r));
  await sleep(300);
  ok(pids.every(p => !isAlive(p)), 'closing the app stops agents that ignore SIGTERM');
  srv = await startServer(); token = await getToken(srv); api = mkApi(srv, token);
  st = await api('GET', '/api/state');
  const r2 = st.tasks.find(x => x.id === running.id);
  ok(r2.status === 'stopped' && /quit|closed/.test(r2.note), 'after a restart, interrupted tasks show as Stopped');
  ok(st.tasks.find(x => x.id === tc.id).prUrl, 'tasks and PR links persist across restarts');
  ok((await api('GET', `/api/tasks/${tc.id}/log`)).lines.length > 5, 'output history persists');

  console.log('Model routing and OpenCode');
  st = await api('GET', '/api/state');
  const astra = st.models.find(m => m.id === 'openai/gpt-6.3-astra');
  ok(astra && astra.efforts.join(',') === 'low,medium,high,xhigh,max', 'catalog exposes GPT-6.3 Astra reasoning levels');
  const neon = st.models.find(m => m.id === 'google/gemini-4-neon');
  ok(neon && neon.efforts.includes('high'), 'catalog exposes Gemini 4 Neon with high reasoning');
  const routes = Object.fromEntries(st.routes.map(r => [r.id, r]));
  ok(routes.orchestrator && routes.orchestrator.modelId === 'openai/gpt-6.3-astra' && routes.orchestrator.effort === 'max', 'default Orchestrator route is GPT-6.3 Astra Max');
  ok(['financial', 'math', 'accounting', 'tax'].every(k => routes[k] && routes[k].modelId === 'google/gemini-4-neon' && routes[k].effort === 'high'), 'finance/math/accounting/tax default to Gemini 4 Neon High');
  ok(st.tools.opencode, 'state reports OpenCode as available');

  const changed = st.routes.map(r => r.id === 'implementation' ? { ...r, modelId: 'deepseek/deepseek-v4-pro', effort: 'high' } : r);
  await api('POST', '/api/routes', { routes: changed });
  st = await api('GET', '/api/state');
  ok(st.routes.find(r => r.id === 'implementation').modelId === 'deepseek/deepseek-v4-pro', 'saving a routing row persists the new model');
  await api('POST', '/api/routes', { routes: st.routes.map(r => r.id === 'orchestrator' ? { ...r, effort: 'impossible' } : r) }, true);
  ok((await api('GET', '/api/state')).routes.find(r => r.id === 'orchestrator').effort === 'max', 'rejects an unsupported reasoning level');

  const ot = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'Route me through OpenCode', routeId: 'implementation' })).tasks[0];
  ok(ot.agent === 'opencode' && ot.modelId === 'deepseek/deepseek-v4-pro' && ot.effort === 'high' && ot.routeId === 'implementation', 'a route creates an OpenCode task with its model and reasoning level');
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === ot.id).status === 'done', 15000, 'OpenCode task');
  let otState = (await api('GET', '/api/state')).tasks.find(t => t.id === ot.id);
  ok(otState.sessionId && otState.sessionId.startsWith('ses_') && otState.changedFiles === 1, 'OpenCode session id and changed file are saved');
  let oa = argsLog().filter(x => x.opencode).find(x => (fs.realpathSync(ot.path) === x.cwd || ot.path === x.cwd) && x.a.includes('Route me through OpenCode'));
  ok(oa && oa.a[0] === 'run' && oa.a.includes('--format') && oa.a.includes('json'), 'OpenCode runs in JSON event mode');
  ok(oa.a.includes('--model') && oa.a[oa.a.indexOf('--model') + 1] === 'deepseek/deepseek-v4-pro#high', 'OpenCode receives the provider/model#effort selection');
  ok(!!oa.safeConfig && /opencode-safe\.json$/.test(oa.safeConfig), 'non-full-auto OpenCode runs use the safe config');
  const safePolicy = JSON.parse(fs.readFileSync(oa.safeConfig, 'utf8'));
  ok(safePolicy.permissions[0].action === '*' && safePolicy.permissions[0].effect === 'deny' && safePolicy.permissions.some(p => p.action === 'shell' && p.effect === 'deny') && safePolicy.permissions.some(p => p.action === 'execute' && p.effect === 'deny'), 'the safe config uses a default-deny allowlist and blocks shell and Code Mode');
  ok(safePolicy.plugins && safePolicy.plugins.includes('-opencode.tools'), 'the safe config disables OpenCode worktree/session management tools');
  ok(safePolicy.agents && safePolicy.agents['orchestrator-safe'] && safePolicy.agents['orchestrator-safe'].permissions.some(p => p.action === 'shell' && p.effect === 'deny'), 'the safe config defines a restricted primary agent');
  ok(oa.a.includes('--agent') && oa.a[oa.a.indexOf('--agent') + 1] === 'orchestrator-safe', 'non-full-auto OpenCode pins the restricted agent');
  ok(oa.projectConfigDisabled === 'true', 'non-full-auto OpenCode ignores repository-controlled config');
  ok(oa.configContent && JSON.parse(oa.configContent).agents['orchestrator-safe'].permissions.some(p => p.action === 'shell' && p.effect === 'deny'), 'the safe policy is also injected at the highest-precedence inline config source');
  const olog = (await api('GET', `/api/tasks/${ot.id}/log`)).lines;
  ok(olog.some(l => l.k === 'tool' && l.s.includes('bash')) && olog.some(l => l.k === 'text' && l.s.includes('OpenCode did')), 'OpenCode JSON events become readable log lines');

  await api('POST', `/api/tasks/${ot.id}/message`, { prompt: 'Now continue in OpenCode' });
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === ot.id).status === 'done', 15000, 'OpenCode follow-up');
  oa = argsLog().filter(x => x.opencode).pop();
  ok(oa.a.includes('--session') && oa.a[oa.a.indexOf('--session') + 1] === otState.sessionId, 'OpenCode follow-ups resume the saved session');
  ok(fs.readFileSync(path.join(ot.path, 'opencode.txt'), 'utf8').includes('follow-up'), 'OpenCode follow-up works in the same worktree');

  const ofa = (await api('POST', '/api/tasks', { repoId: repo.id, prompt: 'OpenCode with full auto', modelId: 'openai/gpt-6.3-astra', effort: 'max', fullAuto: true })).tasks[0];
  await waitFor(async () => (await api('GET', '/api/state')).tasks.find(t => t.id === ofa.id).status === 'done', 15000, 'OpenCode full auto');
  oa = argsLog().filter(x => x.opencode).pop();
  ok(oa.a.includes('--auto') && oa.a.includes('openai/gpt-6.3-astra#max'), 'full-auto OpenCode passes --auto and the requested model');
  ok(oa.safeConfig === null, 'full-auto OpenCode is not given the safe config');
  ok(!oa.a.includes('--agent') && oa.configContent === null && oa.projectConfigDisabled === null, 'full-auto OpenCode does not receive the safe-agent enforcement');

  console.log('Provider settings');
  let ps = await api('GET', '/api/providers');
  ok(ps.available && ps.providers.length === 6, 'provider settings list the six connected-provider choices');
  const provider = id => ps.providers.find(p => p.id === id);
  ok(provider('openai').key && provider('openai').oauth.some(m => m.id === 'chatgpt-token-sharing'), 'OpenAI offers both ChatGPT sign-in and an API key');
  ok(provider('claude-agent').external.some(m => m.id === 'claude-login') && !provider('claude-agent').key, 'Claude offers its Claude Code sign-in');
  ok(provider('deepseek').key && provider('google').key && provider('opencode-go').key && provider('opencode').key && provider('opencode').oauth.some(m => m.id === 'device'), 'API-key providers and the OpenCode account are available');
  const statusShape = shapeProviderSettings([{
    id: 'openai', methods: [{ type: 'key' }], connections: [
      { type: 'credential', id: 'cred_a', label: 'Needs login', method: 'oauth', status: { status: 'needs_auth', message: 'Reconnect OpenAI' } },
      { type: 'env', name: 'OPENAI_API_KEY' },
    ],
  }]).find(p => p.id === 'openai');
  ok(statusShape.connections[0].status.status === 'needs_auth' && statusShape.connections[1].type === 'env' && statusShape.connections[1].label === 'OPENAI_API_KEY', 'provider settings preserve needs-auth and environment connection statuses');

  let pr = await api('POST', '/api/providers/deepseek/connect/key', { key: 'sk-test-secret-value' });
  ps = pr;
  ok(provider('deepseek').connections.some(c => c.method === 'key' && c.label === 'DeepSeek'), 'saving an API key adds a DeepSeek connection through OpenCode');
  ok(!JSON.stringify(pr).includes('sk-test-secret-value'), 'the saved API key is never sent back to the browser');
  ok(!fs.readFileSync(env.FAKE_ARGS_LOG, 'utf8').includes('sk-test-secret-value'), 'the saved API key is not placed in any child-process arguments');
  await api('POST', '/api/providers/deepseek/connect/key', { key: '   ' }, true);
  ok(true, 'an empty API key is rejected');
  await api('POST', '/api/providers/openai/connect/oauth', { methodID: 'nope' }, true);
  ok(true, 'an unknown sign-in method is rejected');

  const oauthStart = await api('POST', '/api/providers/openai/connect/oauth', { methodID: 'chatgpt-token-sharing' });
  ok(oauthStart.attempt && oauthStart.attempt.attemptID.startsWith('con_fake_') && oauthStart.attempt.mode === 'auto', 'starting OAuth returns a pollable sign-in attempt');
  let oauthStatus = await api('GET', `/api/providers/openai/oauth/${oauthStart.attempt.attemptID}`);
  ok(oauthStatus.status === 'pending', 'OAuth status starts pending');
  oauthStatus = await api('GET', `/api/providers/openai/oauth/${oauthStart.attempt.attemptID}`);
  ok(oauthStatus.status === 'complete', 'polling OAuth status completes the sign-in');
  ps = await api('GET', '/api/providers');
  ok(provider('openai').connections.some(c => c.method === 'oauth'), 'the completed OpenAI sign-in appears as a connection');

  const codeStart = await api('POST', '/api/providers/opencode/connect/oauth', { methodID: 'device' });
  const codeDone = await api('POST', `/api/providers/opencode/oauth/${codeStart.attempt.attemptID}/complete`, { code: 'FAKE-CODE' });
  ps = await api('GET', '/api/providers');
  ok(codeDone.ok && provider('opencode').connections.some(c => c.method === 'oauth'), 'a code-based OAuth attempt can be completed');

  const external = await api('POST', '/api/providers/claude-agent/connect/external', { methodID: 'claude-login' });
  ok(!external.alreadyConnected && external.providers.find(p => p.id === 'claude-agent').connections.length === 1, 'Claude Code connects through its external login');
  const externalAgain = await api('POST', '/api/providers/claude-agent/connect/external', { methodID: 'claude-login' });
  ok(externalAgain.alreadyConnected && externalAgain.providers.find(p => p.id === 'claude-agent').connections.length === 1, 'connecting the existing Claude Code login does not duplicate it');

  const google = await api('POST', '/api/providers/google/connect/key', { key: 'AIza-test-key' });
  const googleConnection = google.providers.find(p => p.id === 'google').connections[0];
  const disconnected = await api('DELETE', `/api/providers/google/connections/${googleConnection.id}`);
  ok(disconnected.providers.find(p => p.id === 'google').connections.length === 0, 'disconnecting a provider removes its credential through OpenCode');

  console.log('Private Tailscale access');
  await waitFor(async () => !!(await api('GET', '/api/state')).remote, 5000, 'private remote listener');
  const localState = await api('GET', '/api/state');
  ok(localState.localClient === true && localState.remote.accessUrl.includes('?key='), 'local state exposes the private phone link');
  const remoteBase = localState.remote.url;
  const blocked = await fetch(remoteBase);
  ok(blocked.status === 401 && (await blocked.text()).includes('Remote access is locked'), 'remote page is locked before pairing');
  ok((await fetch(remoteBase + 'api/state')).status === 401, 'remote API is locked before pairing');
  const malformedCookie = await fetch(remoteBase + 'api/state', { headers: { Cookie: 'orch_remote=%E0%A4%A' } });
  ok(malformedCookie.status === 401 && (await api('GET', '/api/state')).routes.length > 0, 'a malformed remote cookie is rejected without crashing the server');
  ok((await fetch(remoteBase + '?key=wrong', { redirect: 'manual' })).status === 401, 'a wrong remote key is rejected');
  const unlock = await fetch(localState.remote.accessUrl, { redirect: 'manual' });
  const cookie = (unlock.headers.get('set-cookie') || '').split(';')[0];
  ok(unlock.status === 302 && unlock.headers.get('location') === '/' && cookie.startsWith('orch_remote='), 'the private link unlocks a secure cookie and strips the key from the URL');
  ok(/SameSite=Lax/i.test(unlock.headers.get('set-cookie') || ''), 'the unlock cookie survives a top-level navigation to the link');
  const remotePage = await fetch(remoteBase, { headers: { Cookie: cookie } });
  const remoteHtml = await remotePage.text();
  const rtok = remoteHtml.match(/name="orch-token" content="([a-f0-9]+)"/);
  ok(remotePage.status === 200 && !!rtok, 'remote browser loads the Orchestrator page after unlocking');
  const remoteState = await (await fetch(remoteBase + 'api/state', { headers: { Cookie: cookie, 'X-Orch-Token': rtok[1] } })).json();
  ok(remoteState.localClient === false && remoteState.tasks.length === localState.tasks.length, 'remote client is marked non-local and sees shared state');
  ok((await fetch(remoteBase + 'api/state', { headers: { Cookie: cookie } })).status === 200, 'the unlocked remote cookie authorizes the API without the in-page token');
  ok((await fetch(remoteBase + 'app.js', { headers: { Cookie: cookie } })).status === 200, 'unlocked remote client can load the app');
  ok((await fetch(remoteBase + 'app.js')).status === 401, 'remote static files stay locked without the cookie');
  const remoteOpen = await fetch(remoteBase + `api/tasks/${ot.id}/open`, { method: 'POST', headers: { Cookie: cookie, 'X-Orch-Token': rtok[1], 'Content-Type': 'application/json' }, body: '{}' });
  ok(remoteOpen.status === 403, 'remote clients cannot open apps on the host Mac');
  srv.stdin.end();
  await new Promise(r => srv.on('exit', r));
  srv = await startServer(); token = await getToken(srv); api = mkApi(srv, token);
  await waitFor(async () => !!(await api('GET', '/api/state')).remote, 5000, 'remote listener after restart');
  const restartedBase = (await api('GET', '/api/state')).remote.url;
  ok((await fetch(restartedBase + 'api/state', { headers: { Cookie: cookie } })).status === 200, 'the unlocked remote cookie survives a real server restart');
  console.log('AI review');
  const reviewed = (await api('POST', '/api/tasks', {
    repoId: repo.id, title: 'Review change', prompt: 'BLOCKING_FIXTURE', agent: 'codex', autoReview: true,
  })).tasks[0];
  const getReview = async () => (await api('GET', '/api/state')).tasks.find(t => t.id === reviewed.id).review;
  const reviewCompleted = async () => {
    const review = await getReview();
    return review?.status === 'complete' && review;
  };
  const firstReview = await waitFor(reviewCompleted, 15000, 'automatic review to finish');
  ok(firstReview.verdict === 'fix' && firstReview.findings[0].file === 'src/codex.txt', 'automatically reviews after the agent finishes and surfaces a blocking finding');
  ok(firstReview.usage.includes('60 cached'), 'shows reviewer cache usage when Codex reports it');
  ok((await api('POST', `/api/tasks/${reviewed.id}/pr`, {}, true)).error.includes('confirm'), 'flagged changes require a fresh ready review or an explicit override');
  await api('POST', `/api/tasks/${reviewed.id}/review`);
  ok(await waitFor(async () => (await reviewCompleted())?.reused, 10000, 'reuse a completed review'), 'unchanged diffs reuse the report');
  const reviewRuns = () => fs.readFileSync(reviewLog, 'utf8').trim().split('\n').map(JSON.parse);
  const [invocation] = reviewRuns();
  ok(reviewRuns().length === 1 && invocation.a.includes('read-only') && invocation.a.includes('--ephemeral')
    && !invocation.cwd.includes('worktrees'), 'review runs outside the worktree in a separate read-only session and skips duplicate calls');
  fs.writeFileSync(path.join(reviewed.path, 'src/codex.txt'), 'Resolved\n');
  await api('POST', `/api/tasks/${reviewed.id}/review`);
  const readyReview = await waitFor(reviewCompleted, 10000, 'review the revised change');
  ok(readyReview.verdict === 'ready' && reviewRuns().length === 2, 'a new diff receives a new review');
  fs.writeFileSync(path.join(reviewed.path, 'src/codex.txt'), 'Edited after review\n');
  await api('POST', `/api/tasks/${reviewed.id}/pr`, {}, true);
  ok((await getReview()).status === 'stale', 'a manual edit invalidates the ready review before pushing');
  await api('POST', `/api/tasks/${reviewed.id}/pr`, { overrideReview: true });
  ok(git(origin, 'show', `${reviewed.branch}:src/codex.txt`) === 'Edited after review', 'a deliberate override can push the latest changes');

  console.log('Delete');
  const creating = api('POST', '/api/tasks', { repoId: repo.id, prompt: 'Delete during setup', agent: 'claude' });
  await waitFor(() => fs.existsSync(env.FAKE_SETUP_MARKER), 5000, 'worktree setup to begin');
  const settingUp = (await api('GET', '/api/state')).tasks.find(t => t.title === 'Delete during setup');
  await api('DELETE', `/api/tasks/${settingUp.id}?deleteBranch=1`);
  ok((await creating).tasks.length === 0 && !fs.existsSync(settingUp.path)
    && !git(local, 'branch', '--list', settingUp.branch)
    && !argsLog().some(entry => entry.a.includes('Delete during setup')), 'deleting during setup leaves no worktree, branch, or agent');
  await api('DELETE', `/api/tasks/${tx.id}?deleteBranch=1`);
  ok(!fs.existsSync(tx.path) && !git(local, 'branch', '--list', tx.branch), 'delete removes the folder and the local branch');
  await api('DELETE', `/api/repos/${repo.id}`, null, true);
  ok(true, 'cannot remove a repo that still has tasks');

  srv.kill('SIGTERM');
  await new Promise(r => srv.on('exit', r));
  opencodeMock.proc.kill('SIGTERM');
  console.log(`\nAll ${passed} checks passed.`);
  fs.rmSync(T, { recursive: true, force: true });
})().catch(e => { console.error('\nFAILED: ' + e.stack); process.exit(1); });
