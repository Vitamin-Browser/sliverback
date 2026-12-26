/**
 * Local Zero-Trust Web Lenses Registry (`lens_registry.mjs`).
 *
 * Manages built-in and user-installed `vitamin.web-lens.v1` Web Lenses with mandatory
 * zero-trust auditing (`auditWebLens`), optional Ed25519 signature verification (`verifyWebLens`),
 * safe `readonly` previewing before install, personal Ed25519 keypair persistence, and shareable
 * URL export.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUILT_IN_LENSES,
  auditWebLens,
  compileLensToPlan,
  decodeLensShareUrl,
  encodeLensShareUrl,
  generateLensKeyPair,
  signWebLens,
  verifyWebLens,
} from './web_lens.mjs';

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function createLensRegistry({ homeDir = '', routePrefix = '/v1/lenses' } = {}) {
  const prefix = String(routePrefix || '/v1/lenses').replace(/\/+$/, '');
  const storePath = homeDir ? path.join(homeDir, 'web_lenses.json') : '';
  const keyPath = homeDir ? path.join(homeDir, 'lens_signing_key.json') : '';
  let state = { installed: {}, builtInEnabled: {}, trustedKeys: {} };
  /** @type {{ keyId: string, publicKey: string, privateKey: string } | null} */
  let cachedPersonalKeyPair = null;

  if (storePath && fs.existsSync(storePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          installed: parsed.installed && typeof parsed.installed === 'object' ? parsed.installed : {},
          builtInEnabled: parsed.builtInEnabled && typeof parsed.builtInEnabled === 'object' ? parsed.builtInEnabled : {},
          trustedKeys: parsed.trustedKeys && typeof parsed.trustedKeys === 'object' ? parsed.trustedKeys : {},
        };
      }
    } catch {}
  }

  function persist() {
    if (storePath) writeJsonAtomic(storePath, state);
  }

  function resolveInputLens(lensOrUrl) {
    if (typeof lensOrUrl === 'string') {
      const decoded = decodeLensShareUrl(lensOrUrl);
      if (!decoded.ok) return { ok: false, error: decoded.error || 'invalid_lens_url', errors: decoded.errors };
      return { ok: true, lens: decoded.lens };
    }
    if (lensOrUrl && typeof lensOrUrl === 'object') return { ok: true, lens: lensOrUrl };
    return { ok: false, error: 'invalid_lens' };
  }

  function checkSignature(lens, publicKeyPem = '') {
    const keyPem = publicKeyPem || (lens?.signature?.keyId ? state.trustedKeys[lens.signature.keyId] : '');
    if (!lens?.signature) return { signed: false, verified: false };
    if (!keyPem) return { signed: true, verified: false, reason: 'unknown_signing_key', keyId: lens.signature.keyId };
    const res = verifyWebLens(lens, keyPem);
    return { signed: true, verified: Boolean(res.ok && res.validSignature), reason: res.reason, keyId: res.keyId };
  }

  /** Audit and preview a lens safely in guaranteed `readonly` mode without installing it. */
  function preview(lensOrUrl, { pageUrl = 'https://example.com/', publicKey = '' } = {}) {
    const resolved = resolveInputLens(lensOrUrl);
    if (!resolved.ok) return resolved;
    const lens = resolved.lens;
    const audit = auditWebLens(lens, { pageUrl });
    const sig = checkSignature(lens, publicKey);
    const readonlyPlan = lens.policy === 'readonly' && audit.safe ? audit.compiledPlan : null;
    return {
      ok: audit.safe,
      safe: audit.safe,
      lens,
      policy: audit.policy,
      capabilities: audit.capabilities,
      violations: audit.violations,
      signature: sig,
      readonlyPreviewReady: Boolean(readonlyPlan),
      compiledPlan: readonlyPlan,
    };
  }

  function install(lensOrUrl, { pageUrl = 'https://example.com/', publicKey = '', requireSignature = false, enable = true } = {}) {
    const prev = preview(lensOrUrl, { pageUrl, publicKey });
    if (!prev.ok) return { ok: false, error: 'lens_audit_failed', violations: prev.violations || [prev.error] };
    if (requireSignature && !prev.signature.verified) {
      return { ok: false, error: 'lens_signature_required', signature: prev.signature };
    }
    const lens = prev.lens;
    state.installed[lens.id] = {
      lens,
      enabled: Boolean(enable),
      installedAt: new Date().toISOString(),
      capabilities: prev.capabilities,
      signatureVerified: prev.signature.verified,
    };
    persist();
    return { ok: true, id: lens.id, enabled: Boolean(enable), capabilities: prev.capabilities, signature: prev.signature };
  }

  function trustKey(keyId, publicKeyPem) {
    if (!keyId || !publicKeyPem) return { ok: false, error: 'key_id_and_pem_required' };
    state.trustedKeys[String(keyId)] = String(publicKeyPem);
    persist();
    return { ok: true, keyId: String(keyId) };
  }

  function toggle(id, enabled) {
    const key = String(id || '').trim();
    if (state.installed[key]) {
      state.installed[key].enabled = Boolean(enabled);
      persist();
      return { ok: true, id: key, enabled: Boolean(enabled) };
    }
    if (BUILT_IN_LENSES.some((l) => l.id === key)) {
      state.builtInEnabled[key] = Boolean(enabled);
      persist();
      return { ok: true, id: key, enabled: Boolean(enabled) };
    }
    return { ok: false, error: 'lens_not_found' };
  }

  function remove(id) {
    const key = String(id || '').trim();
    if (!state.installed[key]) return { ok: false, error: 'lens_not_found' };
    delete state.installed[key];
    persist();
    return { ok: true, id: key };
  }

  function list() {
    const builtIns = BUILT_IN_LENSES.map((lens) => ({
      id: lens.id,
      builtIn: true,
      enabled: Boolean(state.builtInEnabled[lens.id]),
      lens,
    }));
    const custom = Object.values(state.installed).map((rec) => ({
      id: rec.lens.id,
      builtIn: false,
      enabled: Boolean(rec.enabled),
      installedAt: rec.installedAt,
      capabilities: rec.capabilities,
      signatureVerified: Boolean(rec.signatureVerified),
      lens: rec.lens,
    }));
    return [...builtIns, ...custom];
  }

  function activePlans() {
    return list()
      .filter((item) => item.enabled)
      .map((item) => ({ id: item.id, plan: compileLensToPlan(item.lens) }));
  }

  function exportUrl(id, { format = 'scheme' } = {}) {
    const found = list().find((item) => item.id === String(id || ''));
    if (!found) return { ok: false, error: 'lens_not_found' };
    return { ok: true, id: found.id, shareUrl: encodeLensShareUrl(found.lens, { format }) };
  }

  function loadOrCreatePersonalKeyPair() {
    let created = false;
    if (!cachedPersonalKeyPair && keyPath && fs.existsSync(keyPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
        if (parsed && typeof parsed.publicKey === 'string' && typeof parsed.privateKey === 'string' && typeof parsed.keyId === 'string') {
          cachedPersonalKeyPair = {
            keyId: parsed.keyId,
            publicKey: parsed.publicKey,
            privateKey: parsed.privateKey,
          };
        }
      } catch {}
    }
    if (!cachedPersonalKeyPair) {
      const pair = generateLensKeyPair();
      cachedPersonalKeyPair = {
        keyId: pair.keyId,
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
      };
      created = true;
      if (keyPath) {
        writeJsonAtomic(keyPath, {
          keyId: pair.keyId,
          publicKey: pair.publicKey,
          privateKey: pair.privateKey,
          createdAt: new Date().toISOString(),
        });
      }
    }
    if (state.trustedKeys[cachedPersonalKeyPair.keyId] !== cachedPersonalKeyPair.publicKey) {
      state.trustedKeys[cachedPersonalKeyPair.keyId] = cachedPersonalKeyPair.publicKey;
      persist();
    }
    return { ...cachedPersonalKeyPair, created };
  }

  function ensurePersonalKeyPair() {
    const { keyId, publicKey, created } = loadOrCreatePersonalKeyPair();
    return {
      ok: true,
      keyId,
      publicKey,
      created,
      ...(keyPath ? { keyPath } : {}),
    };
  }

  function signAndExport(id, { format = 'scheme' } = {}) {
    const found = list().find((item) => item.id === String(id || ''));
    if (!found) return { ok: false, error: 'lens_not_found' };
    const { keyId, publicKey, privateKey } = loadOrCreatePersonalKeyPair();
    const signedLens = signWebLens(found.lens, privateKey, { keyId });
    const shareUrl = encodeLensShareUrl(signedLens, { format });
    return {
      ok: true,
      id: found.id,
      keyId,
      publicKey,
      signedLens,
      shareUrl,
    };
  }

  function routesFor(customPrefix = prefix) {
    const p = String(customPrefix || prefix).replace(/\/+$/, '');
    return [
      { method: 'GET', path: p, handler: () => ({ ok: true, lenses: list() }) },
      {
        method: 'POST',
        path: `${p}/preview`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return preview(body.shareUrl || body.lens, { pageUrl: body.pageUrl, publicKey: body.publicKey });
        },
      },
      {
        method: 'POST',
        path: `${p}/install`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return install(body.shareUrl || body.lens, {
            pageUrl: body.pageUrl,
            publicKey: body.publicKey,
            requireSignature: Boolean(body.requireSignature),
            enable: body.enable !== false,
          });
        },
      },
      {
        method: 'POST',
        path: `${p}/toggle`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return toggle(body.id, body.enabled);
        },
      },
      {
        method: 'POST',
        path: `${p}/sign`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return signAndExport(body.id, { format: body.format || 'scheme' });
        },
      },
      {
        method: 'POST',
        path: `${p}/trust-key`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return trustKey(body.keyId, body.publicKey || body.publicKeyPem);
        },
      },
      {
        method: 'DELETE',
        path: p,
        handler: (ctx) => remove(ctx.url.searchParams.get('id') || ''),
      },
    ];
  }

  return {
    list,
    preview,
    install,
    trustKey,
    toggle,
    remove,
    activePlans,
    exportUrl,
    ensurePersonalKeyPair,
    signAndExport,
    routesFor,
    routes: routesFor(prefix),
  };
}
