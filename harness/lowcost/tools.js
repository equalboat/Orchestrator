'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const readline = require('readline');
const { GuardBlocked } = require('../guards');
const {
  normalizeRelativePath, normalizeAllowedPattern, matchesAny, isSensitivePath, sha256,
} = require('./util');

function countOccurrences(haystack, needle) {
  // Count overlapping occurrences too: an ambiguous edit must not slip through
  // just because two literal matches overlap.
  let count = 0;
  let from = 0;
  for (;;) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) return count;
    count += 1;
    from = found + 1;
  }
}

function insideRoot(root, full) {
  return full === root || full.startsWith(root + path.sep);
}

class ScopedWorkspace {
  constructor({
    root, allowedPaths, planMode = false, maxReadBytes = 16384, maxReadLines = 200,
  }) {
    this.root = fs.realpathSync(path.resolve(root));
    this.allowedPaths = (allowedPaths || []).map(normalizeAllowedPattern);
    this.planMode = !!planMode;
    this.maxReadBytes = maxReadBytes;
    this.maxReadLines = maxReadLines;
  }

  // Validate lexical scope and every existing path component. A symlink is
  // never followed, even when it happens to point back inside the workspace.
  async _resolve(relativePath, { forWrite = false } = {}) {
    let relative;
    try { relative = normalizeRelativePath(relativePath); }
    catch (error) { throw new GuardBlocked('path_invalid', error.message); }
    if (isSensitivePath(relative)) {
      throw new GuardBlocked('path_denied', `Refusing to access protected path: ${relative}`);
    }
    if (forWrite && !matchesAny(relative, this.allowedPaths)) {
      throw new GuardBlocked('path_not_allowed',
        `Refusing to write ${relative}: it is not in the project's allowedPaths.`);
    }
    const full = path.resolve(this.root, relative);
    if (!insideRoot(this.root, full)) {
      throw new GuardBlocked('path_outside_workspace', `Refusing a path outside the workspace: ${relative}`);
    }
    let cursor = this.root;
    for (const part of relative.split('/')) {
      cursor = path.join(cursor, part);
      let entry;
      try { entry = await fsp.lstat(cursor); }
      catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
      if (entry.isSymbolicLink()) {
        throw new GuardBlocked('path_symlink_blocked',
          `Refusing to access a symlinked path: ${relative}`);
      }
    }
    return { relative, full };
  }

