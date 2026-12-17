'use strict';
const TOKEN = document.querySelector('meta[name="orch-token"]').content;
const $ = id => document.getElementById(id);
const native = window.webkit && window.webkit.messageHandlers; // present inside the Mac app

let S = { repos: [], tasks: [], tools: {}, models: [], providers: {}, routes: [], cloneDir: '', platform: '', localClient: true, remote: null };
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
const EFFORT_LABELS = { none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
const effortLabel = e => EFFORT_LABELS[e] || e || '';
const agentName = a => a === 'codex' ? 'Codex' : a === 'opencode' ? 'OpenCode' : 'Claude Code';
const modelById = id => (S.models || []).find(m => m.id === id);
const modelName = t => {
  if (t.modelId) { const m = modelById(t.modelId); return m ? m.name : t.modelId; }
  return agentName(t.agent);
};
const taskRouteLabel = t => t.effort ? `${modelName(t)} · ${effortLabel(t.effort)}` : modelName(t);
const routeName = id => { const r = (S.routes || []).find(x => x.id === id); return r ? r.name : ''; };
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
  es.addEventListener('routes', e => { S.routes = JSON.parse(e.data); });
  es.addEventListener('remote', e => { S.remote = JSON.parse(e.data); renderRemote(); });
  es.addEventListener('line', e => {
    const { id, line } = JSON.parse(e.data);
    if (logs.has(id)) logs.get(id).push(line);
    if (id === selected) appendLogLine(line, true);
  });
  es.onopen = () => load().then(() => { if (selected) loadLog(selected); });
}

