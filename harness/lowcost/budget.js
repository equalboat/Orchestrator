'use strict';

const { roundUsd } = require('./util');

// A live request is one user message plus the provider's chat framing. The
// content tokens cannot exceed the UTF-8 byte length for a byte-level BPE
// tokenizer; keep a fixed allowance for framing so the preflight is an upper
// bound rather than a typical-case average.
const LIVE_MESSAGE_OVERHEAD_TOKENS = 64;
const LIVE_TOKEN_BASIS = 'utf8-bytes-plus-framing';

const DEFAULT_BUDGETS = Object.freeze({
  maxCalls: 3,
  maxInputTokens: 16000,
  maxOutputTokens: 2000,
  maxElapsedMs: 120000,
  maxEstimatedSpendUsd: null,
});

class BudgetStop extends Error {
  constructor(cap, { used, limit, message, afterCall = false, reasonCode = null } = {}) {
    super(message || `Budget cap ${cap} would be exceeded (${used} used, limit ${limit}).`);
    this.name = 'BudgetStop';
    this.code = 'budget_exhausted';
    this.cap = cap;
    this.used = used;
    this.limit = limit;
    this.afterCall = afterCall;
    this.reasonCode = reasonCode;
  }
}

function emptyUsage() {
  return {
    calls: 0,
    callsByRole: {},
    // Provider-reported tokens, kept separate from fallback estimates.
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    cacheSplitReportedCalls: 0,
    cacheSplitUnreportedCalls: 0,
    // Used only when a provider does not report usage.
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    unmeasuredCalls: 0,
    // Spend is only estimated for models with a supplied price table.
    estimatedSpendUsd: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
    elapsedMs: 0,
  };
}

function normalizeUsage(usage) {
  const base = emptyUsage();
  if (!usage || typeof usage !== 'object') return base;
  for (const key of Object.keys(base)) {
    if (key === 'callsByRole') {
      base.callsByRole = usage.callsByRole && typeof usage.callsByRole === 'object'
        ? { ...usage.callsByRole } : {};
    } else if (Number.isFinite(usage[key])) {
      base[key] = usage[key];
    }
  }
  return base;
}

function finiteNonNegative(value) {
  return Number.isFinite(value) && value >= 0;
}

// Normalize provider-reported usage while preserving the cache-hit/cache-miss
// split when it is actually reported. A missing split stays null, never zero.
function normalizeMeasuredUsage(usage) {
  if (!usage || typeof usage !== 'object' || !finiteNonNegative(usage.outputTokens)) return null;
  const input = finiteNonNegative(usage.inputTokens) ? usage.inputTokens : null;
  let cached = finiteNonNegative(usage.cachedInputTokens) ? usage.cachedInputTokens : null;
  let uncached = finiteNonNegative(usage.uncachedInputTokens) ? usage.uncachedInputTokens : null;
  if (cached === null && uncached === null) {
    if (input === null) return null;
    return {
      inputTokens: input, outputTokens: usage.outputTokens,
      cachedInputTokens: null, uncachedInputTokens: null, cacheSplitReported: false,
    };
  }
  if (cached !== null && uncached !== null) {
    return {
      inputTokens: cached + uncached, outputTokens: usage.outputTokens,
      cachedInputTokens: cached, uncachedInputTokens: uncached, cacheSplitReported: true,
    };
  }
  if (input === null) return null;
  if (cached !== null) {
    uncached = input - cached;
    if (uncached < 0) return null;
  } else {
    cached = input - uncached;
    if (cached < 0) return null;
  }
  return {
    inputTokens: input, outputTokens: usage.outputTokens,
    cachedInputTokens: cached, uncachedInputTokens: uncached, cacheSplitReported: true,
  };
}

function validMeasuredUsage(usage) {
  return !!normalizeMeasuredUsage(usage);
}

function estimatedCallCost(tokens, price) {
  if (!price || !finiteNonNegative(price.inputUsdPerMillion)
    || !finiteNonNegative(price.outputUsdPerMillion)) return null;
  const cachePriced = tokens.cacheSplitReported
    && finiteNonNegative(tokens.cachedInputTokens)
    && finiteNonNegative(tokens.uncachedInputTokens)
    && finiteNonNegative(price.cachedInputUsdPerMillion);
  const inputTokens = finiteNonNegative(tokens.inputTokens) ? tokens.inputTokens : 0;
  const outputTokens = finiteNonNegative(tokens.outputTokens) ? tokens.outputTokens : 0;
  // With no cache split, or no cache rate, budget all input at the uncached
  // rate. This overestimates rather than silently claiming a cache discount.
  const cached = cachePriced ? tokens.cachedInputTokens : 0;
  const uncached = cachePriced ? tokens.uncachedInputTokens : inputTokens;
  let cost = (uncached / 1e6) * price.inputUsdPerMillion
    + (outputTokens / 1e6) * price.outputUsdPerMillion;
  if (cachePriced) cost += (cached / 1e6) * price.cachedInputUsdPerMillion;
  return roundUsd(cost);
}

