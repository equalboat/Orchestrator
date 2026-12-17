'use strict';

const fs = require('fs');
const path = require('path');
const {
  normalizeRelativePath, normalizeAllowedPattern, nonEmptyString, stableStringify, sha256,
  isSensitivePath,
} = require('./util');
const { DEFAULT_BUDGETS } = require('./budget');

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'invalid_config';
  }
}

function fail(message) {
  throw new ConfigError(message);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label} has unknown field: ${key}`);
  }
}

function wholeNumber(value, label, { min, max }) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function boundedString(value, label, { max, required = true }) {
  if (typeof value !== 'string') fail(`${label} must be a string.`);
  if (required && value.trim().length === 0) fail(`${label} must not be empty.`);
  if (value.length > max) fail(`${label} must be at most ${max} characters.`);
  return value;
}

function normalizeAllowedPaths(input, label = 'allowedPaths') {
  if (!Array.isArray(input) || input.length === 0 || input.length > 32) {
    fail(`${label} must be a non-empty array of at most 32 path patterns.`);
  }
  const output = [];
  for (const item of input) {
    try {
      const pattern = normalizeAllowedPattern(item);
      if (!output.includes(pattern)) output.push(pattern);
    } catch (error) {
      fail(`${label}: ${error.message}`);
    }
  }
  return output;
}

function normalizeChecks(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 20) {
    fail('checks must be a non-empty array of at most 20 checks.');
  }
  const names = new Set();
  return input.map((raw, index) => {
    const label = `checks[${index}]`;
    if (!isPlainObject(raw)) fail(`${label} must be an object.`);
    rejectUnknownKeys(raw, ['name', 'command', 'timeoutMs', 'successIncludes'], label);
    const name = boundedString(raw.name, `${label}.name`, { max: 64 });
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      fail(`${label}.name may only contain letters, digits, dots, underscores, and hyphens.`);
    }
    if (names.has(name)) fail(`Duplicate check name: ${name}`);
    names.add(name);
    if (!Array.isArray(raw.command) || raw.command.length < 2 || raw.command.length > 30
      || raw.command.some(part => typeof part !== 'string' || part.length === 0 || part.includes('\0'))) {
      fail(`${label}.command must be a fixed argument list starting with node and at least one argument.`);
    }
    if (raw.command[0] !== 'node') {
      fail(`${label}.command must start with "node"; only preconfigured Node checks are runnable in this slice.`);
    }
    for (const arg of raw.command.slice(1)) {
      if (/^--(?:permission|experimental-permission|allow-|deny-)/.test(arg)
        || /^--env-file(?:-if-exists)?(?:=|$)/.test(arg)
        || /^(?:--require|--import|--loader|--experimental-loader|-r)(?:=|$)/.test(arg)
        || /^--(?:inspect|debug)(?:-|$)/.test(arg)) {
        fail(`${label}.command cannot pass a sandbox or ambient-code flag: ${arg}`);
      }
    }
    if (!Array.isArray(raw.successIncludes) || raw.successIncludes.length === 0
      || raw.successIncludes.length > 30
      || raw.successIncludes.some(line => !nonEmptyString(line) || line.length > 300
        || line.includes('\n') || line.includes('\r'))) {
      fail(`${label}.successIncludes must be a non-empty list of required success lines.`);
    }
    return {
      name,
      command: [...raw.command],
      timeoutMs: raw.timeoutMs === undefined
        ? 15000 : wholeNumber(raw.timeoutMs, `${label}.timeoutMs`, { min: 100, max: 60000 }),
      successIncludes: [...raw.successIncludes],
    };
  });
}

function normalizeBudgets(input) {
  const raw = input === undefined ? {} : input;
  if (!isPlainObject(raw)) fail('budgets must be an object.');
  rejectUnknownKeys(raw, Object.keys(DEFAULT_BUDGETS), 'budgets');
  const merged = { ...DEFAULT_BUDGETS, ...raw };
  const budgets = {
    maxCalls: wholeNumber(merged.maxCalls, 'budgets.maxCalls', { min: 0, max: 10 }),
    maxInputTokens: wholeNumber(merged.maxInputTokens, 'budgets.maxInputTokens', { min: 1, max: 1000000 }),
    maxOutputTokens: wholeNumber(merged.maxOutputTokens, 'budgets.maxOutputTokens', { min: 1, max: 200000 }),
    maxElapsedMs: wholeNumber(merged.maxElapsedMs, 'budgets.maxElapsedMs', { min: 100, max: 86400000 }),
  };
  if (merged.maxEstimatedSpendUsd === null || merged.maxEstimatedSpendUsd === undefined) {
    budgets.maxEstimatedSpendUsd = null;
  } else if (!Number.isFinite(merged.maxEstimatedSpendUsd) || merged.maxEstimatedSpendUsd < 0) {
    fail('budgets.maxEstimatedSpendUsd must be a non-negative number or null.');
  } else {
    budgets.maxEstimatedSpendUsd = merged.maxEstimatedSpendUsd;
  }
  return budgets;
}

function normalizeReview(input) {
  if (input === undefined) return { mode: 'none', riskyPaths: [] };
  if (!isPlainObject(input)) fail('review must be an object.');
  rejectUnknownKeys(input, ['mode', 'riskyPaths'], 'review');
  const mode = input.mode || 'none';
  if (!['none', 'risky-paths'].includes(mode)) {
    fail('review.mode must be "none" or "risky-paths".');
  }
  if (mode === 'none') return { mode, riskyPaths: [] };
  return { mode, riskyPaths: normalizeAllowedPaths(input.riskyPaths, 'review.riskyPaths') };
}

function normalizeIndependentExpectedResults(input) {
  if (input === undefined || input === null) return null;
  if (!isPlainObject(input)) fail('independentExpectedResults must be an object or null.');
  rejectUnknownKeys(input, ['paths'], 'independentExpectedResults');
  return { paths: normalizeAllowedPaths(input.paths, 'independentExpectedResults.paths') };
}

function normalizePricing(input) {
  if (input === undefined || input === null) return {};
  if (!isPlainObject(input)) fail('pricing must be an object.');
  const pricing = {};
  for (const [modelId, raw] of Object.entries(input)) {
    if (!nonEmptyString(modelId)) fail('pricing keys must be non-empty model IDs.');
    if (!isPlainObject(raw)) fail(`pricing.${modelId} must be an object.`);
    rejectUnknownKeys(raw, [
      'inputUsdPerMillion', 'uncachedInputUsdPerMillion',
      'cachedInputUsdPerMillion', 'outputUsdPerMillion',
    ], `pricing.${modelId}`);
    let inputUsdPerMillion = raw.inputUsdPerMillion;
    if (raw.uncachedInputUsdPerMillion !== undefined) {
      if (inputUsdPerMillion !== undefined
        && inputUsdPerMillion !== raw.uncachedInputUsdPerMillion) {
        fail(`pricing.${modelId} cannot set conflicting inputUsdPerMillion and uncachedInputUsdPerMillion values.`);
      }
      inputUsdPerMillion = raw.uncachedInputUsdPerMillion;
    }
    if (!Number.isFinite(inputUsdPerMillion) || inputUsdPerMillion < 0) {
      fail(`pricing.${modelId}.inputUsdPerMillion (the uncached rate) must be a non-negative number.`);
    }
    if (!Number.isFinite(raw.outputUsdPerMillion) || raw.outputUsdPerMillion < 0) {
      fail(`pricing.${modelId}.outputUsdPerMillion must be a non-negative number.`);
    }
    const normalized = {
      inputUsdPerMillion,
      outputUsdPerMillion: raw.outputUsdPerMillion,
    };
    if (raw.cachedInputUsdPerMillion !== undefined) {
      if (!Number.isFinite(raw.cachedInputUsdPerMillion) || raw.cachedInputUsdPerMillion < 0) {
        fail(`pricing.${modelId}.cachedInputUsdPerMillion must be a non-negative number.`);
      }
      normalized.cachedInputUsdPerMillion = raw.cachedInputUsdPerMillion;
    }
    pricing[modelId] = normalized;
  }
  return pricing;
}

const PROJECT_KEYS = [
  'version', 'id', 'description', 'checks', 'allowedPaths', 'budgets', 'maxFixAttempts',
  'maxReadBytes', 'maxReadLines', 'maxCheckOutputBytes', 'maxContextBytes', 'review',
  'independentExpectedResults', 'pricing',
];

function validateProject(input) {
  if (!isPlainObject(input)) fail('Project config must be a JSON object.');
  rejectUnknownKeys(input, PROJECT_KEYS, 'project');
  if (input.version !== 1) fail('Project config version must be 1.');
  const id = boundedString(input.id, 'project.id', { max: 64 });
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    fail('project.id must contain lowercase letters, digits, and hyphens.');
  }
  const project = {
    version: 1,
    id,
    description: input.description === undefined ? '' : boundedString(input.description, 'description', { max: 500, required: false }),
    checks: normalizeChecks(input.checks),
    allowedPaths: normalizeAllowedPaths(input.allowedPaths),
    budgets: normalizeBudgets(input.budgets),
    maxFixAttempts: input.maxFixAttempts === undefined
      ? 2 : wholeNumber(input.maxFixAttempts, 'maxFixAttempts', { min: 1, max: 2 }),
    maxReadBytes: input.maxReadBytes === undefined
      ? 16384 : wholeNumber(input.maxReadBytes, 'maxReadBytes', { min: 256, max: 65536 }),
    maxReadLines: input.maxReadLines === undefined
      ? 200 : wholeNumber(input.maxReadLines, 'maxReadLines', { min: 5, max: 1000 }),
    maxCheckOutputBytes: input.maxCheckOutputBytes === undefined
      ? 16384 : wholeNumber(input.maxCheckOutputBytes, 'maxCheckOutputBytes', { min: 256, max: 262144 }),
    maxContextBytes: input.maxContextBytes === undefined
      ? 24000 : wholeNumber(input.maxContextBytes, 'maxContextBytes', { min: 1024, max: 131072 }),
    review: normalizeReview(input.review),
    independentExpectedResults: normalizeIndependentExpectedResults(input.independentExpectedResults),
    pricing: normalizePricing(input.pricing),
  };
  return project;
}

const TASK_KEYS = ['id', 'title', 'instructions', 'relevantFiles', 'oracle'];

function validateTask(input) {
  if (!isPlainObject(input)) fail('Task must be a JSON object.');
  rejectUnknownKeys(input, TASK_KEYS, 'task');
  const id = boundedString(input.id, 'task.id', { max: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) {
    fail('task.id may only contain letters, digits, dots, underscores, and hyphens, without "..".');
  }
  if (!Array.isArray(input.relevantFiles) || input.relevantFiles.length === 0 || input.relevantFiles.length > 16) {
    fail('task.relevantFiles must contain between 1 and 16 file ranges.');
  }
  const relevantFiles = input.relevantFiles.map((raw, index) => {
    const label = `task.relevantFiles[${index}]`;
    if (!isPlainObject(raw)) fail(`${label} must be an object.`);
    rejectUnknownKeys(raw, ['path', 'startLine', 'endLine'], label);
    let normalizedPath;
    try { normalizedPath = normalizeRelativePath(raw.path); }
    catch (error) { fail(`${label}.path: ${error.message}`); }
    if (isSensitivePath(normalizedPath)) {
      fail(`${label}.path may not point into protected metadata or dotenv files: ${normalizedPath}`);
    }
    const startLine = wholeNumber(raw.startLine, `${label}.startLine`, { min: 1, max: 1000000 });
    const endLine = wholeNumber(raw.endLine, `${label}.endLine`, { min: startLine, max: 1000000 });
    if (endLine - startLine + 1 > 400) fail(`${label} may span at most 400 lines.`);
    return { path: normalizedPath, startLine, endLine };
  });
  let oracle = null;
  if (input.oracle !== undefined && input.oracle !== null) {
    if (!isPlainObject(input.oracle)) fail('task.oracle must be an object.');
    rejectUnknownKeys(input.oracle, ['inputs', 'question'], 'task.oracle');
    if (!Object.prototype.hasOwnProperty.call(input.oracle, 'inputs')) fail('task.oracle.inputs is required.');
    let serialized;
    try { serialized = JSON.stringify(input.oracle.inputs); }
    catch { fail('task.oracle.inputs must be JSON serializable.'); }
    if (serialized === undefined || Buffer.byteLength(serialized) > 16000) {
      fail('task.oracle.inputs must serialize to at most 16000 bytes.');
    }
    oracle = {
      inputs: input.oracle.inputs,
      question: input.oracle.question === undefined
        ? '' : boundedString(input.oracle.question, 'task.oracle.question', { max: 1000, required: false }),
    };
  }
  return {
    id,
    title: boundedString(input.title, 'task.title', { max: 300 }),
    instructions: boundedString(input.instructions, 'task.instructions', { max: 6000 }),
    relevantFiles,
    oracle,
  };
}

function readJsonFile(file, label, maxBytes) {
  let stat;
  try { stat = fs.statSync(file); }
  catch (error) { fail(`Cannot read ${label} ${file}: ${error.message}`); }
  if (!stat.isFile()) fail(`${label} is not a regular file: ${file}`);
  if (stat.size > maxBytes) fail(`${label} is larger than ${maxBytes} bytes: ${file}`);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { fail(`${label} is not valid JSON: ${error.message}`); }
  return raw;
}

function loadProjectFile(file) {
  return validateProject(readJsonFile(path.resolve(file), 'project config', 256 * 1024));
}

function loadTaskFile(file) {
  return validateTask(readJsonFile(path.resolve(file), 'task', 128 * 1024));
}

function projectHash(project) {
  return sha256(stableStringify(project));
}

function taskHash(task) {
  return sha256(stableStringify(task));
}

module.exports = {
  ConfigError, validateProject, validateTask, loadProjectFile, loadTaskFile,
  projectHash, taskHash,
};
