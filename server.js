#!/usr/bin/env node
// Orchestrator: route coding tasks to models through OpenCode, each in its own git worktree.
// Claude Code and Codex remain supported as legacy native agents.
// Plain Node.js (18+), no npm packages. Local UI on 127.0.0.1; optional Tailscale listener.
//
//   node server.js                 run in a terminal, opens nothing
//   node server.js --open          also open the page in your browser
//   node server.js --port 4321     pick the port yourself (default: any free port)
//   node server.js --exit-with-stdin   used by the Mac app: quit when the app quits

'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { PROVIDERS, MODEL_CATALOG, DEFAULT_ROUTES, getModel } = require('./model-catalog');
const { getProviderMeta, shapeProviderSettings } = require('./provider-settings');

// ---------- settings ----------
const HOME = os.homedir();
const DATA_DIR = process.env.ORCH_HOME || path.join(HOME, '.orchestrator');
const WORKTREE_DIR = process.env.ORCH_WORKTREES || path.join(DATA_DIR, 'worktrees');
const CLONE_DIR = process.env.ORCH_CLONE_DIR || path.join(HOME, 'Developer');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const OPENCODE_SAFE_CONFIG = path.join(DATA_DIR, 'opencode-safe.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKEN = crypto.randomBytes(24).toString('hex');
const args = process.argv.slice(2);
const argPort = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : 0;
const MAX_LINES_IN_MEMORY = 4000;
const OPENCODE_SAFE_AGENT = 'orchestrator-safe';
// Default-deny allowlist: in safe mode the agent may inspect and edit the
// worktree, but shell, network tools, subagents, Code Mode and external paths
// stay unavailable. Later matching rules win in OpenCode.
const OPENCODE_SAFE_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'deny' },
  { action: 'read', resource: '*.env.*', effect: 'deny' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
  { action: 'edit', resource: '*', effect: 'allow' },
  { action: 'glob', resource: '*', effect: 'allow' },
  { action: 'grep', resource: '*', effect: 'allow' },
  { action: 'question', resource: '*', effect: 'allow' },
  { action: 'skill', resource: '*', effect: 'allow' },
  { action: 'shell', resource: '*', effect: 'deny' },
  { action: 'external_directory', resource: '*', effect: 'deny' },
  { action: 'subagent', resource: '*', effect: 'deny' },
  { action: 'execute', resource: '*', effect: 'deny' },
  { action: 'browser', resource: '*', effect: 'deny' },
];

// GUI apps on a Mac don't get your shell's PATH, so add the usual install spots.
const extraPath = [
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  path.join(HOME, '.local/bin'), path.join(HOME, '.claude/local'), path.join(HOME, '.npm-global/bin'),
  path.join(HOME, '.volta/bin'), path.join(HOME, '.bun/bin'), path.join(HOME, 'bin'),
];
process.env.PATH = [...new Set([...(process.env.PATH || '').split(':').filter(Boolean), ...extraPath])].join(':');

const BIN = {
  claude: process.env.ORCH_CLAUDE_BIN || 'claude',
  codex: process.env.ORCH_CODEX_BIN || 'codex',
  opencode: process.env.ORCH_OPENCODE_BIN || 'opencode',
  gh: process.env.ORCH_GH_BIN || 'gh',
  git: 'git',
};

function which(cmd) {
  if (cmd.includes('/')) return fs.existsSync(cmd) ? cmd : null;
  for (const dir of process.env.PATH.split(':')) {
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

// ---------- state ----------
let state = { repos: [], tasks: [] };
const live = new Map(); // taskId -> { proc, lines: [], buf }

function loadState() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(WORKTREE_DIR, { recursive: true });
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  state.repos ||= []; state.tasks ||= [];
  // Seed routing presets only for a fresh/old state file. If every route was
  // deleted deliberately, keep the empty list rather than bringing them back.
  if (!Array.isArray(state.routes)) state.routes = DEFAULT_ROUTES.map(r => ({ ...r }));
  state.routes = state.routes.map(cleanRoute).filter(Boolean);
  for (const t of state.tasks) {
    if (t.status === 'running' || t.status === 'starting') {
      t.status = 'stopped'; t.note = 'Interrupted when the app closed. Send a follow-up to continue.';
    }
  }
  writeOpenCodeSafeConfig();
  saveStateNow();
}

// The safe OpenCode policy mirrors Claude's acceptEdits mode: the agent may
// edit the task worktree, but may not execute shell commands or reach files
// outside it. Full auto runs without this policy and passes --auto.
function writeOpenCodeSafeConfig() {
  fs.writeFileSync(OPENCODE_SAFE_CONFIG, JSON.stringify(openCodeSafeConfig(), null, 2));
}

function openCodeSafeConfig() {
  return {
    $schema: 'https://opencode.ai/config.json',
    permissions: OPENCODE_SAFE_PERMISSIONS,
    // These internal namespaces do not have a normal permission action for
    // every operation (e.g. worktree_create/list), so remove them explicitly.
    plugins: ['-opencode.tools', '-opencode.browser'],
    // Use a dedicated agent name so project/global agent rules for the
    // built-in `build` agent cannot broaden the policy. We also pass --agent.
    agents: {
      [OPENCODE_SAFE_AGENT]: {
        description: 'Safe-edit agent used by Orchestrator',
        mode: 'primary',
        permissions: OPENCODE_SAFE_PERMISSIONS,
      },
    },
  };
}

function cleanRoute(route) {
  if (!route) return null;
  const model = getModel(route.modelId);
  if (!model || !model.efforts.includes(route.effort)) return null;
  const name = String(route.name || '').trim().slice(0, 80);
  if (!name) return null;
  const id = /^[a-z0-9][a-z0-9_-]{0,39}$/i.test(route.id || '') ? route.id : newId();
  return {
    id, name,
    description: String(route.description || '').trim().slice(0, 160),
    modelId: model.id, effort: route.effort,
  };
}

function saveRoutes(routes) {
  if (!Array.isArray(routes)) throw new Error('Routes must be a list.');
  if (routes.length > 60) throw new Error('Keep the routing table under 60 rows.');
  const used = new Set();
  state.routes = routes.map((route, i) => {
    const clean = cleanRoute(route);
    if (!clean) throw new Error(`Route ${i + 1} needs a name, a known model, and a reasoning level that model supports.`);
    if (used.has(clean.id)) clean.id = newId();
    used.add(clean.id);
    return clean;
  });
  saveState();
  broadcast('routes', state.routes);
  return state.routes;
}
let saveTimer = null;
function saveState() { clearTimeout(saveTimer); saveTimer = setTimeout(saveStateNow, 300); }
function saveStateNow() {
  clearTimeout(saveTimer);
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
const findRepo = id => state.repos.find(r => r.id === id);
const findTask = id => state.tasks.find(t => t.id === id);
const newId = () => crypto.randomBytes(6).toString('hex');

// ---------- helpers ----------
function run(cmd, argv, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(BIN[cmd] || cmd, argv, { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024, env: process.env, timeout: opts.timeout || 0 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || '').trim() || (stdout || '').trim() || err.message;
          const e = new Error(msg); e.code = err.code; return reject(e);
        }
        resolve(stdout);
      });
  });
}
const git = (cwd, ...a) => run('git', a, { cwd });
async function gitOk(cwd, ...a) { try { await git(cwd, ...a); return true; } catch { return false; } }

