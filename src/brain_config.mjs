/**
 * Built-in Model / Brain Configuration (`~/.sliverback/brain.json`).
 *
 * Connects Sliverback to purpose-built models (Smeagol-26B & Athelas-26B) via:
 *   - `tinker`: public Tinker checkpoints (zero local GPU)
 *   - `huggingface`: open-weight PEFT LoRAs on HuggingFace (local / vLLM / transformers)
 *   - `openai_compat`: any OpenAI-compatible `/v1/models` + `/v1/chat/completions` server
 *
 * Security: `brain.json` is written with `0600` permissions and stores only the *name* of the
 * API key environment variable (`api_key_env`), never raw API keys in plaintext.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDirectory } from './sliverback_store.mjs';

export const DEFAULT_BASE_MODEL = 'thinkingmachines/Inkling-2-Mini';
export const DEFAULT_SMALL_BASE_MODEL = 'thinkingmachines/Inkling-2-Small';
export const DEFAULT_SMEAGOL_CHECKPOINT = 'tinker://95f2b32f-d524-50d1-93b4-aa6c4f395b4f:train:0/sampler_weights/smeagol-26b-rl-v34-dual-sampler';
export const DEFAULT_SMEAGOL_594B_FIREWORKS_MODEL = 'accounts/werg/models/smeagol-594b-fw-v4';
export const DEFAULT_ATHELAS_CHECKPOINT = 'tinker://b3af1bbb-aac4-5b02-b114-e14ba0123d5d:train:0/sampler_weights/athelas-26b';
export const DEFAULT_SMEAGOL_HF_REPO = 'vitamin-browser/smeagol-26b';
export const DEFAULT_SMEAGOL_594B_HF_REPO = 'vitamin-browser/smeagol-594b';
export const DEFAULT_ATHELAS_HF_REPO = 'Vitamin-Browser/athelas-26b';

const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const BRAIN_DEFAULTS = Object.freeze({
  base_model: DEFAULT_BASE_MODEL,
  small_base_model: DEFAULT_SMALL_BASE_MODEL,
  smeagol_checkpoint: DEFAULT_SMEAGOL_CHECKPOINT,
  smeagol_594b_fireworks_model: DEFAULT_SMEAGOL_594B_FIREWORKS_MODEL,
  athelas_checkpoint: DEFAULT_ATHELAS_CHECKPOINT,
  smeagol_hf_repo: DEFAULT_SMEAGOL_HF_REPO,
  smeagol_594b_hf_repo: DEFAULT_SMEAGOL_594B_HF_REPO,
  athelas_hf_repo: DEFAULT_ATHELAS_HF_REPO,
});

function resolveStoreDir({ storeDir = null, homeDir = '', env = process.env } = {}) {
  if (storeDir) return path.resolve(storeDir);
  if (env?.SLIVERBACK_HOME) return path.resolve(env.SLIVERBACK_HOME);
  const resolvedHome = homeDir || env?.HOME || env?.USERPROFILE || os.homedir();
  return path.join(path.resolve(resolvedHome), '.sliverback');
}

export function getBrainConfigPath(opts = {}) {
  return path.join(resolveStoreDir(opts), 'brain.json');
}

export function defaultBrainConfig() {
  return {
    version: 1,
    provider: 'tinker',
    model: 'smeagol-26b',
    base_model: DEFAULT_BASE_MODEL,
    smeagol_checkpoint: DEFAULT_SMEAGOL_CHECKPOINT,
    athelas_checkpoint: DEFAULT_ATHELAS_CHECKPOINT,
    smeagol_hf_repo: DEFAULT_SMEAGOL_HF_REPO,
    athelas_hf_repo: DEFAULT_ATHELAS_HF_REPO,
    base_url: null,
    api_key_env: 'TINKER_API_KEY',
  };
}

export function normalizeBrainProvider(rawProvider, { hasUrl = false } = {}) {
  const raw = String(rawProvider || '').trim().toLowerCase();
  if (!raw) return hasUrl ? 'openai_compat' : 'tinker';
  if (raw === 'tinker') return 'tinker';
  if (raw === 'huggingface' || raw === 'hf') return 'huggingface';
  if (raw === 'openai' || raw === 'openai_compat' || raw === 'openai-compat') return 'openai_compat';
  if (raw === 'local') return hasUrl ? 'openai_compat' : 'huggingface';
  throw new Error(`Unsupported brain provider "${rawProvider}". Use tinker, openai, local, or huggingface.`);
}

function defaultApiKeyEnvForProvider(provider) {
  if (provider === 'tinker') return 'TINKER_API_KEY';
  if (provider === 'huggingface') return 'HF_TOKEN';
  return 'OPENAI_API_KEY';
}

function normalizeHttpUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid model URL "${trimmed}": expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid model URL "${trimmed}": expected http:// or https:// scheme.`);
  }
  return trimmed.replace(/\/+$/, '');
}

export function resolveModelsEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/v1\/models$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/models`;
  return `${clean}/v1/models`;
}

export function startCommandForBrain(config) {
  if (config.provider === 'tinker') {
    return `TINKER_API_KEY=<your-key> sliverback brain test`;
  }
  if (config.provider === 'openai_compat') {
    const url = config.base_url || 'http://127.0.0.1:8000/v1';
    return `vllm serve ${config.base_model || DEFAULT_BASE_MODEL} --enable-lora --lora-modules smeagol=${config.smeagol_hf_repo || DEFAULT_SMEAGOL_HF_REPO} athelas=${config.athelas_hf_repo || DEFAULT_ATHELAS_HF_REPO} --port 8000  # then: sliverback setup --model-url ${url}`;
  }
  return `vllm serve ${config.base_model || DEFAULT_BASE_MODEL} --enable-lora --lora-modules smeagol=${config.smeagol_hf_repo || DEFAULT_SMEAGOL_HF_REPO} athelas=${config.athelas_hf_repo || DEFAULT_ATHELAS_HF_REPO} --port 8000`;
}

export function readBrainConfig(opts = {}) {
  const configPath = getBrainConfigPath(opts);
  const defaults = defaultBrainConfig();
  if (!fs.existsSync(configPath)) {
    return { configured: false, configPath, config: defaults };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const config = {
      ...defaults,
      ...raw,
      version: 1,
      provider: ['tinker', 'huggingface', 'openai_compat'].includes(raw?.provider) ? raw.provider : defaults.provider,
      base_url: raw?.base_url ? String(raw.base_url) : null,
      api_key_env: raw?.api_key_env && ENV_VAR_RE.test(String(raw.api_key_env))
        ? String(raw.api_key_env)
        : defaultApiKeyEnvForProvider(raw?.provider || defaults.provider),
    };
    return { configured: true, configPath, config };
  } catch (err) {
    return {
      configured: false,
      configPath,
      config: defaults,
      parseError: String(err?.message || err),
    };
  }
}

export function configureBrain({
  provider = '',
  url = '',
  baseUrl = '',
  model = '',
  smeagolCheckpoint = '',
  athelasCheckpoint = '',
  apiKeyEnv = '',
  storeDir = null,
  homeDir = '',
  env = process.env,
} = {}) {
  const current = readBrainConfig({ storeDir, homeDir, env });
  const rawUrl = String(url || baseUrl || '').trim();
  const normalizedUrl = rawUrl ? normalizeHttpUrl(rawUrl) : null;
  const resolvedProvider = provider
    ? normalizeBrainProvider(provider, { hasUrl: Boolean(normalizedUrl) })
    : (normalizedUrl ? 'openai_compat' : (current.configured ? current.config.provider : 'tinker'));

  let resolvedApiKeyEnv = String(apiKeyEnv || '').trim();
  if (resolvedApiKeyEnv) {
    if (!ENV_VAR_RE.test(resolvedApiKeyEnv)) {
      throw new Error(
        `Invalid --api-key-env "${resolvedApiKeyEnv}": pass an environment variable name (e.g. TINKER_API_KEY or OPENAI_API_KEY), never a raw API key.`,
      );
    }
  } else {
    resolvedApiKeyEnv = defaultApiKeyEnvForProvider(resolvedProvider);
  }

  const finalBaseUrl = normalizedUrl
    ?? (resolvedProvider === 'openai_compat'
      ? (current.config.base_url || 'http://127.0.0.1:8000/v1')
      : null);

  const next = {
    version: 1,
    provider: resolvedProvider,
    model: String(model || '').trim() || current.config.model || 'smeagol-26b',
    base_model: DEFAULT_BASE_MODEL,
    smeagol_checkpoint: String(smeagolCheckpoint || '').trim() || current.config.smeagol_checkpoint || DEFAULT_SMEAGOL_CHECKPOINT,
    athelas_checkpoint: String(athelasCheckpoint || '').trim() || current.config.athelas_checkpoint || DEFAULT_ATHELAS_CHECKPOINT,
    smeagol_hf_repo: DEFAULT_SMEAGOL_HF_REPO,
    athelas_hf_repo: DEFAULT_ATHELAS_HF_REPO,
    base_url: finalBaseUrl,
    api_key_env: resolvedApiKeyEnv,
    updated_at: new Date().toISOString(),
  };

  const resolvedStore = resolveStoreDir({ storeDir, homeDir, env });
  ensurePrivateDirectory(resolvedStore);
  const configPath = path.join(resolvedStore, 'brain.json');
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch {}

  const apiKeySet = Boolean(String(env?.[next.api_key_env] || '').trim());
  return {
    ok: true,
    configured: true,
    configPath,
    config: next,
    env: {
      apiKeyEnv: next.api_key_env,
      apiKeySet,
    },
    startCommand: startCommandForBrain(next),
  };
}

export function getBrainStatus({ storeDir = null, homeDir = '', env = process.env } = {}) {
  const state = readBrainConfig({ storeDir, homeDir, env });
  const apiKeyEnv = state.config.api_key_env;
  const apiKeySet = Boolean(String(env?.[apiKeyEnv] || '').trim());
  return {
    ok: true,
    configured: state.configured,
    configPath: state.configPath,
    config: state.config,
    env: {
      apiKeyEnv,
      apiKeySet,
    },
    defaults: BRAIN_DEFAULTS,
    startCommand: startCommandForBrain(state.config),
    ...(state.parseError ? { warning: `Could not parse ${state.configPath}: ${state.parseError}` } : {}),
  };
}

export async function testBrainConnection({
  storeDir = null,
  homeDir = '',
  env = process.env,
  timeoutMs = 5000,
} = {}) {
  const status = getBrainStatus({ storeDir, homeDir, env });
  const cfg = status.config;
  const apiKey = String(env?.[cfg.api_key_env] || '').trim();

  if (cfg.provider === 'openai_compat' || cfg.base_url) {
    const endpoint = resolveModelsEndpoint(cfg.base_url);
    if (!endpoint) {
      return {
        ok: false,
        provider: cfg.provider,
        configured: status.configured,
        configPath: status.configPath,
        endpoint: null,
        detail: 'No base_url configured for OpenAI-compatible endpoint.',
        startCommand: status.startCommand,
      };
    }
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    try {
      const resp = await fetch(endpoint, { headers, signal: AbortSignal.timeout(timeoutMs) });
      const text = await resp.text();
      let body = null;
      try { body = JSON.parse(text); } catch {}
      const models = Array.isArray(body?.data)
        ? body.data.map((m) => m?.id).filter(Boolean)
        : (Array.isArray(body?.models) ? body.models.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean) : []);
      if (resp.ok) {
        return {
          ok: true,
          provider: cfg.provider,
          configured: status.configured,
          configPath: status.configPath,
          endpoint,
          httpStatus: resp.status,
          models,
          detail: `Reachable (${models.length} model(s) listed at ${endpoint})`,
          startCommand: status.startCommand,
        };
      }
      return {
        ok: false,
        provider: cfg.provider,
        configured: status.configured,
        configPath: status.configPath,
        endpoint,
        httpStatus: resp.status,
        detail: `Endpoint ${endpoint} returned HTTP ${resp.status}`,
        startCommand: status.startCommand,
      };
    } catch (err) {
      return {
        ok: false,
        provider: cfg.provider,
        configured: status.configured,
        configPath: status.configPath,
        endpoint,
        httpStatus: 0,
        detail: `Endpoint ${endpoint} unreachable: ${String(err?.cause?.message || err?.message || err)}`,
        startCommand: status.startCommand,
      };
    }
  }

  if (cfg.provider === 'tinker') {
    const checkpointsValid = String(cfg.smeagol_checkpoint || '').startsWith('tinker://')
      && String(cfg.athelas_checkpoint || '').startsWith('tinker://');
    if (apiKey && checkpointsValid) {
      return {
        ok: true,
        provider: 'tinker',
        configured: status.configured,
        configPath: status.configPath,
        apiKeyEnv: cfg.api_key_env,
        apiKeySet: true,
        smeagol_checkpoint: cfg.smeagol_checkpoint,
        athelas_checkpoint: cfg.athelas_checkpoint,
        detail: `${cfg.api_key_env} is set; ready for Tinker checkpoints (Smeagol-26B & Athelas-26B).`,
        startCommand: `sliverback setup --tinker`,
      };
    }
    return {
      ok: false,
      provider: 'tinker',
      configured: status.configured,
      configPath: status.configPath,
      apiKeyEnv: cfg.api_key_env,
      apiKeySet: Boolean(apiKey),
      smeagol_checkpoint: cfg.smeagol_checkpoint,
      athelas_checkpoint: cfg.athelas_checkpoint,
      detail: !apiKey
        ? `${cfg.api_key_env} is not set in your environment.`
        : 'Configured Tinker checkpoint URI must start with tinker://.',
      startCommand: `export ${cfg.api_key_env}=<your-tinker-key> && sliverback brain test`,
    };
  }

  // huggingface local LoRA config without a running base_url yet
  return {
    ok: true,
    provider: 'huggingface',
    configured: status.configured,
    configPath: status.configPath,
    apiKeyEnv: cfg.api_key_env,
    apiKeySet: Boolean(apiKey),
    base_model: cfg.base_model,
    smeagol_hf_repo: cfg.smeagol_hf_repo,
    athelas_hf_repo: cfg.athelas_hf_repo,
    detail: `Configured for HuggingFace LoRAs (${cfg.smeagol_hf_repo}, ${cfg.athelas_hf_repo}). Start a local OpenAI-compatible server or switch to --provider tinker.`,
    startCommand: status.startCommand,
  };
}
