// Curated model catalog and starter routes for the Orchestrator UI.
//
// OpenCode is the execution engine for every entry below. Its provider IDs map
// to the accounts already connected on this Mac: ChatGPT/Codex, Claude Code,
// OpenCode Go, and the Google and DeepSeek API keys. Effort names are the exact
// variant names accepted by `opencode run --model provider/model#variant`.
//
// Keep this list small and deliberate: it is a picker, not a dump of every
// model OpenCode can see. The full live list can be inspected with:
//   opencode models

'use strict';

const PROVIDERS = {
  openai: { name: 'OpenAI', account: 'ChatGPT / Codex plan' },
  'claude-agent': { name: 'Claude', account: 'Claude Code plan' },
  google: { name: 'Google', account: 'Gemini API key' },
  deepseek: { name: 'DeepSeek', account: 'DeepSeek API key' },
  'opencode-go': { name: 'OpenCode Go', account: 'OpenCode Go plan' },
};

const MODEL_CATALOG = [
  // OpenAI — available through the ChatGPT/Codex account connected to OpenCode.
  { id: 'openai/gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'openai/gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'openai/gpt-6.2-astra', name: 'GPT-6.2 Astra', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'openai/gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'openai', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },

  // Claude — the claude-agent provider uses the user's Claude Code login.
  { id: 'claude-agent/opus', name: 'Claude Opus 5.5', provider: 'claude-agent', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'claude-agent/sonnet', name: 'Claude Sonnet 5.5', provider: 'claude-agent', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'claude-agent/fable', name: 'Claude Fable 5.2', provider: 'claude-agent', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'claude-agent/haiku', name: 'Claude Haiku 5.5', provider: 'claude-agent', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },

  // Google — the key is connected directly through the Google provider.
  { id: 'google/gemini-4-neon', name: 'Gemini 4 Neon', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'google/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'google/gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'google', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash', provider: 'google', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },

  // DeepSeek — direct API key.
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', provider: 'deepseek', efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'deepseek/deepseek-flash', name: 'DeepSeek V4.1 Flash', provider: 'deepseek', efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },

  // OpenCode Go subscription.
  { id: 'opencode-go/gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'opencode-go/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', provider: 'opencode-go', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'opencode-go/glm-5.4', name: 'GLM-5.4', provider: 'opencode-go', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'opencode-go/glm-5.3', name: 'GLM-5.3', provider: 'opencode-go', efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
  { id: 'opencode-go/qwen4-max', name: 'Qwen4 Max', provider: 'opencode-go', efforts: ['none', 'low', 'high', 'xhigh'], defaultEffort: 'high' },
  { id: 'opencode-go/minimax-m4', name: 'MiniMax M4', provider: 'opencode-go', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { id: 'opencode-go/claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'opencode-go', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  { id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', provider: 'opencode-go', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  { id: 'opencode-go/deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash Fast', provider: 'opencode-go', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
];

// Starter routing table. Every row is editable in Settings → Model routing.
// The user's two examples are used verbatim for Orchestrator and for the
// finance/math/accounting/tax group.
const DEFAULT_ROUTES = [
  { id: 'orchestrator', name: 'Orchestrator', description: 'Plan work, choose agents, coordinate tasks', modelId: 'openai/gpt-6.3-astra', effort: 'max' },
  { id: 'architecture', name: 'Architecture & planning', description: 'Design systems and make technical decisions', modelId: 'openai/gpt-6.3-astra', effort: 'xhigh' },
  { id: 'implementation', name: 'Implementation', description: 'Build features, refactor, fix bugs', modelId: 'openai/gpt-6.3-astra', effort: 'high' },
  { id: 'debugging', name: 'Debugging', description: 'Trace failures and fix regressions', modelId: 'claude-agent/opus', effort: 'high' },
  { id: 'review', name: 'Code review', description: 'Review changes for correctness and risk', modelId: 'claude-agent/opus', effort: 'high' },
  { id: 'frontend', name: 'Frontend & UI', description: 'Interaction, layout, and browser work', modelId: 'claude-agent/sonnet', effort: 'high' },
  { id: 'backend', name: 'Backend & APIs', description: 'Services, data models, and integrations', modelId: 'deepseek/deepseek-v4-pro', effort: 'high' },
  { id: 'tests', name: 'Tests & QA', description: 'Write tests and verify behavior', modelId: 'claude-agent/sonnet', effort: 'high' },
  { id: 'devops', name: 'DevOps & release', description: 'Build, deploy, and release work', modelId: 'claude-agent/opus', effort: 'high' },
  { id: 'research', name: 'Research', description: 'Investigate APIs, tools, and approaches', modelId: 'google/gemini-4-neon', effort: 'high' },
  { id: 'financial', name: 'Financial analysis', description: 'Financial modeling and analysis', modelId: 'google/gemini-4-neon', effort: 'high' },
  { id: 'math', name: 'Math', description: 'Quantitative reasoning and proofs', modelId: 'google/gemini-4-neon', effort: 'high' },
  { id: 'accounting', name: 'Accounting', description: 'Bookkeeping, reporting, and controls', modelId: 'google/gemini-4-neon', effort: 'high' },
  { id: 'tax', name: 'Tax', description: 'Tax analysis and planning', modelId: 'google/gemini-4-neon', effort: 'high' },
  { id: 'quick', name: 'Quick edits', description: 'Small, low-risk changes', modelId: 'deepseek/deepseek-flash', effort: 'low' },
  { id: 'data', name: 'Data analysis', description: 'Explore datasets and write analysis code', modelId: 'deepseek/deepseek-v4-pro', effort: 'high' },
];

const byId = new Map(MODEL_CATALOG.map(m => [m.id, m]));

function getModel(id) {
  return byId.get(id) || null;
}

function isValidRoute(route) {
  const model = route && getModel(route.modelId);
  return !!model && model.efforts.includes(route.effort);
}

module.exports = { PROVIDERS, MODEL_CATALOG, DEFAULT_ROUTES, getModel, isValidRoute };