function slugify(s) {
  return (s || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
}

// ---------- live events (Server-Sent Events) ----------
const clients = new Set();
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
function publicTask(t) {
  const { ...copy } = t;
  copy.running = live.has(t.id) && !!live.get(t.id).proc;
  return copy;
}
function taskChanged(t) { saveState(); broadcast('task', publicTask(t)); }

function appendLine(task, kind, text) {
  if (text == null) return;
  text = String(text).replace(/\s+$/, '');
  if (!text) return;
  const line = { k: kind, s: text, at: Date.now() };
  let l = live.get(task.id);
  if (!l) { l = { lines: loadLogLines(task.id) }; live.set(task.id, l); }
  l.lines.push(line);
  if (l.lines.length > MAX_LINES_IN_MEMORY) l.lines.splice(0, l.lines.length - MAX_LINES_IN_MEMORY);
  fs.appendFile(path.join(LOG_DIR, task.id + '.jsonl'), JSON.stringify(line) + '\n', () => {});
  broadcast('line', { id: task.id, line });
}
function loadLogLines(id) {
  try {
    return fs.readFileSync(path.join(LOG_DIR, id + '.jsonl'), 'utf8').split('\n').filter(Boolean)
      .slice(-MAX_LINES_IN_MEMORY).map(s => { try { return JSON.parse(s); } catch { return { k: 'raw', s }; } });
  } catch { return []; }
}

// ---------- repos ----------
async function detectDefaultBranch(repoPath) {
  try {
    const ref = (await git(repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).trim();
    if (ref) return ref.replace(/^origin\//, '');
  } catch {}
  try { return (await git(repoPath, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(); } catch {}
  return 'main';
}
async function addLocalRepo(p) {
  if (!p) throw new Error('Choose a folder.');
  p = p.replace(/^~(?=$|\/)/, HOME);
  if (!fs.existsSync(p)) throw new Error('That folder does not exist: ' + p);
  let top;
  try { top = (await git(p, 'rev-parse', '--show-toplevel')).trim(); }
  catch { throw new Error('That folder is not a git repository.'); }
  const existing = state.repos.find(r => r.path === top);
  if (existing) return existing;
  const hasOrigin = await gitOk(top, 'remote', 'get-url', 'origin');
  const repo = { id: newId(), name: path.basename(top), path: top, defaultBranch: await detectDefaultBranch(top), hasOrigin };
  state.repos.push(repo); saveState();
  broadcast('repos', state.repos);
  return repo;
}
async function cloneRepo(spec) {
  spec = (spec || '').trim()
    .replace(/^https?:\/\/github\.com\//, '').replace(/^git@github\.com:/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(spec)) throw new Error('Use the form owner/repo, for example equalboat/Feisday.');
  fs.mkdirSync(CLONE_DIR, { recursive: true });
  const dest = path.join(CLONE_DIR, spec.split('/')[1]);
  if (!fs.existsSync(dest)) await run('gh', ['repo', 'clone', spec, dest], { timeout: 10 * 60 * 1000 });
  return addLocalRepo(dest);
}

// ---------- tasks ----------
function selectModel(modelId, effort) {
  const model = getModel(modelId);
  if (!model) throw new Error('Choose a model from the catalog.');
  effort = effort || model.defaultEffort || model.efforts[0];
  if (!model.efforts.includes(effort)) {
    throw new Error(`${model.name} does not support "${effort}" reasoning.`);
  }
  return { modelId: model.id, effort };
}

function taskAgentName(agent) {
  return agent === 'codex' ? 'Codex' : agent === 'opencode' ? 'OpenCode' : 'Claude Code';
}

function taskModelName(task) {
  const model = task.modelId && getModel(task.modelId);
  return model ? model.name : taskAgentName(task.agent);
}

async function createTask({ repoId, title, prompt, agent, base, fullAuto, modelId, effort, routeId }) {
  const repo = findRepo(repoId);
  if (!repo) throw new Error('Pick a repository.');
  if (!prompt || !prompt.trim()) throw new Error('Write a prompt for the agent.');
  if (!modelId && routeId) {
    const route = state.routes.find(r => r.id === routeId);
    if (!route) throw new Error('That task type no longer exists. Pick a model explicitly.');
    modelId = route.modelId;
    effort = effort || route.effort;
  }
  if (modelId) {
    ({ modelId, effort } = selectModel(modelId, effort));
    agent = 'opencode';
  } else if (!['claude', 'codex'].includes(agent)) {
    throw new Error('Choose a model from the catalog.');
  }
  if (agent === 'opencode' && !which(BIN.opencode)) {
    throw new Error('OpenCode CLI not found. Install it, or fix PATH, then try again.');
  }
  title = (title || '').trim() || prompt.trim().split('\n')[0].slice(0, 60);
  base = (base || repo.defaultBranch || 'main').trim();

  const id = newId();
  const slug = `${slugify(title)}-${id.slice(0, 4)}`;
  const branch = `orch/${slug}${agent === 'codex' ? '-codex' : ''}`;
  const wtPath = path.join(WORKTREE_DIR, repo.name, slug + (agent === 'codex' ? '-codex' : ''));
  const task = {
    id, repoId, repoName: repo.name, title, prompt, agent, base, branch, path: wtPath, fullAuto: !!fullAuto,
    routeId: routeId || null, modelId: modelId || null, effort: effort || null,
    status: 'starting', createdAt: Date.now(), runs: 0, changedFiles: 0, sessionId: null, prUrl: null, note: '',
  };
  state.tasks.unshift(task); taskChanged(task);

  try {
    // Start from the newest copy of the base branch when there's a remote.
    let startPoint = base;
    if (repo.hasOrigin) {
      appendLine(task, 'info', `Fetching ${base} from origin…`);
      if (await gitOk(repo.path, 'fetch', 'origin', base) && await gitOk(repo.path, 'rev-parse', '--verify', `origin/${base}`)) {
        startPoint = `origin/${base}`;
      }
    }
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    await git(repo.path, 'worktree', 'add', '--no-track', '-b', branch, wtPath, startPoint);
    task.baseSha = (await git(wtPath, 'rev-parse', 'HEAD')).trim();
    await copyEnvFiles(repo.path, wtPath, task);
    appendLine(task, 'info', `Worktree ready on branch ${branch} (from ${startPoint})`);
  } catch (e) {
    task.status = 'failed'; task.note = 'Could not create the worktree: ' + e.message;
    appendLine(task, 'err', task.note); taskChanged(task);
    return task;
  }
  startAgent(task, prompt);
  return task;
}

// Copy .env files that git ignores from the repo root, so the app can run in the worktree.
// Files git would commit are left alone, so a secret never ends up in a pull request.
async function copyEnvFiles(from, to, task) {
  let files = [];
  try { files = fs.readdirSync(from).filter(f => /^\.env(\..+)?$/.test(f)); } catch {}
  for (const f of files) {
    if (fs.existsSync(path.join(to, f))) continue;
    if (!(await gitOk(from, 'check-ignore', '-q', f))) continue;
    try { fs.copyFileSync(path.join(from, f), path.join(to, f)); appendLine(task, 'info', `Copied ${f} into the worktree`); } catch {}
  }
}

function agentCommand(task, prompt, resume) {
  const p = prompt.startsWith('-') ? ' ' + prompt : prompt;
  if (task.agent === 'claude') {
    const a = ['-p', p, '--output-format', 'stream-json', '--verbose'];
    if (task.model) a.push('--model', task.model);
    if (task.effort) a.push('--effort', task.effort);
    a.push(...(task.fullAuto ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits']));
    if (resume && task.sessionId) a.push('--resume', task.sessionId);
    return [BIN.claude, a];
  }
  if (task.agent === 'opencode') {
    if (!task.modelId) throw new Error('This task has no model selected.');
    const a = ['run', '--format', 'json', '--model', `${task.modelId}${task.effort ? '#' + task.effort : ''}`];
    if (task.title) a.push('--title', task.title);
    if (task.fullAuto) a.push('--auto'); else a.push('--agent', OPENCODE_SAFE_AGENT);
    if (resume && task.sessionId) a.push('--session', task.sessionId);
    a.push(p);
    return [BIN.opencode, a];
  }
  const a = ['exec', '--json'];
  if (task.model) a.push('--model', task.model);
  if (task.effort) a.push('-c', `model_reasoning_effort="${task.effort}"`);
  a.push(...(task.fullAuto ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', 'workspace-write']));
  if (resume && task.sessionId) a.push('resume', task.sessionId, p); else a.push(p);
  return [BIN.codex, a];
}

function startAgent(task, prompt, resume = false) {
  const [cmd, argv] = agentCommand(task, prompt, resume);
  if (!which(cmd)) {
    task.status = 'failed';
    task.note = `Could not find the ${task.agent} command. Install it, then send a follow-up.`;
    appendLine(task, 'err', task.note); taskChanged(task); return;
  }
  let l = live.get(task.id);
  if (!l) { l = { lines: loadLogLines(task.id) }; live.set(task.id, l); }
  if (l.proc) throw new Error('This task is already running.');

  appendLine(task, 'you', prompt);
  const childEnv = { ...process.env, ORCHESTRATOR_TASK: task.id };
  if (task.agent === 'opencode' && !task.fullAuto) {
    // OPENCODE_CONFIG_CONTENT is the highest-precedence inline source. Disable
    // project config discovery too, so a repository cannot replace the policy.
    childEnv.OPENCODE_CONFIG = OPENCODE_SAFE_CONFIG;
    childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(openCodeSafeConfig());
    childEnv.OPENCODE_DISABLE_PROJECT_CONFIG = 'true';
    childEnv.OPENCODE_CONFIG_PROJECT_DISABLE = 'true';
  }
  const proc = spawn(cmd, argv, { cwd: task.path, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  l.proc = proc; l.stopping = false;
  task.status = 'running'; task.note = ''; task.runs = (task.runs || 0) + 1; task.startedAt = Date.now();
  taskChanged(task);
  if (task.modelId) appendLine(task, 'info', `${taskModelName(task)} · reasoning ${task.effort}`);

  const parse = task.agent === 'claude' ? parseClaude : task.agent === 'codex' ? parseCodex : parseOpenCode;
  let outBuf = '', errBuf = '';
  proc.stdout.on('data', d => {
    outBuf += d.toString();
    let i; while ((i = outBuf.indexOf('\n')) >= 0) { const line = outBuf.slice(0, i); outBuf = outBuf.slice(i + 1); parse(task, line); }
  });
  proc.stderr.on('data', d => {
    errBuf += d.toString();
    let i; while ((i = errBuf.indexOf('\n')) >= 0) { const line = errBuf.slice(0, i); errBuf = errBuf.slice(i + 1); appendLine(task, 'dim', line); }
  });
  proc.on('error', e => appendLine(task, 'err', 'Could not start the agent: ' + e.message));
  proc.on('close', async (code, signal) => {
    if (outBuf.trim()) parse(task, outBuf);
    if (errBuf.trim()) appendLine(task, 'dim', errBuf);
    const stopped = l.stopping;
    await refreshChangeCount(task);
    l.proc = null;
    const secs = Math.round((Date.now() - task.startedAt) / 1000);
    if (stopped) { task.status = 'stopped'; if (!shuttingDown) task.note = 'Stopped.'; appendLine(task, 'err', `Stopped after ${secs}s`); }
    else if (code === 0) { task.status = 'done'; appendLine(task, 'done', `Finished in ${secs}s`); }
    else { task.status = 'failed'; task.note = `The agent exited with code ${code ?? signal}.`; appendLine(task, 'err', task.note); }
    taskChanged(task);
  });
}

function stopTask(task) {
  const l = live.get(task.id);
  if (!l || !l.proc) return false;
  l.stopping = true;
  const pid = l.proc.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch { try { l.proc.kill('SIGTERM'); } catch {} }
  setTimeout(() => { if (l.proc && l.proc.pid === pid) { try { process.kill(-pid, 'SIGKILL'); } catch {} } }, 5000);
  return true;
}

async function refreshChangeCount(task) {
  try {
    const committed = task.baseSha ? (await git(task.path, 'diff', '--name-only', task.baseSha, 'HEAD')).split('\n').filter(Boolean) : [];
    const dirty = (await git(task.path, 'status', '--porcelain', '-uall')).split('\n').filter(Boolean).map(s => s.slice(3));
    task.changedFiles = new Set([...committed, ...dirty]).size;
  } catch {}
}

// ---------- turning agent output into readable lines ----------
function short(v, n = 140) { v = String(v ?? '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n - 1) + '…' : v; }
function toolSummary(name, input = {}) {
  const rel = p => (p && typeof p === 'string') ? p.replace(/^.*\/(worktrees)\/[^/]+\/[^/]+\//, '') : p;
  const pick = input.file_path || input.path || input.notebook_path || input.command || input.pattern || input.url || input.query || input.description || input.prompt;
  return `${name}${pick ? '  ' + short(rel(pick)) : ''}`;
}
function parseClaude(task, raw) {
  if (!raw.trim()) return;
  let ev; try { ev = JSON.parse(raw); } catch { return appendLine(task, 'raw', raw); }
  if (ev.session_id && ev.session_id !== task.sessionId) { task.sessionId = ev.session_id; saveState(); }
  if (ev.type === 'system' && ev.subtype === 'init') {
    appendLine(task, 'info', `Claude Code started${ev.model ? ' (' + ev.model + ')' : ''}`);
  } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    for (const c of ev.message.content) {
      if (c.type === 'text') appendLine(task, 'text', c.text);
      else if (c.type === 'tool_use') appendLine(task, 'tool', toolSummary(c.name, c.input));
    }
  } else if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
    for (const c of ev.message.content) {
      if (c.type === 'tool_result' && c.is_error) {
        const txt = Array.isArray(c.content) ? c.content.map(x => x.text || '').join(' ') : c.content;
        appendLine(task, 'err', short(txt, 300));
      }
    }
  } else if (ev.type === 'result') {
    if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) appendLine(task, 'err', short(ev.result || ev.subtype, 400));
    const bits = [];
    if (ev.num_turns) bits.push(`${ev.num_turns} turns`);
    if (bits.length) appendLine(task, 'dim', bits.join(' · '));
  }
}
function parseCodex(task, raw) {
  if (!raw.trim()) return;
  let ev; try { ev = JSON.parse(raw); } catch { return appendLine(task, 'raw', raw); }
  const t = ev.type;
  if (t === 'thread.started') {
    if (ev.thread_id) { task.sessionId = ev.thread_id; saveState(); }
    appendLine(task, 'info', 'Codex started');
  } else if (t === 'item.started' || t === 'item.completed' || t === 'item.updated') {
    const it = ev.item || {};
    const ty = it.type || it.item_type;
    if (ty === 'command_execution') {
      if (t === 'item.started') appendLine(task, 'tool', '$ ' + short(it.command, 200));
      else if (t === 'item.completed' && it.exit_code && it.exit_code !== 0) appendLine(task, 'err', `exit ${it.exit_code}  ${short(it.aggregated_output, 300)}`);
    } else if (t !== 'item.completed') {
      // wait for the completed event for everything else
    } else if (ty === 'agent_message' || ty === 'assistant_message') appendLine(task, 'text', it.text);
    else if (ty === 'reasoning') appendLine(task, 'dim', short(it.text, 300));
    else if (ty === 'file_change') appendLine(task, 'tool', 'Edited  ' + (it.changes || []).map(c => `${c.path}${c.kind ? ' (' + (c.kind.type || c.kind) + ')' : ''}`).join(', '));
    else if (ty === 'mcp_tool_call') appendLine(task, 'tool', `${it.server || 'mcp'}.${it.tool || ''}`);
    else if (ty === 'web_search') appendLine(task, 'tool', 'Web search  ' + short(it.query));
    else if (ty === 'todo_list') appendLine(task, 'info', (it.items || []).map(x => `${x.completed ? '✓' : '○'} ${x.text}`).join('\n'));
    else if (ty === 'error') appendLine(task, 'err', it.message);
    else if (ty) appendLine(task, 'dim', ty);
  } else if (t === 'turn.completed' && ev.usage) {
    appendLine(task, 'dim', `${ev.usage.input_tokens || 0} input / ${ev.usage.output_tokens || 0} output tokens`);
  } else if (t === 'turn.failed') appendLine(task, 'err', (ev.error && ev.error.message) || 'Turn failed');
  else if (t === 'error') appendLine(task, 'err', ev.message || raw);
}

function parseOpenCode(task, raw) {
  if (!raw.trim()) return;
  let ev; try { ev = JSON.parse(raw); } catch { return appendLine(task, 'raw', raw); }
  const sid = ev.sessionID || ev.sessionId || ev.session_id
    || (ev.part && (ev.part.sessionID || ev.part.sessionId));
  if (sid && sid !== task.sessionId) { task.sessionId = sid; saveState(); }

  const part = ev.part || {};
  if (ev.type === 'text') {
    const text = part.text ?? ev.text;
    if (text) appendLine(task, 'text', text);
  } else if (ev.type === 'reasoning') {
    const text = part.text ?? ev.text;
    if (text) appendLine(task, 'dim', short(text, 300));
  } else if (ev.type === 'tool_use') {
    const tool = part.tool || part.name || 'tool';
    const st = part.state || {};
    const input = st.input || part.input || {};
    const problem = st.status === 'error' || st.error;
    if (problem) {
      const err = st.error;
      const msg = typeof err === 'string' ? err : (err && (err.message || err.data?.message)) || '';
      appendLine(task, 'err', `${tool}: ${short(msg || st.output || 'failed', 300)}`);
    } else {
      appendLine(task, 'tool', toolSummary(tool, input));
    }
  } else if (ev.type === 'step_finish') {
    const tokens = part.tokens || {};
    const inputTokens = Number(tokens.input || 0), outputTokens = Number(tokens.output || 0);
    if (inputTokens || outputTokens) appendLine(task, 'dim', `${inputTokens} input / ${outputTokens} output tokens`);
    if (part.cost) appendLine(task, 'dim', `Cost: $${Number(part.cost).toFixed(4)}`);
  } else if (ev.type === 'error') {
    const err = ev.error;
    const msg = ev.message || (typeof err === 'string' ? err : err && (err.message || err.data?.message))
      || (err && JSON.stringify(err)) || raw;
    appendLine(task, 'err', short(msg, 400));
  } else if (ev.type !== 'step_start') {
    appendLine(task, 'dim', short(raw, 300));
  }
}

// ---------- diff ----------
async function getDiff(task) {
  if (!fs.existsSync(task.path)) throw new Error('The worktree folder is gone.');
  await gitOk(task.path, 'add', '-A', '--intent-to-add');
  const base = task.baseSha || task.base;
  const [stat, patch] = await Promise.all([
    git(task.path, '-c', 'core.quotepath=off', 'diff', '--stat=200', base),
    git(task.path, '-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', base),
  ]);
  const max = 3 * 1024 * 1024;
  return { stat, patch: patch.length > max ? patch.slice(0, max) + '\n… diff cut off (too large to show)\n' : patch };
}

// ---------- commit, push, pull request ----------
async function pushAndPr(task, { title, body, draft }) {
  const l = live.get(task.id);
  if (l && l.proc) throw new Error('Wait for the agent to finish, or stop it, before pushing.');
  const repo = findRepo(task.repoId);
  if (!repo || !(await gitOk(repo.path, 'remote', 'get-url', 'origin'))) throw new Error('This repository has no GitHub remote (origin).');
  title = (title || task.title).trim();
  await git(task.path, 'add', '-A');
  if (!(await gitOk(task.path, 'diff', '--cached', '--quiet'))) {
    await git(task.path, 'commit', '-m', title, '-m', `Prompt: ${task.prompt}`);
    appendLine(task, 'info', 'Committed the changes');
  }
  const ahead = Number((await git(task.path, 'rev-list', '--count', `${task.baseSha || task.base}..HEAD`)).trim());
  if (!ahead) throw new Error('There are no changes to push yet.');
  appendLine(task, 'info', `Pushing ${task.branch}…`);
  await git(task.path, 'push', '-u', 'origin', `HEAD:refs/heads/${task.branch}`);
  if (!task.prUrl) {
    const a = ['pr', 'create', '--title', title, '--body', body || `${task.prompt}\n\n_Made with ${taskModelName(task)}${task.effort ? ' (' + task.effort + ')' : ''} via Orchestrator._`,
      '--base', task.base, '--head', task.branch];
    if (draft) a.push('--draft');
    const out = await run('gh', a, { cwd: task.path, timeout: 120000 });
    const url = (out.match(/https:\/\/\S+/g) || []).pop();
    task.prUrl = url || null;
    appendLine(task, 'done', url ? `Opened pull request ${url}` : 'Opened pull request');
  } else {
    appendLine(task, 'done', `Pushed new commits to ${task.prUrl}`);
  }
  task.pushedAt = Date.now();
  await refreshChangeCount(task);
  taskChanged(task);
  return task;
}

async function deleteTask(task, deleteBranch) {
  stopTask(task);
  const repo = findRepo(task.repoId);
  if (repo && fs.existsSync(task.path)) {
    try { await git(repo.path, 'worktree', 'remove', '--force', task.path); }
    catch { await fsp.rm(task.path, { recursive: true, force: true }); await gitOk(repo.path, 'worktree', 'prune'); }
  }
  if (repo && deleteBranch) await gitOk(repo.path, 'branch', '-D', task.branch);
  state.tasks = state.tasks.filter(t => t.id !== task.id);
  live.delete(task.id);
  fs.rm(path.join(LOG_DIR, task.id + '.jsonl'), { force: true }, () => {});
  saveState(); broadcast('removed', { id: task.id });
}

function openPath(p, app) {
  if (process.platform !== 'darwin') throw new Error('Opening folders only works on a Mac.');
  const a = app ? ['-a', app, p] : [p];
  spawn('open', a, { detached: true, stdio: 'ignore' }).unref();
}

// ---------- private remote access over Tailscale ----------
// The local UI remains loopback-only. When a connected Tailscale address is
// available, a second listener is bound to that private IP only. Remote
// browsers must unlock once with a long-lived secret stored on this Mac.
let REMOTE = null;       // { ip, dnsName, port }
let remoteServer = null;
let remoteRetry = null;

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function remoteSecret() {
  if (process.env.ORCH_REMOTE_KEY) return process.env.ORCH_REMOTE_KEY;
  const file = path.join(DATA_DIR, 'remote-access.key');
  try {
    const stored = fs.readFileSync(file, 'utf8').trim();
    if (stored.length >= 32) return stored;
  } catch {}
  const fresh = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return fresh;
}

function remoteCookieDigest() {
  return crypto.createHash('sha256').update('orchestrator-remote-v1:' + remoteSecret()).digest('hex');
}
function remoteCookieOk(req) {
  let got = '';
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i >= 0 && part.slice(0, i).trim() === 'orch_remote') {
      try { got = decodeURIComponent(part.slice(i + 1).trim()); } catch { return false; }
    }
  }
  return constantTimeEqual(got, remoteCookieDigest());
}
function setRemoteCookie(res) {
  // Lax (not Strict) so the cookie survives the top-level cross-site
  // navigation to this private link; state-changing endpoints are POST-only.
  res.setHeader('Set-Cookie', `orch_remote=${remoteCookieDigest()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
}
function remoteLockedPage(badKey) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orchestrator — private access</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#171719;color:#f2f2f7;font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif}
main{width:min(440px,88vw);padding:30px;border:1px solid #3a3a3c;border-radius:14px;background:#232325}
h1{font-size:20px;margin:0 0 6px}p{color:#a1a1a6}label{display:block;margin:18px 0 5px}input{box-sizing:border-box;width:100%;padding:9px;border-radius:7px;border:1px solid #555;background:#171719;color:inherit}
button{margin-top:10px;padding:8px 15px;border:0;border-radius:7px;background:#3b8cf0;color:#fff;font:inherit;cursor:pointer}.err{color:#ff817a}
</style></head><body><main><h1>Orchestrator</h1><p>Remote access is locked. Open the private access link copied from the Mac that runs Orchestrator.</p>
${badKey ? '<p class="err">That access link is not valid.</p>' : ''}
<form method="get" action="/"><label for="key">Access key</label><input id="key" name="key" type="password" autocomplete="off" autofocus placeholder="Paste the key from the private link"><button type="submit">Unlock</button></form>
</main></body></html>`;
}
function remoteState() {
  if (!REMOTE) return null;
  const host = REMOTE.ip.includes(':') ? `[${REMOTE.ip}]` : REMOTE.ip;
  const base = `http://${host}:${REMOTE.port}/`;
  return {
    url: base, accessUrl: base + '?key=' + encodeURIComponent(remoteSecret()),
    dnsName: REMOTE.dnsName || '',
    dnsUrl: REMOTE.dnsName ? `http://${REMOTE.dnsName}:${REMOTE.port}/` : '',
  };
}
function allowedHostname(hostname) {
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true;
  if (!REMOTE) return false;
  return hostname === REMOTE.ip.toLowerCase() || (!!REMOTE.dnsName && hostname === REMOTE.dnsName.toLowerCase());
}
function tailscaleExecutable() {
  if (process.env.ORCH_TAILSCALE_BIN) return process.env.ORCH_TAILSCALE_BIN;
  for (const p of [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/Applications/Tailscale.app/Contents/MacOS/tailscale',
    '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale',
  ]) { try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {} }
  return which('tailscale');
}
async function discoverTailscale() {
  if (process.env.ORCH_TAILSCALE_IP) {
    return { ip: process.env.ORCH_TAILSCALE_IP, dnsName: process.env.ORCH_TAILSCALE_DNS || '' };
  }
  const exe = tailscaleExecutable();
  if (!exe) return null;
  try {
    const out = await run(exe, ['status', '--json'], { timeout: 6000 });
    const d = JSON.parse(out);
    if (d.BackendState !== 'Running') return null;
    const ip = ((d.Self && d.Self.TailscaleIPs) || []).find(x => /^\d+\.\d+\.\d+\.\d+$/.test(x));
    if (!ip) return null;
    return { ip, dnsName: String((d.Self && d.Self.DNSName) || '').replace(/\.$/, '') };
  } catch { return null; }
}
function scheduleRemoteRetry() {
  if (args.includes('--no-remote') || process.env.ORCH_NO_REMOTE === '1' || remoteRetry) return;
  remoteRetry = setTimeout(() => { remoteRetry = null; connectTailscale(); }, 15000);
  remoteRetry.unref?.();
}
async function connectTailscale() {
  if (REMOTE || remoteServer || args.includes('--no-remote') || process.env.ORCH_NO_REMOTE === '1') return;
  const ts = await discoverTailscale();
  if (shuttingDown) return;
  if (!ts) return scheduleRemoteRetry();
  const s = http.createServer(requestListener(true));
  s.once('error', e => {
    console.error(`Remote access unavailable: ${e.message}`);
    if (remoteServer === s) remoteServer = null;
    REMOTE = null;
    scheduleRemoteRetry();
  });
  s.listen(PORT, ts.ip, () => {
    remoteServer = s;
    REMOTE = { ip: ts.ip, dnsName: ts.dnsName || '', port: PORT };
    const shownHost = ts.ip.includes(':') ? `[${ts.ip}]` : ts.ip;
    console.log(`ORCH_REMOTE http://${shownHost}:${PORT}/`);
    broadcast('remote', remoteState());
  });
}

// ---------- provider connections (through OpenCode) ----------
function cleanCliMessage(message) {
  return String(message || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim().slice(0, 600);
}

let opencodeServicePromise = null;

function openCodeServiceHeaders() {
  let password = process.env.OPENCODE_PASSWORD || '';
  if (!password) {
    try {
      const configDir = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
      password = JSON.parse(fs.readFileSync(path.join(configDir, 'opencode', 'service.json'), 'utf8')).password || '';
    } catch {}
  }
  return password
    ? { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') }
    : {};
}

async function discoverOpenCodeService() {
  if (process.env.ORCH_OPENCODE_API_URL) {
    const override = new URL(process.env.ORCH_OPENCODE_API_URL);
    const password = process.env.ORCH_OPENCODE_API_PASSWORD || '';
    return {
      url: override.origin,
      headers: password ? { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') } : {},
    };
  }
  const readStatus = async () => {
    try {
      const out = await run('opencode', ['service', 'status'], { timeout: 15000 });
      const urls = out.split(/\r?\n/).map(x => x.trim()).filter(x => /^https?:\/\//.test(x));
      const found = urls[urls.length - 1];
      if (!found) return '';
      const parsed = new URL(found);
      if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) return '';
      return parsed.origin;
    } catch { return ''; }
  };
  let url = await readStatus();
  if (!url) {
    // A harmless read auto-starts the OpenCode background service. No secrets
    // are placed in this subprocess's arguments.
    await run('opencode', ['api', 'GET', '/api/integration'], { timeout: 30000 });
    url = await readStatus();
  }
  if (!url) throw new Error('Could not find the OpenCode local service.');
  return { url, headers: openCodeServiceHeaders() };
}

function getOpenCodeService() {
  if (!opencodeServicePromise) {
    opencodeServicePromise = discoverOpenCodeService();
    opencodeServicePromise.catch(() => { opencodeServicePromise = null; });
  }
  return opencodeServicePromise;
}

async function opencodeApi(method, endpoint, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const svc = await getOpenCodeService();
    const headers = { ...svc.headers };
    let body;
    if (payload !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(payload); }
    let res;
    try { res = await fetch(svc.url + endpoint, { method, headers, body, signal: AbortSignal.timeout(30000) }); }
    catch (e) {
      opencodeServicePromise = null;
      // Retry ambiguous network failures only for a read. A mutating request
      // may already have been applied before the connection dropped.
      if (attempt === 0 && method === 'GET' && !process.env.ORCH_OPENCODE_API_URL) continue;
      if (e && e.name === 'TimeoutError') throw new Error('The OpenCode local service timed out.');
      throw new Error('Could not reach the OpenCode local service: ' + cleanCliMessage(e.message));
    }
    const text = await res.text();
    if (res.status === 401 && attempt === 0 && !process.env.ORCH_OPENCODE_API_URL) {
      opencodeServicePromise = null;
      continue;
    }
    if (!res.ok) {
      let message = text.trim();
      try {
        const parsed = JSON.parse(text);
        message = parsed.error && parsed.error.message || parsed.message || parsed.error || message;
      } catch {}
      throw new Error(cleanCliMessage(message) || `OpenCode API returned HTTP ${res.status}.`);
    }
    if (!text.trim()) return null;
    try { return JSON.parse(text); }
    catch { throw new Error('OpenCode returned an unreadable API response.'); }
  }
  throw new Error('OpenCode API request failed.');
}

async function listOpenCodeIntegrations() {
  const result = await opencodeApi('GET', '/api/integration');
  return Array.isArray(result && result.data) ? result.data : [];
}

async function getRawIntegration(id) {
  return (await listOpenCodeIntegrations()).find(x => x.id === id) || null;
}

async function providerSettingsSnapshot() {
  if (!which(BIN.opencode)) return { available: false, providers: shapeProviderSettings([]) };
  return { available: true, providers: shapeProviderSettings(await listOpenCodeIntegrations()) };
}

function shellQuoteArg(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function openClaudeSignInTerminal(remote) {
  if (remote) throw new Error('Opening Terminal only works on the Orchestrator host Mac.');
  if (process.platform !== 'darwin') throw new Error('Opening Terminal only works on a Mac.');
  const claudeBin = which(BIN.claude) || 'claude';
  const dir = path.join(DATA_DIR, 'terminal');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'claude-sign-in.command');
  fs.writeFileSync(file, [
    '#!/bin/bash',
    `${shellQuoteArg(claudeBin)} auth login`,
    'echo',
    'echo "When Claude Code is signed in, return to Orchestrator and click Connect existing Claude Code login."',
    'read -n 1 -s -r -p "Press any key to close this window."',
    '',
  ].join('\n'), { mode: 0o700 });
  try { fs.chmodSync(file, 0o700); } catch {}
  spawn('open', [file], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
}

async function providerApi(req, res, id, rest, remote) {
  const meta = getProviderMeta(id);
  if (!meta) return send(res, 404, { error: 'Provider not found.' });

  if (req.method === 'POST' && rest === 'connect/key') {
    const b = await readBody(req);
    const key = String(b.key || '').trim();
    if (!key) throw new Error('Paste an API key first.');
    const raw = await getRawIntegration(id);
    if (!raw || !(raw.methods || []).some(m => m.type === 'key')) {
      throw new Error(`${meta.name} does not accept an API key through OpenCode.`);
    }
    try { await opencodeApi('POST', `/api/integration/${encodeURIComponent(id)}/connect/key`, { key }); }
    catch (e) {
      throw new Error(cleanCliMessage(e.message).split(key).join('[redacted]') || 'Could not save the API key.');
    }
    return send(res, 200, { ok: true, ...(await providerSettingsSnapshot()) });
  }

  if (req.method === 'POST' && rest === 'connect/oauth') {
    const b = await readBody(req);
    const raw = await getRawIntegration(id);
    const method = (raw && raw.methods || []).find(m => m.type === 'oauth' && m.id === b.methodID);
    if (!method) throw new Error('That sign-in option is not available for this provider.');
    const started = await opencodeApi('POST', `/api/integration/${encodeURIComponent(id)}/connect/oauth`, { methodID: method.id });
    return send(res, 200, { attempt: started && started.data });
  }

  const oa = rest.match(/^oauth\/([A-Za-z0-9_-]+)(\/complete)?$/);
  if (oa) {
    const attemptID = oa[1], complete = !!oa[2];
    const endpoint = `/api/integration/${encodeURIComponent(id)}/connect/oauth/${encodeURIComponent(attemptID)}`;
    if (req.method === 'GET' && !complete) {
      const got = await opencodeApi('GET', endpoint);
      return send(res, 200, got && got.data);
    }
    if (req.method === 'POST' && complete) {
      const b = await readBody(req);
      const code = String(b.code || '').trim();
      if (!code) throw new Error('Paste the authorization code or redirect URL first.');
      await opencodeApi('POST', endpoint + '/complete', { code });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && !complete) {
      await opencodeApi('DELETE', endpoint);
      return send(res, 200, { ok: true });
    }
  }

  if (req.method === 'POST' && rest === 'connect/external') {
    const b = await readBody(req);
    const raw = await getRawIntegration(id);
    const method = (raw && raw.methods || []).find(m => m.type === 'external' && m.id === b.methodID);
    if (!method) throw new Error('That sign-in option is not available for this provider.');
    const alreadyConnected = (raw.connections || []).some(c => c.type === 'credential' && c.method === 'external');
    if (!alreadyConnected) {
      await opencodeApi('POST', `/api/integration/${encodeURIComponent(id)}/connect/external`, { methodID: method.id });
    }
    return send(res, 200, { ok: true, alreadyConnected, ...(await providerSettingsSnapshot()) });
  }

  if (req.method === 'POST' && id === 'claude-agent' && rest === 'terminal-signin') {
    return send(res, 200, openClaudeSignInTerminal(remote));
  }

  const cm = rest.match(/^connections\/([A-Za-z0-9_-]+)$/);
  if (req.method === 'DELETE' && cm) {
    const raw = await getRawIntegration(id);
    const credentialID = cm[1];
    if (!raw || !(raw.connections || []).some(c => c.type === 'credential' && c.id === credentialID)) {
      throw new Error('That connection no longer exists. Refresh and try again.');
    }
    await opencodeApi('DELETE', `/api/credential/${encodeURIComponent(credentialID)}`);
    return send(res, 200, { ok: true, ...(await providerSettingsSnapshot()) });
  }

  return send(res, 404, { error: 'Not found' });
}

// ---------- HTTP ----------
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('Bad JSON')); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

let PORT = 0;
async function handleRequest(req, res, remote = false) {
  // Only answer to this machine's names, or the private Tailscale address
  // (stops other websites reaching in through DNS rebinding).
  const host = req.headers.host || '';
  let hostUrl;
  try { hostUrl = new URL('http://' + host); } catch { return send(res, 403, { error: 'Forbidden' }); }
  const hostname = hostUrl.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (Number(hostUrl.port || 80) !== PORT || !allowedHostname(hostname)) return send(res, 403, { error: 'Forbidden' });
  const url = new URL(req.url, hostUrl);
  const p = url.pathname;

  if (remote && !remoteCookieOk(req)) {
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/' && url.searchParams.has('key')) {
      if (constantTimeEqual(url.searchParams.get('key') || '', remoteSecret())) {
        setRemoteCookie(res); res.writeHead(302, { Location: '/' }); res.end(); return;
      }
      return send(res, 401, remoteLockedPage(true), 'text/html; charset=utf-8');
    }
    if (p.startsWith('/api/')) return send(res, 401, { error: 'Remote access is locked. Open the private link from the Orchestrator host first.' });
    return send(res, 401, remoteLockedPage(false), 'text/html; charset=utf-8');
  }

  if (!p.startsWith('/api/')) {
    const file = p === '/' ? 'index.html' : p.slice(1);
    const full = path.join(PUBLIC_DIR, file);
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full)) return send(res, 404, 'Not found', 'text/plain');
    let content = fs.readFileSync(full);
    if (file === 'index.html') content = content.toString().replace('__TOKEN__', TOKEN);
    return send(res, 200, content, MIME[path.extname(full)] || 'application/octet-stream');
  }

  const token = req.headers['x-orch-token'] || url.searchParams.get('token');
  // A remote device that already unlocked keeps access across a server
  // restart (its cookie is durable; the local per-process token is not).
  if (token !== TOKEN && !(remote && remoteCookieOk(req))) return send(res, 401, { error: 'Unauthorized' });

  try {
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 1000\n\n');
      clients.add(res); req.on('close', () => clients.delete(res));
      return;
    }
    const m = p.match(/^\/api\/tasks\/([a-f0-9]+)(?:\/(\w+))?$/);
    const task = m ? findTask(m[1]) : null;
    if (m && !task) return send(res, 404, { error: 'Task not found' });
    const action = m && m[2];

    if (req.method === 'GET' && p === '/api/state') {
      return send(res, 200, {
        repos: state.repos, tasks: state.tasks.map(publicTask),
        tools: { claude: !!which(BIN.claude), codex: !!which(BIN.codex), opencode: !!which(BIN.opencode), gh: !!which(BIN.gh), git: !!which('git') },
        models: MODEL_CATALOG, providers: PROVIDERS, routes: state.routes,
        cloneDir: CLONE_DIR, platform: process.platform, localClient: !remote, remote: remoteState(),
      });
    }
    if (req.method === 'GET' && p === '/api/providers') return send(res, 200, await providerSettingsSnapshot());
    const pm = p.match(/^\/api\/providers\/([a-z0-9-]+)\/(.+)$/);
    if (pm) return await providerApi(req, res, pm[1], pm[2], remote);
    if (req.method === 'POST' && p === '/api/routes') {
      return send(res, 200, { routes: saveRoutes((await readBody(req)).routes) });
    }
    if (req.method === 'POST' && p === '/api/routes/reset') {
      return send(res, 200, { routes: saveRoutes(DEFAULT_ROUTES.map(r => ({ ...r }))) });
    }
    if (req.method === 'POST' && p === '/api/repos') return send(res, 200, await addLocalRepo((await readBody(req)).path));
    if (req.method === 'POST' && p === '/api/repos/clone') return send(res, 200, await cloneRepo((await readBody(req)).repo));
    const rm = p.match(/^\/api\/repos\/([a-f0-9]+)(?:\/(\w+))?$/);
    if (rm) {
      const repo = findRepo(rm[1]); if (!repo) return send(res, 404, { error: 'Repo not found' });
      if (req.method === 'GET' && rm[2] === 'branches') {
        const out = await git(repo.path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin');
        const names = [...new Set(out.split('\n').filter(Boolean).map(s => s.replace(/^origin\//, '')).filter(s => s !== 'HEAD' && s !== 'origin' && !s.startsWith('orch/')))];
        return send(res, 200, { branches: names, defaultBranch: repo.defaultBranch });
      }
      if (req.method === 'DELETE' && !rm[2]) {
        if (state.tasks.some(t => t.repoId === repo.id)) throw new Error('Delete this repository\'s tasks first.');
        state.repos = state.repos.filter(r => r.id !== repo.id); saveState(); broadcast('repos', state.repos);
        return send(res, 200, { ok: true });
      }
    }
    if (req.method === 'GET' && p === '/api/github/repos') {
      const out = await run('gh', ['repo', 'list', '--limit', '200', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner'], { timeout: 30000 });
      return send(res, 200, { repos: out.split('\n').filter(Boolean) });
    }
    if (req.method === 'POST' && p === '/api/tasks') {
      const b = await readBody(req);
      // New clients choose one model (and get one task). The legacy `agents`
      // array (Claude + Codex comparison) stays supported for existing clients.
      if (b.modelId || b.routeId) return send(res, 200, { tasks: [publicTask(await createTask(b))] });
      const agents = Array.isArray(b.agents) && b.agents.length ? b.agents : [b.agent];
      const created = [];
      for (const agent of agents) created.push(publicTask(await createTask({ ...b, agent })));
      return send(res, 200, { tasks: created });
    }
    if (task && req.method === 'GET' && action === 'log') {
      const l = live.get(task.id);
      return send(res, 200, { lines: l ? l.lines : loadLogLines(task.id) });
    }
    if (task && req.method === 'GET' && action === 'diff') return send(res, 200, await getDiff(task));
    if (task && req.method === 'POST' && action === 'message') {
      const b = await readBody(req);
      if (!b.prompt || !b.prompt.trim()) throw new Error('Write a message first.');
      if (!fs.existsSync(task.path)) throw new Error('The worktree folder is gone.');
      startAgent(task, b.prompt.trim(), true);
      return send(res, 200, publicTask(task));
    }
    if (task && req.method === 'POST' && action === 'stop') return send(res, 200, { stopped: stopTask(task) });
    if (task && req.method === 'POST' && action === 'pr') return send(res, 200, publicTask(await pushAndPr(task, await readBody(req))));
    if (task && req.method === 'POST' && action === 'open') {
      if (remote) return send(res, 403, { error: 'Opening a folder or editor only works on the Orchestrator host Mac.' });
      openPath(task.path, (await readBody(req)).app); return send(res, 200, { ok: true });
    }
    if (task && req.method === 'POST' && action === 'rename') {
      const b = await readBody(req); if (b.title && b.title.trim()) { task.title = b.title.trim(); taskChanged(task); }
      return send(res, 200, publicTask(task));
    }
    if (task && req.method === 'DELETE' && !action) { await deleteTask(task, url.searchParams.get('deleteBranch') === '1'); return send(res, 200, { ok: true }); }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
}
function requestListener(remote) {
  return (req, res) => {
    handleRequest(req, res, remote).catch(e => {
      console.error('Request failed:', e);
      try {
        if (!res.headersSent) send(res, 500, { error: 'Internal server error' });
        else if (!res.writableEnded) res.end();
      } catch {}
    });
  };
}
const server = http.createServer(requestListener(false));

// ---------- start and stop ----------
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return; shuttingDown = true;
  for (const t of state.tasks) {
    const l = live.get(t.id);
    if (l && l.proc) { stopTask(t); t.status = 'stopped'; t.note = 'Stopped when the app quit. Send a follow-up to continue.'; }
  }
  try { saveStateNow(); } catch {}
  for (const res of clients) { try { res.end(); } catch {} }
  if (remoteRetry) clearTimeout(remoteRetry);
  if (remoteServer) remoteServer.close();
  server.close();
  setTimeout(() => process.exit(0), 400);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGHUP', shutdown);
if (args.includes('--exit-with-stdin')) { process.stdin.on('end', shutdown); process.stdin.on('error', shutdown); process.stdin.resume(); }

loadState();
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000).unref();
// Reuse the port from last time when it's free (keeps window settings), otherwise take any free one.
const PORT_FILE = path.join(DATA_DIR, 'port');
let lastPort = 0;
try { lastPort = Number(fs.readFileSync(PORT_FILE, 'utf8')) || 0; } catch {}
function listen(port) {
  const onError = e => {
    if (e.code === 'EADDRINUSE' && port !== 0 && !argPort) return listen(0);
    console.error(e.message); process.exit(1);
  };
  server.once('error', onError);
  server.listen(port, '127.0.0.1', () => {
    server.removeListener('error', onError);
    PORT = server.address().port;
    if (!argPort) { try { fs.writeFileSync(PORT_FILE, String(PORT)); } catch {} }
    const url = `http://127.0.0.1:${PORT}/`;
    console.log(`ORCH_READY ${url}`);
    if (args.includes('--open') && process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
    connectTailscale();
  });
}
listen(argPort || lastPort);
