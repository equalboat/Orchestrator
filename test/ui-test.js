// Optional UI check (needs: npm install jsdom). Run: node test/ui-test.js "$PWD"
// UI check: loads the real page + app.js in jsdom against a running server with stand-in agents.
'use strict';
const { JSDOM } = require('jsdom');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');
const APP = process.argv[2];
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ui-'));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0; const ok = (c, m) => { if (!c) throw new Error('FAIL: ' + m); n++; console.log('  ✓ ' + m); };

const origin = path.join(T, 'origin.git'); git(T, 'init', '-q', '--bare', '-b', 'main', origin);
const repoDir = path.join(T, 'webapp'); git(T, 'clone', '-q', origin, repoDir);
git(repoDir, 'config', 'user.email', 't@e.com'); git(repoDir, 'config', 'user.name', 'T');
fs.writeFileSync(path.join(repoDir, 'README.md'), '# webapp\n'); git(repoDir, 'add', '-A'); git(repoDir, 'commit', '-qm', 'init'); git(repoDir, 'push', '-q', 'origin', 'main');

const env = { ...process.env, ORCH_HOME: path.join(T, 'home'), ORCH_CLAUDE_BIN: path.join(APP, 'test/fake-claude.js'),
  ORCH_OPENCODE_BIN: path.join(APP, 'test/fake-opencode.js'), ORCH_CODEX_BIN: path.join(APP, 'test/fake-codex.js'),
  FAKE_OPENCODE_SETTINGS_FILE: path.join(T, 'opencode-settings.json'),
  ORCH_GH_BIN: path.join(APP, 'test/fake-gh.sh'), FAKE_GH_LOG: path.join(T, 'gh.log'), FAKE_DELAY: '2500',
  ORCH_NO_REMOTE: '1', OPENCODE_CONFIG: '',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.com' };

(async () => {
  const opencodeMock = spawn(process.execPath, [path.join(APP, 'test/fake-opencode.js'), 'mock-service', env.FAKE_OPENCODE_SETTINGS_FILE], { stdio: ['ignore', 'pipe', 'inherit'] });
  const mockUrl = await new Promise((resolve, reject) => {
    let b = '';
    opencodeMock.stdout.on('data', d => { b += d; const m = b.match(/MOCK_OPENCODE_READY (\S+)/); if (m) resolve(m[1]); });
    opencodeMock.once('exit', code => reject(new Error('mock OpenCode service exited ' + code)));
  });
  env.ORCH_OPENCODE_API_URL = mockUrl;
  process.on('exit', () => { try { opencodeMock.kill('SIGTERM'); } catch {} });
  const srv = spawn(process.execPath, [path.join(APP, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const base = await new Promise(r => { let b = ''; srv.stdout.on('data', d => { b += d; const m = b.match(/ORCH_READY (\S+)/); if (m) r(m[1]); }); });
  const html = await (await fetch(base)).text();
  const errors = [];
  const dom = new JSDOM(html, { url: base, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.console.error = (...a) => errors.push(a.join(' '));
  w.addEventListener('error', e => errors.push(e.message));
  w.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
  w.fetch = (u, o) => fetch(new URL(u, base), o);
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function (v) { if (v !== undefined) this.returnValue = v; this.open = false; this.dispatchEvent(new w.Event('close')); };
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.EventSource = class {
    constructor(u) {
      this.l = {}; const ac = new AbortController(); this.ac = ac;
      fetch(new URL(u, base), { signal: ac.signal }).then(async r => {
        setTimeout(() => this.onopen && this.onopen(), 0);
        let buf = ''; const dec = new TextDecoder();
        for await (const c of r.body) {
          buf += dec.decode(c); let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const blk = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = (blk.match(/^event: (.*)$/m) || [])[1]; const data = (blk.match(/^data: (.*)$/m) || [])[1];
            if (ev && data && this.l[ev]) this.l[ev].forEach(f => f({ data }));
          }
        }
      }).catch(() => {});
    }
    addEventListener(t, f) { (this.l[t] ||= []).push(f); }
    close() { this.ac.abort(); }
  };
  w.eval(fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8'));
  const $ = id => w.document.getElementById(id);
  const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  const change = el => el.dispatchEvent(new w.Event('change', { bubbles: true }));
  const pointer = (type, props = {}) => {
    const e = new w.Event(type, { bubbles: true, cancelable: true });
    for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v });
    return e;
  };
  const until = async (fn, what, ms = 10000) => { const e = Date.now() + ms; while (Date.now() < e) { if (fn()) return; await sleep(100); } throw new Error('timeout: ' + what); };

  await until(() => $('toolStatus').children.length === 5, 'tool status');
  ok(!$('emptyState').classList.contains('hidden') && $('emptyAddRepo').textContent === 'Add a repository', 'first launch shows the welcome screen');
  ok([...$('toolStatus').children].every(s => !s.classList.contains('missing')), 'shows OpenCode, Claude Code, Codex, GitHub CLI and git as found');
  ok($('remoteBtn').classList.contains('hidden'), 'remote link stays hidden when Tailscale access is off');

  click($('settingsBtn'));
  await until(() => $('providerNav').querySelectorAll('.provider-tab').length === 6, 'provider settings load');
  ok($('settingsDialog').open && $('providerPanel').querySelector('h2').textContent === 'OpenAI', 'Settings opens on the OpenAI provider');
  ok(!$('providerPanel').querySelector('.provider-badge').classList.contains('connected'), 'OpenAI starts not connected');
  click($('providerNav').querySelector('[data-provider="deepseek"]'));
  ok($('providerPanel').querySelector('h2').textContent === 'DeepSeek' && !!$('providerKeyInput'), 'selecting DeepSeek shows its API-key form');
  $('providerKeyInput').value = 'sk-ui-test-key';
  $('providerKeyForm').dispatchEvent(new w.SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await until(() => $('providerNav').querySelector('[data-provider="deepseek"] .tab-status').textContent.includes('Connected'), 'DeepSeek API key saved');
  ok($('providerPanel').querySelector('.connection-row .conn-label').textContent === 'DeepSeek', 'the saved API key appears as a connection');
  ok(!$('settingsDialog').innerHTML.includes('sk-ui-test-key'), 'the saved API key is not shown in the settings UI');

  click($('providerNav').querySelector('[data-provider="openai"]'));
  click($('providerPanel').querySelector('[data-provider-action="start-oauth"]'));
  await until(() => !!$('providerPanel').querySelector('.oauth-box'), 'OpenAI sign-in panel');
  ok($('providerPanel').querySelector('.oauth-box').textContent.includes('Complete sign-in with OpenAI') && !!$('providerPanel').querySelector('.oauth-url a'), 'starting OAuth shows the provider link and sign-in state');
  ok(!!$('oauthCodeInput'), 'an automatic OAuth attempt shows the optional redirect-URL field');
  $('oauthCodeInput').value = 'https://example.test/callback';
  $('oauthCodeForm').dispatchEvent(new w.SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await until(() => $('providerNav').querySelector('[data-provider="openai"] .tab-status').textContent.includes('Connected'), 'OpenAI OAuth completed', 15000);
  ok($('providerPanel').querySelector('.provider-badge').classList.contains('connected'), 'the completed OAuth attempt marks OpenAI connected');

  click($('providerNav').querySelector('[data-provider="opencode"]'));
  click($('providerPanel').querySelector('[data-provider-action="start-oauth"]'));
  await until(() => !!$('providerPanel').querySelector('.oauth-box'), 'OpenCode sign-in panel');
  click($('providerPanel').querySelector('[data-provider-action="cancel-oauth"]'));
  await until(() => !$('providerPanel').querySelector('.oauth-box'), 'OpenCode sign-in canceled');
  const afterCancel = JSON.parse(fs.readFileSync(env.FAKE_OPENCODE_SETTINGS_FILE, 'utf8'));
  ok(Object.values(afterCancel.attempts).every(a => a.status !== 'pending') && $('settingsNotice').textContent.includes('Sign-in canceled'), 'canceling waits for OpenCode to remove its pending attempt');

  click($('providerNav').querySelector('[data-provider="claude-agent"]'));
  click($('providerPanel').querySelector('[data-provider-action="connect-external"]'));
  await until(() => $('providerNav').querySelector('[data-provider="claude-agent"] .tab-status').textContent.includes('Connected'), 'Claude Code connected');
  ok($('providerPanel').textContent.includes('External sign-in') && !!$('providerPanel').querySelector('[data-provider-action="terminal-signin"]'), 'Claude shows its login and local Terminal sign-in option');

  click($('providerNav').querySelector('[data-provider="deepseek"]'));
  click($('providerPanel').querySelector('[data-provider-action="disconnect"]'));
  await until(() => $('confirmDialog').open, 'disconnect confirmation');
  $('confirmDialog').close('ok');
  await until(() => !$('providerNav').querySelector('[data-provider="deepseek"] .tab-status').textContent.includes('Connected'), 'DeepSeek disconnected');
  ok($('providerPanel').textContent.includes('No accounts connected yet.'), 'disconnecting removes the connection from the panel');
  click($('settingsClose'));
  ok(!$('settingsDialog').open, 'Done closes Provider settings');

  click($('routingBtn'));
  ok($('routingDialog').open && $('routingRows').querySelectorAll('.route-row[data-i]').length >= 10, 'Model routing opens with the starter task types');
  const firstRoute = $('routingRows').querySelector('.route-row[data-i]');
  ok(firstRoute.querySelector('.route-name-input').value === 'Orchestrator' &&
    firstRoute.querySelector('.route-model-input').value === 'openai/gpt-6.3-astra' &&
    firstRoute.querySelector('.route-effort-input').value === 'max', 'routing row shows Orchestrator → GPT-6.3 Astra → Max');
  ok($('routingResize').getAttribute('role') === 'separator' && $('routingResize').tabIndex === 0, 'Model routing has a keyboard-accessible resize handle');
  ok($('routingDialog').style.height === '', 'Model routing opens at its default height until resized');
  $('routingResize').dispatchEvent(pointer('pointerdown', { button: 0, pointerId: 7, clientY: 100 }));
  w.dispatchEvent(pointer('pointermove', { pointerId: 7, clientY: 200 }));
  const stretchedHeight = parseFloat($('routingDialog').style.height);
  ok(stretchedHeight > 600, 'dragging the lower-right handle stretches Model routing downward');
  w.dispatchEvent(pointer('pointerup', { pointerId: 7 }));
  ok(Number(w.localStorage.getItem('orch.routingHeight')) === Math.round(stretchedHeight), 'the stretched height is remembered');
  $('routingDialog').close('cancel');
  click($('routingBtn'));
  ok(Math.round(parseFloat($('routingDialog').style.height)) === Math.round(stretchedHeight), 'Model routing reopens at the remembered height');
  $('routingDialog').close('cancel');

  click($('emptyAddRepo'));
  ok($('repoDialog').open, 'Add repository opens');
  ok($('rfChoose').classList.contains('hidden'), 'native Choose… button is hidden outside the Mac app');
  $('rfPath').value = repoDir;
  $('repoForm').dispatchEvent(new w.SubmitEvent('submit', { submitter: $('rfSubmit'), cancelable: true }));
  await until(() => !$('repoDialog').open, 'repo dialog close');
  await until(() => $('repoList').textContent.includes('webapp'), 'repo in sidebar');
  ok(true, 'repo appears in the sidebar');

  click($('newTaskBtn'));
  await until(() => $('tfBase').options.length > 0, 'branches');
  ok($('taskDialog').open && $('tfBase').value === 'main', 'New task opens with the default branch picked');
  ok($('tfRoute').value === 'orchestrator' && $('tfModel').value === 'openai/gpt-6.3-astra' && $('tfEffort').value === 'max', 'new task starts with the Orchestrator route defaults');
  $('tfRoute').value = 'financial'; change($('tfRoute'));
  ok($('tfModel').value === 'google/gemini-4-neon' && $('tfEffort').value === 'high', 'picking Financial applies Gemini 4 Neon → High');
  $('tfModel').value = 'deepseek/deepseek-v4-pro'; change($('tfModel'));
  ok([...$('tfEffort').options].map(o => o.value).join(',') === 'none,low,high,max', 'changing model updates the supported reasoning levels');
  $('tfRoute').value = 'orchestrator'; change($('tfRoute'));
  ok($('tfModel').value === 'openai/gpt-6.3-astra' && $('tfEffort').value === 'max', 'picking a task type restores its saved defaults');
  $('tfEffort').value = 'high';
  $('tfPrompt').value = 'Add a contact page';
  $('taskForm').dispatchEvent(new w.SubmitEvent('submit', { submitter: $('tfSubmit'), cancelable: true }));
  await until(() => !$('taskDialog').open, 'task dialog close');
  await until(() => $('repoList').querySelectorAll('.task-item').length === 1, 'task in sidebar');
  ok(true, 'the new task shows up in the sidebar');
  ok(!$('taskView').classList.contains('hidden') && $('tvTitle').textContent === 'Add a contact page', 'the new task opens');
  ok($('tvMeta').textContent.includes('GPT-6.3 Astra') && $('tvMeta').textContent.includes('High'), 'task header shows the chosen model and per-task reasoning override');
  await until(() => $('log').textContent.includes('OpenCode did: Add a contact page'), 'live OpenCode output');
  ok(true, 'OpenCode output streams into the window live');
  ok(!$('stopBtn').classList.contains('hidden') && $('prBtn').disabled, 'while running: Stop shown, Push disabled');
  await until(() => [...$('repoList').querySelectorAll('.status-dot')].every(d => d.classList.contains('done')), 'task done', 15000);
  ok($('repoList').textContent.includes('Ready for review'), 'finished tasks show Ready for review');
  await until(() => $('stopBtn').classList.contains('hidden'), 'header refresh');
  ok(!$('prBtn').disabled, 'Push enabled when done');
  click($('newTaskBtn'));
  await until(() => $('tfBase').options.length > 0, 'branches again');
  ok($('tfRoute').value === 'orchestrator' && $('tfEffort').value === 'max' && !$('tfAuto').checked, 'the next new task uses the saved route default and full auto is off again');
  $('taskDialog').close('cancel');

  // look at changes
  click(w.document.querySelector('.tab[data-tab="changes"]'));
  await until(() => $('diff').querySelectorAll('.dfile').length === 1, 'diff files');
  ok($('diff').textContent.includes('opencode.txt') && $('diff').querySelector('.dl.a'), 'Changes tab shows the changed file with added lines');
  ok($('changeCount').textContent === '1', 'tab shows the number of changed files');

  // follow-up
  click(w.document.querySelector('.tab[data-tab="output"]'));
  $('followupInput').value = 'Make it blue';
  $('followupForm').dispatchEvent(new w.SubmitEvent('submit', { cancelable: true }));
  await until(() => $('log').textContent.includes('Make it blue'), 'follow-up shown');
  await until(() => $('stopBtn').classList.contains('hidden') && $('log').textContent.split('Finished in').length === 3, 'follow-up done', 15000);
  ok($('followupInput').value === '', 'follow-up sends and the agent runs again');

  click($('reviewTabBtn'));
  ok(!$('reviewTab').classList.contains('hidden'), 'AI Review tab opens');
  click($('reviewRun'));
  await until(() => $('reviewTitle').textContent === 'No blocking issues found', 'AI review to finish');
  ok($('reviewSummary').textContent.includes('Fixture review') && $('reviewUsage').textContent.includes('60 cached'), 'review shows a plain-language result and cache usage');

  // push & PR
  click($('prBtn'));
  ok($('prDialog').open && $('prTitle').value === 'Add a contact page' && $('prDraft').checked, 'PR dialog prefilled, draft on');
  ok($('prBody').value === '', 'PR description starts empty');
  $('prForm').dispatchEvent(new w.SubmitEvent('submit', { submitter: $('prSubmit'), cancelable: true }));
  await until(() => !$('prDialog').open, 'pr close', 15000);
  await until(() => !$('viewPrBtn').classList.contains('hidden'), 'view pr');
  ok($('viewPrBtn').href.includes('/pull/7') && $('prBtn').textContent === 'Push new commits', 'View PR link appears; button becomes Push new commits');
  ok($('log').querySelector('a[href*="/pull/7"]'), 'PR link is clickable in the output');

  // error path in a dialog
  click($('addRepoBtn'));
  $('rfPath').value = '/nope/missing';
  $('repoForm').dispatchEvent(new w.SubmitEvent('submit', { submitter: $('rfSubmit'), cancelable: true }));
  await until(() => $('rfError').textContent.length > 0, 'error shown');
  ok($('repoDialog').open && $('rfError').textContent.includes('does not exist'), 'bad folder shows an error and keeps the dialog open');
  $('repoDialog').close('cancel');

  // delete
  click($('deleteBtn'));
  ok($('confirmDialog').open && !$('cfCheckWrap').classList.contains('hidden'), 'Delete asks to confirm, with a delete-branch option');
  $('confirmDialog').close('ok');
  await until(() => $('repoList').querySelectorAll('.task-item').length === 0, 'deleted');
  ok(true, 'deleting removes the task from the sidebar');

  ok(errors.length === 0, 'no script errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await new Promise(resolve => { srv.once('exit', resolve); srv.kill('SIGTERM'); });
  opencodeMock.kill('SIGTERM');
  fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log(`\nUI: all ${n} checks passed.`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
