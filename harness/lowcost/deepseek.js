'use strict';

// The only live adapter in the low-cost harness. It is deliberately narrow:
// one DeepSeek Flash coder request, no retries, no reviewers, no streaming,
// and no credential source other than the process environment.
//
// API key handling: the key is read from DEEPSEEK_API_KEY at construction,
// stored only in a private class field, sent only in the Authorization header,
// and redacted from any adapter error message. It is never returned, logged,
// serialized into checkpoint/call-log state, or accepted as a CLI argument.

const API_URL = 'https://api.deepseek.com/chat/completions';
const INTERNAL_MODEL_ID = 'deepseek/deepseek-flash';
const API_MODEL_ID = 'deepseek-flash';
const LIVE_EFFORT = 'low';
const MAX_LIVE_CALLS = 1;
const MAX_OUTPUT_TOKENS = 393216;

function finiteNonNegative(value) {
  return Number.isFinite(value) && value >= 0;
}

function livePolicyProblems(project) {
  const problems = [];
  const budgets = project && project.budgets ? project.budgets : {};
  if (budgets.maxCalls !== MAX_LIVE_CALLS) {
    problems.push(`live mode requires budgets.maxCalls === ${MAX_LIVE_CALLS}`);
  }
  if (project.maxFixAttempts !== 1) {
    problems.push('live mode requires maxFixAttempts === 1 (no retries)');
  }
  if (!project.review || project.review.mode !== 'none') {
    problems.push('live mode requires review.mode === "none" (no reviewer calls)');
  }
  if (project.independentExpectedResults !== null) {
    problems.push('live mode requires independentExpectedResults === null (no oracle calls)');
  }
  if (!Number.isFinite(budgets.maxEstimatedSpendUsd) || budgets.maxEstimatedSpendUsd < 0) {
    problems.push('live mode requires a configured budgets.maxEstimatedSpendUsd spend cap');
  }
  const price = project.pricing && project.pricing[INTERNAL_MODEL_ID];
  if (!price || !finiteNonNegative(price.inputUsdPerMillion)
    || !finiteNonNegative(price.cachedInputUsdPerMillion)
    || !finiteNonNegative(price.outputUsdPerMillion)) {
    problems.push(`live mode requires a complete price table for ${INTERNAL_MODEL_ID}: inputUsdPerMillion (uncached), cachedInputUsdPerMillion, and outputUsdPerMillion`);
  }
  return problems;
}

function assertLivePolicy(project) {
  const problems = livePolicyProblems(project);
  if (!problems.length) return;
  const error = new Error(`Live mode policy is not satisfied: ${problems.join('; ')}.`);
  error.name = 'LivePolicyError';
  error.code = 'live_policy_violation';
  error.problems = problems;
  throw error;
}

function redact(text, secret) {
  let value = text === null || text === undefined ? '' : String(text);
  if (secret) value = value.split(secret).join('[redacted]');
  return value.length > 600 ? `${value.slice(0, 597)}...` : value;
}

function makeError(message, code, { secret = null } = {}) {
  const error = new Error(redact(message, secret));
  error.name = 'DeepSeekProviderError';
  error.code = code;
  return error;
}

