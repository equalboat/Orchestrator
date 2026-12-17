'use strict';

// Deterministic routing policy for the first Twillor harness slice. The router
// prompt explains the policy; this module is what actually chooses and validates.
// It deliberately does not infer a default effort. "Provider default" is sent
// as "no effort suffix" so the harness never quietly raises the effort.

const { getModel } = require('../model-catalog');

const ROUTES = Object.freeze({
  routineCoding: Object.freeze({
    role: 'builder',
    label: 'Routine coding',
    displayName: 'DeepSeek V4.1 Flash 1214',
    modelId: 'deepseek/deepseek-flash',
    preferredEffort: 'medium',
    allowProviderDefault: true,
  }),
  financialMath: Object.freeze({
    role: 'financial_verifier',
    label: 'Financial, tax, accounting, and planning math',
    displayName: 'Gemini 4 Neon',
    modelId: 'google/gemini-4-neon',
    preferredEffort: 'high',
    allowProviderDefault: false,
  }),
  independentReview: Object.freeze({
    role: 'reviewer',
    label: 'Independent review',
    displayName: 'Claude Sonnet 5.5',
    modelId: 'claude-agent/sonnet',
    preferredEffort: null,
    allowProviderDefault: true,
  }),
});

function planRoute(routeName, { availableModels } = {}) {
  const route = ROUTES[routeName];
  if (!route) {
    return { ok: false, code: 'unknown_route', message: `Unknown harness route: ${routeName}` };
  }
  const model = getModel(route.modelId);
  if (!model) {
    return {
      ok: false, code: 'model_not_configured',
      message: `Configured model ${route.modelId} is missing from the model catalog; no substitute selected.`,
    };
  }
  const available = availableModels instanceof Set ? availableModels : new Set(availableModels || []);
  if (!available.has(route.modelId)) {
    return {
      ok: false, code: 'model_unavailable', modelId: route.modelId,
      message: `Configured model ${route.modelId} is unavailable; no substitute selected.`,
    };
  }

  let effort = null;
  let effortSource = 'provider-default';
  if (route.preferredEffort) {
    if (model.efforts.includes(route.preferredEffort)) {
      effort = route.preferredEffort;
      effortSource = 'preferred';
    } else if (!route.allowProviderDefault) {
      return {
        ok: false, code: 'effort_unavailable', modelId: route.modelId,
        message: `${model.name} does not offer the configured ${route.preferredEffort} effort; no substitute selected.`,
      };
    }
  }

  return {
    ok: true, route: routeName, role: route.role, label: route.label,
    modelId: route.modelId, displayName: route.displayName || model.name,
    effort, effortSource,
  };
}

module.exports = { ROUTES, planRoute };
