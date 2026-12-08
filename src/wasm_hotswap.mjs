#!/usr/bin/env node
/**
 * Live WebAssembly (.wasm) Hot-Swap Wrapper & AssemblyScript Round-Trip Recompiler (Web-Deminify v10).
 *
 * Enables seamless live editing of WebAssembly logic inside a running browser page:
 *   1. `buildWasmHotSwapShim({ editedJsCode, overrideExports })`:
 *        Wraps `WebAssembly.instantiate` AND `WebAssembly.instantiateStreaming` so:
 *          - Unedited WASM exports & linear `WebAssembly.Memory` continue executing at native speed.
 *          - Edited exports are hot-swapped with the user's edited JS functions, which automatically
 *            receive a live `memory` / `memViews` (`i32`, `f32`, `f64`, `u8`) handle bound to the
 *            real instantiated WASM linear heap!
 *   2. `recompileAssemblyScriptToWasm(tsCode)`:
 *        Compiles edited AssemblyScript (`.ts`) straight back into a production `.wasm` binary via `asc`
 *        for zero-overhead native binary replacement!
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ASC_BIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../node_modules/.bin/asc');

/**
 * Strip ESM `export` keywords cleanly into a self-contained factory returning `{ [fnName]: fn }`.
 */
function buildPatchFactoryBody(editedJsCode, overrideExports = []) {
  let clean = String(editedJsCode || '')
    .replace(/\bexport\s+default\s+/g, 'const __default = ')
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, '')
    .replace(/\bexport\s*\{[^}]*\}\s*;?/g, '');
  const names = [...new Set((overrideExports || []).filter((n) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n)))];
  if (!names.length) {
    for (const m of clean.matchAll(/\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
      names.push(m[1]);
    }
  }
  const retEntries = names.map((n) => `${JSON.stringify(n)}: (typeof ${n} === 'function' ? ${n} : undefined)`).join(', ');
  return `${clean}\nreturn { ${retEntries} };`;
}

/**
 * Generate a drop-in browser preload script (injectable via CDP `Page.addScriptToEvaluateOnNewDocument`,
 * companion proxy, or browser extension!) that hot-swaps edited JS functions into live WASM instances!
 */