// ---------- render ----------
function renderAll() { renderTools(); renderSidebar(); renderMain(); renderRemote(); }
function renderRemote() {
  const r = S.remote;
  $('remoteBtn').classList.toggle('hidden', !(S.localClient !== false && r && r.accessUrl));
  const localMode = document.querySelector('.seg-btn[data-mode="local"]');
  if (localMode) localMode.textContent = S.localClient === false ? 'On host Mac' : 'On this Mac';
}
function renderTools() {
  const t = S.tools || {};
  $('toolStatus').innerHTML = [['opencode', 'OpenCode'], ['claude', 'Claude Code'], ['codex', 'Codex'], ['gh', 'GitHub CLI'], ['git', 'git']]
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
          <div class="t2">${esc(taskRouteLabel(t))} · ${statusText[t.status] || t.status}${t.changedFiles ? ` · ${t.changedFiles} file${t.changedFiles > 1 ? 's' : ''}` : ''}${t.prUrl ? ' · PR' : ''}</div></div>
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
  $('tvMeta').innerHTML = `<span class="badge">${esc(modelName(t))}</span>
    ${t.effort ? `<span class="badge" title="Reasoning level">${esc(effortLabel(t.effort))}</span>` : ''}
    ${t.routeId && routeName(t.routeId) ? `<span class="hint">${esc(routeName(t.routeId))}</span>` : ''}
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
  const mac = S.platform === 'darwin' && S.localClient !== false;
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
function modelOptions(selectedId) {
  const groups = Object.keys(S.providers || {}).map(pid => {
    const p = S.providers[pid], ms = (S.models || []).filter(m => m.provider === pid);
    if (!ms.length) return '';
    return `<optgroup label="${esc(p.name)} — ${esc(p.account)}">${ms.map(m =>
      `<option value="${esc(m.id)}" ${m.id === selectedId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</optgroup>`;
  }).filter(Boolean);
  return groups.length ? groups.join('') : (S.models || []).map(m =>
    `<option value="${esc(m.id)}" ${m.id === selectedId ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
}
function effortOptions(modelId, selected) {
  const m = modelById(modelId);
  return ((m && m.efforts) || []).map(e =>
    `<option value="${esc(e)}" ${e === selected ? 'selected' : ''}>${esc(effortLabel(e))}</option>`).join('');
}
function fillTaskEffort(modelId, selected) {
  const m = modelById(modelId);
  const list = (m && m.efforts) || [];
  const effort = list.includes(selected) ? selected : ((m && m.defaultEffort) || list[0] || '');
  $('tfEffort').innerHTML = effortOptions(modelId, effort);
  $('tfEffort').value = effort;
}
function applyTaskRoute(routeId) {
  const r = (S.routes || []).find(x => x.id === routeId);
  if (!r) {
    $('tfRouteHint').textContent = 'Custom route — choose a model and reasoning level.';
    return;
  }
  $('tfModel').value = r.modelId;
  fillTaskEffort(r.modelId, r.effort);
  $('tfRouteHint').textContent = r.description || '';
}

async function openTaskDialog(repoId) {
  if (!S.repos.length) return openRepoDialog();
  $('tfRepo').innerHTML = S.repos.map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  const cur = S.tasks.find(t => t.id === selected);
  $('tfRepo').value = repoId || (cur && cur.repoId) || localStorage.getItem('orch.repo') || S.repos[0].id;
  if (!$('tfRepo').value) $('tfRepo').value = S.repos[0].id;
  $('tfPrompt').value = ''; $('tfTitle').value = ''; $('tfError').textContent = '';
  // Full auto must always be an explicit choice for each new task.
  $('tfAuto').checked = false;
  $('tfSubmit').disabled = !S.tools.opencode;
  if (!S.tools.opencode) $('tfError').textContent = 'OpenCode CLI not found. Install it or fix PATH, then reopen Orchestrator.';
  $('tfRoute').innerHTML = '<option value="">Custom / no preset</option>' +
    (S.routes || []).map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('');
  let route = cur && cur.routeId ? (S.routes || []).find(r => r.id === cur.routeId) : null;
  const savedRoute = localStorage.getItem('orch.route');
  route = route || (S.routes || []).find(r => r.id === savedRoute) || (S.routes || [])[0] || null;
  $('tfRoute').value = route ? route.id : '';
  // Always open with the route's saved defaults. Do not silently carry a
  // previous task's one-off override under a preset label.
  const startModel = (route && route.modelId) || ((S.models || [])[0] || {}).id || '';
  const startEffort = (route && route.effort) || '';
  $('tfModel').innerHTML = modelOptions(startModel);
  $('tfModel').value = startModel;
  fillTaskEffort(startModel, startEffort);
  $('tfRouteHint').textContent = route ? (route.description || '') : 'Custom route — choose a model and reasoning level.';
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
  if (!S.tools.opencode) throw new Error('OpenCode CLI not found. Install it or fix PATH, then reopen Orchestrator.');
  const modelId = $('tfModel').value, effort = $('tfEffort').value, routeId = $('tfRoute').value;
  if (!modelId) throw new Error('Pick a model.');
  if (!effort) throw new Error('Pick a reasoning level.');
  localStorage.setItem('orch.repo', $('tfRepo').value);
  if (routeId) localStorage.setItem('orch.route', routeId);
  const autoReview = $('tfReview').checked;
  localStorage.setItem(`orch.review.${$('tfRepo').value}`, autoReview ? 'on' : 'off');
  const { tasks } = await api('POST', '/api/tasks', {
    repoId: $('tfRepo').value, prompt: $('tfPrompt').value, title: $('tfTitle').value,
    base: $('tfBase').value, modelId, effort, routeId: routeId || null,
    fullAuto: $('tfAuto').checked, autoReview,
  });
  for (const t of tasks) if (!S.tasks.find(x => x.id === t.id)) S.tasks.unshift(t);
  if (tasks.length) { activeTab = autoReview ? 'review' : 'output'; select(tasks[0].id); }
});

// Model routing
let routeDraft = [];
const ROUTING_HEIGHT_KEY = 'orch.routingHeight';
let routingResize = null;

function routingViewportHeight() {
  return (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 800;
}
function currentRoutingHeight() {
  const dlg = $('routingDialog');
  return parseFloat(dlg.style.height) || dlg.getBoundingClientRect().height || 0;
}
function applyRoutingHeight(px) {
  const dlg = $('routingDialog');
  if (!Number.isFinite(px) || px <= 0) { dlg.style.removeProperty('height'); return; }
  const min = Math.min(320, Math.max(200, routingViewportHeight() - 32));
  const max = Math.max(min, Math.floor(routingViewportHeight() - 32));
  dlg.style.height = Math.round(Math.min(Math.max(px, min), max)) + 'px';
}
function saveRoutingHeight() {
  const h = currentRoutingHeight();
  if (h > 0) localStorage.setItem(ROUTING_HEIGHT_KEY, String(Math.round(h)));
}
function resetRoutingHeight() {
  localStorage.removeItem(ROUTING_HEIGHT_KEY);
  $('routingDialog').style.removeProperty('height');
}
function finishRoutingResize(e) {
  if (!routingResize || (e && e.pointerId !== routingResize.pointerId)) return;
  try { $('routingResize').releasePointerCapture && $('routingResize').releasePointerCapture(routingResize.pointerId); } catch {}
  routingResize = null;
  $('routingDialog').classList.remove('resizing');
  saveRoutingHeight();
}
$('routingResize').addEventListener('pointerdown', e => {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  routingResize = {
    pointerId: e.pointerId, startY: e.clientY,
    startHeight: currentRoutingHeight() || routingViewportHeight() * 0.72,
  };
  try { $('routingResize').setPointerCapture && $('routingResize').setPointerCapture(e.pointerId); } catch {}
  $('routingDialog').classList.add('resizing');
});
window.addEventListener('pointermove', e => {
  if (!routingResize || e.pointerId !== routingResize.pointerId) return;
  e.preventDefault();
  applyRoutingHeight(routingResize.startHeight + e.clientY - routingResize.startY);
}, { passive: false });
window.addEventListener('pointerup', finishRoutingResize);
window.addEventListener('pointercancel', finishRoutingResize);
$('routingResize').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    applyRoutingHeight((currentRoutingHeight() || routingViewportHeight() * 0.72) + (e.key === 'ArrowDown' ? 24 : -24));
    saveRoutingHeight();
  } else if (e.key === 'Home') {
    e.preventDefault();
    resetRoutingHeight();
  }
});
$('routingResize').addEventListener('dblclick', resetRoutingHeight);
window.addEventListener('resize', () => {
  const dlg = $('routingDialog');
  if (dlg.open && dlg.style.height) applyRoutingHeight(parseFloat(dlg.style.height));
});
function newRouteId() {
  let id;
  do { id = 'route-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6); }
  while ((S.routes || []).some(r => r.id === id) || routeDraft.some(r => r.id === id));
  return id;
}
function renderRoutingRows() {
  const head = '<div class="route-row route-head"><span>Task type</span><span>Model</span><span>Reasoning</span><span></span></div>';
  const rows = routeDraft.map((r, i) => `<div class="route-row" data-i="${i}">
    <input class="route-name-input" aria-label="Task type name" placeholder="Task type name" value="${esc(r.name)}">
    <select class="route-model-input" aria-label="Model">${modelOptions(r.modelId)}</select>
    <select class="route-effort-input" aria-label="Reasoning level">${effortOptions(r.modelId, r.effort)}</select>
    <button type="button" class="route-remove" title="Remove task type" aria-label="Remove ${esc(r.name)}" data-rm-route="${i}">×</button>
  </div>`).join('');
  $('routingRows').innerHTML = head + (rows || '<div class="routing-empty">No task types yet. You can still start a task with a custom model.</div>');
}
function openRoutingDialog() {
  routeDraft = (S.routes || []).map(r => ({ ...r }));
  $('rtError').textContent = '';
  renderRoutingRows();
  const savedHeight = Number(localStorage.getItem(ROUTING_HEIGHT_KEY));
  if (savedHeight > 0) applyRoutingHeight(savedHeight); else $('routingDialog').style.removeProperty('height');
  $('routingDialog').showModal();
}
$('routingBtn').addEventListener('click', openRoutingDialog);
$('rtAdd').addEventListener('click', () => {
  const first = (S.models || [])[0] || { id: '', defaultEffort: '' };
  routeDraft.push({ id: newRouteId(), name: 'New task type', description: '', modelId: first.id, effort: first.defaultEffort || (first.efforts || [])[0] || '' });
  renderRoutingRows();
  const inputs = $('routingRows').querySelectorAll('.route-name-input');
  const input = inputs[inputs.length - 1];
  if (input) { input.focus(); input.select(); }
});
$('routingRows').addEventListener('input', e => {
  const row = e.target.closest('[data-i]'); if (!row) return;
  if (e.target.classList.contains('route-name-input')) routeDraft[+row.dataset.i].name = e.target.value;
});
$('routingRows').addEventListener('change', e => {
  const row = e.target.closest('[data-i]'); if (!row) return;
  const r = routeDraft[+row.dataset.i];
  if (e.target.classList.contains('route-model-input')) {
    r.modelId = e.target.value;
    const m = modelById(r.modelId);
    if (!m.efforts.includes(r.effort)) r.effort = m.defaultEffort || m.efforts[0] || '';
    const effortSelect = row.querySelector('.route-effort-input');
    effortSelect.innerHTML = effortOptions(r.modelId, r.effort);
    effortSelect.value = r.effort;
  } else if (e.target.classList.contains('route-effort-input')) {
    r.effort = e.target.value;
  }
});
$('routingRows').addEventListener('click', e => {
  const btn = e.target.closest('[data-rm-route]'); if (!btn) return;
  routeDraft.splice(+btn.dataset.rmRoute, 1);
  renderRoutingRows();
});
dialogSubmit($('routingDialog'), $('routingForm'), async () => {
  const rows = [...$('routingRows').querySelectorAll('.route-row[data-i]')];
  const routes = rows.map(row => {
    const i = +row.dataset.i;
    return {
      id: routeDraft[i].id, description: routeDraft[i].description || '',
      name: row.querySelector('.route-name-input').value.trim(),
      modelId: row.querySelector('.route-model-input').value,
      effort: row.querySelector('.route-effort-input').value,
    };
  });
  if (routes.some(r => !r.name)) throw new Error('Give every task type a name.');
  const { routes: saved } = await api('POST', '/api/routes', { routes });
  S.routes = saved;
});

// Provider settings (credentials live in OpenCode)
let providerState = { available: false, providers: [] };
let selectedProviderId = null;
let providerAttempt = null;
let providerPollTimer = null;
let providerBusy = false;
let settingsGeneration = 0;

function setSettingsMessage(text = '', kind = 'info') {
  $('settingsError').textContent = kind === 'error' ? text : '';
  $('settingsNotice').textContent = kind === 'error' ? '' : text;
  $('settingsNotice').classList.toggle('ok', kind === 'ok');
}
function selectedProvider() {
  return (providerState.providers || []).find(p => p.id === selectedProviderId) || null;
}
function setProviderSnapshot(data) {
  providerState = {
    available: !!(data && data.available),
    providers: (data && data.providers) || [],
  };
  if (!selectedProviderId || !providerState.providers.some(p => p.id === selectedProviderId)) {
    const saved = localStorage.getItem('orch.provider');
    selectedProviderId = providerState.providers.some(p => p.id === saved)
      ? saved : ((providerState.providers[0] || {}).id || null);
  }
  renderProviderNav();
  renderProviderPanel();
}
function providerConnectionLabel(c) {
  return c.method === 'key' ? 'API key'
    : c.method === 'external' ? 'External sign-in'
    : c.method === 'oauth' ? 'Sign-in'
    : c.method === 'env' ? 'Environment variable' : c.method || 'Credential';
}
function providerConnectionNeedsAuth(c) {
  return !!(c && c.status && c.status.status === 'needs_auth');
}
function renderProviderNav() {
  if (!providerState.providers.length) { $('providerNav').innerHTML = ''; return; }
  $('providerNav').innerHTML = providerState.providers.map(p => {
    const n = p.connections.length;
    const pending = providerAttempt && providerAttempt.providerId === p.id && providerAttempt.status === 'pending';
    const needsAuth = p.connections.some(providerConnectionNeedsAuth);
    const stateText = pending ? 'Sign-in in progress…' : needsAuth ? 'Needs sign-in' : n ? (n === 1 ? 'Connected' : `${n} connections`) : 'Not connected';
    const stateClass = pending ? '' : needsAuth ? 'warning' : n ? 'connected' : '';
    return `<button type="button" class="provider-tab ${p.id === selectedProviderId ? 'active' : ''}"
      data-provider="${esc(p.id)}" aria-pressed="${p.id === selectedProviderId ? 'true' : 'false'}">
      <span class="provider-mark">${esc(p.short)}</span>
      <span class="tab-text"><span class="tab-name">${esc(p.name)}</span>
      <span class="tab-status ${stateClass}">${esc(stateText)}</span></span>
    </button>`;
  }).join('');
}
function providerOAuthHtml(p) {
  const a = providerAttempt;
  if (!a || a.providerId !== p.id) return '';
  if (a.status === 'failed' || a.status === 'expired') {
    return `<div class="oauth-box"><h5>Sign-in did not complete</h5>
      <div class="error">${esc(a.error || (a.status === 'expired' ? 'The sign-in request expired.' : 'Sign-in failed.'))}</div>
      <div class="provider-actions" style="margin-top:9px"><button type="button" class="btn small" data-provider-action="dismiss-oauth">Dismiss</button></div>
    </div>`;
  }
  const instructions = a.instructions ? `<div class="oauth-instructions">${esc(a.instructions)}</div>` : '';
  const notice = a.notice ? `<p class="hint">${esc(a.notice)}</p>` : '';
  const pollWarning = a.pollError ? `<p class="hint">Could not check sign-in (${esc(a.pollError)}). Retrying…</p>` : '';
  const url = a.url ? `<div class="oauth-url"><a href="${esc(a.url)}" target="_blank" rel="noopener">Open sign-in page ↗</a></div>` : '';
  let codeForm = '';
  if (a.mode === 'code' || a.paste) {
    const label = a.mode === 'code' ? 'Authorization code or redirect URL' : 'Redirect URL from your browser (if automatic return fails)';
    codeForm = `<form id="oauthCodeForm" class="oauth-code-form">
      <label>${esc(label)}<input id="oauthCodeInput" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste here"></label>
      <button class="btn small primary" type="submit">${a.mode === 'code' ? 'Complete sign-in' : 'Submit redirect URL'}</button>
    </form>`;
  }
  return `<div class="oauth-box"><h5>Complete sign-in with ${esc(p.name)}</h5>
    <p class="hint">Finish the sign-in on the provider page. This panel checks automatically.</p>
    ${instructions}${notice}${pollWarning}${url}${codeForm}
    <div class="provider-actions" style="margin-top:9px"><button type="button" class="btn small" data-provider-action="cancel-oauth">Cancel sign-in</button></div>
  </div>`;
}
function renderProviderPanel() {
  const panel = $('providerPanel');
  if (!providerState.available) {
    panel.innerHTML = '<div class="settings-empty">OpenCode CLI was not found on this Mac. Install it, then reopen Settings.</div>';
    return;
  }
  const p = selectedProvider();
  if (!p) { panel.innerHTML = '<div class="settings-empty">No providers are available.</div>'; return; }
  const connected = p.connections.length > 0;
  const needsAuth = p.connections.some(providerConnectionNeedsAuth);
  const docs = p.docsUrl ? `<a class="provider-doc-link" href="${esc(p.docsUrl)}" target="_blank" rel="noopener">${esc(p.docsLabel || 'Open provider page')} ↗</a>` : '';
  const connections = connected ? `<div class="connection-list">${p.connections.map(c => {
    const status = providerConnectionNeedsAuth(c)
      ? `<div class="conn-status">${esc(c.status.message || 'Sign in again')}${c.status.url ? ` <a href="${esc(c.status.url)}" target="_blank" rel="noopener">Open ↗</a>` : ''}</div>`
      : '';
    const disconnect = c.type === 'credential'
      ? `<button type="button" class="btn small danger-text" data-provider-action="disconnect"
          data-credential="${esc(c.id)}" data-credential-label="${esc(c.label)}">Disconnect</button>`
      : '';
    return `<div class="connection-row">
      <div><div class="conn-label">${esc(c.label)}</div><div class="conn-method">${esc(providerConnectionLabel(c))}</div>${status}</div>${disconnect}
    </div>`;
  }).join('')}</div>` : '<div class="connection-empty">No accounts connected yet.</div>';

  let methods = '';
  p.oauth.forEach(m => {
    methods += `<div class="provider-method"><h5>${esc(m.label)}</h5>
      <p class="hint">Open the provider’s sign-in page and authorize this Mac. The browser will return here when it is done.</p>
      <div class="provider-actions"><button type="button" class="btn small primary" data-provider-action="start-oauth" data-method="${esc(m.id)}">${esc(m.label)}</button></div>
    </div>`;
  });
  p.external.forEach(m => {
    methods += `<div class="provider-method"><h5>Claude Code login</h5>
      <p class="hint">Uses the Claude Code login already installed on this Mac. If you are not signed in, open Terminal and run <code>claude auth login</code>, then connect the existing login here.</p>
      <div class="provider-actions">
        <button type="button" class="btn small primary" data-provider-action="connect-external" data-method="${esc(m.id)}">Connect existing Claude Code login</button>
        ${S.localClient !== false ? '<button type="button" class="btn small" data-provider-action="terminal-signin">Open Terminal sign-in</button>' : ''}
      </div>
    </div>`;
  });
  if (p.key) {
    methods += `<div class="provider-method"><h5>${esc(p.key.label)}</h5>
      <p class="hint">The key is stored by OpenCode and is never shown again here.</p>
      <form id="providerKeyForm" class="provider-key-form" autocomplete="off">
        <label>${esc(p.key.label)}<input id="providerKeyInput" type="password" autocomplete="new-password"
          autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Paste your API key"></label>
        <button class="btn small primary" type="submit">Save key</button>
      </form>
    </div>`;
  }
  if (!methods) methods = '<p class="hint">OpenCode has no addable sign-in methods for this provider.</p>';

  const badgeText = connected ? (needsAuth ? 'Needs sign-in' : 'Connected') : 'Not connected';
  const badgeClass = connected && !needsAuth ? 'connected' : needsAuth ? 'warning' : '';
  panel.innerHTML = `<div class="provider-head">
      <div><h2>${esc(p.name)}</h2><p class="hint">${esc(p.description)} ${docs}</p></div>
      <span class="badge provider-badge ${badgeClass}">${badgeText}</span>
    </div>
    <section class="provider-section"><h4>Connected accounts</h4>${connections}</section>
    <section class="provider-section"><h4>Add a connection</h4>${methods}${providerOAuthHtml(p)}</section>`;
}
function stopProviderPoll() {
  if (providerPollTimer) { clearTimeout(providerPollTimer); providerPollTimer = null; }
}
function scheduleProviderPoll(delay = 900) {
  stopProviderPoll();
  providerPollTimer = setTimeout(pollProviderAttempt, delay);
}
async function pollProviderAttempt() {
  providerPollTimer = null;
  const a = providerAttempt;
  if (!a || a.status !== 'pending' || !$('settingsDialog').open) return;
  try {
    const status = await api('GET', `/api/providers/${encodeURIComponent(a.providerId)}/oauth/${encodeURIComponent(a.attemptID)}`);
    if (providerAttempt !== a) return;
    if (!status) throw new Error('No status returned by OpenCode.');
    a.pollErrors = 0; a.pollError = '';
    if (status.status === 'pending') { scheduleProviderPoll(1200); return; }
    if (status.status === 'complete') {
      providerAttempt = null;
      if (await refreshProviderSettings()) {
        const p = providerState.providers.find(x => x.id === a.providerId);
        setSettingsMessage(`Signed in to ${p ? p.name : a.providerId}.`, 'ok');
      }
      return;
    }
    a.status = status.status === 'expired' ? 'expired' : 'failed';
    a.error = status.status === 'expired' ? 'The sign-in request expired. Start again.' : (status.message || 'Sign-in failed.');
    renderProviderNav();
    renderProviderPanel();
  } catch (e) {
    if (providerAttempt !== a) return;
    a.pollErrors = (a.pollErrors || 0) + 1;
    a.pollError = e.message || 'Could not check the sign-in status.';
    if (a.pollErrors >= 3) { a.status = 'failed'; a.error = a.pollError; a.pollError = ''; }
    else scheduleProviderPoll(3000);
    renderProviderNav(); renderProviderPanel();
  }
}
async function refreshProviderSettings() {
  try {
    setProviderSnapshot(await api('GET', '/api/providers'));
    return true;
  } catch (e) {
    setSettingsMessage(e.message || 'Could not load provider settings.', 'error');
    return false;
  }
}
async function cancelProviderAttempt() {
  const a = providerAttempt;
  if (!a) return;
  stopProviderPoll();
  try {
    await api('DELETE', `/api/providers/${encodeURIComponent(a.providerId)}/oauth/${encodeURIComponent(a.attemptID)}`);
  } catch (e) {
    if (a.status === 'pending') {
      if (providerAttempt === a) scheduleProviderPoll(1500);
      throw e;
    }
    // A previously reported failed/expired attempt may already be gone; that
    // is fine for dismissal. A healthy attempt cleanup is awaited and errors
    // are surfaced so the UI never claims a still-live attempt was canceled.
  }
  if (providerAttempt === a) providerAttempt = null;
}
async function runProviderAction(fn) {
  if (providerBusy) return;
  providerBusy = true;
  try { await fn(); }
  catch (e) { setSettingsMessage(e.message || 'Something went wrong.', 'error'); }
  finally { providerBusy = false; }
}
async function openSettingsDialog() {
  settingsGeneration++;
  setSettingsMessage('');
  $('settingsDialog').showModal();
  $('providerPanel').innerHTML = '<div class="settings-empty">Loading provider settings…</div>';
  await refreshProviderSettings();
}
$('settingsBtn').addEventListener('click', openSettingsDialog);
function closeSettingsDialog() {
  if (!providerAttempt) {
    $('settingsDialog').close();
    return;
  }
  runProviderAction(async () => {
    await cancelProviderAttempt();
    if ($('settingsDialog').open) $('settingsDialog').close();
  });
}
$('settingsClose').addEventListener('click', closeSettingsDialog);
$('settingsDialog').addEventListener('cancel', e => {
  if (providerAttempt) {
    e.preventDefault();
    closeSettingsDialog();
  }
});
$('settingsDialog').addEventListener('close', () => {
  settingsGeneration++;
  const a = providerAttempt;
  providerAttempt = null;
  stopProviderPoll();
  if (a) {
    api('DELETE', `/api/providers/${encodeURIComponent(a.providerId)}/oauth/${encodeURIComponent(a.attemptID)}`).catch(() => {});
  }
  setSettingsMessage('');
});
$('settingsRefresh').addEventListener('click', () => runProviderAction(async () => {
  setSettingsMessage('Refreshing provider status…', 'info');
  await refreshProviderSettings();
  setSettingsMessage('Provider status refreshed.', 'ok');
}));
$('providerNav').addEventListener('click', e => {
  const b = e.target.closest('[data-provider]'); if (!b) return;
  selectedProviderId = b.dataset.provider;
  localStorage.setItem('orch.provider', selectedProviderId);
  setSettingsMessage('');
  renderProviderNav(); renderProviderPanel();
});
$('providerPanel').addEventListener('click', e => {
  const b = e.target.closest('[data-provider-action]'); if (!b || !selectedProviderId) return;
  const action = b.dataset.providerAction;
  if (action === 'start-oauth') {
    if (providerAttempt && providerAttempt.status === 'pending') {
      const old = providerState.providers.find(p => p.id === providerAttempt.providerId);
      setSettingsMessage(`Finish or cancel the ${old ? old.name : 'current'} sign-in first.`, 'error');
      return;
    }
    const providerId = selectedProviderId, methodID = b.dataset.method, generation = settingsGeneration;
    runProviderAction(async () => {
      setSettingsMessage('Starting sign-in…', 'info');
      const { attempt } = await api('POST', `/api/providers/${encodeURIComponent(providerId)}/connect/oauth`, { methodID });
      if (!attempt || !attempt.attemptID) throw new Error('OpenCode did not return a sign-in attempt.');
      if (generation !== settingsGeneration || !$('settingsDialog').open) {
        await api('DELETE', `/api/providers/${encodeURIComponent(providerId)}/oauth/${encodeURIComponent(attempt.attemptID)}`);
        return;
      }
      providerAttempt = { ...attempt, providerId, status: 'pending', error: '' };
      setSettingsMessage('Sign-in started. Complete it on the provider page.', 'info');
      renderProviderNav(); renderProviderPanel();
      scheduleProviderPoll();
    });
  } else if (action === 'cancel-oauth' || action === 'dismiss-oauth') {
    runProviderAction(async () => {
      await cancelProviderAttempt();
      setSettingsMessage(action === 'cancel-oauth' ? 'Sign-in canceled.' : '', 'info');
      renderProviderNav(); renderProviderPanel();
    });
  } else if (action === 'connect-external') {
    runProviderAction(async () => {
      const res = await api('POST', `/api/providers/${encodeURIComponent(selectedProviderId)}/connect/external`, { methodID: b.dataset.method });
      setProviderSnapshot(res);
      const p = selectedProvider();
      setSettingsMessage(res.alreadyConnected ? `${p ? p.name : 'The provider'} is already connected.` : `${p ? p.name : 'Provider'} connected.`, 'ok');
    });
  } else if (action === 'terminal-signin') {
    runProviderAction(async () => {
      await api('POST', `/api/providers/${encodeURIComponent(selectedProviderId)}/terminal-signin`, {});
      setSettingsMessage('Terminal opened. Sign in there, then click “Connect existing Claude Code login”.', 'info');
    });
  } else if (action === 'disconnect') {
    runProviderAction(async () => {
      const p = selectedProvider();
      const c = await confirmBox({
        title: `Disconnect ${b.dataset.credentialLabel || 'this connection'}?`,
        text: `This removes the saved credential from ${p ? p.name : 'the provider'} in OpenCode. You can add it again with a sign in or API key.`,
        okLabel: 'Disconnect',
      });
      if (!c.ok) return;
      const res = await api('DELETE', `/api/providers/${encodeURIComponent(selectedProviderId)}/connections/${encodeURIComponent(b.dataset.credential)}`);
      setProviderSnapshot(res);
      setSettingsMessage('Connection disconnected.', 'ok');
    });
  }
});
$('providerPanel').addEventListener('submit', e => {
  if (e.target.id === 'providerKeyForm') {
    e.preventDefault();
    const input = $('providerKeyInput');
    const key = input.value.trim();
    if (!key) { setSettingsMessage('Paste an API key first.', 'error'); input.focus(); return; }
    input.value = '';
    const providerId = selectedProviderId;
    runProviderAction(async () => {
      const res = await api('POST', `/api/providers/${encodeURIComponent(providerId)}/connect/key`, { key });
      setProviderSnapshot(res);
      const p = providerState.providers.find(x => x.id === providerId);
      setSettingsMessage(`API key saved for ${p ? p.name : 'provider'}.`, 'ok');
    });
  } else if (e.target.id === 'oauthCodeForm') {
    e.preventDefault();
    const input = $('oauthCodeInput');
    const code = input.value.trim();
    if (!providerAttempt || !code) { if (input) input.focus(); return; }
    input.value = '';
    const a = providerAttempt;
    runProviderAction(async () => {
      await api('POST', `/api/providers/${encodeURIComponent(a.providerId)}/oauth/${encodeURIComponent(a.attemptID)}/complete`, { code });
      if (a.mode === 'code') {
        if (providerAttempt === a) { stopProviderPoll(); providerAttempt = null; }
        if (await refreshProviderSettings()) {
          const p = providerState.providers.find(x => x.id === a.providerId);
          setSettingsMessage(`Signed in to ${p ? p.name : a.providerId}.`, 'ok');
        }
      } else if (providerAttempt === a) {
        // For an automatic attempt with `paste`, OpenCode settles the result
        // through status polling rather than on the complete request.
        a.pollErrors = 0; a.pollError = '';
        setSettingsMessage('Checking sign-in…', 'info');
        renderProviderPanel();
        scheduleProviderPoll(500);
      }
    });
  }
});

// Private remote access link (Tailscale)
$('remoteBtn').addEventListener('click', () => {
  if (!S.remote || !S.remote.accessUrl) return;
  $('remoteLink').value = S.remote.accessUrl;
  $('remoteCopyNote').textContent = '';
  $('remoteDialog').showModal();
  $('remoteLink').select();
});
$('remoteCopy').addEventListener('click', async () => {
  const input = $('remoteLink'); input.focus(); input.select();
  let copied = false;
  try { if (navigator.clipboard) { await navigator.clipboard.writeText(input.value); copied = true; } } catch {}
  if (!copied) { try { copied = document.execCommand('copy'); } catch {} }
  $('remoteCopyNote').textContent = copied ? 'Copied to the clipboard.' : 'Copy the selected link manually.';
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
$('tfRoute').addEventListener('change', e => applyTaskRoute(e.target.value));
$('tfModel').addEventListener('change', e => fillTaskEffort(e.target.value));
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
