// Extensible provider registry for the AI interviewer (tech-katta-context/22-EVALUATOR-V3.md §12.7).
//   registerProvider(adapter)    → register a provider ({ name, preview, defaultModel, validateConfig, createCaller })
//   aiConfig(env)                → the settings, with defaults
//   configProblems(config)       → configuration errors that would make every call fail
//   createClient(config, deps)   → { provider, model, preview, fingerprint, call(request) }
import { createHash } from 'node:crypto';
import { mockProvider } from './providers/mock.js';
import { openaiProvider } from './providers/openai.js';

const providers = new Map();

/**
 * Register an AI provider adapter by name.
 */
export function registerProvider(adapter) {
  if (!adapter?.name || typeof adapter.createCaller !== 'function') {
    throw new Error('Provider adapter must define name and createCaller(config, deps).');
  }
  providers.set(adapter.name, adapter);
}

export function getProvider(name) {
  return providers.get(name) || providers.get('mock');
}

export function listProviders() {
  return [...providers.keys()];
}

registerProvider(mockProvider);
registerProvider(openaiProvider);

const bool = (v, d) => (v === undefined || v === '' ? d : !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase()));
const int = (v, d, min = 0, max = Infinity) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : d;
};

export function aiConfig(env = process.env) {
  const requested = String(env.AI_PROVIDER || 'mock');
  const adapter = providers.has(requested) ? providers.get(requested) : providers.get('mock');
  let extra = {};
  try { extra = env.AI_EXTRA_BODY ? JSON.parse(env.AI_EXTRA_BODY) : {}; } catch { extra = {}; }
  return {
    enabled: bool(env.AI_ENABLED, true),
    provider: adapter.name,
    model: env.AI_MODEL || adapter.defaultModel || '',
    baseUrl: String(env.AI_BASE_URL || '').replace(/\/+$/, ''),
    apiKey: env.AI_API_KEY || '',
    jsonMode: env.AI_JSON_MODE === 'object' ? 'object' : 'schema',
    tokensParam: env.AI_TOKENS_PARAM === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens',
    extraBody: extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {},
    timeoutMs: int(env.AI_TIMEOUT_MS, 25_000, 1_000, 120_000),
    maxOutputTokens: int(env.AI_MAX_OUTPUT_TOKENS, 1_500, 200, 32_000),
    monthly: int(env.AI_MONTHLY_REVIEWS, 150, 0, 100_000),
    daily: int(env.AI_DAILY_REVIEWS, 20, 0, 10_000),
    dailyTokenCap: int(env.AI_DAILY_TOKEN_CAP, 20_000_000, 0),
    allow: env.AI_ALLOW ? new Set(String(env.AI_ALLOW).split(',').map((s) => s.trim()).filter(Boolean)) : null,
    mockDelayMs: int(env.AI_MOCK_DELAY_MS, 800, 0, 60_000),
  };
}

/**
 * Return configuration problems that would make every call fail; logged once at startup.
 */
export function configProblems(config) {
  if (!config.enabled) return [];
  const adapter = getProvider(config.provider);
  return typeof adapter.validateConfig === 'function' ? adapter.validateConfig(config) : [];
}

export function createClient(
  config,
  {
    fetch = globalThis.fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
  } = {},
) {
  const adapter = getProvider(config.provider);
  // Hash of provider and model (never the raw model id) in stored data (§12.6).
  const fingerprint = createHash('sha256').update(`${config.provider}:${config.model}`).digest('hex').slice(0, 16);
  const call = adapter.createCaller(config, { fetch, sleep, now });

  return {
    provider: adapter.name,
    model: config.model,
    preview: !!adapter.preview,
    fingerprint,
    call,
  };
}