export function buildWasmHotSwapShim({
  editedJsCode = '', overrideExports = [], wasmUrl = '', wasmUrlSubstr = '', wasmBinary = null, wasmSha256 = '',
} = {}) {
  const factoryBody = buildPatchFactoryBody(editedJsCode, overrideExports);
  const fingerprint = wasmBinary ? createHash('sha256').update(wasmBinary).digest('hex') :
    (/^[a-f0-9]{64}$/i.test(wasmSha256) ? wasmSha256.toLowerCase() : '');
  return `
(function () {
  const wasm = WebAssembly;
  const targetUrl = ${JSON.stringify(String(wasmUrl || ''))};
  const legacySuffix = ${JSON.stringify(String(wasmUrlSubstr || ''))};
  const fingerprint = ${JSON.stringify(fingerprint)};
  if (!targetUrl && !legacySuffix && !fingerprint) return;
  const patches = window.__wdm_wasm_hotswap_patches ||= [];
  patches.push({ targetUrl, legacySuffix, fingerprint, factoryBody: ${JSON.stringify(factoryBody)} });
  if (patches.length !== 1) return;

  const identifiedModules = new WeakMap();
  const nativeInstantiate = wasm.instantiate.bind(wasm);
  const nativeCompile = wasm.compile.bind(wasm);
  async function identifyBytes(source) {
    if (!window.crypto?.subtle || !patches.some((patch) => patch.fingerprint)) return null;
    const digest = await window.crypto.subtle.digest('SHA-256', source);
    return { fingerprint: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('') };
  }
  function matches(patch, identity) {
    if (!identity) return false;
    if (patch.fingerprint) return patch.fingerprint === identity.fingerprint;
    if (!identity.url) return false;
    try {
      const loaded = new URL(identity.url);
      if (patch.targetUrl) return loaded.href === new URL(patch.targetUrl, window.location.href).href;
      return Boolean(patch.legacySuffix) && (loaded.pathname === patch.legacySuffix ||
        loaded.pathname.endsWith('/' + patch.legacySuffix.split('/').filter(Boolean).join('/')));
    } catch { return false; }
  }
  function applyPatches(result, identity) {
    if (result.module && identity) identifiedModules.set(result.module, identity);
    const instance = result.instance || result;
    for (const patch of patches) {
      if (!matches(patch, identity)) continue;
      const exports = instance.exports;
      const memory = exports.memory;
      const views = memory ? {
        get buffer() { return memory.buffer; },
        get u8() { return new Uint8Array(memory.buffer); },
        get i32() { return new Int32Array(memory.buffer); },
        get f32() { return new Float32Array(memory.buffer); },
        get f64() { return new Float64Array(memory.buffer); },
      } : {};
      try {
        const factory = new Function('wasmExports', 'memory', 'memViews', patch.factoryBody);
        const overrides = factory(exports, memory, views);
        const descriptors = Object.getOwnPropertyDescriptors(exports);
        for (const [name, replacement] of Object.entries(overrides || {})) {
          if (typeof replacement === 'function' && typeof exports[name] === 'function') {
            descriptors[name] = { ...descriptors[name], value: replacement };
          }
        }
        const patched = Object.freeze(Object.create(null, descriptors));
        Object.defineProperty(instance, 'exports', { configurable: true, enumerable: false, value: patched });
      } catch (error) {
        console.error('[web-deminify wasm-hotswap] patch factory error:', error);
      }
    }
    return result;
  }

  wasm.compile = async function (source, options) {
    const identity = await identifyBytes(source).catch(() => null);
    const module = await nativeCompile(source, options);
    if (identity) identifiedModules.set(module, identity);
    return module;
  };
  wasm.instantiate = async function (source, imports, options) {
    const identity = source instanceof wasm.Module
      ? identifiedModules.get(source)
      : await identifyBytes(source).catch(() => null);
    return applyPatches(await nativeInstantiate(source, imports, options), identity);
  };
  async function identifyResponse(response) {
    const identity = { url: response?.url || '' };
    if (patches.some((patch) => patch.fingerprint)) {
      try { Object.assign(identity, await identifyBytes(await response.clone().arrayBuffer())); } catch {}
    }
    return identity;
  }
  if (typeof wasm.compileStreaming === 'function') {
    const compileStreaming = wasm.compileStreaming.bind(wasm);
    wasm.compileStreaming = async function (source, options) {
      const response = await source;
      const identity = identifyResponse(response);
      const module = await compileStreaming(response, options);
      identifiedModules.set(module, await identity);
      return module;
    };
  }
  if (typeof wasm.instantiateStreaming === 'function') {
    const instantiateStreaming = wasm.instantiateStreaming.bind(wasm);
    wasm.instantiateStreaming = async function (source, imports, options) {
      const response = await source;
      const identity = identifyResponse(response);
      return applyPatches(await instantiateStreaming(response, imports, options), await identity);
    };
  }
})();
`.trim();
}

/**
 * Recompile edited AssemblyScript (`.ts`) cleanly back into a real `.wasm` Buffer!
 */
export function recompileAssemblyScriptToWasm(tsCode, { optimizeLevel = 2 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdm-as-recomp-'));
  const tsPath = path.join(tmpDir, 'edited.ts');
  const wasmPath = path.join(tmpDir, 'edited.wasm');
  try {
    fs.writeFileSync(tsPath, String(tsCode || ''), 'utf8');
    execFileSync(ASC_BIN, [tsPath, '-o', wasmPath, '--optimizeLevel', String(optimizeLevel), '--noAssert'], {
      stdio: 'pipe',
      timeout: 25000,
    });
    const buf = fs.readFileSync(wasmPath);
    return { ok: true, wasmBuffer: buf, bytes: buf.length };
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 240) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
