#!/usr/bin/env node
// End-to-end test with stand-in agents: node test/run-tests.js
// Makes a throwaway git "GitHub" remote in a temp folder; touches nothing else.
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const assert = require('assert');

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

(async () => {
  console.log('Temp folder: ' + T);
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
  console.log(`\nAll ${passed} checks passed.`);
  fs.rmSync(T, { recursive: true, force: true });
})().catch(e => { console.error('\nFAILED: ' + e.stack); process.exit(1); });
