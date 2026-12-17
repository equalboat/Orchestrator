'use strict';

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

function git(dir, ...args) {
  return execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function gitResult(dir, ...args) {
  return spawnSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function repoInfo(repoDir) {
  const realDir = require('fs').realpathSync(path.resolve(repoDir));
  const top = require('fs').realpathSync(git(realDir, 'rev-parse', '--show-toplevel'));
  if (top !== realDir) {
    throw new Error(`repoDir must be the root of a Git working tree: ${realDir}`);
  }
  return {
    repoDir: realDir,
    head: git(realDir, 'rev-parse', 'HEAD'),
    tree: git(realDir, 'rev-parse', 'HEAD^{tree}'),
    branch: git(realDir, 'branch', '--show-current'),
    status: git(realDir, 'status', '--porcelain'),
  };
}

async function worktreeFingerprint(dir) {
  const root = path.resolve(dir);
  const hash = crypto.createHash('sha256');
  // Walk the whole worktree (including ignored files and submodule files) so
  // check evidence cannot be reused after an input a check reads has changed.
  // Git metadata (.git) is deliberately excluded.
  async function walk(relative) {
    const absolute = relative ? path.join(root, relative) : root;
    let entries;
    try { entries = await fsp.readdir(absolute, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(absolute, entry.name);
      if (entry.isSymbolicLink()) {
        hash.update(childRelative);
        hash.update('\0link:');
        hash.update(await fsp.readlink(full));
        hash.update('\0');
        continue;
      }
      if (entry.isDirectory()) {
        await walk(childRelative);
        continue;
      }
      hash.update(childRelative);
      hash.update('\0');
      if (entry.isFile()) {
        hash.update('file:');
        hash.update(await fsp.readFile(full));
      } else {
        hash.update('other:');
      }
      hash.update('\0');
    }
  }
  await walk('');
  return hash.digest('hex');
}

function changedFiles(dir, baseCommit) {
  const tracked = git(dir, 'diff', '--name-only', '-z', baseCommit).split('\0').filter(Boolean);
  const untracked = git(dir, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  return [...new Set([...tracked, ...untracked])].sort();
}

function branchExists(dir, branch) {
  return gitResult(dir, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`).status === 0;
}

function currentBranch(dir) {
  return git(dir, 'branch', '--show-current');
}

module.exports = {
  git, gitResult, repoInfo, worktreeFingerprint, changedFiles, branchExists, currentBranch,
};
