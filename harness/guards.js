'use strict';

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

// Policy bound, not a default. The constructor may lower it but never raise it.
const MAX_ACTIVE_HARNESS_PRS = 3;

class GuardBlocked extends Error {
  constructor(code, message, evidence = null) {
    super(message);
    this.name = 'GuardBlocked';
    this.code = code;
    this.evidence = evidence;
  }
}

// These capabilities are the authority boundary. Role prompts do not grant
// permissions; every guarded operation calls this table.
const ROLE_CAPABILITIES = Object.freeze({
  router: Object.freeze({ write: false, push: false, publish: false, merge: false }),
  financial_verifier: Object.freeze({ write: true, push: false, publish: false, merge: false }),
  builder: Object.freeze({ write: true, push: false, publish: false, merge: false }),
  reviewer: Object.freeze({ write: false, push: false, publish: false, merge: false }),
  release: Object.freeze({ write: false, push: true, publish: true, merge: true }),
});

function assertCapability(role, capability) {
  const caps = ROLE_CAPABILITIES[role];
  if (!caps) throw new GuardBlocked('unknown_role', `Unknown role: ${role}`);
  if (!caps[capability]) {
    throw new GuardBlocked(`role_${capability}_denied`, `${role} is not allowed to ${capability}.`);
  }
}

function emptyGuardState() {
  return { version: 1, activePrs: {}, writers: {} };
}

function validateGuardState(state) {
  if (!state || state.version !== 1
    || !state.activePrs || typeof state.activePrs !== 'object' || Array.isArray(state.activePrs)
    || !state.writers || typeof state.writers !== 'object' || Array.isArray(state.writers)) {
    throw new GuardBlocked('guard_state_unreadable', 'Guard state has an unexpected shape; refusing to continue.');
  }
  return state;
}

class GuardStore {
  constructor({ file, maxActivePrs = 3 }) {
    if (!file) throw new Error('GuardStore requires a state file.');
    this.file = file;
    this.lockDir = file + '.lock';
    this.maxActivePrs = Math.max(1, Math.min(
      MAX_ACTIVE_HARNESS_PRS,
      Number.isInteger(maxActivePrs) ? maxActivePrs : MAX_ACTIVE_HARNESS_PRS,
    ));
  }

  async init() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const handle = await fsp.open(this.file, 'wx');
      await handle.writeFile(JSON.stringify(emptyGuardState(), null, 2));
      await handle.close();
    } catch (e) {
      if (e.code !== 'EEXIST') {
        throw new GuardBlocked('guard_state_unavailable', `Cannot initialize guard state: ${e.message}`);
      }
    }
  }

  async _acquireLock(timeoutMs = 5000) {
    const start = Date.now();
    for (;;) {
      try {
        await fsp.mkdir(this.lockDir);
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') {
          throw new GuardBlocked('guard_state_unavailable', `Cannot lock guard state: ${e.message}`);
        }
        if (Date.now() - start > timeoutMs) {
          throw new GuardBlocked('guard_state_unavailable', 'Timed out waiting for the guard lock; refusing to act.');
        }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
  }

  async _releaseLock() {
    try { await fsp.rmdir(this.lockDir); } catch {}
  }

  async _readState() {
    let raw;
    try { raw = await fsp.readFile(this.file, 'utf8'); }
    catch (e) {
      throw new GuardBlocked('guard_state_unavailable', `Cannot read guard state (${e.code || e.message}); refusing to act.`);
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw new GuardBlocked('guard_state_unreadable', 'Guard state is not valid JSON; refusing to act.'); }
    return validateGuardState(parsed);
  }

  async _writeState(state) {
    const tmp = this.file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2));
    await fsp.rename(tmp, this.file);
  }

  async _withState(fn) {
    await this._acquireLock();
    try {
      const state = await this._readState();
      const result = await fn(state);
      await this._writeState(state);
      return result;
    } finally {
      await this._releaseLock();
    }
  }

  async snapshot() {
    return this._withState(state => JSON.parse(JSON.stringify(state)));
  }

  // At most three active harness-created PRs across every run sharing this file.
  async reservePrSlot({ taskId, runId, role }) {
    assertCapability(role, 'publish');
    return this._withState(state => {
      if (state.activePrs[taskId]) {
        throw new GuardBlocked('active_pr_exists', `Task ${taskId} already owns an active harness PR slot.`);
      }
      const active = Object.keys(state.activePrs).length;
      if (active >= this.maxActivePrs) {
        throw new GuardBlocked('pr_limit_reached',
          `Refusing publish: ${active} active harness PRs already exist (limit ${this.maxActivePrs}).`);
      }
      state.activePrs[taskId] = { runId };
      return { taskId, runId };
    });
  }

  async releasePrSlot(taskId) {
    return this._withState(state => {
      if (!state.activePrs[taskId]) return false;
      delete state.activePrs[taskId];
      return true;
    });
  }

  // Only one writer may hold a task at a time. A stale or corrupt state blocks
  // both acquisition and every later write.
  async acquireWriter({ taskId, runId, role }) {
    assertCapability(role, 'write');
    return this._withState(state => {
      const current = state.writers[taskId];
      if (current) {
        throw new GuardBlocked('writer_conflict',
          `Task ${taskId} already has a writer (${current.role}, run ${current.runId}).`);
      }
      const leaseId = crypto.randomBytes(8).toString('hex');
      state.writers[taskId] = { role, runId, leaseId };
      return { taskId, runId, role, leaseId };
    });
  }

  async assertWriter({ taskId, leaseId }) {
    return this._withState(state => {
      const current = state.writers[taskId];
      if (!current || current.leaseId !== leaseId) {
        throw new GuardBlocked('writer_lease_lost', 'The writer lease is no longer active; refusing the write.');
      }
      return { ...current };
    });
  }

  async releaseWriter({ taskId, leaseId }) {
    return this._withState(state => {
      const current = state.writers[taskId];
      if (!current || current.leaseId !== leaseId) {
        throw new GuardBlocked('writer_lease_lost', 'Cannot release a writer lease that is not active.');
      }
      delete state.writers[taskId];
      return true;
    });
  }
}

