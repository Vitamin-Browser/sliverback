/**
 * Sliverback In-Page Runtime Bridge (`src/runtime_bridge.mjs`).
 *
 * Canonical Node/daemon/driver interface to the single shared in-page 4-plane runtime
 * (`extensions/shared/sliverback_runtime.js`, exported as `@vitamin-browser/sliverback/runtime-core`).
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const RUNTIME_JS_PATH = fileURLToPath(
  new URL('../extensions/shared/sliverback_runtime.js', import.meta.url),
);

let cachedDefaultSource = null;

/**
 * Return the raw `sliverback_runtime.js` source string.
 * Respects an explicit `overridePath` or `process.env.SLIVERBACK_RUNTIME_JS_PATH` when set.
 */
export function getRuntimeJsSource(overridePath = '') {
  const custom = String(overridePath || process.env.SLIVERBACK_RUNTIME_JS_PATH || '').trim();
  if (custom) {
    return fs.existsSync(custom) ? fs.readFileSync(custom, 'utf8') : '';
  }
  if (cachedDefaultSource === null) {
    cachedDefaultSource = fs.existsSync(RUNTIME_JS_PATH) ? fs.readFileSync(RUNTIME_JS_PATH, 'utf8') : '';
  }
  return cachedDefaultSource;
}

/**
 * Build a self-contained browser script that configures and boots `window.__sliverback`
 * (idempotently) and applies any supplied `rules`.
 */
export function buildRuntimeInjectionScript({
  policyMode = 'readonly',
  rules = [],
  config = {},
  daemonBase = '',
  runtimeSource = '',
} = {}) {
  const src = runtimeSource || getRuntimeJsSource();
  const normPolicy = String(policyMode || 'readonly').toLowerCase() === 'autonomous' ? 'autonomous' : 'readonly';
  const cfg = {
    ...(config && typeof config === 'object' ? config : {}),
    policyMode: normPolicy,
    ...(daemonBase ? { daemonBase } : {}),
  };
  const ruleList = Array.isArray(rules) ? rules : (rules ? [rules] : []);
  return `(() => {
  const __cfg = ${JSON.stringify(cfg)};
  if (!window.__sliverback || !window.__sliverback.__initialized) {
    window.__SLIVERBACK_CONFIG__ = Object.assign({}, window.__SLIVERBACK_CONFIG__ || {}, __cfg);
    ${src}
  }
  const sb = window.__sliverback;
  if (!sb) return { ok: false, error: 'runtime_not_initialized' };
  if (typeof sb.setPolicyMode === 'function') sb.setPolicyMode(__cfg.policyMode);
  const __rules = ${JSON.stringify(ruleList)};
  let applied = 0;
  for (const r of __rules) {
    if (r && typeof r === 'object' && typeof sb.applyPlan === 'function') {
      sb.applyPlan(r);
      applied++;
    }
  }
  return { ok: true, policyMode: __cfg.policyMode, appliedRules: applied };
})()`;
}

/**
 * Inject `sliverback_runtime.js` into a live browser page or Sliverback driver session,
 * set `policyMode`, and apply any `rules`.
 *
 * Supports:
 *   - Sliverback persistent sessions (`pageOrDriver.act({ action: 'eval', script })`)
 *   - Playwright / Puppeteer pages (`pageOrDriver.evaluate(fnOrScript)`)
 *   - Raw CDP sessions (`pageOrDriver.send('Runtime.evaluate', ...)`)
 *   - Custom eval drivers (`pageOrDriver.eval(script)`)
 */
export async function injectSliverbackRuntime(
  pageOrDriver,
  { policyMode = 'readonly', rules = [], config = {}, daemonBase = '', beforeLoad = false } = {},
) {
  if (!pageOrDriver || typeof pageOrDriver !== 'object') {
    throw new Error('injectSliverbackRuntime requires a page or browser driver instance');
  }
  const script = buildRuntimeInjectionScript({ policyMode, rules, config, daemonBase });

  if (beforeLoad && typeof pageOrDriver.addInitScript === 'function') {
    await pageOrDriver.addInitScript(script);
    return { ok: true, injectedBeforeLoad: true, appliedRules: Array.isArray(rules) ? rules.length : (rules ? 1 : 0) };
  }
  if (typeof pageOrDriver.act === 'function') {
    const res = await pageOrDriver.act({ action: 'eval', script });
    return res && typeof res === 'object' && 'result' in res ? res.result : res;
  }
  if (typeof pageOrDriver.evaluate === 'function') {
    return await pageOrDriver.evaluate(script);
  }
  if (typeof pageOrDriver.send === 'function') {
    const res = await pageOrDriver.send('Runtime.evaluate', {
      expression: script,
      awaitPromise: true,
      returnByValue: true,
    });
    return res?.result?.value ?? { ok: true };
  }
  if (typeof pageOrDriver.eval === 'function') {
    return await pageOrDriver.eval(script);
  }
  throw new Error('Unsupported pageOrDriver: expected act(), evaluate(), send(), or eval()');
}