class BudgetLedger {
  constructor({ caps, pricing = {}, usage = null, now = () => Date.now(), strictSpend = false }) {
    this.caps = { ...DEFAULT_BUDGETS, ...caps };
    this.pricing = pricing || {};
    this.now = now;
    this.strictSpend = !!strictSpend;
    this.usage = normalizeUsage(usage);
    this.segmentStart = this.now();
  }

  elapsedMs() {
    return this.usage.elapsedMs + Math.max(0, this.now() - this.segmentStart);
  }

  // Checkpoint a consistent snapshot without ending this live segment.
  exportUsage() {
    return {
      ...this.usage,
      callsByRole: { ...this.usage.callsByRole },
      elapsedMs: this.elapsedMs(),
    };
  }

  // Called immediately before every provider request, including retries.
  // Returns the maximum output budget the request may ask for.
  preflight({ role, modelId, promptBytes }) {
    const { caps, usage } = this;
    if (this.strictSpend && (!Number.isFinite(promptBytes) || promptBytes < 0)) {
      throw new BudgetStop('maxInputTokens', {
        used: null, limit: caps.maxInputTokens, role, reasonCode: 'estimate_missing',
        message: `Prompt token estimate is missing before ${role} call; refusing live mode without a bounded estimate.`,
      });
    }
    if (usage.calls + 1 > caps.maxCalls) {
      throw new BudgetStop('maxCalls', {
        used: usage.calls, limit: caps.maxCalls, role,
        message: `Call budget reached before ${role} call: ${usage.calls}/${caps.maxCalls}.`,
      });
    }
    // Mock mode keeps its historical average estimate. Live mode uses a
    // conservative upper bound: one token per input byte plus chat framing.
    const promptEstimate = this.strictSpend
      ? Math.max(1, Math.ceil(promptBytes) + LIVE_MESSAGE_OVERHEAD_TOKENS)
      : Math.max(1, Math.ceil(promptBytes / 4));
    const budgetedInput = usage.inputTokens + usage.estimatedInputTokens;
    if (budgetedInput + promptEstimate > caps.maxInputTokens) {
      throw new BudgetStop('maxInputTokens', {
        used: budgetedInput + promptEstimate, limit: caps.maxInputTokens, role,
        message: `Input token budget would be exceeded before ${role} call: ${budgetedInput + promptEstimate} estimated tokens > ${caps.maxInputTokens}.`,
      });
    }
    const budgetedOutput = usage.outputTokens + usage.estimatedOutputTokens;
    const remainingOutput = caps.maxOutputTokens - budgetedOutput;
    if (remainingOutput <= 0) {
      throw new BudgetStop('maxOutputTokens', {
        used: budgetedOutput, limit: caps.maxOutputTokens, role,
        message: `Output token budget reached before ${role} call: ${budgetedOutput}/${caps.maxOutputTokens}.`,
      });
    }
    if (this.elapsedMs() >= caps.maxElapsedMs) {
      throw new BudgetStop('maxElapsedMs', {
        used: Math.round(this.elapsedMs()), limit: caps.maxElapsedMs, role,
        message: `Elapsed time budget reached before ${role} call: ${Math.round(this.elapsedMs())}ms/${caps.maxElapsedMs}ms.`,
      });
    }
    const price = this.pricing[modelId];
    if (this.strictSpend) {
      if (!Number.isFinite(caps.maxEstimatedSpendUsd) || caps.maxEstimatedSpendUsd < 0) {
        throw new BudgetStop('maxEstimatedSpendUsd', {
          used: usage.estimatedSpendUsd, limit: caps.maxEstimatedSpendUsd, role,
          reasonCode: 'spend_cap_missing',
          message: `Live mode requires a configured spend cap before ${role} call; refusing the call.`,
        });
      }
      if (!price || !finiteNonNegative(price.inputUsdPerMillion)
        || !finiteNonNegative(price.cachedInputUsdPerMillion)
        || !finiteNonNegative(price.outputUsdPerMillion)) {
        throw new BudgetStop('maxEstimatedSpendUsd', {
          used: usage.estimatedSpendUsd, limit: caps.maxEstimatedSpendUsd, role,
          reasonCode: 'price_missing',
          message: `Live mode requires uncached, cached-input, and output prices for ${modelId}; refusing the call.`,
        });
      }
      if (!Number.isFinite(remainingOutput) || remainingOutput <= 0
        || !Number.isFinite(promptEstimate)) {
        throw new BudgetStop('maxEstimatedSpendUsd', {
          used: usage.estimatedSpendUsd, limit: caps.maxEstimatedSpendUsd, role,
          reasonCode: 'estimate_missing',
          message: `Live mode has no complete token/spend estimate for ${role}; refusing the call.`,
        });
      }
      // Worst case: every input token is uncached and the provider uses the
      // full remaining output allowance. Cached rates are never used here.
      const estimatedCost = estimatedCallCost({
        inputTokens: promptEstimate, outputTokens: remainingOutput,
      }, price);
      if (estimatedCost === null || !Number.isFinite(estimatedCost)) {
        throw new BudgetStop('maxEstimatedSpendUsd', {
          used: usage.estimatedSpendUsd, limit: caps.maxEstimatedSpendUsd, role,
          reasonCode: 'estimate_missing',
          message: `Live mode could not estimate the worst-case spend for ${role}; refusing the call.`,
        });
      }
      const worstCaseSpendUsd = roundUsd(usage.estimatedSpendUsd + estimatedCost);
      if (worstCaseSpendUsd > caps.maxEstimatedSpendUsd) {
        throw new BudgetStop('maxEstimatedSpendUsd', {
          used: worstCaseSpendUsd, limit: caps.maxEstimatedSpendUsd, role,
          reasonCode: 'cap_exceeded',
          message: `Estimated spend cap would be exceeded before ${role} call: worst case $${worstCaseSpendUsd} (${promptEstimate} input tokens at the uncached rate + ${remainingOutput} maximum output tokens) > $${caps.maxEstimatedSpendUsd}.`,
        });
      }
      return {
        promptTokenEstimate: promptEstimate, maxOutputTokens: remainingOutput,
        estimatedCostUsd: estimatedCost, worstCaseSpendUsd,
        tokenBasis: LIVE_TOKEN_BASIS,
      };
    }
    if (price && caps.maxEstimatedSpendUsd !== null && usage.unpricedCalls === 0
      && usage.unmeasuredCalls === 0) {
      const estimatedCost = estimatedCallCost({
        inputTokens: promptEstimate, outputTokens: remainingOutput,
      }, price);
      if (estimatedCost !== null
        && usage.estimatedSpendUsd + estimatedCost > caps.maxEstimatedSpendUsd) {
        throw new BudgetStop('maxEstimatedSpendUsd', {
          used: roundUsd(usage.estimatedSpendUsd + estimatedCost),
          limit: caps.maxEstimatedSpendUsd, role,
          message: `Estimated spend cap would be exceeded before ${role} call: $${roundUsd(usage.estimatedSpendUsd + estimatedCost)} > $${caps.maxEstimatedSpendUsd}.`,
        });
      }
      if (estimatedCost !== null) {
        return {
          promptTokenEstimate: promptEstimate, maxOutputTokens: remainingOutput,
          estimatedCostUsd: estimatedCost,
          worstCaseSpendUsd: roundUsd(usage.estimatedSpendUsd + estimatedCost),
        };
      }
    }
    return {
      promptTokenEstimate: promptEstimate, maxOutputTokens: remainingOutput,
      estimatedCostUsd: null,
    };
  }

