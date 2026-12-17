'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { GuardBlocked } = require('./guards');

class WriterLease {
  constructor(root, store, lease) {
    this.root = path.resolve(root);
    this.store = store;
    this.lease = lease;
  }

  async write(relativePath, content) {
    // Re-check the authoritative lease before each write so a lost or expired
    // lease blocks instead of writing anyway.
    await this.store.assertWriter({ taskId: this.lease.taskId, leaseId: this.lease.leaseId });
    const body = String(relativePath);
    if (body.includes('\0')) {
      throw new GuardBlocked('path_outside_workspace', 'Refusing a path containing a null byte.');
    }
    const normalized = body.replace(/\\/g, '/');
    if (path.isAbsolute(normalized)) {
      throw new GuardBlocked('path_outside_workspace', `Refusing to write outside the workspace: ${relativePath}`);
    }
    const full = path.resolve(this.root, normalized);
    if (full !== this.root && !full.startsWith(this.root + path.sep)) {
      throw new GuardBlocked('path_outside_workspace', `Refusing to write outside the workspace: ${relativePath}`);
    }
    // Reject a final symlink, then canonicalize the nearest existing ancestor.
    // This catches ./tests/..., case variants on macOS, and in-repo symlinks
    // that point at protected or outside directories.
    try {
      const existing = await fsp.lstat(full);
      if (existing.isSymbolicLink()) {
        throw new GuardBlocked('path_symlink_blocked', `Refusing to write through a symlink: ${relativePath}`);
      }
      if (existing.isDirectory()) {
        throw new GuardBlocked('path_not_file', `Refusing to write to a directory: ${relativePath}`);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    let cursor = full;
    let existing = false;
    while (cursor !== this.root && cursor !== path.dirname(cursor)) {
      try { await fsp.lstat(cursor); existing = true; break; }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      cursor = path.dirname(cursor);
    }
    if (!existing) cursor = this.root;
    const rootReal = await fsp.realpath(this.root);
    const ancestorReal = await fsp.realpath(cursor);
    if (ancestorReal !== rootReal && !ancestorReal.startsWith(rootReal + path.sep)) {
      throw new GuardBlocked('path_outside_workspace',
        `Refusing to write through a symlink outside the workspace: ${relativePath}`);
    }
    const canonicalRelative = path.relative(
      rootReal, path.resolve(ancestorReal, path.relative(cursor, full)),
    );
    const segments = canonicalRelative.split(path.sep).map(segment => segment.toLowerCase());
    if (this.lease.role === 'builder') {
      if (['tests', 'test', '.harness', '.git'].includes(segments[0])) {
        throw new GuardBlocked('test_edit_forbidden', `The builder may not edit tests or harness state: ${relativePath}`);
      }
    } else if (this.lease.role === 'financial_verifier') {
      if (!(segments[0] === 'tests' && segments[1] === 'expected' && segments.length >= 3)) {
        throw new GuardBlocked('write_scope_denied',
          `The financial verifier may only write tests/expected/, not ${relativePath}.`);
      }
    } else {
      throw new GuardBlocked('write_scope_denied', `${this.lease.role} is not allowed to write files.`);
    }
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
    return canonicalRelative.split(path.sep).join('/');
  }
}

class GuardedWorkspace {
  constructor({ root, store }) {
    this.root = path.resolve(root);
    this.store = store;
  }

  async withWriter({ taskId, runId, role }, fn) {
    const lease = await this.store.acquireWriter({ taskId, runId, role });
    const writer = new WriterLease(this.root, this.store, lease);
    try {
      return await fn(writer);
    } finally {
      await this.store.releaseWriter({ taskId, leaseId: lease.leaseId });
    }
  }

  async writeAs(actor, relativePath, content) {
    return this.withWriter(actor, writer => writer.write(relativePath, content));
  }
}

module.exports = { GuardedWorkspace, WriterLease };
