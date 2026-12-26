/**
 * Signed, Zero-Trust Web Lenses Exchange (`src/web_lens.mjs`, schema `vitamin.web-lens.v1`).
 *
 * Enables portable, cryptographically signed, capability-audited site customizations ("Web Lenses")
 * that can be shared via compact base64url URLs (`vitamin-lens://v1/<base64url>` or `#lens=<base64url>`)
 * without trusting the author or any external server:
 *   - Ed25519 keypair generation, deterministic JSON canonicalization, signing & verification (`node:crypto`)
 *   - Compilation to canonical Sliverback `apply_plan` objects with mandatory content-root guards
 *     (`:not(html):not(body):not(article):not(main):not([role="main"])`) on all hide/blur selectors
 *   - Zero-trust capability derivation & security auditing via `verifyPlanSecurity` and `validateSafeSmeagolPlan`
 *   - Compact share-URL encoding/decoding with 64 KB size cap and strict schema validation
 *   - Four audited, ready-to-use built-in readonly lenses (`BUILT_IN_LENSES`)
 */

import crypto from 'node:crypto';
import { verifyPlanSecurity } from './plan_security.mjs';
import { validateSafeSmeagolPlan, SMEAGOL_RULE_FIELDS } from './plan_contract.mjs';

export const WEB_LENS_SCHEMA = 'vitamin.web-lens.v1';
export const MAX_LENS_SHARE_BYTES = 64 * 1024;
export const LENS_CONTENT_ROOT_GUARD = ':not(html):not(body):not(article):not(main):not([role="main"])';

const VALID_POLICIES = new Set(['readonly', 'autonomous']);
const MAX_SHARE_B64_CHARS = Math.ceil((MAX_LENS_SHARE_BYTES * 4) / 3) + 4;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const LENS_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;

function derivePublicKeyId(keyInput) {
  try {
    const pubKey = crypto.createPublicKey(keyInput);
    const der = pubKey.export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('hex');
  } catch {
    return crypto.createHash('sha256').update(String(keyInput || '').trim(), 'utf8').digest('hex');
  }
}

/**
 * Generate an Ed25519 key pair for signing and verifying Web Lenses.
 * Returns `{ publicKey, privateKey, keyId }` where PEM strings use SPKI/PKCS8 encoding
 * and `keyId` is the SHA-256 hex fingerprint of the public key DER.
 */
export function generateLensKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKey,
    privateKey,
    keyId: derivePublicKeyId(publicKey),
  };
}

function canonicalizeValue(val) {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    const parts = [];
    for (let i = 0; i < val.length; i++) {
      const item = val[i];
      parts.push(item === undefined ? 'null' : canonicalizeValue(item));
    }
    return `[${parts.join(',')}]`;
  }
  const keys = Object.keys(val).sort();
  const pairs = [];
  for (const key of keys) {
    const v = val[key];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalizeValue(v)}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * Deterministic sorted-key JSON serialization of a Web Lens payload, excluding `signature`.
 */
export function canonicalizeLensPayload(lens) {
  if (!lens || typeof lens !== 'object' || Array.isArray(lens)) {
    throw new TypeError('Web lens must be a plain object');
  }
  const withoutSig = {};
  for (const [k, v] of Object.entries(lens)) {
    if (k === 'signature' || v === undefined) continue;
    withoutSig[k] = v;
  }
  return canonicalizeValue(withoutSig);
}

/**
 * Sign a Web Lens with an Ed25519 private key PEM.
 * Returns a new lens object carrying `signature: { alg: 'Ed25519', keyId, value }`.
 */