  recordCall({ role, modelId, usage = null, fallbackInputTokens = 0, fallbackOutputTokens = 0 }) {
    this.usage.calls += 1;
    this.usage.callsByRole[role] = (this.usage.callsByRole[role] || 0) + 1;
    const measuredUsage = normalizeMeasuredUsage(usage);
    const measured = !!measuredUsage;
    let inputTokens;
    let outputTokens;
    if (measured) {
      inputTokens = measuredUsage.inputTokens;
      outputTokens = measuredUsage.outputTokens;
      this.usage.inputTokens += measuredUsage.inputTokens;
      this.usage.outputTokens += measuredUsage.outputTokens;
      if (measuredUsage.cacheSplitReported) {
        this.usage.cachedInputTokens += measuredUsage.cachedInputTokens;
        this.usage.uncachedInputTokens += measuredUsage.uncachedInputTokens;
        this.usage.cacheSplitReportedCalls += 1;
      } else {
        this.usage.cacheSplitUnreportedCalls += 1;
      }
    } else {
      inputTokens = Math.max(0, Math.ceil(fallbackInputTokens));
      outputTokens = Math.max(0, Math.ceil(fallbackOutputTokens));
      this.usage.estimatedInputTokens += inputTokens;
      this.usage.estimatedOutputTokens += outputTokens;
      this.usage.unmeasuredCalls += 1;
      this.usage.cacheSplitUnreportedCalls += 1;
    }
    const price = this.pricing[modelId];
    const cacheSplitReported = measured && measuredUsage.cacheSplitReported;
    const priceComplete = !!price
      && finiteNonNegative(price.inputUsdPerMillion)
      && finiteNonNegative(price.outputUsdPerMillion)
      && (!cacheSplitReported || finiteNonNegative(price.cachedInputUsdPerMillion));
    let costUsd = null;
    if (!priceComplete) {
      this.usage.unpricedCalls += 1;
    } else {
      const tokenUsage = {
        inputTokens, outputTokens,
        cachedInputTokens: measuredUsage ? measuredUsage.cachedInputTokens : null,
        uncachedInputTokens: measuredUsage ? measuredUsage.uncachedInputTokens : null,
        cacheSplitReported,
      };
      costUsd = estimatedCallCost(tokenUsage, price);
      this.usage.pricedCalls += 1;
      if (costUsd !== null) {
        this.usage.estimatedSpendUsd = roundUsd(this.usage.estimatedSpendUsd + costUsd);
      }
    }
    return {
      measured: measured ? 'provider' : 'estimated',
      inputTokens, outputTokens,
      cachedInputTokens: cacheSplitReported ? measuredUsage.cachedInputTokens : null,
      uncachedInputTokens: cacheSplitReported ? measuredUsage.uncachedInputTokens : null,
      cacheSplitReported: !!cacheSplitReported,
      priceKnown: priceComplete, costUsd,
    };
  }