// Convert the provider's usage to the harness shape. DeepSeek reports
// prompt_cache_hit_tokens and prompt_cache_miss_tokens separately; keep both
// explicit and do not invent a split when a future response omits it.
function normalizeDeepSeekUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!finiteNonNegative(raw.prompt_tokens) || !finiteNonNegative(raw.completion_tokens)) return null;
  const promptTokens = raw.prompt_tokens;
  const outputTokens = raw.completion_tokens;
  let cached = finiteNonNegative(raw.prompt_cache_hit_tokens)
    ? raw.prompt_cache_hit_tokens : null;
  if (cached === null && raw.prompt_tokens_details
    && finiteNonNegative(raw.prompt_tokens_details.cached_tokens)) {
    cached = raw.prompt_tokens_details.cached_tokens;
  }
  let uncached = finiteNonNegative(raw.prompt_cache_miss_tokens)
    ? raw.prompt_cache_miss_tokens : null;
  if (cached === null && uncached === null) {
    return { inputTokens: promptTokens, outputTokens };
  }
  if (cached !== null && uncached !== null) {
    return {
      inputTokens: promptTokens, outputTokens,
      cachedInputTokens: cached, uncachedInputTokens: uncached,
    };
  }
  if (cached !== null) {
    uncached = promptTokens - cached;
    if (uncached < 0) return { inputTokens: promptTokens, outputTokens };
  } else {
    cached = promptTokens - uncached;
    if (cached < 0) return { inputTokens: promptTokens, outputTokens };
  }
  return {
    inputTokens: promptTokens, outputTokens,
    cachedInputTokens: cached, uncachedInputTokens: uncached,
  };
}

class DeepSeekProvider {
  #apiKey;
  #transport;
  #timeoutMs;