function statusOfCheck(tests, name) {
  for (const status of ['passed', 'failed', 'skipped', 'notRun']) {
    if ((tests && Array.isArray(tests[status]) ? tests[status] : []).includes(name)) return status;
  }
  return 'notRun';
}

// The only release gate. Both publish and merge call it before any side effect.
function assertReleaseAllowed({ role, action, approval, requiredChecks, tests }) {
  if (action !== 'publish' && action !== 'merge') {
    throw new GuardBlocked('unknown_release_action', `Unknown release action: ${action}`);
  }
  assertCapability(role, action);
  if (!approval || approval.granted !== true || !approval.by) {
    throw new GuardBlocked('owner_approval_required', `${action} requires explicit owner approval.`);
  }
  if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) {
    throw new GuardBlocked('required_checks_not_defined', `${action} requires an explicit list of required checks.`);
  }
  const blocked = requiredChecks
    .map(name => ({ name, status: statusOfCheck(tests, name) }))
    .filter(item => item.status !== 'passed');
  if (blocked.length) {
    throw new GuardBlocked('required_check_not_passed',
      `Refusing ${action}: required checks are not all passing.`, blocked);
  }
}

async function publishDraft({
  store, github, taskId, runId, branch, baseBranch, title, body, issueRef,
  role, approval, requiredChecks, tests,
}) {
  assertReleaseAllowed({ role, action: 'publish', approval, requiredChecks, tests });
  if (!github || typeof github.listOpenPullRequests !== 'function') {
    throw new GuardBlocked('github_state_unavailable',
      'Cannot check existing harness PRs; refusing to publish without that state.');
  }
  let openPrs;
  try { openPrs = await github.listOpenPullRequests(); }
  catch (e) {
    throw new GuardBlocked('github_state_unavailable',
      `Cannot check existing harness PRs (${e.message}); refusing to publish.`);
  }
  if (!Array.isArray(openPrs)) {
    throw new GuardBlocked('github_state_unavailable',
      'GitHub returned an unreadable PR list; refusing to publish.');
  }
  const activeRemote = openPrs.filter(pr => pr
    && pr.harnessCreated === true && pr.state !== 'closed' && pr.state !== 'merged').length;
  if (activeRemote >= store.maxActivePrs) {
    throw new GuardBlocked('pr_limit_reached',
      `Refusing publish: GitHub already has ${activeRemote} active harness PRs (limit ${store.maxActivePrs}).`,
      { source: 'github', active: activeRemote, limit: store.maxActivePrs });
  }
  await store.reservePrSlot({ taskId, runId, role });
  try {
    return await github.createDraftPullRequest({ taskId, runId, branch, baseBranch, title, body, issueRef });
  } catch (e) {
    await store.releasePrSlot(taskId).catch(() => {});
    throw e;
  }
}

async function mergePullRequest({ github, role, approval, requiredChecks, tests, pullNumber }) {
  assertReleaseAllowed({ role, action: 'merge', approval, requiredChecks, tests });
  if (!github || typeof github.mergePullRequest !== 'function') {
    throw new GuardBlocked('merge_unavailable', 'No merge adapter is configured; refusing to merge.');
  }
  return github.mergePullRequest({ pullNumber, approval, role });
}

module.exports = {
  GuardBlocked, MAX_ACTIVE_HARNESS_PRS, ROLE_CAPABILITIES, assertCapability, assertReleaseAllowed,
  GuardStore, publishDraft, mergePullRequest, statusOfCheck,
};
