// The model providers of Pilot (SPEC.md "Providers"). claude and codex run their own agent SDKs; every "compat" id runs
// the one Pilot agent loop over the OpenAI-compatible Chat Completions API (compat.js). baseUrl is the default; the
// user can change it for local servers and Custom. key: required | optional | none. local: the server runs on this
// computer or LAN. keyUrl: the page where the user creates a key.
export const CATALOG = Object.freeze([
  { id: 'claude', name: 'Anthropic (Claude)', kind: 'claude', baseUrl: '', key: 'optional', local: false,
    keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'codex', name: 'OpenAI (ChatGPT, Codex)', kind: 'codex', baseUrl: '', key: 'optional', local: false,
    keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', name: 'Google Gemini', kind: 'compat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    key: 'required', local: false, keyUrl: 'https://aistudio.google.com/apikey' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'compat', baseUrl: 'https://openrouter.ai/api/v1', key: 'required',
    local: false, keyUrl: 'https://openrouter.ai/settings/keys' },
  { id: 'mistral', name: 'Mistral AI', kind: 'compat', baseUrl: 'https://api.mistral.ai/v1', key: 'required',
    local: false, keyUrl: 'https://console.mistral.ai/api-keys' },
  { id: 'xai', name: 'xAI (Grok)', kind: 'compat', baseUrl: 'https://api.x.ai/v1', key: 'required', local: false,
    keyUrl: 'https://console.x.ai' },
  { id: 'deepseek', name: 'DeepSeek', kind: 'compat', baseUrl: 'https://api.deepseek.com', key: 'required',
    local: false, keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'groq', name: 'Groq', kind: 'compat', baseUrl: 'https://api.groq.com/openai/v1', key: 'required', local: false,
    keyUrl: 'https://console.groq.com/keys' },
  { id: 'together', name: 'Together AI', kind: 'compat', baseUrl: 'https://api.together.ai/v1', key: 'required',
    local: false, keyUrl: 'https://api.together.ai/settings/api-keys' },
  { id: 'ollama', name: 'Ollama', kind: 'compat', baseUrl: 'http://127.0.0.1:11434/v1', key: 'none', local: true,
    keyUrl: '' },
  { id: 'lmstudio', name: 'LM Studio', kind: 'compat', baseUrl: 'http://127.0.0.1:1234/v1', key: 'none', local: true,
    keyUrl: '' },
  { id: 'vllm', name: 'vLLM', kind: 'compat', baseUrl: 'http://127.0.0.1:8000/v1', key: 'optional', local: true,
    keyUrl: '' },
  { id: 'custom', name: 'Custom (OpenAI-compatible)', kind: 'compat', baseUrl: '', key: 'optional', local: true,
    keyUrl: '' },
].map((p) => Object.freeze(p)));

const BY_ID = new Map(CATALOG.map((p) => [p.id, p]));
export const IDS = CATALOG.map((p) => p.id);
export const byId = (id) => BY_ID.get(id);
export const isCompat = (id) => BY_ID.get(id)?.kind === 'compat';