export function signWebLens(lens, privateKeyPem, { keyId } = {}) {
  if (!lens || typeof lens !== 'object' || Array.isArray(lens)) {
    throw new TypeError('Web lens must be a plain object');
  }
  if (!privateKeyPem) {
    throw new TypeError('privateKeyPem is required to sign a web lens');
  }
  const canonical = canonicalizeLensPayload(lens);
  const sigBytes = crypto.sign(null, Buffer.from(canonical, 'utf8'), privateKeyPem);
  const resolvedKeyId = keyId ? String(keyId) : derivePublicKeyId(privateKeyPem);

  const out = {};
  for (const [k, v] of Object.entries(lens)) {
    if (k === 'signature') continue;
    out[k] = v;
  }
  out.signature = {
    alg: 'Ed25519',
    keyId: resolvedKeyId,
    value: sigBytes.toString('base64url'),
  };
  return out;
}

/**
 * Verify a signed Web Lens against an Ed25519 public key PEM.
 * Returns `{ ok, validSignature, reason?, keyId? }`.
 */
export function verifyWebLens(signedLens, publicKeyPem) {
  if (!signedLens || typeof signedLens !== 'object' || Array.isArray(signedLens)) {
    return { ok: false, validSignature: false, reason: 'invalid_lens' };
  }
  const sig = signedLens.signature;
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) {
    return { ok: false, validSignature: false, reason: 'missing_signature' };
  }
  if (sig.alg !== 'Ed25519') {
    return { ok: false, validSignature: false, reason: 'unsupported_algorithm', keyId: sig.keyId };
  }
  if (typeof sig.value !== 'string' || !sig.value || !BASE64URL_RE.test(sig.value)) {
    return { ok: false, validSignature: false, reason: 'malformed_signature', keyId: sig.keyId };
  }
  if (!publicKeyPem) {
    return { ok: false, validSignature: false, reason: 'missing_public_key', keyId: sig.keyId };
  }

  const keyId = typeof sig.keyId === 'string' && sig.keyId ? sig.keyId : derivePublicKeyId(publicKeyPem);
  try {
    const sigBuf = Buffer.from(sig.value, 'base64url');
    if (sigBuf.length !== 64) {
      return { ok: false, validSignature: false, reason: 'invalid_signature_length', keyId };
    }
    const canonical = canonicalizeLensPayload(signedLens);
    const valid = crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, sigBuf);
    if (!valid) {
      return { ok: false, validSignature: false, reason: 'invalid_signature', keyId };
    }
    return { ok: true, validSignature: true, keyId };
  } catch (err) {
    return {
      ok: false,
      validSignature: false,
      reason: `verification_error: ${String(err?.message || err)}`,
      keyId,
    };
  }
}

/**
 * Validate structural schema conformance for `vitamin.web-lens.v1`.
 */
