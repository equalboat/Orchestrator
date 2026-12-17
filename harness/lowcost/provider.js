'use strict';

const { delay, sha256 } = require('./util');

function syntheticUsage(request, content) {
  const inputTokens = Math.max(1, Math.ceil(Buffer.byteLength(request.prompt || '') / 4));
  let serialized = '';
  if (typeof content === 'string') serialized = content;
  else if (content !== undefined) {
    try { serialized = JSON.stringify(content); } catch { serialized = String(content); }
  }
  const outputTokens = Math.max(1, Math.ceil(Buffer.byteLength(serialized) / 4));
  return { inputTokens, outputTokens };
}

// Deterministic in-memory stand-in for a provider. Handlers are supplied by
// tests/demos; no network or credentials are involved. `calls` includes the
// full prompt for test assertions, but the runner never writes that array to
// its logs or checkpoint.
class MockProvider {
  constructor({
    availableModels = ['deepseek/deepseek-flash', 'claude-agent/sonnet', 'google/gemini-4-neon'],
    handlers = {}, usageFor = null, latencyMs = 0,
  } = {}) {
    this.availableModels = new Set(availableModels);
    this.handlers = handlers;
    this.usageFor = usageFor;
    this.latencyMs = latencyMs;
    this.calls = [];
  }

  async complete(request) {
    this.calls.push({ ...request });
    if (!this.availableModels.has(request.modelId)) {
      const error = new Error(`Mock model unavailable: ${request.modelId}`);
      error.code = 'model_unavailable';
      throw error;
    }
    if (this.latencyMs) await delay(this.latencyMs);
    const handler = this.handlers[request.role];
    if (typeof handler !== 'function') {
      throw new Error(`No mock handler for role ${request.role}.`);
    }
    const callNumber = this.calls.filter(call => call.role === request.role).length;
    const content = await handler(request, callNumber);
    let usage = this.usageFor ? this.usageFor(request, content) : undefined;
    if (usage === undefined) usage = syntheticUsage(request, content);
    return { content, usage, usageSource: usage === null ? 'none' : 'mock' };
  }
}

// CLI-friendly provider: JSON script of {content, usage?} responses per role.
function createScriptedMockProvider(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('Mock spec must be an object.');
  const availableModels = spec.availableModels || undefined;
  const responses = spec.responses;
  if (!responses || typeof responses !== 'object') {
    throw new Error('Mock spec.responses must be an object keyed by role.');
  }
  const counts = {};
  const handlers = {};
  for (const role of Object.keys(responses)) {
    handlers[role] = async request => {
      const queue = responses[role];
      const index = counts[role] || 0;
      const entry = Array.isArray(queue) ? queue[index] : (index === 0 ? queue : undefined);
      if (entry === undefined) throw new Error(`No scripted response left for role ${role}.`);
      counts[role] = index + 1;
      if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'content')) {
        return entry.content;
      }
      return entry;
    };
  }
  const usageFor = (request, content) => {
    const queue = responses[request.role];
    const index = (counts[request.role] || 1) - 1;
    const entry = Array.isArray(queue) ? queue[index] : (index === 0 ? queue : undefined);
    if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'usage')) {
      return entry.usage;
    }
    return undefined;
  };
  return new MockProvider({
    availableModels, handlers, usageFor, latencyMs: spec.latencyMs || 0,
  });
}

module.exports = { MockProvider, syntheticUsage, createScriptedMockProvider };