  // A provider can report more than the preflight estimate. Stop any further
  // work when that happens; this is checked after every single call.
  postCallViolation() {
    const { caps, usage } = this;
    const checks = [
      ['maxCalls', usage.calls, caps.maxCalls],
      ['maxInputTokens', usage.inputTokens + usage.estimatedInputTokens, caps.maxInputTokens],
      ['maxOutputTokens', usage.outputTokens + usage.estimatedOutputTokens, caps.maxOutputTokens],
    ];
    for (const [cap, used, limit] of checks) {
      if (used > limit) {
        return { cap, used, limit, message: `Budget cap ${cap} exceeded by the last call: ${used}/${limit}.` };
      }
    }
    if (caps.maxEstimatedSpendUsd !== null
      && (this.strictSpend || (usage.unpricedCalls === 0 && usage.unmeasuredCalls === 0))
      && usage.estimatedSpendUsd > caps.maxEstimatedSpendUsd) {
      return {
        cap: 'maxEstimatedSpendUsd', used: usage.estimatedSpendUsd, limit: caps.maxEstimatedSpendUsd,
        message: `Estimated spend cap exceeded by the last call: $${usage.estimatedSpendUsd}/$${caps.maxEstimatedSpendUsd}.`,
      };
    }
    return null;
  }
}

function reportUsage(usage) {
  const normalized = normalizeUsage(usage);
  const spendComplete = normalized.unpricedCalls === 0 && normalized.unmeasuredCalls === 0;
  return {
    calls: normalized.calls,
    callsByRole: { ...normalized.callsByRole },
    elapsedMs: Math.round(normalized.elapsedMs),
    measured: {
      inputTokens: normalized.inputTokens,
      outputTokens: normalized.outputTokens,
      cachedInputTokens: normalized.cachedInputTokens,
      uncachedInputTokens: normalized.uncachedInputTokens,
      cacheSplitReportedCalls: normalized.cacheSplitReportedCalls,
      cacheSplitComplete: normalized.cacheSplitReportedCalls === normalized.calls,
    },
    estimated: {
      inputTokens: normalized.estimatedInputTokens,
      outputTokens: normalized.estimatedOutputTokens,
      spendUsd: normalized.estimatedSpendUsd,
      spendComplete,
      pricedCalls: normalized.pricedCalls,
    },
    unknown: {
      unmeasuredCalls: normalized.unmeasuredCalls,
      unpricedCalls: normalized.unpricedCalls,
      cacheSplitUnreportedCalls: normalized.cacheSplitUnreportedCalls,
    },
  };
}

module.exports = {
  BudgetLedger, BudgetStop, DEFAULT_BUDGETS, emptyUsage, normalizeUsage,
  reportUsage, validMeasuredUsage, normalizeMeasuredUsage, estimatedCallCost,
  LIVE_MESSAGE_OVERHEAD_TOKENS, LIVE_TOKEN_BASIS,
};