export function validateWebLensSchema(lens) {
  const errors = [];
  if (!lens || typeof lens !== 'object' || Array.isArray(lens)) {
    return { ok: false, errors: ['lens must be a non-null plain object'] };
  }
  if (lens.schema !== WEB_LENS_SCHEMA) {
    errors.push(`schema must equal "${WEB_LENS_SCHEMA}"`);
  }
  if (typeof lens.id !== 'string' || !LENS_ID_RE.test(lens.id)) {
    errors.push('id must be a non-empty slug (letters, digits, ., _, -)');
  }
  if (typeof lens.name !== 'string' || !lens.name.trim() || lens.name.length > 160) {
    errors.push('name must be a non-empty string (<= 160 chars)');
  }
  if (lens.description !== undefined && typeof lens.description !== 'string') {
    errors.push('description must be a string when provided');
  }
  if (lens.version !== undefined && (typeof lens.version !== 'string' || !lens.version.trim())) {
    errors.push('version must be a non-empty string when provided');
  }
  if (lens.author !== undefined && typeof lens.author !== 'string') {
    errors.push('author must be a string when provided');
  }
  if (!Array.isArray(lens.hosts) || lens.hosts.length === 0 || !lens.hosts.every((h) => typeof h === 'string' && h.trim())) {
    errors.push('hosts must be a non-empty array of host patterns');
  }
  if (typeof lens.policy !== 'string' || !VALID_POLICIES.has(lens.policy)) {
    errors.push('policy must be "readonly" or "autonomous"');
  }
  if (!Array.isArray(lens.capabilities) || !lens.capabilities.every((c) => typeof c === 'string' && c.trim())) {
    errors.push('capabilities must be an array of strings');
  }
  if (lens.hides !== undefined && (!Array.isArray(lens.hides) || !lens.hides.every((s) => typeof s === 'string'))) {
    errors.push('hides must be an array of selector strings');
  }
  if (lens.blurs !== undefined && (!Array.isArray(lens.blurs) || !lens.blurs.every((s) => typeof s === 'string'))) {
    errors.push('blurs must be an array of selector strings');
  }
  if (lens.css !== undefined && typeof lens.css !== 'string') {
    errors.push('css must be a string');
  }
  if (lens.action_guards !== undefined && !Array.isArray(lens.action_guards)) {
    errors.push('action_guards must be an array');
  }
  if (lens.plan !== undefined && (typeof lens.plan !== 'object' || lens.plan === null || Array.isArray(lens.plan))) {
    errors.push('plan must be a plain object when provided');
  }
  if (lens.createdAt !== undefined && typeof lens.createdAt !== 'string' && typeof lens.createdAt !== 'number') {
    errors.push('createdAt must be an ISO string or timestamp');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Split a CSS selector list on top-level commas, respecting `[...]` and `(...)` nesting and quotes.
 */
function splitSelectorList(raw) {
  const s = String(raw || '');
  const parts = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth++;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (ch === '[') {
      bracketDepth++;
      cur += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = cur.trim();
      if (trimmed) parts.push(trimmed);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Ensure a selector always carries `:not(html):not(body):not(article):not(main):not([role="main"])`
 * so hide/blur rules can never blank out content roots.
 */
function guardContentRootSelector(selector) {
  const parts = splitSelectorList(selector);
  return parts
    .map((part) => {
      if (part.includes(LENS_CONTENT_ROOT_GUARD)) return part;
      // Place guard before trailing pseudo-element (e.g. ::before / ::after) if present
      const pseudoIdx = part.search(/::[a-z-]+(?:\([^)]*\))?$/i);
      if (pseudoIdx > 0) {
        return `${part.slice(0, pseudoIdx)}${LENS_CONTENT_ROOT_GUARD}${part.slice(pseudoIdx)}`;
      }
      return `${part}${LENS_CONTENT_ROOT_GUARD}`;
    })
    .filter(Boolean);
}

/**
 * Compile a `WebLensV1` object into a canonical Sliverback `apply_plan`.
 * Hide and blur CSS ALWAYS appends `:not(html):not(body):not(article):not(main):not([role="main"])`.
 */
export function compileLensToPlan(lens) {
  if (!lens || typeof lens !== 'object' || Array.isArray(lens)) {
    throw new TypeError('Web lens must be a plain object');
  }
  const basePlan = lens.plan && typeof lens.plan === 'object' && !Array.isArray(lens.plan)
    ? { ...lens.plan }
    : {};

  const domCssRules = Array.isArray(basePlan.dom_css_rules)
    ? basePlan.dom_css_rules.map((r) => (r && typeof r === 'object' ? { ...r } : r))
    : [];

  const lensId = String(lens.id || 'web-lens').replace(/[^a-zA-Z0-9._-]/g, '-');

  // 1. Compile `hides` with mandatory content-root guard
  const guardedHides = [];
  for (const sel of Array.isArray(lens.hides) ? lens.hides : []) {
    if (typeof sel === 'string' && sel.trim()) {
      guardedHides.push(...guardContentRootSelector(sel));
    }
  }
  if (guardedHides.length > 0) {
    domCssRules.push({
      id: `${lensId}:hides`,
      css: `${guardedHides.join(', ')} { display: none !important; visibility: hidden !important; pointer-events: none !important; }`,
      summary: `Hide elements (${lens.name || lensId})`,
    });
  }

  // 2. Compile `blurs` with mandatory content-root guard
  const guardedBlurs = [];
  for (const sel of Array.isArray(lens.blurs) ? lens.blurs : []) {
    if (typeof sel === 'string' && sel.trim()) {
      guardedBlurs.push(...guardContentRootSelector(sel));
    }
  }
  if (guardedBlurs.length > 0) {
    domCssRules.push({
      id: `${lensId}:blurs`,
      css: `${guardedBlurs.join(', ')} { filter: blur(10px) !important; user-select: none !important; }`,
      summary: `Privacy blur (${lens.name || lensId})`,
    });
  }

  // 3. Compile custom `css`
  if (typeof lens.css === 'string' && lens.css.trim()) {
    domCssRules.push({
      id: `${lensId}:css`,
      css: lens.css.trim(),
      summary: `Custom styles (${lens.name || lensId})`,
    });
  }

  // 4. Merge `action_guards`
  const mergedActionGuards = [
    ...(Array.isArray(basePlan.action_guards) ? basePlan.action_guards.map((g) => ({ ...g })) : []),
    ...(Array.isArray(lens.action_guards) ? lens.action_guards.map((g) => ({ ...g })) : []),
  ];

  const hosts = Array.isArray(lens.hosts) ? lens.hosts : [];
  const isWildcard = hosts.some((h) => h === '*' || h === '*.*');
  const resolvedPolicy = lens.policy === 'autonomous' ? 'autonomous' : 'readonly';
  const resolvedScope = basePlan.scope || basePlan.rule_scope || (isWildcard ? 'global' : 'domain');

  const compiled = {
    ...basePlan,
    action: 'apply_plan',
    policy: resolvedPolicy,
    scope: resolvedScope,
    rule_scope: resolvedScope,
    summary: String(lens.description || lens.name || `Web Lens ${lensId}`).slice(0, 450),
  };

  if (domCssRules.length > 0) {
    compiled.dom_css_rules = domCssRules;
  }
  if (mergedActionGuards.length > 0) {
    compiled.action_guards = mergedActionGuards;
  }

  return compiled;
}

const MUTATIVE_CODE_RE =
  /\.(?:submit|requestSubmit)\s*\(|new\s+SubmitEvent\b|\bfetch\s*\([^)]*method\s*:\s*['"`](?:POST|PUT|DELETE|PATCH)['"`]/i;

function deriveLensCapabilities(lens, compiledPlan, securityViolations) {
  const caps = new Set();
  const cssTexts = [];
  const codeTexts = [];

  if (typeof compiledPlan.css === 'string' && compiledPlan.css.trim()) cssTexts.push(compiledPlan.css);
  if (typeof compiledPlan.dom_code === 'string' && compiledPlan.dom_code.trim()) codeTexts.push(compiledPlan.dom_code);
  if (typeof compiledPlan.domCode === 'string' && compiledPlan.domCode.trim()) codeTexts.push(compiledPlan.domCode);

  for (const r of compiledPlan.dom_css_rules || []) {
    if (!r || typeof r !== 'object') continue;
    if (typeof r.css === 'string' && r.css.trim()) cssTexts.push(r.css);
    if (typeof r.dom_code === 'string' && r.dom_code.trim()) codeTexts.push(r.dom_code);
    if (typeof r.domCode === 'string' && r.domCode.trim()) codeTexts.push(r.domCode);
  }

  const allCss = cssTexts.join('\n');
  if ((Array.isArray(lens.hides) && lens.hides.length > 0) || /\bdisplay\s*:\s*none\b|\bvisibility\s*:\s*hidden\b/i.test(allCss)) {
    caps.add('element_hide');
  }
  if ((Array.isArray(lens.blurs) && lens.blurs.length > 0) || /\bblur\s*\(/i.test(allCss)) {
    caps.add('privacy_blur');
  }

  const hasActionGuards = Array.isArray(compiledPlan.action_guards) && compiledPlan.action_guards.length > 0;
  if (hasActionGuards) {
    caps.add('action_guard');
    for (const g of compiledPlan.action_guards) {
      if (g && (g.condition_code || g.conditionCode)) {
        codeTexts.push(String(g.condition_code || g.conditionCode));
      }
    }
  }

  for (const plane of ['source_hooks', 'network_transforms', 'viewport_analyzers', 'live_mutators', 'alert_watchers']) {
    const arr = compiledPlan[plane];
    if (Array.isArray(arr) && arr.length > 0) {
      caps.add('dom_script');
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        for (const k of ['code', 'js', 'transform_code', 'transformCode', 'match_code', 'matchCode', 'mutate_code', 'mutateCode', 'extract_code', 'extractCode', 'condition_code', 'conditionCode', 'replace', 'append', 'patch', 'hook_code']) {
          if (typeof item[k] === 'string' && item[k].trim()) codeTexts.push(item[k]);
        }
      }
    }
  }
  if (codeTexts.length > 0) {
    caps.add('dom_script');
  }

  const hasPageActions = Array.isArray(compiledPlan.page_actions) && compiledPlan.page_actions.length > 0;
  const hasMutativeViolation = (securityViolations || []).some((v) => v.category === 'readonly_mutation');
  const hasMutativeCode = codeTexts.some((c) => MUTATIVE_CODE_RE.test(c));
  if (hasPageActions || hasMutativeViolation || hasMutativeCode) {
    caps.add('mutative');
  }

  const hasNonCssPlane = hasActionGuards || hasPageActions || caps.has('dom_script') || caps.has('mutative') ||
    SMEAGOL_RULE_FIELDS.some((f) => f !== 'dom_css_rules' && Array.isArray(compiledPlan[f]) && compiledPlan[f].length > 0);
  if (!hasNonCssPlane && cssTexts.length > 0) {
    caps.add('css_only');
  }

  return [...caps];
}

/**
 * Zero-trust audit of a Web Lens: compiles to a Sliverback plan, runs `verifyPlanSecurity` and
 * `validateSafeSmeagolPlan`, derives actual capabilities, and verifies policy invariants.
 * Returns `{ safe, ok, policy, capabilities, violations, compiledPlan }`.
 */
export function auditWebLens(lens, { pageUrl = 'https://example.com/' } = {}) {
  const schemaCheck = validateWebLensSchema(lens);
  if (!schemaCheck.ok) {
    return {
      safe: false,
      ok: false,
      policy: typeof lens?.policy === 'string' ? lens.policy : 'unknown',
      capabilities: [],
      violations: schemaCheck.errors.map((detail) => ({
        category: 'schema',
        code: 'invalid_lens_schema',
        field: 'lens',
        detail,
      })),
      compiledPlan: null,
    };
  }

  const policy = lens.policy;
  let allowedOrigin = '';
  try {
    allowedOrigin = new URL(pageUrl).origin;
  } catch {
    allowedOrigin = 'https://example.com';
  }

  const compiledPlan = compileLensToPlan(lens);
  const sec = verifyPlanSecurity(compiledPlan, {
    policyMode: policy,
    allowedOrigin,
  });

  const violations = [...(sec.violations || [])];
  const capabilities = deriveLensCapabilities(lens, compiledPlan, violations);

  if (policy === 'readonly' && capabilities.includes('mutative')) {
    if (!violations.some((v) => v.category === 'readonly_mutation')) {
      violations.push({
        category: 'readonly_mutation',
        code: 'readonly_lens_mutative_capability',
        field: 'policy',
        detail: 'Readonly lens cannot include mutative actions or state-changing scripts',
      });
    }
  }

  const validatedPlan = validateSafeSmeagolPlan(compiledPlan, pageUrl, policy);
  if (!validatedPlan && violations.length === 0) {
    violations.push({
      category: 'contract',
      code: 'plan_contract_rejected',
      field: 'plan',
      detail: 'Compiled lens plan failed validateSafeSmeagolPlan contract check',
    });
  }

  const safe = violations.length === 0 && Boolean(validatedPlan);
  return {
    safe,
    ok: safe,
    policy,
    capabilities,
    violations,
    compiledPlan: validatedPlan || compiledPlan,
  };
}

/**
 * Encode a Web Lens into a compact base64url share URL (`vitamin-lens://v1/<base64url>`,
 * `sliverback-lens://v1/<base64url>` when `scheme: 'sliverback-lens'`, or `#lens=<base64url>`
 * when `format: 'fragment'`), enforcing the 64 KB cap and schema check.
 */
export function encodeLensShareUrl(lens, { format = 'scheme', scheme = 'vitamin-lens' } = {}) {
  const check = validateWebLensSchema(lens);
  if (!check.ok) {
    throw new Error(`Invalid web lens: ${check.errors.join('; ')}`);
  }
  const json = JSON.stringify(lens);
  const bytes = Buffer.from(json, 'utf8');
  if (bytes.length > MAX_LENS_SHARE_BYTES) {
    throw new Error(`Web lens payload (${bytes.length} bytes) exceeds 64 KB limit (${MAX_LENS_SHARE_BYTES} bytes)`);
  }
  const encoded = bytes.toString('base64url');
  const resolvedScheme = scheme === 'sliverback-lens' ? 'sliverback-lens' : 'vitamin-lens';
  return format === 'fragment' ? `#lens=${encoded}` : `${resolvedScheme}://v1/${encoded}`;
}

/**
 * Decode a compact share URL (`vitamin-lens://v1/<base64url>`, `sliverback-lens://v1/<base64url>`,
 * `#lens=<base64url>`, or full URL containing `#lens=<base64url>`) with 64 KB cap and strict
 * `vitamin.web-lens.v1` schema validation. Returns `{ ok: true, lens }` or `{ ok: false, error, errors? }`.
 */
export function decodeLensShareUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'empty_share_url' };
  }
  const input = raw.trim();
  let encoded = '';

  if (input.startsWith('vitamin-lens://v1/')) {
    encoded = input.slice('vitamin-lens://v1/'.length);
  } else if (input.startsWith('sliverback-lens://v1/')) {
    encoded = input.slice('sliverback-lens://v1/'.length);
  } else if (input.startsWith('#lens=')) {
    encoded = input.slice('#lens='.length);
  } else {
    const hashIdx = input.indexOf('#lens=');
    if (hashIdx >= 0) {
      encoded = input.slice(hashIdx + '#lens='.length);
    } else {
      return { ok: false, error: 'unsupported_share_url_format' };
    }
  }

  // Strip any trailing fragment/query params if embedded inside a larger URL
  const ampIdx = encoded.indexOf('&');
  if (ampIdx >= 0) encoded = encoded.slice(0, ampIdx);
  encoded = encoded.trim();

  if (!encoded) {
    return { ok: false, error: 'missing_payload' };
  }
  if (encoded.length > MAX_SHARE_B64_CHARS) {
    return { ok: false, error: 'payload_too_large' };
  }
  if (!BASE64URL_RE.test(encoded)) {
    return { ok: false, error: 'invalid_base64url' };
  }

  let buf;
  try {
    buf = Buffer.from(encoded, 'base64url');
  } catch {
    return { ok: false, error: 'invalid_base64url' };
  }
  if (buf.length > MAX_LENS_SHARE_BYTES) {
    return { ok: false, error: 'payload_too_large' };
  }

  let lens;
  try {
    lens = JSON.parse(buf.toString('utf8'));
  } catch {
    return { ok: false, error: 'invalid_json' };
  }

  const check = validateWebLensSchema(lens);
  if (!check.ok) {
    return { ok: false, error: 'invalid_schema', errors: check.errors };
  }

  return { ok: true, lens };
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

/**
 * Four ready-to-use, zero-trust audited readonly Web Lenses.
 */
export const BUILT_IN_LENSES = deepFreeze([
  {
    schema: WEB_LENS_SCHEMA,
    id: 'trip-compare',
    name: 'Trip Compare Clean View',
    description: 'Removes sponsored travel upsells and urgency banners while highlighting prices and cancellation terms for side-by-side comparison.',
    version: '1.0.0',
    author: 'vitamin-browser',
    hosts: ['*'],
    policy: 'readonly',
    capabilities: ['css_only', 'element_hide'],
    hides: [
      '[data-testid="sponsored-listing"]',
      '[data-component="urgency-banner"]',
      '.urgency-badge',
      '.scarcity-callout',
      '.promo-interstitial',
    ],
    css: [
      '[data-testid="price"], .price-display { font-weight: 700 !important; font-size: 1.15em !important; }',
      '[data-testid="cancellation-policy"], .free-cancellation { outline: 2px solid #0f766e !important; padding: 2px 6px !important; border-radius: 4px !important; }',
    ].join('\n'),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    schema: WEB_LENS_SCHEMA,
    id: 'senior-simplified',
    name: 'Senior Simplified Reader',
    description: 'Increases legibility, spacing, and focus visibility while hiding noisy chat widgets, sticky promos, and distracting carousels.',
    version: '1.0.0',
    author: 'vitamin-browser',
    hosts: ['*'],
    policy: 'readonly',
    capabilities: ['css_only', 'element_hide'],
    hides: [
      '#intercom-container',
      '.intercom-lightweight-app',
      '#hubspot-messages-iframe-container',
      '[data-testid="promo-carousel"]',
      '.floating-chat-widget',
      '.sticky-promo-bar',
    ],
    css: [
      'body { font-size: 19px !important; line-height: 1.65 !important; letter-spacing: 0.01em !important; }',
      'a, button, input, select { min-height: 44px !important; }',
      'a:focus-visible, button:focus-visible, input:focus-visible { outline: 3px solid #1d4ed8 !important; outline-offset: 2px !important; }',
    ].join('\n'),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    schema: WEB_LENS_SCHEMA,
    id: 'privacy-focus',
    name: 'Privacy Focus & Screen-Share Shield',
    description: 'Blurs sensitive credentials, payment inputs, account numbers, and personal metadata for safe screen sharing while hiding chat and tracking widgets.',
    version: '1.0.0',
    author: 'vitamin-browser',
    hosts: ['*'],
    policy: 'readonly',
    capabilities: ['css_only', 'privacy_blur', 'element_hide'],
    hides: [
      '#intercom-container',
      '.cookie-banner',
      '.consent-banner',
    ],
    blurs: [
      'input[type="password" i]',
      '[autocomplete*="cc-" i]',
      '[autocomplete="one-time-code" i]',
      '[data-sensitive]',
      '[data-sliverback-redact]',
      '[data-testid="account-balance"]',
      '[data-testid="user-email"]',
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    schema: WEB_LENS_SCHEMA,
    id: 'no-dark-patterns',
    name: 'No Dark Patterns Guard',
    description: 'Hides fake countdown timers, scarcity pressure badges, and exit-intent nags, and adds a confirmation guard on high-friction subscription/billing actions.',
    version: '1.0.0',
    author: 'vitamin-browser',
    hosts: ['*'],
    policy: 'readonly',
    capabilities: ['element_hide', 'action_guard'],
    hides: [
      '[data-testid="countdown-timer"]',
      '[data-testid="scarcity-badge"]',
      '.countdown-banner',
      '.exit-intent-modal',
      '.confirmshaming-overlay',
      '.newsletter-takeover',
    ],
    action_guards: [
      {
        id: 'no-dark-patterns:guard-auto-renew',
        selector: 'button[data-action="enable-auto-renew"], button[data-upsell="true"], [data-testid="upsell-accept"]',
        message: 'Dark-pattern guard: verify this upsell or recurring billing change before proceeding.',
        severity: 'warn',
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
  },
]);