  async readRange(relativePath, {
    startLine = 1, endLine = null, maxLines = this.maxReadLines, maxBytes = this.maxReadBytes,
  } = {}) {
    const { relative, full } = await this._resolve(relativePath);
    let stat;
    try { stat = await fsp.lstat(full); }
    catch (error) {
      if (error.code === 'ENOENT') throw new GuardBlocked('file_not_found', `File not found: ${relative}`);
      throw error;
    }
    if (!stat.isFile()) {
      throw new GuardBlocked('not_a_file', `Only regular files can be read: ${relative}`);
    }
    const readLimit = Math.max(1, Math.min(maxBytes, this.maxReadBytes));
    const requestedStart = Math.max(1, Number.isInteger(startLine) ? startLine : 1);
    const requestedEnd = Math.max(requestedStart, Number.isInteger(endLine)
      ? endLine : requestedStart + Math.max(1, maxLines) - 1);
    const spanMax = Math.max(1, Math.min(maxLines, this.maxReadLines));

    // Stream line by line so a requested range deep in a large file does not
    // require reading its prefix into memory or into maxReadBytes. The byte cap
    // applies to the returned selection, not to the skipped prefix.
    const stream = fs.createReadStream(full, { encoding: 'utf8' });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const pieces = [];
    let lineNumber = 0;
    let selectedCount = 0;
    let bytesUsed = 0;
    let actualEnd = requestedStart - 1;
    let truncated = false;
    let truncatedByBytes = false;
    try {
      for await (const line of lines) {
        lineNumber += 1;
        if (lineNumber < requestedStart) continue;
        if (lineNumber > requestedEnd) break;
        const lineBytes = Buffer.byteLength(line);
        const separatorBytes = selectedCount > 0 ? 1 : 0;
        if (bytesUsed + separatorBytes + lineBytes > readLimit) {
          truncated = true;
          truncatedByBytes = true;
          if (selectedCount === 0) {
            pieces.push(Buffer.from(line).subarray(0, readLimit).toString('utf8'));
            actualEnd = lineNumber;
            selectedCount = 1;
          }
          break;
        }
        pieces.push(line);
        bytesUsed += separatorBytes + lineBytes;
        selectedCount += 1;
        actualEnd = lineNumber;
        if (selectedCount >= spanMax) {
          if (lineNumber < requestedEnd) truncated = true;
          break;
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    const selected = pieces.join('\n');
    return {
      path: relative,
      startLine: requestedStart,
      endLine: actualEnd,
      requestedEndLine: requestedEnd,
      text: selected,
      truncated,
      truncatedByBytes,
      bytes: Buffer.byteLength(selected),
      totalBytes: stat.size,
      sha256: sha256(selected),
    };
  }

  async readFile(relativePath) {
    return this.readRange(relativePath, {
      startLine: 1, endLine: 1_000_000, maxLines: this.maxReadLines, maxBytes: this.maxReadBytes,
    });
  }

  _validateEdits(edits) {
    if (!Array.isArray(edits) || edits.length > 50) {
      throw new GuardBlocked('invalid_edits', 'The coder must return an array of at most 50 edits.');
    }
    for (const edit of edits) {
      if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
        throw new GuardBlocked('invalid_edits', 'Each edit must be an object with path, oldText, and newText.');
      }
      const keys = Object.keys(edit);
      if (keys.some(key => !['path', 'oldText', 'newText'].includes(key))) {
        throw new GuardBlocked('invalid_edits', 'An edit has an unknown field.');
      }
      if (typeof edit.path !== 'string' || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') {
        throw new GuardBlocked('invalid_edits', 'Each edit must have string path, oldText, and newText fields.');
      }
      if (edit.oldText.length === 0) {
        throw new GuardBlocked('invalid_edits', 'oldText must not be empty; whole-file replacement is not supported.');
      }
      if (Buffer.byteLength(edit.newText) > 200000) {
        throw new GuardBlocked('invalid_edits', 'newText is too large.');
      }
    }
  }

  // Exact-match edits: every oldText must occur exactly once across the
  // cumulative in-memory file contents. Nothing is written if any edit in the
  // batch fails validation.
  async applyEdits(edits) {
    this._validateEdits(edits);
    if (this.planMode) {
      throw new GuardBlocked('plan_mode_write_denied',
        'Plan mode is read-only; every file write is denied.',
        { paths: edits.map(edit => edit.path) });
    }
    if (edits.length === 0) return [];
    const files = new Map();
    for (const edit of edits) {
      const { relative, full } = await this._resolve(edit.path, { forWrite: true });
      let content = files.get(relative);
      if (content === undefined) {
        try {
          const stat = await fsp.lstat(full);
          if (!stat.isFile()) throw new GuardBlocked('not_a_file', `Only existing regular files can be edited: ${relative}`);
          content = await fsp.readFile(full, 'utf8');
        } catch (error) {
          if (error instanceof GuardBlocked) throw error;
          if (error.code === 'ENOENT') {
            throw new GuardBlocked('edit_file_missing', `Cannot edit a file that does not exist: ${relative}`);
          }
          throw error;
        }
      }
      const matches = countOccurrences(content, edit.oldText);
      if (matches === 0) {
        throw new GuardBlocked('edit_no_match',
          `Exact-match edit found no match in ${relative}.`, { path: relative });
      }
      if (matches > 1) {
        throw new GuardBlocked('edit_multiple_matches',
          `Exact-match edit is ambiguous in ${relative}: ${matches} matches.`, { path: relative, matches });
      }
      const at = content.indexOf(edit.oldText);
      files.set(relative, content.slice(0, at) + edit.newText + content.slice(at + edit.oldText.length));
    }
    for (const [relative, content] of files) {
      const { full } = await this._resolve(relative, { forWrite: true });
      await fsp.writeFile(full, content, 'utf8');
    }
    return [...files.keys()];
  }
}

module.exports = { ScopedWorkspace, countOccurrences };
