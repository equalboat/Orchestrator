// Curated provider settings shown by the Orchestrator UI.
//
// The actual credentials are owned by OpenCode. The server reads and changes
// them through OpenCode's integration API, so there is one source of truth and
// no second copy of an API key in Orchestrator's state.

'use strict';

const PROVIDER_UI = [
  {
    id: 'openai', name: 'OpenAI', short: 'O',
    description: 'Sign in with ChatGPT for subscription access, or add an OpenAI API key.',
    docsUrl: 'https://platform.openai.com/api-keys', docsLabel: 'OpenAI API keys',
  },
  {
    id: 'claude-agent', name: 'Claude', short: 'C',
    description: 'Use the Claude Code login on this Mac for your Claude subscription.',
  },
  {
    id: 'google', name: 'Google Gemini', short: 'G',
    description: 'Add a Gemini API key from Google AI Studio.',
    docsUrl: 'https://aistudio.google.com/app/apikey', docsLabel: 'Google AI Studio',
  },
  {
    id: 'deepseek', name: 'DeepSeek', short: 'D',
    description: 'Add a DeepSeek API key.',
    docsUrl: 'https://platform.deepseek.com/api_keys', docsLabel: 'DeepSeek API keys',
  },
  {
    id: 'opencode-go', name: 'OpenCode Go', short: 'Go',
    description: 'Add the API key for your OpenCode Go subscription.',
    docsUrl: 'https://opencode.ai/console', docsLabel: 'OpenCode Console',
  },
  {
    id: 'opencode', name: 'OpenCode', short: 'OC',
    description: 'Sign in with your OpenCode account, or add an OpenCode API key.',
    docsUrl: 'https://opencode.ai/auth', docsLabel: 'OpenCode account',
  },
];

const BY_ID = new Map(PROVIDER_UI.map(p => [p.id, p]));

function getProviderMeta(id) {
  return BY_ID.get(id) || null;
}

function shapeProviderSettings(integrations) {
  const byId = new Map((Array.isArray(integrations) ? integrations : []).map(i => [i.id, i]));
  return PROVIDER_UI.map(ui => {
    const raw = byId.get(ui.id) || { id: ui.id, name: ui.name, methods: [], connections: [] };
    const methods = Array.isArray(raw.methods) ? raw.methods : [];
    const oauth = methods
      .filter(m => m.type === 'oauth' && !/\blegacy\b/i.test(m.label || ''))
      .map(m => ({ id: m.id, label: m.label || `Sign in with ${ui.name}` }));
    const external = methods
      .filter(m => m.type === 'external')
      .map(m => ({ id: m.id, label: m.label || `Connect ${ui.name}` }));
    const keyMethod = methods.find(m => m.type === 'key');
    const connections = (raw.connections || []).map(c => c.type === 'env'
      ? { type: 'env', id: '', label: c.name || 'Environment variable', method: 'env', status: c.status || null }
      : {
        type: 'credential', id: c.id, label: c.label || 'Account',
        method: c.method || 'credential', status: c.status || null,
      });
    return {
      id: ui.id, name: ui.name, short: ui.short, description: ui.description,
      docsUrl: ui.docsUrl || '', docsLabel: ui.docsLabel || '',
      key: keyMethod ? { label: keyMethod.label || `${ui.name} API key` } : null,
      oauth, external, connections,
    };
  });
}

module.exports = { PROVIDER_UI, getProviderMeta, shapeProviderSettings };
