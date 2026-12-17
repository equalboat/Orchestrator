'use strict';

const crypto = require('crypto');
const path = require('path');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Deterministic JSON so a checkpoint hash does not depend on object key order.
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// Paths inside a repository always use forward slashes. This rejects absolute
// paths and traversal before any filesystem call sees them.
function normalizeRelativePath(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('Path must be a non-empty string.');
  }
  if (input.includes('\0')) throw new Error('Path must not contain a null byte.');
  const slashed = input.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`Path must be relative: ${input}`);
  }
  const normalized = path.posix.normalize(slashed);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path must stay inside the workspace: ${input}`);
  }
  if (normalized.split('/').includes('..')) {
    throw new Error(`Path must stay inside the workspace: ${input}`);
  }
  return normalized;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Small glob subset: *, ?, ** and a trailing /**. Deliberately not a general
// shell glob implementation.
function globToRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(char);
    }
  }
  return new RegExp(`${out}$`);
}

function normalizeAllowedPattern(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('An allowed path must be a non-empty string.');
  }
  const pattern = normalizeRelativePath(input);
  if (/^[*?/]+$/.test(pattern)) {
    throw new Error(`Allowed path is too broad: ${input}`);
  }
  if (pattern.split('/').includes('..')) {
    throw new Error(`Allowed path must stay inside the workspace: ${input}`);
  }
  return pattern;
}

function matchesPattern(relativePath, pattern) {
  return globToRegExp(pattern).test(relativePath);
}

function matchesAny(relativePath, patterns) {
  return (patterns || []).some(pattern => matchesPattern(relativePath, pattern));
}

function isSensitivePath(relativePath) {
  // macOS and default APFS volumes are case-insensitive. Treat case variants
  // of metadata and dotenv names as protected on every platform.
  const parts = relativePath.split('/').map(part => part.toLowerCase());
  return parts.some(part => part === '.git' || part === '.harness')
    || parts.some(part => part === '.env' || part.startsWith('.env.'));
}

// Conservative overlap test for the small glob subset used by this harness.
// It returns false only when a literal directory-span mismatch proves two
// patterns cannot name the same path. Ambiguous wildcard overlap returns true
// so safety policies (for example the independent-results oracle) fail closed.
function patternsMayOverlap(left, right) {
  const leftWild = /[*?]/.test(left);
  const rightWild = /[*?]/.test(right);
  if (!leftWild && !rightWild) return left === right;
  if (!leftWild) return matchesPattern(left, right);
  if (!rightWild) return matchesPattern(right, left);
  const leftParts = left.split('/');
  const rightParts = right.split('/');
  for (let i = 0; i < Math.min(leftParts.length, rightParts.length); i += 1) {
    const a = leftParts[i];
    const b = rightParts[i];
    if (/[*?]/.test(a) || /[*?]/.test(b)) return true;
    if (a !== b) return false;
  }
  return true;
}

function truncateText(text, maxBytes, marker = '\n… [truncated]') {
  const body = String(text ?? '');
  const bytes = Buffer.byteLength(body);
  if (bytes <= maxBytes) return body;
  const suffix = Buffer.byteLength(marker);
  const slice = Buffer.from(body).subarray(0, Math.max(0, maxBytes - suffix)).toString('utf8');
  return slice + marker;
}

// Error output is useful to the coder; a raw stack is not. Keep error-looking
// lines when there are any, otherwise a bounded tail.
function usefulErrorLines(output, { maxLines = 12, maxBytes = 1600 } = {}) {
  const lines = String(output || '')
    .split(/\r?\n/)
    .map(line => line.replace(/\s+$/, ''))
    .filter(Boolean);
  const notable = lines.filter(line =>
    /error|assert|expected|actual|fail|not ok|✖|×|ERR_|Cannot|timed out|not equal/i.test(line));
  const picked = (notable.length ? notable : lines).slice(0, maxLines);
  let text = picked.join('\n');
  if (Buffer.byteLength(text) > maxBytes) text = truncateText(text, maxBytes, '\n…');
  return text;
}

function safeFilename(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function roundUsd(value) {
  // Twelve decimal places preserves sub-cent synthetic test prices.
  return Math.round(value * 1e12) / 1e12;
}

module.exports = {
  sha256,
  stableStringify,
  normalizeRelativePath,
  normalizeAllowedPattern,
  matchesPattern,
  matchesAny,
  patternsMayOverlap,
  globToRegExp,
  isSensitivePath,
  truncateText,
  usefulErrorLines,
  safeFilename,
  delay,
  nonEmptyString,
  roundUsd,
};
