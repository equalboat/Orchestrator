'use strict';
const TOKEN = document.querySelector('meta[name="orch-token"]').content;
const $ = id => document.getElementById(id);
const native = window.webkit && window.webkit.messageHandlers; // present inside the Mac app

let S = { repos: [], tasks: [], tools: {}, cloneDir: '', platform: '' };
let selected = localStorage.getItem('orch.selected') || null;
let activeTab = 'output';
const logs = new Map(); // taskId -> lines

async function api(method, url, body) {
  const res = await fetch(url, {
    method, headers: { 'X-Orch-Token': TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const agentName = a => a === 'codex' ? 'Codex' : 'Claude Code';
const statusText = { starting: 'Setting up', running: 'Working', done: 'Ready for review', failed: 'Failed', stopped: 'Stopped' };
function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`;
}

// ---------- load + live updates ----------
async function load() {
  S = await api('GET', '/api/state');
  if (selected && !S.tasks.find(t => t.id === selected)) selected = null;
  renderAll();
}
function connect() {
  const es = new EventSource(`/api/events?token=${TOKEN}`);
  es.addEventListener('task', e => {
    const t = JSON.parse(e.data); const i = S.tasks.findIndex(x => x.id === t.id);
    if (i >= 0) S.tasks[i] = t; else S.tasks.unshift(t);
    renderSidebar(); if (t.id === selected) renderHeader();
  });
  es.addEventListener('removed', e => {
    const { id } = JSON.parse(e.data); S.tasks = S.tasks.filter(t => t.id !== id); logs.delete(id);
    if (selected === id) select(null); else renderSidebar();
  });
  es.addEventListener('repos', e => { S.repos = JSON.parse(e.data); renderSidebar(); });
  es.addEventListener('line', e => {
    const { id, line } = JSON.parse(e.data);
    if (logs.has(id)) logs.get(id).push(line);
    if (id === selected) appendLogLine(line, true);
  });
  es.onopen = () => load().then(() => { if (selected) loadLog(selected); });
}

// ---------- render ----------
function renderAll() { renderTools(); renderSidebar(); renderMain(); }
function renderTools() {
  const t = S.tools || {};
  $('toolStatus').innerHTML = [['claude', 'Claude Code'], ['codex', 'Codex'], ['gh', 'GitHub CLI'], ['git', 'git']]
    .map(([k, n]) => `<span class="${t[k] ? '' : 'missing'}" title="${t[k] ? 'Found' : 'Not found on this Mac'}">${n}</span>`).join('');
}
function renderSidebar() {
  const list = $('repoList');
  if (!S.repos.length) { list.innerHTML = ''; return; }
  list.innerHTML = S.repos.map(r => {
    const tasks = S.tasks.filter(t => t.repoId === r.id);
    return `<div class="repo">
      <div class="repo-name"><span title="${esc(r.path)}">${esc(r.name)}</span>
        <span><button data-newtask="${r.id}" title="New task in ${esc(r.name)}">+</button><button data-rmrepo="${r.id}" title="Remove from list">×</button></span></div>
      ${tasks.length ? tasks.map(t => `<div class="task-item ${t.id === selected ? 'active' : ''}" data-task="${t.id}">
          <span class="status-dot ${t.status}"></span>
          <div class="t"><div class="t1">${esc(t.title)}</div>
          <div class="t2">${agentName(t.agent)} · ${statusText[t.status] || t.status}${t.changedFiles ? ` · ${t.changedFiles} file${t.changedFiles > 1 ? 's' : ''}` : ''}${t.prUrl ? ' · PR' : ''}</div></div>
        </div>`).join('') : '<div class="no-tasks">No tasks yet</div>'}
    </div>`;
  }).join('');
}
function renderMain() {
  const t = S.tasks.find(x => x.id === selected);
  $('emptyState').classList.toggle('hidden', !!t);
  $('taskView').classList.toggle('hidden', !t);
  $('emptyAddRepo').textContent = S.repos.length ? 'Start a task' : 'Add a repository';
  if (!t) return;
  renderHeader();
  showTab(activeTab);
}
function renderHeader() {
  const t = S.tasks.find(x => x.id === selected); if (!t) return;
  $('tvDot').className = 'status-dot ' + t.status;
  $('tvTitle').textContent = t.title;
  $('tvMeta').innerHTML = `<span class="badge">${agentName(t.agent)}</span>
    <span>${esc(t.repoName)}</span><code>${esc(t.branch)}</code><span>from ${esc(t.base)}</span>
    <span>${statusText[t.status] || t.status}</span><span>${ago(t.createdAt)}</span>${t.fullAuto ? '<span class="badge">Full auto</span>' : ''}`;
  const running = t.status === 'running' || t.status === 'starting';
  const reviewing = t.review?.status === 'running';
  $('stopBtn').classList.toggle('hidden', !running && !reviewing);
  $('stopBtn').textContent = reviewing ? 'Stop AI review' : 'Stop';
  $('prBtn').textContent = t.prUrl ? 'Push new commits' : 'Push & open PR';
  $('prBtn').disabled = running || reviewing;
  $('viewPrBtn').classList.toggle('hidden', !t.prUrl);
  if (t.prUrl) $('viewPrBtn').href = t.prUrl;
  const mac = S.platform === 'darwin';
  $('openFolderBtn').classList.toggle('hidden', !mac);
  $('openCodeBtn').classList.toggle('hidden', !mac);
  $('tvNote').textContent = t.note || '';
  $('tvNote').classList.toggle('hidden', !t.note);
  $('changeCount').textContent = t.changedFiles ? t.changedFiles : '';
  $('followupBtn').disabled = running || reviewing;
  $('followupInput').placeholder = running ? 'The agent is working…' : 'Send a follow-up to the agent (⌘↵)';
  renderReview(t, running);
}
function select(id) {
  selected = id; id ? localStorage.setItem('orch.selected', id) : localStorage.removeItem('orch.selected');
  renderSidebar(); renderMain();
  if (id && activeTab === 'output') loadLog(id);
  if (id && activeTab === 'changes') loadDiff();
}
function showTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $('outputTab').classList.toggle('hidden', tab !== 'output');
  $('changesTab').classList.toggle('hidden', tab !== 'changes');
  $('reviewTab').classList.toggle('hidden', tab !== 'review');
}

function renderReview(task, running) {
  const review = task.review;
  const complete = review?.status === 'complete';
  const reviewing = review?.status === 'running';
  const titles = { fix: 'AI recommends fixes', uncertain: 'Some changes need a closer look', ready: 'No blocking issues found' };
  $('reviewTitle').textContent = complete ? titles[review.verdict]
    : reviewing ? 'AI review in progress' : review ? 'AI review needs attention' : 'Review this change with AI';
  $('reviewSummary').textContent = review?.summary || (reviewing
    ? 'Codex is checking the diff against your request.'
    : 'Codex reviews the task prompt and code diff in a separate session.');
  $('reviewFindings').innerHTML = (review?.findings || []).map(f =>
    `<li><strong>${f.impact === 'fix' ? 'Fix before pushing' : 'Consider'}</strong><br>${esc(f.problem)}<br><code>${esc(f.file)}</code></li>`
  ).join('');
  $('reviewUncertainties').innerHTML = (review?.uncertainties || []).map(issue => `<li>${esc(issue)}</li>`).join('');
  $('reviewScope').classList.toggle('hidden', !complete);
  $('reviewUsage').textContent = review?.reused ? 'The diff is unchanged. Orchestrator reused this review.' : review?.usage || '';
  $('reviewUsage').classList.toggle('hidden', !$('reviewUsage').textContent);
  $('reviewFix').classList.toggle('hidden', !complete || review.verdict !== 'fix');
  $('reviewFix').disabled = running || reviewing;
  $('reviewRun').disabled = running || reviewing || !S.tools.codex;
  $('reviewRun').textContent = S.tools.codex ? 'Run AI review' : 'Install Codex to review';
  $('reviewTabBtn').textContent = reviewing ? 'AI Review …' : review?.verdict === 'fix' ? 'AI Review •' : 'AI Review';
  $('prOverrideLabel').classList.toggle('hidden', !(task.autoReview || review) || review?.verdict === 'ready');
}

// ---------- output ----------
async function loadLog(id) {
  const { lines } = await api('GET', `/api/tasks/${id}/log`);
  logs.set(id, lines);
  if (id !== selected) return;
  $('log').innerHTML = '';
  lines.forEach(l => appendLogLine(l, false));
  $('log').scrollTop = $('log').scrollHeight;
}
function appendLogLine(line, follow) {
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const div = document.createElement('div');
  div.className = 'ln ' + (line.k || 'raw');
  if (line.k === 'done' && /https:\/\/\S+/.test(line.s)) {
    div.innerHTML = esc(line.s).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  } else div.textContent = line.s;
  box.appendChild(div);
  if (follow && atBottom) box.scrollTop = box.scrollHeight;
}

// ---------- changes ----------
async function loadDiff() {
  const id = selected; if (!id) return;
  $('diff').innerHTML = '<div class="diff-empty">Loading…</div>';
  try {
    const { stat, patch } = await api('GET', `/api/tasks/${id}/diff`);
    if (id !== selected) return;
    const last = stat.trim().split('\n').pop();
    $('diffStat').textContent = patch.trim() ? last : '';
    $('diff').innerHTML = patch.trim() ? renderPatch(patch) : '<div class="diff-empty">No changes yet.</div>';
  } catch (e) { $('diff').innerHTML = `<div class="diff-empty">${esc(e.message)}</div>`; }
}
function renderPatch(patch) {
  const files = patch.split(/^(?=diff --git )/m).filter(s => s.startsWith('diff --git'));
  return files.map(f => {
    const lines = f.split('\n');
    const m = lines[0].match(/^diff --git a\/(.*) b\/(.*)$/);
    const name = m ? m[2] : lines[0];
    let add = 0, del = 0; const body = [];
    let inHunk = false;
    for (const l of lines.slice(1)) {
      if (l.startsWith('@@')) { inHunk = true; body.push(`<div class="dl h">${esc(l)}</div>`); continue; }
      if (!inHunk) { if (/^(new|deleted) file|^rename|^Binary/.test(l)) body.push(`<div class="dl h">${esc(l)}</div>`); continue; }
      if (l.startsWith('+')) { add++; body.push(`<div class="dl a">${esc(l)}</div>`); }
      else if (l.startsWith('-')) { del++; body.push(`<div class="dl d">${esc(l)}</div>`); }
      else body.push(`<div class="dl">${esc(l)}</div>`);
    }
    return `<details class="dfile" open><summary><span>${esc(name)}</span><span class="plus">+${add}</span><span class="minus">−${del}</span></summary><pre>${body.join('')}</pre></details>`;
  }).join('');
}

// ---------- dialogs ----------
function dialogSubmit(dialog, form, handler) {
  form.addEventListener('submit', async e => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    const btn = e.submitter; const label = btn && btn.textContent;
    if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }
    try { await handler(); dialog.close(); }
    catch (err) { form.querySelector('.error').textContent = err.message; }
    finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
  });
}
function confirmBox({ title, text, okLabel = 'Delete', checkLabel }) {
  return new Promise(resolve => {
    $('cfTitle').textContent = title; $('cfText').textContent = text; $('cfOk').textContent = okLabel;
    $('cfCheckWrap').classList.toggle('hidden', !checkLabel); $('cfCheck').checked = true;
    $('cfCheckLabel').textContent = checkLabel || '';
    const d = $('confirmDialog');
    d.onclose = () => resolve(d.returnValue === 'ok' ? { ok: true, checked: $('cfCheck').checked } : { ok: false });
    d.returnValue = ''; d.showModal();
  });
}

// New task
async function openTaskDialog(repoId) {
  if (!S.repos.length) return openRepoDialog();
  $('tfRepo').innerHTML = S.repos.map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  const cur = S.tasks.find(t => t.id === selected);
  $('tfRepo').value = repoId || (cur && cur.repoId) || localStorage.getItem('orch.repo') || S.repos[0].id;
  if (!$('tfRepo').value) $('tfRepo').value = S.repos[0].id;
  $('tfPrompt').value = ''; $('tfTitle').value = ''; $('tfError').textContent = '';
  $('tfClaude').disabled = !S.tools.claude; $('tfCodex').disabled = !S.tools.codex;
  $('tfClaude').checked = !!S.tools.claude; $('tfCodex').checked = !S.tools.claude && !!S.tools.codex;
  $('tfReview').disabled = !S.tools.codex;
  loadReviewPreference();
  await loadBranches();
  $('taskDialog').showModal(); $('tfPrompt').focus();
}
async function loadBranches() {
  const id = $('tfRepo').value;
  $('tfBase').innerHTML = '';
  try {
    const { branches, defaultBranch } = await api('GET', `/api/repos/${id}/branches`);
    const list = branches.includes(defaultBranch) ? branches : [defaultBranch, ...branches];
    $('tfBase').innerHTML = list.map(b => `<option ${b === defaultBranch ? 'selected' : ''}>${esc(b)}</option>`).join('');
  } catch (e) { $('tfError').textContent = e.message; }
}
function loadReviewPreference() {
  $('tfReview').checked = !!S.tools.codex && localStorage.getItem(`orch.review.${$('tfRepo').value}`) === 'on';
}
dialogSubmit($('taskDialog'), $('taskForm'), async () => {
  const agents = [$('tfClaude').checked && 'claude', $('tfCodex').checked && 'codex'].filter(Boolean);
  if (!agents.length) throw new Error('Pick at least one agent.');
  localStorage.setItem('orch.repo', $('tfRepo').value);
  const autoReview = $('tfReview').checked;
  localStorage.setItem(`orch.review.${$('tfRepo').value}`, autoReview ? 'on' : 'off');
  const { tasks } = await api('POST', '/api/tasks', {
    repoId: $('tfRepo').value, prompt: $('tfPrompt').value, title: $('tfTitle').value,
    base: $('tfBase').value, agents, fullAuto: $('tfAuto').checked, autoReview,
  });
  for (const t of tasks) if (!S.tasks.find(x => x.id === t.id)) S.tasks.unshift(t);
  if (tasks.length) { activeTab = autoReview ? 'review' : 'output'; select(tasks[0].id); }
});

// Add repository
let repoMode = 'local';
function openRepoDialog() {
  $('rfPath').value = ''; $('rfRemote').value = ''; $('rfError').textContent = '';
  $('cloneHint').textContent = `It will be cloned into ${S.cloneDir}.`;
  $('rfChoose').classList.toggle('hidden', !(native && native.pickFolder));
  setRepoMode('local');
  $('repoDialog').showModal();
}
function setRepoMode(m) {
  repoMode = m;
  document.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === m));
  $('repoLocal').classList.toggle('hidden', m !== 'local'); $('repoGithub').classList.toggle('hidden', m !== 'github');
  $('rfSubmit').textContent = m === 'local' ? 'Add' : 'Clone & add';
  if (m === 'github' && !$('ghRepos').children.length && S.tools.gh) {
    api('GET', '/api/github/repos').then(({ repos }) => {
      $('ghRepos').innerHTML = repos.map(r => `<option value="${esc(r)}">`).join('');
    }).catch(() => {});
  }
}
document.querySelectorAll('.seg-btn').forEach(b => b.addEventListener('click', () => setRepoMode(b.dataset.mode)));
$('rfChoose').addEventListener('click', () => native.pickFolder.postMessage('pick'));
window.orchFolderPicked = p => { if (p) $('rfPath').value = p; };
dialogSubmit($('repoDialog'), $('repoForm'), async () => {
  const repo = repoMode === 'local'
    ? await api('POST', '/api/repos', { path: $('rfPath').value.trim() })
    : await api('POST', '/api/repos/clone', { repo: $('rfRemote').value.trim() });
  if (!S.repos.find(r => r.id === repo.id)) S.repos.push(repo);
  renderSidebar(); renderMain();
});

// Push & PR
$('prBtn').addEventListener('click', () => {
  const t = S.tasks.find(x => x.id === selected); if (!t) return;
  $('prError').textContent = '';
  $('prOverride').checked = false;
  if (t.prUrl) {
    $('prHint').textContent = 'Commits any new changes and pushes them to the open pull request.';
    $('prTitle').value = t.title; $('prBody').closest('label').classList.add('hidden'); $('prDraft').closest('label').classList.add('hidden');
    $('prSubmit').textContent = 'Push';
  } else {
    $('prHint').textContent = `Commits the changes on ${t.branch}, pushes the branch to GitHub and opens a pull request into ${t.base}.`;
    $('prTitle').value = t.title;
    $('prBody').value = '';
    $('prBody').closest('label').classList.remove('hidden'); $('prDraft').closest('label').classList.remove('hidden');
    $('prSubmit').textContent = 'Push & open PR';
  }
  $('prDialog').showModal();
});
dialogSubmit($('prDialog'), $('prForm'), async () => {
  const t = await api('POST', `/api/tasks/${selected}/pr`, {
    title: $('prTitle').value, body: $('prBody').value, draft: $('prDraft').checked,
    overrideReview: !$('prOverrideLabel').classList.contains('hidden') && $('prOverride').checked,
  });
  const i = S.tasks.findIndex(x => x.id === t.id); if (i >= 0) S.tasks[i] = t;
  renderHeader();
});

// ---------- buttons ----------
$('newTaskBtn').addEventListener('click', () => openTaskDialog());
$('addRepoBtn').addEventListener('click', openRepoDialog);
$('emptyAddRepo').addEventListener('click', () => S.repos.length ? openTaskDialog() : openRepoDialog());
$('tfRepo').addEventListener('change', loadBranches);
$('tfRepo').addEventListener('change', loadReviewPreference);
$('repoList').addEventListener('click', async e => {
  const nt = e.target.closest('[data-newtask]'); if (nt) return openTaskDialog(nt.dataset.newtask);
  const rr = e.target.closest('[data-rmrepo]');
  if (rr) {
    const r = S.repos.find(x => x.id === rr.dataset.rmrepo);
    const c = await confirmBox({ title: `Remove ${r.name} from the list?`, text: 'Your folder on disk is not touched.', okLabel: 'Remove' });
    if (c.ok) { try { await api('DELETE', `/api/repos/${r.id}`); } catch (err) { alertNote(err.message); } }
    return;
  }
  const ti = e.target.closest('[data-task]'); if (ti) select(ti.dataset.task);
});
document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => {
  showTab(b.dataset.tab);
  if (b.dataset.tab === 'changes') loadDiff();
  if (b.dataset.tab === 'output') loadLog(selected);
}));
$('reviewRun').addEventListener('click', async () => {
  const id = selected;
  const previous = S.tasks.find(task => task.id === id)?.review;
  $('reviewRun').disabled = true;
  try {
    const task = await api('POST', `/api/tasks/${id}/review`);
    const i = S.tasks.findIndex(x => x.id === id);
    if (i >= 0 && S.tasks[i].review === previous) S.tasks[i] = task;
    if (id === selected) renderHeader();
  } catch (e) {
    if (id === selected) { renderHeader(); alertNote(e.message); }
  }
});
$('reviewFix').addEventListener('click', () => {
  const review = S.tasks.find(x => x.id === selected)?.review;
  if (review?.verdict !== 'fix') return;
  const fixes = review.findings.filter(f => f.impact === 'fix').map(f => `- ${f.file}: ${f.problem}`);
  $('followupInput').value = [
    'Check whether these review findings apply. Fix the ones you verify within the original task scope and report what you tested.',
    ...fixes,
  ].join('\n');
  showTab('output');
  loadLog(selected);
  $('followupInput').focus();
});
$('refreshDiff').addEventListener('click', loadDiff);
$('stopBtn').addEventListener('click', () => api('POST', `/api/tasks/${selected}/stop`).catch(e => alertNote(e.message)));
$('openFolderBtn').addEventListener('click', () => api('POST', `/api/tasks/${selected}/open`, {}).catch(e => alertNote(e.message)));
$('openCodeBtn').addEventListener('click', () => api('POST', `/api/tasks/${selected}/open`, { app: 'Visual Studio Code' }).catch(e => alertNote(e.message)));
$('deleteBtn').addEventListener('click', async () => {
  const t = S.tasks.find(x => x.id === selected); if (!t) return;
  const c = await confirmBox({
    title: `Delete “${t.title}”?`,
    text: `This stops the agent and removes the task folder and its uncommitted changes.${t.prUrl ? ' The branch and pull request on GitHub stay as they are.' : ''}`,
    checkLabel: `Also delete the local branch ${t.branch}`,
  });
  if (c.ok) api('DELETE', `/api/tasks/${t.id}?deleteBranch=${c.checked ? 1 : 0}`).catch(e => alertNote(e.message));
});
$('tvTitle').addEventListener('dblclick', async () => {
  const t = S.tasks.find(x => x.id === selected); if (!t) return;
  const el = $('tvTitle'); el.contentEditable = 'true'; el.focus();
  document.getSelection().selectAllChildren(el);
  const done = async () => {
    el.contentEditable = 'false'; el.removeEventListener('blur', done);
    const v = el.textContent.trim(); if (v && v !== t.title) await api('POST', `/api/tasks/${t.id}/rename`, { title: v }); else el.textContent = t.title;
  };
  el.addEventListener('blur', done);
  el.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); el.blur(); } }, { once: false });
});
$('followupForm').addEventListener('submit', async e => {
  e.preventDefault();
  const v = $('followupInput').value.trim(); if (!v) return;
  try { await api('POST', `/api/tasks/${selected}/message`, { prompt: v }); $('followupInput').value = ''; }
  catch (err) { alertNote(err.message); }
});
$('followupInput').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('followupForm').requestSubmit(); });
$('tfPrompt').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('taskForm').requestSubmit($('tfSubmit')); });
document.addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key === 'n') { e.preventDefault(); openTaskDialog(); } });
function alertNote(msg) { $('tvNote').textContent = msg; $('tvNote').classList.remove('hidden'); }
setInterval(() => { if (selected) renderHeader(); }, 30000);

load().then(() => {
  connect();
  const task = S.tasks.find(t => t.id === selected);
  if (task?.autoReview || task?.review) showTab('review');
  if (selected) loadLog(selected);
});
