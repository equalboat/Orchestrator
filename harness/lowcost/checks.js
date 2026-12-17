'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { usefulErrorLines } = require('./util');

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

// Node's fs-read permission follows symlinks: allowing a directory also allows
// reading whatever a symlink inside it points to. Refuse checks when any
// symlink resolves outside the real worktree root. Symlinks that stay inside
// the root (for example node_modules/.bin links) are safe.
// `.git` directories are metadata and are skipped; a `.git` symlink itself is
// still checked because the symlink test runs before the directory skip.
function findSymlinkEscape(root) {
  const realRoot = fs.realpathSync(root);
  const insideRoot = candidate => candidate === realRoot || candidate.startsWith(realRoot + path.sep);
  function walk(dir, relative) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try { target = fs.realpathSync(full); }
        catch { return childRelative; }
        if (!insideRoot(target)) return childRelative;
        continue;
      }
      if (entry.isDirectory() && entry.name !== '.git') {
        const found = walk(full, childRelative);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(realRoot, '');
}

function writeLog(logFile, lines) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, lines.join('\n'), 'utf8');
}

// Run one preconfigured Node check in a read-only Node permission child.
// There is no shell and no free-form command path. The worktree is the only
// readable tree and must contain no symlink escaping its root; the environment
// is reduced to PATH, locale, and a throwaway HOME/TMPDIR.
function runConfiguredCheck({
  root, check, sandboxHome, logFile, timeoutMs = check.timeoutMs,
  maxContextOutputBytes = 16384, symlinksChecked = false,
}) {
  if (!Array.isArray(check.command) || check.command[0] !== 'node') {
    throw new Error('Only preconfigured Node check commands are supported.');
  }
  const realRoot = fs.realpathSync(root);
  const evidenceRequired = check.successIncludes || [];
  if (!symlinksChecked) {
    const symlink = findSymlinkEscape(realRoot);
    if (symlink) {
      const output = `Refusing to run check: the worktree contains a symlink (${symlink}); Node's read permission would follow it.`;
      writeLog(logFile, [
        `check: ${check.name}`,
        `command: ${check.command.join(' ')}`,
        'refused: symlink in check root',
        '',
        output,
      ]);
      return {
        name: check.name,
        command: check.command.join(' '),
        status: 'failed',
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: 0,
        evidencePassed: false,
        evidenceRequired,
        output,
        outputBytes: Buffer.byteLength(output),
        outputTruncated: false,
        blockedCode: 'check_root_symlink',
        blockedPath: symlink,
      };
    }
  }
  if (sandboxHome) fs.mkdirSync(sandboxHome, { recursive: true });
  const env = {
    PATH: process.env.PATH || '',
    HOME: sandboxHome,
    TMPDIR: sandboxHome,
    TMP: sandboxHome,
    TEMP: sandboxHome,
    LANG: process.env.LANG || 'C.UTF-8',
    TZ: 'UTC',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  const started = Date.now();
  const result = spawnSync(process.execPath, [
    '--permission', '--no-warnings', `--allow-fs-read=${realRoot}`,
    ...check.command.slice(1),
  ], {
    cwd: realRoot,
    env,
    encoding: 'utf8',
    timeout: Math.max(1, timeoutMs),
    killSignal: 'SIGKILL',
    maxBuffer: MAX_CAPTURE_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const durationMs = Date.now() - started;
  const timedOut = !!(result.error && result.error.code === 'ETIMEDOUT');
  const errorMessage = result.error
    ? `${timedOut ? 'check timed out' : 'check process error'}: ${result.error.message}` : '';
  const output = `${result.stdout || ''}${result.stderr || ''}${errorMessage ? `${errorMessage}\n` : ''}`
    .replace(/\r\n/g, '\n');
  const outputLines = new Set(output.split(/\r?\n/).map(line => line.trim()));
  const evidencePassed = evidenceRequired.length > 0
    && evidenceRequired.every(line => outputLines.has(line.trim()));
  const status = !result.error && result.status === 0 && evidencePassed ? 'passed' : 'failed';
  const outputBytes = Buffer.byteLength(output);
  if (logFile) {
    writeLog(logFile, [
      `check: ${check.name}`,
      `command: ${check.command.join(' ')}`,
      `exit: ${result.status === null ? 'none' : result.status}`,
      `signal: ${result.signal || 'none'}`,
      `timedOut: ${timedOut}`,
      `durationMs: ${durationMs}`,
      '',
      output,
    ]);
  }
  const excerpt = usefulErrorLines(output, {
    maxLines: 40, maxBytes: maxContextOutputBytes,
  });
  return {
    name: check.name,
    command: check.command.join(' '),
    status,
    exitCode: Number.isInteger(result.status) ? result.status : null,
    signal: result.signal || null,
    timedOut,
    durationMs,
    evidencePassed,
    evidenceRequired,
    output: excerpt,
    outputBytes,
    outputTruncated: outputBytes > Buffer.byteLength(excerpt),
  };
}

module.exports = { runConfiguredCheck, findSymlinkEscape, MAX_CAPTURE_BYTES };