  constructor({
    live = false,
    apiKey = process.env.DEEPSEEK_API_KEY,
    transport = null,
    timeoutMs = 120000,
  } = {}) {
    if (live !== true) {
      throw makeError(
        'The live DeepSeek provider requires explicit opt-in (live: true); mock mode remains the default.',
        'live_opt_in_required',
      );
    }
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
      throw makeError(
        'DEEPSEEK_API_KEY is not set. Export it in the process environment; never put it in a file or command argument.',
        'missing_api_key',
      );
    }
    if (transport !== null && typeof transport !== 'function') {
      throw makeError('DeepSeek transport must be a function when supplied.', 'invalid_transport');
    }
    const selectedTransport = transport
      || (typeof globalThis.fetch === 'function'
        ? (url, init) => globalThis.fetch(url, init) : null);
    if (typeof selectedTransport !== 'function') {
      throw makeError('No fetch function is available for the live DeepSeek provider.', 'missing_transport');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw makeError('DeepSeek timeoutMs must be a positive number.', 'invalid_timeout');
    }
    this.#apiKey = apiKey.trim();
    this.#transport = selectedTransport;
    this.#timeoutMs = timeoutMs;
    this.live = true;
    this.callsMade = 0;
    this.maxCalls = MAX_LIVE_CALLS;
    this.availableModels = new Set([INTERNAL_MODEL_ID]);
  }

  async complete(request) {
    if (!request || typeof request !== 'object') {
      throw makeError('DeepSeek provider requires a request object.', 'invalid_request');
    }
    if (this.callsMade >= MAX_LIVE_CALLS) {
      throw makeError(
        `Live DeepSeek provider allows at most ${MAX_LIVE_CALLS} call; refusing another request.`,
        'live_call_limit',
      );
    }
    if (request.modelId !== INTERNAL_MODEL_ID) {
      throw makeError(
        `Live mode only permits ${INTERNAL_MODEL_ID} (DeepSeek Flash); refusing ${String(request.modelId)}.`,
        'model_not_allowed',
      );
    }
    if (request.role !== 'coder') {
      throw makeError(
        `Live mode only permits the single coder role; refusing role ${String(request.role)}.`,
        'role_not_allowed',
      );
    }
    if (request.effort !== undefined && request.effort !== null && request.effort !== LIVE_EFFORT) {
      throw makeError(
        `Live mode only permits the Flash coder's ${LIVE_EFFORT} effort; refusing ${String(request.effort)}.`,
        'effort_not_allowed',
      );
    }
    if (!Number.isInteger(request.maxOutputTokens)
      || request.maxOutputTokens < 1 || request.maxOutputTokens > MAX_OUTPUT_TOKENS) {
      throw makeError(
        `Live DeepSeek request needs a maxOutputTokens budget between 1 and ${MAX_OUTPUT_TOKENS}.`,
        'invalid_output_budget',
      );
    }
    if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
      throw makeError('Live DeepSeek request needs a non-empty string prompt.', 'invalid_prompt');
    }

    // Reserve the only allowed call before touching the network. A failed
    // transport attempt still consumes the attempt, so there is no retry.
    this.callsMade += 1;
    const body = {
      model: API_MODEL_ID,
      messages: [{ role: 'user', content: request.prompt }],
      max_tokens: request.maxOutputTokens,
      reasoning_effort: LIVE_EFFORT,
      response_format: { type: 'json_object' },
      stream: false,
    };
    const init = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.#apiKey}`,
      },
      body: JSON.stringify(body),
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(this.#timeoutMs);
    }

    let response;
    try {
      response = await this.#transport(API_URL, init);
    } catch (caught) {
      const name = caught && caught.name ? String(caught.name).slice(0, 80) : 'Error';
      const detail = caught && caught.message ? caught.message : String(caught);
      const error = makeError(
        `DeepSeek transport error (${name}): ${detail}`,
        'deepseek_transport_error',
        { secret: this.#apiKey },
      );
      if (caught && typeof caught.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(caught.code)) {
        error.networkCode = caught.code;
      }
      throw error;
    }
    if (!response || typeof response !== 'object') {
      throw makeError('DeepSeek transport returned no HTTP response.', 'deepseek_transport_error');
    }

    const status = Number.isInteger(response.status) ? response.status : null;
    const ok = typeof response.ok === 'boolean'
      ? response.ok : (status === null ? true : status >= 200 && status < 300);
    let text = null;
    let payload = null;
    let parseError = null;
    try {
      if (typeof response.text === 'function') {
        text = await response.text();
        try { payload = JSON.parse(text); }
        catch (error) { parseError = error; }
      } else if (typeof response.json === 'function') {
        payload = await response.json();
      } else {
        throw new Error('HTTP response has no text() or json() reader.');
      }
    } catch (caught) {
      const error = makeError(
        `DeepSeek response could not be read: ${caught && caught.message ? caught.message : caught}`,
        'deepseek_invalid_response',
        { secret: this.#apiKey },
      );
      throw error;
    }

    if (!ok) {
      const providerMessage = payload && payload.error
        ? (typeof payload.error === 'string' ? payload.error : payload.error.message)
        : (text || (parseError && parseError.message) || 'no response body');
      const error = makeError(
        `DeepSeek request failed with HTTP ${status === null ? 'error' : status}: ${providerMessage}`,
        `deepseek_http_${status === null ? 'error' : status}`,
        { secret: this.#apiKey },
      );
      const errorUsage = normalizeDeepSeekUsage(payload && payload.usage);
      if (errorUsage) error.usage = errorUsage;
      throw error;
    }
    if (parseError || !payload || typeof payload !== 'object') {
      throw makeError(
        `DeepSeek returned invalid JSON${parseError ? `: ${parseError.message}` : ''}.`,
        'deepseek_invalid_json',
        { secret: this.#apiKey },
      );
    }

    const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
    const content = choice && choice.message ? choice.message.content : null;
    const usage = normalizeDeepSeekUsage(payload.usage);
    if (typeof content !== 'string') {
      const error = makeError(
        'DeepSeek response did not include message content.',
        'deepseek_invalid_response',
        { secret: this.#apiKey },
      );
      if (usage) error.usage = usage;
      if (choice && choice.finish_reason) error.finishReason = choice.finish_reason;
      throw error;
    }
    return {
      content,
      usage: usage || undefined,
      usageSource: usage ? 'deepseek' : 'none',
      finishReason: choice.finish_reason || null,
      responseModel: typeof payload.model === 'string' ? payload.model : null,
    };
  }
}

module.exports = {
  DeepSeekProvider, normalizeDeepSeekUsage, livePolicyProblems, assertLivePolicy,
  API_URL, INTERNAL_MODEL_ID, API_MODEL_ID, LIVE_EFFORT, MAX_LIVE_CALLS,
};
