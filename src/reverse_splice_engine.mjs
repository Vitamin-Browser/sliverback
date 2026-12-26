#!/usr/bin/env node
/**
 * Sliverback Bidirectional Source-Map Re-Integration Engine (Modes A, B, and C):
 *
 *   - Presentation Layer:
 *       Generates `AGENTS.md` (architecture map, provenance, wire-protocol guardrails, live workflow)
 *       and `.sliverback/symbol_table.json` (bidirectional `imputedName <-> originalMinifiedName`
 *       for JS bindings, Closure properties, CSS classes/prefixes, and production module slots).
 *
 *   - Mode C (Pre-Push Verification Gate — runs BEFORE any live swap):
 *       1. Strict `@babel/parser` syntax verification with exact `file:line:col` diagnostics
 *       2. Defense-in-depth AST security diff scan (`scanPatchSecurity`)
 *       3. Cross-chunk flat root-collision check
 *       4. Optional headless Chrome smoke check (`0` new uncaught runtime errors + after screenshot)
 *
 *   - Mode A (Surgical Reverse-Mapped AST Splicing — default for focused edits on production bundles):
 *       Diffs `base -> edited`, reverse-maps ONLY the modified module/functions back through the
 *       inverse symbol table (`imputed -> origMinified` for bindings, Closure props, and CSS classes),
 *       and splices directly into the original production bundle so all untouched modules remain
 *       byte-for-byte identical to production!
 *
 *   - Mode B (Clean ESM Rebundle + WASM Hot-Swap — auto-selected for new files, new imports, or WASM edits):
 *       Rebundles via `esbuild` preserving side-effect order + injects `buildWasmHotSwapShim`!
 */

import * as parser from '@babel/parser';
import MagicString from 'magic-string';
import fs from 'node:fs';
import path from 'node:path';
import { scanPatchSecurity } from './ast_three_way_merge.mjs';
import { rebuildWorkspaceOnce, bundleEntrySource } from './live_watch_loop.mjs';
import { getHtmlAssets, isAllowedAssetOrigin } from './html_assets.mjs';
// The engine's traverse: `numberScopes` matches its scopes against `indexScopes`' (one Babel copy).
import { BROWSER_GLOBALS, indexScopes, traverse } from '@vitamin-browser/js-ast';

/**
 * Parser options for a workspace file, by extension. `.js`/`.mjs`/`.cjs` are parsed exactly as a
 * browser executes them (no TypeScript, no JSX), so TS syntax in a `.js` file is rejected by the
 * gate instead of being published as a browser SyntaxError.
 */
export function parseOptionsFor(file = 'module.js') {
  const f = String(file || '').toLowerCase();
  let plugins = [];
  if (/\.tsx$/.test(f)) plugins = ['typescript', 'jsx', 'decorators-legacy'];
  else if (/\.(?:ts|mts|cts)$/.test(f)) plugins = ['typescript', 'decorators-legacy'];
  else if (/\.jsx$/.test(f)) plugins = ['jsx'];
  return {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    errorRecovery: false,
    plugins,
  };
}

function parseJsStrict(code, file = 'module.js') {
  return parser.parse(String(code || ''), parseOptionsFor(file));
}

/** An error tied to a source position, surfaced to the pusher as `file:line:col`. */
export class SourcePositionError extends Error {
  constructor(message, { line = 0, col = 0, kind = 'reverse_map_error' } = {}) {
    super(message);
    this.line = line;
    this.col = col;
    this.kind = kind;
  }
}

function asPositionError(err, kind) {
  if (err instanceof SourcePositionError) return err;
  return new SourcePositionError(String(err?.message || err), {
    line: err?.loc?.line || 0, col: err?.loc?.column || 0, kind,
  });
}

// A newline may continue the previous expression (for example with .map() or
// + value). Only splice the suffix independently at a real statement boundary.
function hasStandaloneAppend(base, edited) {
  if (typeof base !== 'string' || !edited.startsWith(base + '\n')) return false;
  const body = parseJsStrict(edited).program.body;
  return body.some(statement => statement.start >= base.length) &&
    !body.some(statement => statement.start < base.length && statement.end > base.length);
}

// `s3:e` -> `e`, `e@12` -> `e`, `e` -> `e`.
function bindingKeyOrigin(key) {
  const k = String(key || '');
  const scoped = /^s\d+:(.+)$/.exec(k);
  if (scoped) return scoped[1];
  const lined = /^(.+)@\d+$/.exec(k);
  if (lined) return lined[1];
  return k;
}

/**
 * Build bidirectional `.sliverback/symbol_table.json` and root `AGENTS.md` briefing for coding agents.
 */
export function buildSymbolTableAndAgentsMd({
  originMeta,
  files = {},
  manifestsByPath = {},
  assetMap = {},
  rawAssetPathsByUrl = {},
  uiSummary = {},
  wireTaintedProps = [],
}) {
  const perFile = {};
  const globalReverseBindings = {}; // imputed -> origMinified (for s0/cross-chunk)
  const globalReverseProps = {};    // imputedProp -> origProp
  const globalReverseClasses = {};  // imputedClass -> origClass

  const pathToUrl = {};
  for (const [url, vp] of Object.entries(assetMap || {})) {
    pathToUrl[vp] = url;
  }

  for (const [vp, mf] of Object.entries(manifestsByPath || {})) {
    // `forward.bindings` keeps the manifest's own keys (`s<N>:orig`, `orig@line` or `orig`), so the
    // same scope-exact renames can be re-projected and inverted per binding. `reverse.bindings` is a
    // flat `imputed -> orig` digest kept for older readers; it is ambiguous across scopes and the
    // reverse mapper does not rely on it when scoped keys are present.
    const fwdBindings = {};
    const revBindings = {};
    for (const [k, imputed] of Object.entries(mf.bindings || {})) {
      const orig = bindingKeyOrigin(k);
      if (!orig || !imputed || typeof imputed !== 'string' || orig === imputed) continue;
      fwdBindings[k] = imputed;
      revBindings[imputed] = orig;
      if (k.startsWith('s0:') || /^[A-Za-z_$][\w$]*$/.test(k)) {
        globalReverseBindings[imputed] = orig;
      }
    }
    const fwdProps = {};
    const revProps = {};
    for (const [k, imputed] of Object.entries(mf.prop_renames || {})) {
      const orig = k.includes('.') ? k.split('.').pop() : k;
      if (!orig || !imputed || orig === imputed) continue;
      fwdProps[orig] = imputed;
      revProps[imputed] = orig;
      globalReverseProps[imputed] = orig;
    }
    const fwdClasses = {};
    const revClasses = {};
    for (const [orig, imputed] of Object.entries(mf.classes || {})) {
      if (!orig || !imputed || orig === imputed) continue;
      fwdClasses[orig] = imputed;
      revClasses[imputed] = orig;
      globalReverseClasses[imputed] = orig;
    }
    perFile[vp] = {
      binding_keys: 'manifest',
      // The forward projection never rewrites class names inside JS strings, so there is nothing
      // to invert there; a projection that does must set this.
      classes_applied: Boolean(mf.classes_applied),
      assetUrl: pathToUrl[vp] || mf.parent_asset_url || null,
      rawAssetFile: pathToUrl[vp]
        ? (rawAssetPathsByUrl[pathToUrl[vp]] || null)
        : (mf.parent_asset_url ? (rawAssetPathsByUrl[mf.parent_asset_url] || null) : null),
      ...(mf.parent_asset_url ? { parent_asset_url: mf.parent_asset_url } : {}),
      ...(mf.parent_virtual_path ? { parent_virtual_path: mf.parent_virtual_path } : {}),
      ...(Array.isArray(mf.slots) ? { slots: mf.slots } : {}),
      ...(mf.heal_status ? { heal_status: mf.heal_status } : {}),
      provenance: mf.provenance || 'deterministic-prename',
      formal_score: mf.formal_score ?? 1.0,
      summary: mf.summary || '',
      forward: { bindings: fwdBindings, prop_renames: fwdProps, classes: fwdClasses },
      reverse: { bindings: revBindings, prop_renames: revProps, classes: revClasses },
      module_slot: mf.module_slot || null,
    };
  }

  const symbolTable = {
    version: 2,
    siteKey: originMeta.siteKey,
    origin: originMeta.origin,
    url: originMeta.url,
    wire_tainted_props: [...new Set(wireTaintedProps || [])],
    global_reverse: {
      bindings: globalReverseBindings,
      prop_renames: globalReverseProps,
      classes: globalReverseClasses,
    },
    files: perFile,
  };

  // Build concise, high-signal `AGENTS.md` automatically read by coding agents
  const hasDistLayout = Object.keys(files).some((p) => p.startsWith('dist/'));
  const fileRows = Object.keys(files)
    .filter((p) => !p.startsWith('.sliverback/') && p !== 'AGENTS.md' && !(hasDistLayout && p.startsWith('dist/')))
    .sort()
    .map((p) => {
      const info = perFile[p];
      const statusTag = info?.heal_status ? ` [${info.heal_status}]` : '';
      const prov = info ? `${info.provenance}${statusTag}` : 'captured';
      const summary = info?.summary ? info.summary.replace(/\|/g, '\\|').slice(0, 100) : (pathToUrl[p] || info?.parent_asset_url || '—');
      return `| \`${p}\` | ${prov} | ${summary} |`;
    });

  const landmarks = (uiSummary?.headings || uiSummary?.ax_controls || []).slice(0, 8);
  const agentsMd = [
    `# AGENTS.md — Sliverback Live Workspace (\`${originMeta.siteKey}\`)`,
    '',
    `This Git repository is a **live bidirectional source-map projection** of \`${originMeta.url}\`, managed by **Sliverback** and healed by **SourceMedic / Athelas**.`,
    '',
    '## Visual & Structural Context',
    `- **Origin**: \`${originMeta.url}\``,
    `- **Capture Method**: \`${originMeta.captureMethod || 'http'}\``,
    ...(hasDistLayout ? [
      '- **Directory Layout**:',
      '  - `src/` — **Healed, modular, editable source code** (JS modules under `src/<domain>/<name>.js` + CSS under `src/styles/`). Edit these files directly and destructively to change behavior, replace components, or add features; `git push origin main` reverse-splices your changes back into the live site bundles.',
      '  - `dist/` — Raw shipped capture from the network (**read-only reference** — never edit `dist/index.html` or minified `dist/` bundles when `src/` modules exist).',
      '  - `.sliverback/module_plan.json` — Locked Phase-1 module paths (carried forward across upstream deploys so filenames stay stable).',
      '  - `.sliverback/heal_status.json` — Live healing status per bundle (`skeleton` -> `healed` / `skipped_churn`) plus `hydrationSchemas` for pure-data globals.',
      '- **Built-in Runtime SDK (`window.sliverback`)**: available directly inside edited `src/` JS modules (`sliverback.fetch`, `sliverback.ai.classify`, `sliverback.ai.generate`, `sliverback.ai.summarize`, `sliverback.onRouteChange`, `sliverback.mountPortal`).',
    ] : []),
    `- **Live Metadata**: \`.sliverback/symbol_table.json\`, \`.sliverback/asset_map.json\`, \`.sliverback/origin.json\``,
    ...(landmarks.length ? [`- **UI Landmarks**: ${landmarks.map((x) => `\`${typeof x === 'string' ? x : JSON.stringify(x)}\``).join(', ')}`] : []),
    '',
    '## Editable Workspace Modules (`src/`)',
    '| File | Status / Provenance | Summary / Target |',
    '|---|---|---|',
    ...(fileRows.length ? fileRows : ['| *(healing in progress — check `.sliverback/heal_status.json`)* | — | — |']),
    '',
    '## Soundness Guardrails',
    ...(symbolTable.wire_tainted_props.length
      ? [`- **Wire-Protocol Keys (DO NOT rename)**: ${symbolTable.wire_tainted_props.map((k) => `\`${k}\``).join(', ')}`]
      : ['- Keep JSON / `fetch()` wire-protocol object keys compatible with the live backend.']),
    '- Do **not** manually edit `.sliverback/symbol_table.json` — Sliverback uses it automatically to reverse-map your edits back into the production bundle.',
    '- **Preserve existing function arity & positional parameters**: Athelas may infer placeholder names for previously unused minified parameters (e.g., `_arg2`, `opt`, `flag`). Use the existing positional parameter directly — never append extra positional parameters or stall asking to rename it.',
    '- New local variables/helpers you introduce are preserved safely without colliding with existing minified names.',
    '- Look at the live page first (`sliverback screenshot`, `sliverback verify`, console logs). Captured HTML and healed `src/` can miss overlays that scripts insert after load.',
    '- Keep mixed first-party modules the page needs to boot. Hide the overlay, stub a missing vendor API, and restore scrolling instead of deleting a module that also contains overlay or flag logic.',
    '- When hiding an overlay, leave `article`, `main`, and `[role="main"]` visible. A hide selector that matches a content root will hide the page itself.',
    '- After hiding an overlay, check that `html`/`body` can scroll. CSS hide alone can leave overflow locked and wheel events blocked.',
    '- Keep maps, players, visible embeds, and boot-critical SDKs such as `flags-*.js`, `secsdk_runtime_bundler`, and `webmssdk`. Drop remote flag-config fetches and third-party trackers.',
    '- A client edit cannot restore HTML the server omitted. If the live page only has a lede, say so.',
    '- **Site-wide edits across paths**: Edits to shared JS/CSS bundles travel across paths on this origin. Creating a new standalone CSS file (e.g., `src/styles/site.css`) or standalone JS module (e.g., `src/site_tweaks.js`) applies site-wide across all routes on the origin even when routes load different stylesheets/bundles. Use `route add <path>` to capture additional route HTML and lazy chunks into `routes/`.',
    '- Verify behavior after reload: content still visible, scrolling works, and a later script insertion did not put the overlay back.',
    '',
    '## How to Test & Deploy Your Edits Live',
    ...(hasDistLayout
      ? ['1. Edit any file directly under `src/` (JS modules or `src/styles/*.css`) using the readable names. Never edit `dist/index.html` or raw `dist/` bundles.']
      : ['1. Edit any file in `src/`, `styles/`, or `index.html` cleanly using the readable names.']),
    '2. Verify locally before or after pushing (commands auto-detect this workspace):',
    '   ```bash',
    '   sliverback verify                      # headless check: console/page errors + DOM',
    '   sliverback screenshot --out after.png  # render workspace overlay screenshot',
    '   sliverback diff --out-dir ./diff       # before/after pixel diff against upstream',
    '   ```',
    '3. Commit and push to apply live in your browser (auto-reloads `sliverback open`, `sliverback attach`, `sliverback proxy`, or the Firefox/Chrome extension):',
    '   ```bash',
    '   git add -A && git commit -m "Describe change" && git push origin main',
    '   ```',
    '4. On push, Sliverback automatically runs:',
    '   - **Mode C Pre-Push Gate**: strict syntax check + AST security scan + cross-chunk collision check (rejects push with exact `file:line` errors if broken).',
    '   - **Mode A Surgical Reverse-Mapped Splice**: for focused edits to existing files, reverse-maps *only* your changed functions/modules back into the untouched production bundle.',
    '   - **Mode B ESM Rebundle + WASM Hot-Swap**: for new files, new imports, or `src/wasm/*.js` edits, rebundles via `esbuild` and injects the WebAssembly hot-swap shim.',
    '5. To instantly revert the live page: `git revert HEAD && git push origin main` (or `sliverback rollback-publication`).',
    '',
  ].join('\n');

  return { symbolTable, agentsMd };
}

// ---------------------------------------------------------------------------------------------
// Scope-aware reverse mapping
// ---------------------------------------------------------------------------------------------

// Scopes in the DFS order the prenamer and `applyJsManifest` number them (`s0` = program).
function numberScopes(ast) {
  const order = [...indexScopes(ast).idToScope.values()];
  const ids = new Map(order.map((scope, i) => [scope, i]));
  const names = new Set();
  traverse(ast, {
    'Identifier|JSXIdentifier'(p) { names.add(p.node.name); },
  });
  return { ids, order, names };
}

function propKeyName(key) {
  if (!key) return '';
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  if (key.type === 'PrivateName') return `#${key.id?.name || ''}`;
  return '';
}

function calleeLabel(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') return node.computed ? '' : propKeyName(node.property);
  if (node.type === 'SequenceExpression') return calleeLabel(node.expressions.at(-1));
  return '';
}

// A stable, name-based label for a scope so the base and edited scope trees can be aligned.
function scopeLabel(scope) {
  const { node, parent } = scope.path;
  if (!node) return '';
  if (node.id?.type === 'Identifier') return node.id.name;
  if (/Method$/.test(node.type)) return `${node.kind || ''}:${node.static ? 'static:' : ''}${propKeyName(node.key)}`;
  if (!parent) return '';
  if (parent.type === 'VariableDeclarator' && parent.init === node) return parent.id?.type === 'Identifier' ? parent.id.name : '';
  if (/^(?:ObjectProperty|ClassProperty|ClassAccessorProperty)$/.test(parent.type) && parent.value === node) return `prop:${propKeyName(parent.key)}`;
  if (parent.type === 'AssignmentExpression' && parent.right === node) return `set:${calleeLabel(parent.left)}`;
  if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && parent.arguments.includes(node)) {
    return `arg${parent.arguments.indexOf(node)}:${calleeLabel(parent.callee)}`;
  }
  return '';
}

function scopeTree(order) {
  const nodes = new Map();
  for (const scope of order) nodes.set(scope, { scope, type: scope.path.node?.type || '', label: scopeLabel(scope), children: [] });
  for (const scope of order) {
    let parent = scope.parent;
    while (parent && !nodes.has(parent)) parent = parent.parent;
    if (parent) nodes.get(parent).children.push(nodes.get(scope));
  }
  return nodes.get(order[0]);
}

// Align edited scopes to base scopes (same type and label, in order, tolerating insertions and
// deletions). Misalignment is never unsound: bindings are renamed as a whole, so it only costs
// byte fidelity of the affected statement.
function alignScopeTrees(baseRoot, editRoot, { children = true } = {}) {
  const aligned = new Map();
  const compat = (b, e) => b.type === e.type && b.label === e.label;
  const stack = [[baseRoot, editRoot]];
  while (stack.length) {
    const [b, e] = stack.pop();
    aligned.set(e.scope, b.scope);
    if (!children) continue;
    const B = b.children;
    const E = e.children;
    let i = 0;
    let j = 0;
    while (i < B.length && j < E.length) {
      if (compat(B[i], E[j])) { stack.push([B[i++], E[j++]]); continue; }
      let skip = null;
      for (let k = 1; k <= 32 && !skip; k++) {
        if (j + k < E.length && compat(B[i], E[j + k])) skip = { e: k };
        else if (i + k < B.length && compat(B[i + k], E[j])) skip = { b: k };
      }
      if (!skip) { i++; j++; } else if (skip.e) j += skip.e; else i += skip.b;
    }
  }
  return aligned;
}

// Index the manifest's forward keys: scoped `s<N>:orig`, line-keyed `orig@line`, plain `orig`.
function indexForwardBindings(fileEntry = {}) {
  const scoped = new Map(); // `${N}:${imputed}` -> [orig]
  const lined = new Map(); // `${imputed}@${line}` -> orig
  const flat = new Map(); // imputed -> orig
  const add = (map, key, orig) => map.set(key, [...(map.get(key) || []), orig]);
  for (const [k, imputed] of Object.entries(fileEntry?.forward?.bindings || {})) {
    if (!imputed || typeof imputed !== 'string') continue;
    const m = /^s(\d+):(.+)$/.exec(k);
    if (m) { add(scoped, `${m[1]}:${imputed}`, m[2]); continue; }
    const l = /^(.+)@(\d+)$/.exec(k);
    if (l) { lined.set(`${imputed}@${l[2]}`, l[1]); continue; }
    if (!flat.has(imputed)) flat.set(imputed, k);
  }
  // Pre-v2 tables only carried a flat digest: best effort, still binding-resolved.
  if (fileEntry?.binding_keys !== 'manifest') {
    for (const [imputed, orig] of Object.entries(fileEntry?.reverse?.bindings || {})) {
      if (typeof orig === 'string' && !flat.has(imputed)) flat.set(imputed, orig);
    }
  }
  return { scoped, lined, flat };
}

// For one parsed base (the projected workspace file): which binding was forward-renamed from what.
function forwardRenamesInBase(baseOrder, fwd) {
  const renamed = new Map(); // scope -> Map(name -> orig)
  baseOrder.forEach((scope, idx) => {
    for (const [name, binding] of Object.entries(scope.bindings)) {
      const line = binding.identifier?.loc?.start?.line;
      const candidates = [
        ...(fwd.scoped.get(`${idx}:${name}`) || []),
        ...(line && fwd.lined.has(`${name}@${line}`) ? [fwd.lined.get(`${name}@${line}`)] : []),
        ...(fwd.flat.has(name) ? [fwd.flat.get(name)] : []),
      ];
      // A rename refused for a collision leaves the original name bound in the same scope.
      const orig = candidates.find((o) => o && o !== name && !scope.hasOwnBinding(o));
      if (!orig) continue;
      if (!renamed.has(scope)) renamed.set(scope, new Map());
      renamed.get(scope).set(name, orig);
    }
  });
  return renamed;
}

function isLabelIdentifier(p) {
  const { parent } = p;
  return (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') && p.key === 'label';
}

function isExportedBinding(binding) {
  const bp = binding.path;
  if (bp?.parentPath?.isExportDeclaration?.() || bp?.parentPath?.parentPath?.isExportDeclaration?.()) return true;
  return binding.referencePaths.some((r) => r.parentPath?.isExportSpecifier?.() || r.parentPath?.isExportDefaultDeclaration?.());
}

// The binding an identifier path refers to (a function declaration's name lives in the outer scope).
function bindingOf(p) {
  if (p.parentPath?.isFunctionDeclaration() && p.key === 'id') return p.scope.parent?.getBinding(p.node.name) || null;
  return p.scope.getBinding(p.node.name) || null;
}

function isNameReference(p) {
  if (isLabelIdentifier(p)) return false;
  if (p.parent.type === 'ImportSpecifier' && p.key === 'imported') return false;
  if (p.parent.type === 'ExportSpecifier' && p.key === 'exported') return false;
  return p.isReferencedIdentifier() || p.isBindingIdentifier();
}

function revPropLookup(revProps, name) {
  return Object.hasOwn(revProps, name) && typeof revProps[name] === 'string' ? revProps[name] : null;
}

const CLASS_LIST_RE = /^\s*[A-Za-z_-][\w-]*(?:\s+[A-Za-z_-][\w-]*)*\s*$/;

/**
 * Reverse-map an agent-edited JS file (`imputedName -> origMinifiedName`) so it splices cleanly
 * back into the untouched production bundle.
 *
 * Renames are resolved per binding, never per name: each edited scope is aligned to the projected
 * base file (`baseCode`), and an identifier is renamed only when its binding is one the forward
 * projection renamed (keyed by the prenamer's `s<N>:` scope numbering). Unbound globals keep their
 * names. Bindings the agent introduced keep theirs unless that would redeclare, shadow or capture
 * another binding after mapping, in which case the new binding (never an original one) gets a fresh
 * `__sb_` name. Without `baseCode` the edited file is taken as its own base.
 *
 * Options:
 *   baseCode        projected workspace file the edit started from (recommended)
 *   alignChildren   false: only the program scope is aligned (used for an appended suffix)
 *   extraTakenNames names a new top-level binding must not take (e.g. other chunks' globals)
 *   file            workspace path, for parser options and diagnostics
 */
export function reverseMapEditedJs(editedCode, fileEntry = {}, globalReverse = {}, {
  extraTakenNames = new Set(),
  baseCode = null,
  alignChildren = true,
  file = 'module.js',
} = {}) {
  const parseFile = /\.(?:[mc]?js)$/i.test(file) ? 'module.jsx' : file;
  let ast;
  try {
    ast = parseJsStrict(editedCode, parseFile);
  } catch (err) {
    throw asPositionError(err, 'syntax_error');
  }
  const revProps = { __proto__: null, ...(globalReverse?.prop_renames || {}), ...(fileEntry?.reverse?.prop_renames || {}) };
  const revClasses = fileEntry?.classes_applied ? new Map(Object.entries(fileEntry?.reverse?.classes || {})) : new Map();
  const crossFile = { __proto__: null, ...(globalReverse?.bindings || {}) };

  const edit = numberScopes(ast);
  const editProgram = edit.order[0];
  let base = edit;
  let aligned;
  if (typeof baseCode === 'string' && baseCode !== editedCode) {
    base = numberScopes(parseJsStrict(baseCode, parseFile));
    aligned = alignScopeTrees(scopeTree(base.order), scopeTree(edit.order), { children: alignChildren });
  } else {
    aligned = new Map(edit.order.map((scope) => [scope, scope]));
  }
  const baseProgram = base.order[0];
  const fwd = indexForwardBindings(fileEntry);
  const baseRenamed = forwardRenamesInBase(base.order, fwd);
  const baseGlobals = new Set(Object.keys(baseProgram?.globals || {}));

  const taken = new Set([...edit.names, ...base.names, ...extraTakenNames]);
  for (const origs of fwd.scoped.values()) for (const o of origs) taken.add(o);
  for (const o of fwd.flat.values()) taken.add(o);
  const appendMode = !alignChildren && base !== edit;
  const programTaken = new Set(extraTakenNames);
  if (appendMode) {
    for (const name of Object.keys(baseProgram.bindings)) programTaken.add(baseRenamed.get(baseProgram)?.get(name) || name);
  }

  // 1. Decide a target name for every binding in the edited file.
  const infos = [];
  const infoOf = new Map();
  const infoOfIdentifier = new Map();
  for (const scope of edit.order) {
    const baseScope = aligned.get(scope);
    const isProgram = scope === editProgram;
    for (const [name, binding] of Object.entries(scope.bindings)) {
      const original = Boolean(baseScope && baseScope.hasOwnBinding(name));
      const orig = original ? baseRenamed.get(baseScope)?.get(name) : null;
      // A class declaration's name is one identifier bound in two scopes: one decision for both.
      const shared = binding.identifier && infoOfIdentifier.get(binding.identifier);
      if (shared) {
        if (orig && shared.prio < 3 && !shared.fixed) Object.assign(shared, { target: orig, prio: 3 });
        shared.bindings.push(binding);
        infoOf.set(binding, shared);
        continue;
      }
      const info = { binding, bindings: [binding], scope, name, target: orig || name, prio: orig ? 3 : original ? 2 : 1, fixed: false };
      if (binding.identifier) infoOfIdentifier.set(binding.identifier, info);
      if (isProgram) {
        // Other scripts and chunks see top-level names: original ones are never renamed.
        info.fixed = Boolean(orig) || (original && !programTaken.has(name)) || isExportedBinding(binding);
        if (!info.fixed && programTaken.has(info.target)) info.target = null;
      }
      infos.push(info);
      infoOf.set(binding, info);
    }
  }
  const fresh = (name) => {
    let cand = `__sb_${name}`;
    for (let i = 2; taken.has(cand); i++) cand = `__sb_${name}_${i}`;
    taken.add(cand);
    return cand;
  };
  for (const info of infos) if (info.target === null) info.target = fresh(info.name);

  // Unbound references: a base top-level binding the edit no longer declares here (or an appended
  // suffix reads) maps to its original; another chunk's top-level readable name maps through the
  // global table unless it is a host global or was already read unbound in the base.
  const unbound = [];
  traverse(ast, {
    'Identifier|JSXIdentifier'(p) {
      if (p.node.type === 'JSXIdentifier' ? !p.isReferencedIdentifier() : !isNameReference(p)) return;
      if (bindingOf(p)) return;
      unbound.push(p);
    },
  });
  const unboundTargets = new Map();
  for (const p of unbound) {
    const name = p.node.name;
    if (unboundTargets.has(name)) continue;
    const hasBase = base !== edit;
    const baseOrig = hasBase ? baseRenamed.get(baseProgram)?.get(name) : null;
    let target = name;
    if (baseOrig) target = baseOrig;
    else if (typeof crossFile[name] === 'string' && !BROWSER_GLOBALS.has(name) && !baseGlobals.has(name) &&
      !(hasBase && baseProgram.hasOwnBinding(name))) target = crossFile[name];
    unboundTargets.set(name, target);
  }

  // 2. Resolve redeclarations and captures that the mapping would introduce.
  const conflictError = (a, b) => {
    const loc = (b.binding.identifier || a.binding.identifier)?.loc?.start || {};
    return new SourcePositionError(
      `Reverse mapping would make '${a.name}' and '${b.name}' the same name '${a.target}' at line ${loc.line || 0}; rename one of them.`,
      { line: loc.line || 0, col: loc.column || 0, kind: 'reverse_map_conflict' },
    );
  };
  // Each settled conflict gives the loser a globally fresh name, so it can never conflict again:
  // rounds repeat only until a pass finds nothing (bounded by the number of bindings).
  const byScope = new Map();
  const index = (info) => {
    if (!byScope.has(info.scope)) byScope.set(info.scope, new Map());
    const m = byScope.get(info.scope);
    if (!m.has(info.target)) m.set(info.target, []);
    m.get(info.target).push(info);
  };
  for (const info of infos) index(info);
  let changed = false;
  const retarget = (info) => {
    const group = byScope.get(info.scope)?.get(info.target) || [];
    group.splice(group.indexOf(info), 1);
    info.target = fresh(info.name);
    index(info);
    changed = true;
  };
  // Keeps `keep`'s name; the other binding gets a fresh one. Original bindings outrank new ones.
  const settle = (keep, lose) => {
    if (lose.fixed || (!keep.fixed && keep.prio < lose.prio)) [keep, lose] = [lose, keep];
    if (lose.fixed) throw conflictError(keep, lose);
    retarget(lose);
  };
  for (let round = 0; round <= infos.length + 1; round++) {
    changed = false;
    for (const m of byScope.values()) {
      for (const group of [...m.values()]) {
        if (group.length < 2) continue;
        const sorted = [...group].sort((x, y) => Number(y.fixed) - Number(x.fixed) || y.prio - x.prio);
        for (const other of sorted.slice(1)) settle(sorted[0], other);
      }
    }
    for (const info of infos) {
      for (const ref of info.bindings.flatMap((bd) => [...bd.referencePaths, ...bd.constantViolations])) {
        for (let sc = ref.scope; sc && sc !== info.scope; sc = sc.parent) {
          const shadow = byScope.get(sc)?.get(info.target)?.find((y) => y !== info);
          if (shadow) { settle(info, shadow); break; }
        }
      }
    }
    for (const p of unbound) {
      const target = unboundTargets.get(p.node.name);
      for (let sc = p.scope; sc; sc = sc.parent) {
        const shadow = byScope.get(sc)?.get(target)?.[0];
        if (!shadow) continue;
        if (shadow.fixed) {
          const loc = p.node.loc?.start || {};
          throw new SourcePositionError(
            `Reverse mapping would make the global '${p.node.name}' resolve to '${shadow.name}' at line ${loc.line || 0}; rename '${shadow.name}'.`,
            { line: loc.line || 0, col: loc.column || 0, kind: 'reverse_map_conflict' },
          );
        }
        retarget(shadow);
      }
    }
    if (!changed) break;
    if (round === infos.length + 1) throw new SourcePositionError('Reverse mapping did not converge.', { kind: 'reverse_map_conflict' });
  }

  // 3. Rewrite: each identifier resolves through its binding; properties through the prop table.
  const ms = new MagicString(editedCode);
  const done = new Set();
  const skipNodes = new Set();
  let reverseMappedCount = 0;
  const put = (start, end, text) => {
    if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return;
    const key = `${start}:${end}`;
    if (done.has(key)) return;
    done.add(key);
    ms.overwrite(start, end, text);
    reverseMappedCount++;
  };
  const targetFor = (p) => {
    const binding = bindingOf(p);
    if (binding) return infoOf.get(binding)?.target || p.node.name;
    return unboundTargets.get(p.node.name) || p.node.name;
  };
  const shorthandValue = (p) => {
    const { parent, parentPath } = p;
    if (parent.type === 'ObjectProperty' && parent.shorthand) return true;
    return parent.type === 'AssignmentPattern' && p.key === 'left' &&
      parentPath.parent.type === 'ObjectProperty' && parentPath.parent.shorthand && parentPath.key === 'value';
  };

  traverse(ast, {
    ObjectProperty(p) {
      const n = p.node;
      if (n.computed) return;
      if (n.shorthand && n.key?.type === 'Identifier') {
        // `{ count }` with count -> a keeps the wire key: `{ count: a }` (`{ count: a = 5 }` in patterns).
        const keyName = n.key.name;
        const keyTarget = revPropLookup(revProps, keyName) || keyName;
        const vp = p.get('value');
        const idp = vp.isAssignmentPattern() ? vp.get('left') : vp;
        const valueTarget = idp.isIdentifier() ? targetFor(idp) : keyName;
        if (keyTarget === keyName && valueTarget === keyName) return;
        put(n.key.start, n.key.end, keyTarget === valueTarget ? valueTarget : `${keyTarget}: ${valueTarget}`);
        return;
      }
      if (n.key?.type === 'Identifier') {
        const orig = revPropLookup(revProps, n.key.name);
        const keyTarget = orig || n.key.name;
        // `{ d: dReadable }` that the forward rename expanded from `{ d }` collapses back.
        const vp = p.get('value');
        const idp = vp.isAssignmentPattern() ? vp.get('left') : vp;
        if (idp.isIdentifier() && !n.extra?.parenthesized && isNameReference(idp)) {
          const valueTarget = targetFor(idp);
          if (valueTarget === keyTarget && valueTarget !== idp.node.name) {
            skipNodes.add(idp.node);
            put(n.key.start, idp.node.end, valueTarget);
            return;
          }
        }
        if (orig && orig !== n.key.name) put(n.key.start, n.key.end, orig);
      }
    },
    'MemberExpression|OptionalMemberExpression'(p) {
      const prop = p.node.property;
      if (p.node.computed || prop?.type !== 'Identifier') return;
      const orig = revPropLookup(revProps, prop.name);
      if (orig && orig !== prop.name) put(prop.start, prop.end, orig);
    },
    'ObjectMethod|ClassMethod|ClassProperty|ClassAccessorProperty'(p) {
      const { key } = p.node;
      if (p.node.computed || key?.type !== 'Identifier' || (p.node.type === 'ClassMethod' && p.node.kind === 'constructor')) return;
      const orig = revPropLookup(revProps, key.name);
      if (orig && orig !== key.name) put(key.start, key.end, orig);
    },
    Identifier(p) {
      if (skipNodes.has(p.node) || shorthandValue(p) || !isNameReference(p)) return;
      const name = p.node.name;
      const target = targetFor(p);
      if (!target || target === name) return;
      const { parent } = p;
      if (parent.type === 'ImportSpecifier' && p.key === 'local' && parent.imported?.start === p.node.start) {
        put(p.node.start, p.node.end, `${propKeyName(parent.imported)} as ${target}`);
      } else if (parent.type === 'ExportSpecifier' && p.key === 'local' && parent.exported?.start === p.node.start) {
        put(p.node.start, p.node.end, `${target} as ${propKeyName(parent.exported)}`);
      } else {
        put(p.node.start, p.node.end, target);
      }
    },
    JSXIdentifier(p) {
      if (!p.isReferencedIdentifier()) return;
      const target = targetFor(p);
      if (target && target !== p.node.name) put(p.node.start, p.node.end, target);
    },
    StringLiteral(p) {
      if (!revClasses.size || !CLASS_LIST_RE.test(p.node.value)) return;
      const next = p.node.value.replace(/[^\s]+/g, (tok) => revClasses.get(tok) ?? tok);
      if (next !== p.node.value) put(p.node.start, p.node.end, JSON.stringify(next));
    },
  });

  const code = ms.toString();
  try {
    parseJsStrict(code, parseFile);
  } catch (err) {
    throw asPositionError(err, 'reverse_map_error');
  }
  const renamedNew = infos.filter((i) => i.prio === 1 && i.target !== i.name).map((i) => ({ from: i.name, to: i.target }));
  return { ok: true, code, reverseMappedCount, renamedNew };
}

/**
 * Mode A: Surgically splice ONLY the changed top-level functions/classes (or exact module byte slot)
 * from `reverseMappedCode` back into `rawProductionCode`, keeping ALL untouched production code
 * byte-for-byte identical!
 */
export function spliceIntoProductionBundle(rawProductionCode, reverseMappedCode, { baseReverseMappedCode = null, moduleSlot = null } = {}) {
  // Fast path 1: Exact module byte-slot splice (e.g. Webpack/esbuild module body inside mega-bundle!)
  if (
    moduleSlot &&
    typeof moduleSlot.start === 'number' &&
    typeof moduleSlot.end === 'number' &&
    moduleSlot.start >= 0 &&
    moduleSlot.end <= rawProductionCode.length &&
    moduleSlot.end > moduleSlot.start
  ) {
    const spliced = rawProductionCode.slice(0, moduleSlot.start) + reverseMappedCode + rawProductionCode.slice(moduleSlot.end);
    parseJsStrict(spliced);
    return { ok: true, strategy: 'byte_slot_splice', code: spliced, splicedUnits: 1 };
  }

  // Nothing changed after reverse mapping: production stays byte-for-byte identical.
  if (typeof baseReverseMappedCode === 'string' && baseReverseMappedCode === reverseMappedCode) {
    return { ok: true, strategy: 'unchanged', code: rawProductionCode, splicedUnits: 0 };
  }

  // Fast path 2: AST top-level declaration surgical splice (replaces ONLY modified functions/classes/vars!)
  const prodAst = parseJsStrict(rawProductionCode);
  const revAst = parseJsStrict(reverseMappedCode);
  const baseAst = baseReverseMappedCode ? parseJsStrict(baseReverseMappedCode) : null;

  const getStmtKey = (st) => {
    if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id?.name) return `${st.type}:${st.id.name}`;
    if (st.type === 'VariableDeclaration' && st.declarations?.length === 1 && st.declarations[0].id?.type === 'Identifier') {
      return `Var:${st.declarations[0].id.name}`;
    }
    return null;
  };

  const getStmtVarNames = (st) => {
    if (!st || st.type !== 'VariableDeclaration') return [];
    const out = [];
    for (const d of st.declarations || []) {
      if (d.id?.type === 'Identifier') out.push(`Var:${d.id.name}`);
    }
    return out;
  };
  const sigImports = (astNode) =>
    JSON.stringify(
      (astNode?.program?.body || [])
        .filter((st) => st.type === 'ImportDeclaration')
        .map((st) => [
          st.source?.value || '',
          (st.specifiers || []).map((s) => [s.type, s.imported?.name || '', s.local?.name || '']),
        ])
    );

  // Splicing by key needs every key to name exactly one top-level statement (`var a` twice,
  // or a function redeclared, would patch the wrong one or both): use the whole asset instead.
  const hasDuplicateKeys = (astNode) => {
    const seen = new Set();
    for (const st of astNode?.program?.body || []) {
      const names = new Set([getStmtKey(st), ...getStmtVarNames(st)].filter(Boolean).map((k) => k.replace(/^[^:]+:/, '')));
      for (const name of names) {
        if (seen.has(name)) return true;
        seen.add(name);
      }
    }
    return false;
  };
  if (hasDuplicateKeys(prodAst) || hasDuplicateKeys(revAst) || (baseAst && hasDuplicateKeys(baseAst))) {
    return { ok: true, strategy: 'whole_asset_reverse_mapped', code: reverseMappedCode, splicedUnits: 1 };
  }

  if (baseAst) {
    // Declarations are patched in place below. Moving or removing one, or changing an
    // unkeyed listener/initializer in the same edit, requires the complete edited asset.
    const before = baseAst.program.body;
    const after = revAst.program.body;
    const needsWholeFile = after.length < before.length || before.some((statement, index) => {
      const replacement = after[index];
      const key = getStmtKey(statement);
      if (key !== getStmtKey(replacement)) return true;
      return !key && baseReverseMappedCode.slice(statement.start, statement.end) !==
        reverseMappedCode.slice(replacement.start, replacement.end);
    }) || after.slice(before.length).some(statement => !getStmtKey(statement));
    if (needsWholeFile) return { ok: true, strategy: 'whole_asset_reverse_mapped', code: reverseMappedCode, splicedUnits: 1 };
  }

  const baseByKey = new Map();
  if (baseAst) {
    for (const st of baseAst.program.body || []) {
      const k = getStmtKey(st);
      if (k) baseByKey.set(k, baseReverseMappedCode.slice(st.start, st.end));
    }
  }

  const revByKey = new Map();
  const newExtraStmts = [];
  const prodKeys = new Set();
  const prodMultiVarKeys = new Set();
  for (const st of prodAst.program.body || []) {
    const k = getStmtKey(st);
    if (k) prodKeys.add(k);
    else if (st.type === 'VariableDeclaration' && (st.declarations || []).length > 1) {
      for (const vk of getStmtVarNames(st)) prodMultiVarKeys.add(vk);
    }
  }

  const importsDiffer = sigImports(prodAst) !== sigImports(revAst);
  let touchesMultiVar = false;
  for (const st of revAst.program.body || []) {
    const k = getStmtKey(st);
    const snippet = reverseMappedCode.slice(st.start, st.end);
    const changedVsBase = !baseByKey.has(k) || baseByKey.get(k) !== snippet;
    if (k && prodMultiVarKeys.has(k)) {
      // `var a=1,b=2` in production is `var a = 1; var b = 2;` once normalized. Unchanged halves are already in
      // the bundle (re-appending them would re-run initializers); a changed half can't be spliced by key.
      if (changedVsBase) {
        touchesMultiVar = true;
        break;
      }
      continue;
    }
    if (k && prodKeys.has(k)) {
      if (changedVsBase) {
        revByKey.set(k, snippet);
      }
    } else if (k && !prodKeys.has(k)) {
      if (baseByKey.has(k)) {
        // Present at capture time but not addressable in the production bundle: unchanged means it is still
        // there in another shape; changed means it can only be delivered by the whole-file fallback.
        if (!changedVsBase) continue;
        touchesMultiVar = true;
        break;
      }
      // Brand-new helper added by coding agent!
      newExtraStmts.push(snippet);
    }
  }

  if (touchesMultiVar || ((revByKey.size > 0 || newExtraStmts.length > 0) && importsDiffer)) {
    // Minified comma-joined declarations or renamed ESM import bindings cannot be
    // spliced by single-statement key without duplicating declarations.
    return { ok: true, strategy: 'whole_asset_reverse_mapped', code: reverseMappedCode, splicedUnits: 1 };
  }

  if (revByKey.size === 0 && newExtraStmts.length === 0) {
    // Fallback: whole-file edited (e.g. top-level expression statement changed)
    return { ok: true, strategy: 'whole_asset_reverse_mapped', code: reverseMappedCode, splicedUnits: 1 };
  }

  const ms = new MagicString(rawProductionCode);
  let splicedUnits = 0;
  for (const st of prodAst.program.body || []) {
    const k = getStmtKey(st);
    if (k && revByKey.has(k)) {
      ms.overwrite(st.start, st.end, revByKey.get(k));
      splicedUnits++;
    }
  }
  if (newExtraStmts.length) {
    ms.append('\n' + newExtraStmts.join('\n') + '\n');
    splicedUnits += newExtraStmts.length;
  }

  const spliced = ms.toString();
  parseJsStrict(spliced);
  return { ok: true, strategy: 'ast_declaration_splice', code: spliced, splicedUnits };
}

const JS_FILE_RE = /\.(?:[mc]?js|jsx|ts|tsx|mts|cts)$/i;
const BROWSER_JS_RE = /\.(?:[mc]?js|jsx)$/i;

function sitePageUrl(...fileSets) {
  for (const files of fileSets) {
    try {
      const meta = JSON.parse(files?.['.sliverback/origin.json'] || '{}');
      if (meta.url || meta.origin) return meta.url || meta.origin;
    } catch {}
  }
  return '';
}

function lineOfOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

// `index.html` edits: syntax-check and security-scan inline scripts, and reject newly added
// `<script src>` pointing off the site.
function gateHtml(rel, baseHtml, html, { pageUrl, allowUnsafe, diagnostics, securityViolations }) {
  let before;
  let after;
  let baseHrefBefore;
  let baseHrefAfter;
  try {
    const beforeAssets = getHtmlAssets(baseHtml || '');
    const afterAssets = getHtmlAssets(html);
    before = beforeAssets.scripts;
    after = afterAssets.scripts;
    baseHrefBefore = beforeAssets.baseHref;
    baseHrefAfter = afterAssets.baseHref;
  } catch (err) {
    diagnostics.push({ file: rel, kind: 'syntax_error', line: 0, col: 0, message: String(err?.message || err).slice(0, 220) });
    return;
  }
  const parses = (code) => { try { parseJsStrict(code); return true; } catch { return false; } };
  const baseInline = new Set(before.filter((s) => s.src === undefined).map((s) => s.code));
  const editedInline = [];
  for (const slot of after.filter((s) => s.src === undefined)) {
    if (baseInline.has(slot.code)) { editedInline.push(slot.code); continue; }
    try {
      parseJsStrict(slot.code);
      editedInline.push(slot.code);
    } catch (err) {
      const firstLine = lineOfOffset(html, slot.start);
      diagnostics.push({
        file: rel, kind: 'syntax_error',
        line: firstLine + (err?.loc?.line || 1) - 1, col: err?.loc?.column || 0,
        message: `Inline <script>: ${String(err?.message || err).slice(0, 200)}`,
      });
    }
  }
  if (allowUnsafe) return;
  const violations = [];
  const scan = scanPatchSecurity([...baseInline].filter(parses), editedInline, { siteOrigin: pageUrl });
  if (scan.blocked) violations.push(...scan.violations);
  // Relative script URLs resolve against the document's <base href>, not the page URL, and the browser's URL
  // parser reads `\` as `/`; resolve them for real (against a placeholder origin when the page is unknown).
  const PLACEHOLDER_PAGE = 'https://sliverback-page.invalid/';
  const page = pageUrl || PLACEHOLDER_PAGE;
  const isOffSite = (url) => {
    if (pageUrl) return !isAllowedAssetOrigin(url, pageUrl);
    try {
      const u = new URL(url, PLACEHOLDER_PAGE);
      return u.origin !== new URL(PLACEHOLDER_PAGE).origin;
    } catch {
      return true;
    }
  };
  const docBase = (href) => {
    if (href === null || href === undefined) return page;
    try { return new URL(String(href).trim(), page).href; } catch { return page; }
  };
  const baseAfter = docBase(baseHrefAfter);
  if ((baseHrefAfter ?? null) !== (baseHrefBefore ?? null) && baseHrefAfter !== null && baseHrefAfter !== undefined) {
    if (isOffSite(baseAfter)) violations.push({ rule: 'remote_base_href', added_count: 1, src: String(baseHrefAfter).trim() });
  }
  const baseScriptUrls = new Set(before.filter((s) => s.src !== undefined).map((s) => {
    try { return new URL(String(s.src).trim(), docBase(baseHrefBefore)).href; } catch { return String(s.src).trim(); }
  }));
  for (const slot of after) {
    if (slot.src === undefined) continue;
    const src = String(slot.src).trim();
    let resolved;
    try { resolved = new URL(src, baseAfter).href; } catch { resolved = null; }
    if (resolved && baseScriptUrls.has(resolved)) continue;
    if (!resolved || isOffSite(resolved)) violations.push({ rule: 'remote_script_src', added_count: 1, src });
  }
  if (violations.length) {
    securityViolations.push({ file: rel, violations });
    diagnostics.push({
      file: rel, kind: 'security_gate_blocked', line: 0, col: 0,
      message: `Blocked suspicious new pattern(s): ${violations.map((v) => v.src ? `${v.rule} (${v.src})` : v.rule).join(', ')}`,
    });
  }
}

/**
 * Mode C — Pre-Push Verification Gate:
 * Validates EVERY modified or added JS file (parsed by extension: `.js` must be plain browser
 * JavaScript) and every `index.html` edit for syntax and security-diff violations BEFORE touching
 * any live browser override. New files are scanned against an empty base.
 */
export function runPrePushVerificationGate({ baseFiles = {}, editedFiles = {}, allowUnsafe = false, siteOrigin = '' } = {}) {
  const diagnostics = [];
  const securityViolations = [];
  const changedJsFiles = [];
  const pageUrl = siteOrigin || sitePageUrl(baseFiles, editedFiles);

  for (const [rel, content] of Object.entries(editedFiles)) {
    if (typeof content !== 'string' || rel.startsWith('.sliverback/')) continue;
    if (baseFiles[rel] === content) continue;
    if (/\.html?$/i.test(rel)) {
      gateHtml(rel, baseFiles[rel], content, { pageUrl, allowUnsafe, diagnostics, securityViolations });
      continue;
    }
    if (!JS_FILE_RE.test(rel)) continue;
    changedJsFiles.push(rel);

    // 1. Strict Babel syntax check with exact file:line:col diagnostics
    try {
      parseJsStrict(content, rel);
    } catch (err) {
      diagnostics.push({
        file: rel,
        kind: 'syntax_error',
        line: err?.loc?.line || 0,
        col: err?.loc?.column || 0,
        message: String(err?.message || err).slice(0, 220),
      });
      continue;
    }

    // 2. Defense-in-depth AST security diff gate (new files diff against nothing)
    if (!allowUnsafe) {
      const scan = scanPatchSecurity(typeof baseFiles[rel] === 'string' ? baseFiles[rel] : '', content, { siteOrigin: pageUrl });
      if (scan.blocked) {
        securityViolations.push({ file: rel, violations: scan.violations });
        diagnostics.push({
          file: rel,
          kind: 'security_gate_blocked',
          line: 0,
          col: 0,
          message: `Blocked suspicious new pattern(s): ${(scan.violations || []).map((v) => v.rule || v.kind || JSON.stringify(v)).join(', ')}`,
        });
      }
    }
  }

  return {
    ok: diagnostics.length === 0,
    checked_files: changedJsFiles.length,
    diagnostics,
    securityViolations,
  };
}

/** Where a snapshot keeps the captured page: `dist/index.html` in the dist/src layout, else `index.html`. */
export function pageDocumentPath(files) {
  return typeof files?.['dist/index.html'] === 'string' ? 'dist/index.html' : 'index.html';
}

const isPageDocument = (vp) => vp === 'index.html' || vp === 'dist/index.html';

// A module recovered from a bundle is renamed by its own entry on top of the bundle's.
function splitModuleEntry(parentEntry, modEntry) {
  const merged = { ...parentEntry, ...modEntry };
  for (const side of ['forward', 'reverse']) {
    merged[side] = {};
    for (const kind of ['bindings', 'prop_renames', 'classes']) {
      merged[side][kind] = { ...(parentEntry[side]?.[kind] || {}), ...(modEntry[side]?.[kind] || {}) };
    }
  }
  return merged;
}

/** The captured page with every edited inline script, or edited module recovered from one, put back in its slot. */
function mergeInlineScripts(baseFiles, editedFiles, fileEntries, globalRev) {
  const index = JSON.parse(baseFiles['.sliverback/inline_scripts.json'] || '{}');
  const modulesByScript = new Map(); // inline script -> edited modules recovered from it
  for (const [file, text] of Object.entries(editedFiles)) {
    if (text === baseFiles[file]) continue;
    if (/^(?:src|dist)\/inline_\d+\.js$/.test(file) && !Object.hasOwn(index, file) && !fileEntries[file]?.parent_virtual_path) {
      throw new Error(`The captured top document has no matching inline slot for ${file}.`);
    }
    const parent = fileEntries[file]?.parent_virtual_path;
    if (parent && Object.hasOwn(index, parent) && BROWSER_JS_RE.test(file)) {
      modulesByScript.set(parent, [...(modulesByScript.get(parent) || []), file]);
    }
  }
  const doc = pageDocumentPath(baseFiles);
  const edits = Object.entries(index).filter(([file]) => editedFiles[file] !== baseFiles[file] || modulesByScript.has(file));
  const html = editedFiles[doc];
  if (!edits.length) return html;
  if (typeof html !== 'string') throw new Error(`Inline edits require ${doc}.`);
  const original = getHtmlAssets(baseFiles[doc]).scripts;
  const current = getHtmlAssets(html).scripts;
  const replacements = edits.map(([file, ordinal]) => {
    const slot = current[ordinal];
    if (!slot || slot.src !== undefined || slot.code !== original[ordinal]?.code) {
      throw new Error(`The inline script slot for ${file} changed in ${doc}. Resolve the overlapping edits before pushing.`);
    }
    let code = slot.code;
    let at = file;
    try {
      if (editedFiles[file] !== baseFiles[file]) {
        code = reverseMapEditedJs(editedFiles[file] || '', fileEntries[file] || {}, globalRev, {
          baseCode: typeof baseFiles[file] === 'string' ? baseFiles[file] : null, file,
        }).code;
      }
      for (const mod of modulesByScript.get(file) || []) {
        at = mod;
        const { spliced } = spliceChangedJsAsset({
          vPath: mod, base: baseFiles[mod] || '', edited: editedFiles[mod], raw: code,
          fEntry: splitModuleEntry(fileEntries[file] || {}, fileEntries[mod]), globalRev,
        });
        if (spliced.strategy === 'whole_asset_reverse_mapped' && !isOnlySplitModule(fileEntries, mod)) {
          throw new SourcePositionError(splitSpliceHint(mod, file), { kind: 'split_module_not_spliceable' });
        }
        code = spliced.code;
      }
    } catch (err) {
      const e = asPositionError(err, 'reverse_map_error');
      throw Object.assign(new Error(`${at}:${e.line}:${e.col}: ${e.message}`), { file: at, line: e.line, col: e.col, kind: e.kind });
    }
    return { ...slot, replacement: code.replace(/<\/script/gi, '<\\/script') };
  });
  let patched = html;
  for (const { start, end, replacement } of replacements.sort((a, b) => b.start - a.start)) {
    patched = patched.slice(0, start) + replacement + patched.slice(end);
  }
  return patched;
}

// Static module specifiers a program imports or re-exports (incl. literal dynamic `import()`).
function moduleSpecifiers(code, file) {
  const specs = new Set();
  let ast;
  try { ast = parseJsStrict(code, file); } catch { return specs; }
  traverse(ast, {
    'ImportDeclaration|ExportAllDeclaration|ExportNamedDeclaration'(p) {
      if (p.node.source?.value) specs.add(p.node.source.value);
    },
    ImportExpression(p) {
      if (p.node.source?.type === 'StringLiteral') specs.add(p.node.source.value);
    },
    CallExpression(p) {
      if (p.node.callee?.type === 'Import' && p.node.arguments[0]?.type === 'StringLiteral') specs.add(p.node.arguments[0].value);
    },
  });
  return specs;
}

const WORKSPACE_EXTS = ['', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '/index.js', '/index.ts'];
function resolveWorkspaceImport(fromFile, spec, files) {
  if (!/^\.{1,2}\//.test(spec)) return null;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  for (const ext of WORKSPACE_EXTS) if (typeof files[joined + ext] === 'string') return joined + ext;
  return null;
}

// JS assets in page load order: `<script src>` order of the page, then the rest of the asset map.
function jsAssetsInLoadOrder(assetMap, html) {
  const entries = Object.entries(assetMap || {});
  const js = entries.filter(([, vp]) => BROWSER_JS_RE.test(vp));
  const pageUrl = entries.find(([, vp]) => isPageDocument(vp))?.[0] || '';
  const ordered = [];
  if (typeof html === 'string') {
    let scripts = [];
    try { scripts = getHtmlAssets(html).scripts; } catch {}
    for (const slot of scripts) {
      if (slot.src === undefined) continue;
      let url = slot.src;
      try { if (pageUrl) url = new URL(slot.src, pageUrl).href; } catch {}
      const hit = js.find(([u]) => u === url || u === slot.src);
      if (hit && !ordered.includes(hit)) ordered.push(hit);
    }
  }
  for (const entry of js) if (!ordered.includes(entry)) ordered.push(entry);
  return ordered;
}

function contentTypeFor(vPath) {
  if (/\.html?$/i.test(vPath)) return 'text/html; charset=utf-8';
  if (vPath.endsWith('.css')) return 'text/css; charset=utf-8';
  return 'application/javascript; charset=utf-8';
}

// Mode A for one changed JS asset: reverse-map against the projected base, splice into production.
function spliceChangedJsAsset({ vPath, base, edited, raw, fEntry, globalRev }) {
  if (typeof raw !== 'string') {
    const revRes = reverseMapEditedJs(edited, fEntry, globalRev, { baseCode: typeof base === 'string' ? base : null, file: vPath });
    return { revRes, spliced: { code: revRes.code, strategy: 'whole_asset_reverse_mapped', splicedUnits: 1 } };
  }
  if (!fEntry.module_slot && hasStandaloneAppend(base, edited)) {
    // A separate top-level addition does not require remapping the original minified
    // declarations again. Preserve its bytes and verify the combined program.
    const revRes = reverseMapEditedJs(edited.slice(base.length), fEntry, globalRev, { baseCode: base, alignChildren: false, file: vPath });
    const code = raw + '\n;\n' + revRes.code;
    parseJsStrict(code);
    return { revRes, spliced: { code, strategy: 'append_to_original_asset', splicedUnits: 1 } };
  }
  const baseCode = typeof base === 'string' ? base : null;
  const revRes = reverseMapEditedJs(edited, fEntry, globalRev, { baseCode, file: vPath });
  const baseRevRes = baseCode !== null ? reverseMapEditedJs(baseCode, fEntry, globalRev, { baseCode, file: vPath }) : { code: null };
  const spliced = spliceIntoProductionBundle(raw, revRes.code, {
    baseReverseMappedCode: baseRevRes.code, moduleSlot: fEntry.module_slot || null,
  });
  return { revRes, spliced };
}

/** True when `modPath` is the only source file recovered from its parent bundle, i.e. it is the whole bundle. */
export function isOnlySplitModule(fileEntries, modPath) {
  const self = fileEntries?.[modPath];
  return !Object.entries(fileEntries || {}).some(([rel, entry]) => rel !== modPath && entry && (
    (self?.parent_asset_url && entry.parent_asset_url === self.parent_asset_url) ||
    (self?.parent_virtual_path && entry.parent_virtual_path === self.parent_virtual_path)));
}

function splitSpliceHint(modPath, parentVPath) {
  return `This edit to ${modPath} can't be located inside the shipped bundle ${parentVPath} (its code is nested in a wrapper, or top-level statements were removed, moved or changed). Edit ${parentVPath} directly instead.`;
}

function rejection(mode, file, err) {
  const e = asPositionError(err, 'reverse_map_error');
  return {
    ok: false,
    rejected: true,
    mode,
    gate: {
      ok: false,
      diagnostics: [{ file, kind: e.kind, line: e.line || 0, col: e.col || 0, message: `${file}:${e.line || 0}:${e.col || 0}: ${String(e.message).slice(0, 300)}` }],
    },
    overrides: {},
  };
}

/**
 * Unified Mode A / Mode B / Mode C Re-Integration Orchestrator called on `git push origin main`!
 *
 * Only assets whose content changed get an override. A changed asset is reverse-mapped and spliced
 * (Mode A); one that newly imports workspace modules is reverse-mapped and bundled with them,
 * unwrapped so a classic script's globals keep working (Mode B). New modules nothing imports are
 * bundled once and appended to the last script the page loads.
 */
export async function integrateAgentPush({
  siteKey,
  baseFiles = {},
  editedFiles = {},
  symbolTable = null,
  rawAssetsByUrl = {},
  assetMap = {},
  wsDir,
  ovDir,
  allowUnsafe = false,
}) {
  // === MODE C: Pre-Push Verification Gate ===
  const gate = runPrePushVerificationGate({ baseFiles, editedFiles, allowUnsafe });
  if (!gate.ok) {
    return {
      ok: false,
      rejected: true,
      mode: 'mode_c_rejected',
      gate,
      overrides: {},
    };
  }

  // Classify what the coding agent changed to auto-select Mode A vs Mode B!
  const changedPaths = Object.keys(editedFiles).filter(
    (p) => !p.startsWith('.sliverback/') && p !== 'AGENTS.md' && editedFiles[p] !== baseFiles[p]
  );
  const editedWasmFiles = changedPaths.filter((p) => p.startsWith('src/wasm/'));
  const addedNewJsFiles = changedPaths.filter((p) => JS_FILE_RE.test(p) && !(p in baseFiles) && !p.startsWith('src/wasm/'));
  const assetPaths = new Set(Object.values(assetMap || {}));

  const globalRev = symbolTable?.global_reverse || {};
  const fileEntries = symbolTable?.files || {};
  const pathToAssetUrl = {};
  for (const [assetUrl, vp] of Object.entries(assetMap || {})) pathToAssetUrl[vp] = assetUrl;

  // Split healed `src/` modules map back to their parent shipped bundle URL via `parent_asset_url`
  // or `parent_virtual_path`. Track them so edits destructively splice straight into the live parent
  // bundle rather than being treated as orphan appended scripts.
  const splitModuleParentUrl = (p) => {
    const entry = fileEntries[p];
    if (!entry) return '';
    if (entry.parent_asset_url) return entry.parent_asset_url;
    if (entry.parent_virtual_path && pathToAssetUrl[entry.parent_virtual_path]) return pathToAssetUrl[entry.parent_virtual_path];
    return '';
  };
  const editedSplitModulesByParent = new Map(); // parentAssetUrl -> [modPath, ...]
  const splitModulePaths = new Set();
  for (const p of changedPaths) {
    if (!BROWSER_JS_RE.test(p) || assetPaths.has(p)) continue;
    const parentUrl = splitModuleParentUrl(p);
    if (!parentUrl) continue;
    splitModulePaths.add(p);
    const list = editedSplitModulesByParent.get(parentUrl) || [];
    list.push(p);
    editedSplitModulesByParent.set(parentUrl, list);
  }

  // Changed assets (or split modules) that newly import workspace modules must be bundled with them.
  const bundleTargets = new Map(); // vPath -> specifiers the base already imported (stay external)
  for (const vPath of [...assetPaths, ...splitModulePaths]) {
    if (!BROWSER_JS_RE.test(vPath) || typeof editedFiles[vPath] !== 'string' || editedFiles[vPath] === baseFiles[vPath]) continue;
    const before = typeof baseFiles[vPath] === 'string' ? moduleSpecifiers(baseFiles[vPath], vPath) : new Set();
    const after = moduleSpecifiers(editedFiles[vPath], vPath);
    if ([...after].some((spec) => !before.has(spec) && resolveWorkspaceImport(vPath, spec, editedFiles))) {
      bundleTargets.set(vPath, before);
    }
  }
  const importedByWorkspace = new Set();
  for (const p of Object.keys(editedFiles)) {
    if (!JS_FILE_RE.test(p) || typeof editedFiles[p] !== 'string') continue;
    if (editedFiles[p] === baseFiles[p] && !addedNewJsFiles.includes(p)) continue;
    for (const spec of moduleSpecifiers(editedFiles[p], p)) {
      const hit = resolveWorkspaceImport(p, spec, editedFiles);
      if (hit) importedByWorkspace.add(hit);
    }
  }
  const orphanNewModules = addedNewJsFiles.filter((p) => !importedByWorkspace.has(p) && !assetPaths.has(p) && !splitModulePaths.has(p)).sort();

  const needsModeB = addedNewJsFiles.length > 0 || editedWasmFiles.length > 0 || bundleTargets.size > 0;
  const doc = pageDocumentPath(baseFiles);
  let indexHtml;
  try {
    indexHtml = mergeInlineScripts(baseFiles, editedFiles, fileEntries, globalRev);
  } catch (error) {
    return {
      ok: false,
      rejected: true,
      mode: 'inline_script_conflict',
      gate: { diagnostics: [{ file: error.file || doc, kind: error.kind || 'inline_script_conflict', line: error.line || 0, col: error.col || 0, message: error.message }] },
    };
  }

  // Materialize edited files into workspace directory cleanly
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(ovDir, { recursive: true });
  for (const [rel, content] of Object.entries(editedFiles)) {
    const cleanRel = rel.replace(/^\/+/, '').replace(/\.\./g, '_');
    const dst = path.join(wsDir, cleanRel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content, 'utf8');
  }

  const urlOverrides = {};
  const spliceReports = [];
  let rebundleBytes = 0;
  const mode = needsModeB ? 'mode_b_esm_rebundle' : 'mode_a_surgical_splice';

  for (const [assetUrl, vPath] of Object.entries(assetMap || {})) {
    const editedContent = vPath === doc ? indexHtml : editedFiles[vPath];
    if (typeof editedContent !== 'string') continue;
    const isChanged = editedContent !== baseFiles[vPath];
    const contentType = contentTypeFor(vPath);
    if (!isChanged) {
      urlOverrides[assetUrl] = { virtualPath: vPath, body: editedContent, contentType, changed: false, integrationMode: 'unchanged' };
      continue;
    }
    if (!BROWSER_JS_RE.test(vPath)) {
      urlOverrides[assetUrl] = { virtualPath: vPath, body: editedContent, contentType, changed: true, integrationMode: needsModeB ? 'mode_b_direct_asset' : 'mode_a_direct_asset' };
      continue;
    }
    const fEntry = fileEntries[vPath] || {};
    const base = baseFiles[vPath];
    if (bundleTargets.has(vPath)) {
      // === MODE B: reverse-map the asset, then bundle the workspace modules it newly imports ===
      let revRes;
      try {
        revRes = reverseMapEditedJs(editedContent, fEntry, globalRev, { baseCode: typeof base === 'string' ? base : null, file: vPath });
      } catch (err) {
        return rejection('mode_b_rebundle_failed', vPath, err);
      }
      const bundled = await bundleEntrySource({
        contents: revRes.code,
        resolveDir: path.join(wsDir, path.posix.dirname(vPath)),
        sourcefile: path.posix.basename(vPath),
        keepExternal: [...bundleTargets.get(vPath)],
      });
      if (!bundled.ok) {
        return rejection('mode_b_rebundle_failed', vPath, new SourcePositionError(bundled.error, { kind: 'esbuild_error' }));
      }
      rebundleBytes += Buffer.byteLength(bundled.code, 'utf8');
      spliceReports.push({ assetUrl, virtualPath: vPath, strategy: 'esm_rebundle', reverseMappedCount: revRes.reverseMappedCount, splicedUnits: 1 });
      urlOverrides[assetUrl] = { virtualPath: vPath, body: bundled.code, contentType, changed: true, integrationMode: 'mode_b_esm_rebundle' };
      continue;
    }
    // === MODE A: Surgical Reverse-Mapped AST Splicing into the untouched production bundle ===
    let result;
    try {
      result = spliceChangedJsAsset({ vPath, base, edited: editedContent, raw: rawAssetsByUrl[assetUrl], fEntry, globalRev });
    } catch (err) {
      return rejection(needsModeB ? 'mode_b_rebundle_failed' : 'mode_a_reverse_map_failed', vPath, err);
    }
    const { revRes, spliced } = result;
    spliceReports.push({
      assetUrl,
      virtualPath: vPath,
      strategy: spliced.strategy,
      reverseMappedCount: revRes.reverseMappedCount,
      splicedUnits: spliced.splicedUnits,
    });
    urlOverrides[assetUrl] = {
      virtualPath: vPath,
      body: spliced.code,
      contentType,
      changed: spliced.strategy !== 'unchanged',
      integrationMode: 'mode_a_surgical_splice',
    };
  }

  // === SPLIT HEALED `src/` MODULE SPLICING INTO PARENT SHIPPED BUNDLE ===
  for (const [parentUrl, modPaths] of editedSplitModulesByParent.entries()) {
    const parentVPath = assetMap[parentUrl] || fileEntries[modPaths[0]]?.parent_virtual_path || modPaths[0];
    const parentEntry = fileEntries[parentVPath] || {};
    let currentBundle = urlOverrides[parentUrl]?.changed
      ? urlOverrides[parentUrl].body
      : (typeof rawAssetsByUrl[parentUrl] === 'string' ? rawAssetsByUrl[parentUrl] : editedFiles[parentVPath]);
    if (typeof currentBundle !== 'string') continue;
    let totalSplicedUnits = 0;
    let totalReverseMapped = 0;
    for (const modPath of modPaths) {
      let modEdited = editedFiles[modPath];
      const modBase = typeof baseFiles[modPath] === 'string' ? baseFiles[modPath] : '';
      const modEntry = fileEntries[modPath] || {};
      const mergedEntry = splitModuleEntry(parentEntry, modEntry);
      if (bundleTargets.has(modPath)) {
        const bundled = await bundleEntrySource({
          contents: modEdited,
          resolveDir: path.join(wsDir, path.posix.dirname(modPath)),
          sourcefile: path.posix.basename(modPath),
          keepExternal: [...bundleTargets.get(modPath)],
        });
        if (!bundled.ok) {
          return rejection('mode_b_rebundle_failed', modPath, new SourcePositionError(bundled.error, { kind: 'esbuild_error' }));
        }
        modEdited = bundled.code;
        rebundleBytes += Buffer.byteLength(bundled.code, 'utf8');
      }
      let result;
      try {
        result = spliceChangedJsAsset({ vPath: modPath, base: modBase, edited: modEdited, raw: currentBundle, fEntry: mergedEntry, globalRev });
      } catch (err) {
        return rejection('mode_a_reverse_map_failed', modPath, err);
      }
      if (result.spliced.strategy === 'whole_asset_reverse_mapped' && !isOnlySplitModule(fileEntries, modPath)) {
        // `code` is this module alone here: serving it as the bundle would drop every other module.
        return rejection('mode_a_split_splice_failed', modPath, new SourcePositionError(splitSpliceHint(modPath, parentVPath), { kind: 'split_module_not_spliceable' }));
      }
      currentBundle = result.spliced.code;
      totalSplicedUnits += result.spliced.splicedUnits || 0;
      totalReverseMapped += result.revRes.reverseMappedCount || 0;
    }
    spliceReports.push({
      assetUrl: parentUrl,
      virtualPath: parentVPath,
      modules: modPaths,
      strategy: 'split_module_splice',
      reverseMappedCount: totalReverseMapped,
      splicedUnits: totalSplicedUnits,
    });
    urlOverrides[parentUrl] = {
      virtualPath: parentVPath,
      body: currentBundle,
      contentType: contentTypeFor(parentVPath),
      changed: true,
      integrationMode: 'mode_a_split_module_splice',
    };
  }

  // New standalone CSS files added under `src/` (e.g. `src/styles/custom.css` not already in assetMap):
  // append to an existing captured stylesheet override (or inject via a tiny style script into the last JS/HTML asset)
  // AND record as a site-wide CSS injection so sibling routes on the same origin that load different bundles also receive it.
  const siteInjections = [];
  const addedNewCssFiles = changedPaths.filter((p) => /\.css$/i.test(p) && !(p in baseFiles) && !assetPaths.has(p)).sort();
  if (addedNewCssFiles.length) {
    const combinedCss = addedNewCssFiles.map((p) => `/* ${p} */\n${editedFiles[p]}`).join('\n\n');
    const firstCssAsset = Object.entries(assetMap || {}).find(([, vp]) => /\.css$/i.test(vp));
    if (firstCssAsset) {
      const [cssUrl, cssVp] = firstCssAsset;
      const curBody = urlOverrides[cssUrl]?.body ?? rawAssetsByUrl[cssUrl] ?? editedFiles[cssVp] ?? '';
      urlOverrides[cssUrl] = {
        virtualPath: cssVp,
        body: `${curBody}\n\n${combinedCss}`,
        contentType: 'text/css; charset=utf-8',
        changed: true,
        integrationMode: 'mode_b_css_append',
      };
      siteInjections.push({ kind: 'css', code: combinedCss, skipIfAssetUrl: cssUrl });
    } else {
      const styleJs = `(()=>{const id="sliverback-src-css";let s=document.getElementById(id);if(!s){s=document.createElement("style");s.id=id;(document.head||document.documentElement).appendChild(s);}s.textContent=${JSON.stringify(combinedCss)};})();`;
      const host = jsAssetsInLoadOrder(assetMap, indexHtml).at(-1);
      if (host) {
        const [hostUrl, hostPath] = host;
        const curBody = urlOverrides[hostUrl]?.changed ? urlOverrides[hostUrl].body : (rawAssetsByUrl[hostUrl] ?? editedFiles[hostPath] ?? '');
        urlOverrides[hostUrl] = {
          virtualPath: hostPath,
          body: `${curBody}\n;\n${styleJs}`,
          contentType: contentTypeFor(hostPath),
          changed: true,
          integrationMode: 'mode_b_css_append',
        };
        siteInjections.push({ kind: 'css', code: combinedCss, skipIfAssetUrl: hostUrl });
      } else {
        const pageEntry = Object.entries(assetMap || {}).find(([, vp]) => vp === doc);
        if (pageEntry && typeof indexHtml === 'string') {
          const curHtml = urlOverrides[pageEntry[0]]?.changed ? urlOverrides[pageEntry[0]].body : indexHtml;
          const styleTag = `<style data-sliverback-site-css="1">${combinedCss.replace(/<\/style/gi, '<\\/style')}</style>`;
          const body = /<\/head>/i.test(curHtml)
            ? curHtml.replace(/<\/head>/i, () => `${styleTag}</head>`)
            : (/<head\b[^>]*>/i.test(curHtml) ? curHtml.replace(/<head\b[^>]*>/i, (m) => `${m}${styleTag}`) : `${styleTag}${curHtml}`);
          urlOverrides[pageEntry[0]] = { virtualPath: doc, body, contentType: contentTypeFor(doc), changed: true, integrationMode: 'mode_b_css_append' };
        }
        siteInjections.push({ kind: 'css', code: combinedCss });
      }
    }
  }

  // New modules nothing imports run after the page's own scripts: bundle them once and append
  // them to the last script the page loads (or inline them into the page when it has none),
  // AND record as a site-wide JS injection so sibling routes on the same origin also receive it.
  if (orphanNewModules.length) {
    const barrel = orphanNewModules.map((p) => `import ${JSON.stringify('./' + p)};`).join('\n') + '\n';
    const bundled = await bundleEntrySource({ contents: barrel, resolveDir: wsDir, sourcefile: '__sliverback_new_modules.js' });
    if (!bundled.ok) {
      return rejection('mode_b_rebundle_failed', orphanNewModules[0], new SourcePositionError(bundled.error, { kind: 'esbuild_error' }));
    }
    rebundleBytes += Buffer.byteLength(bundled.code, 'utf8');
    const host = jsAssetsInLoadOrder(assetMap, indexHtml).at(-1);
    if (host) {
      const [hostUrl, hostPath] = host;
      const current = urlOverrides[hostUrl];
      let hostBody = current?.changed ? current.body : rawAssetsByUrl[hostUrl];
      if (typeof hostBody !== 'string') {
        try {
          hostBody = reverseMapEditedJs(editedFiles[hostPath], fileEntries[hostPath] || {}, globalRev, { baseCode: baseFiles[hostPath] ?? null, file: hostPath }).code;
        } catch (err) {
          return rejection('mode_b_rebundle_failed', hostPath, err);
        }
      }
      urlOverrides[hostUrl] = {
        virtualPath: hostPath,
        body: `${hostBody}\n;\n${bundled.code}`,
        contentType: contentTypeFor(hostPath),
        changed: true,
        integrationMode: 'mode_b_esm_rebundle',
      };
      siteInjections.push({ kind: 'js', code: bundled.code, skipIfAssetUrl: hostUrl });
      spliceReports.push({ assetUrl: hostUrl, virtualPath: hostPath, strategy: 'append_new_modules', modules: orphanNewModules, splicedUnits: orphanNewModules.length });
    } else {
      const pageEntry = Object.entries(assetMap || {}).find(([, vp]) => vp === doc);
      if (pageEntry && typeof indexHtml === 'string') {
        const curHtml = urlOverrides[pageEntry[0]]?.changed ? urlOverrides[pageEntry[0]].body : indexHtml;
        const tag = `<script data-sliverback-site-js="1">${bundled.code.replace(/<\/script/gi, '<\\/script')}</script>`;
        const body = /<\/body>/i.test(curHtml) ? curHtml.replace(/<\/body>(?![\s\S]*<\/body>)/i, () => `${tag}</body>`) : curHtml + tag;
        urlOverrides[pageEntry[0]] = { virtualPath: doc, body, contentType: contentTypeFor(doc), changed: true, integrationMode: 'mode_b_esm_rebundle' };
      }
      siteInjections.push({ kind: 'js', code: bundled.code });
    }
  }

  let wasmHotswap = null;
  if (editedWasmFiles.length) {
    const reb = await rebuildWorkspaceOnce(wsDir, { skipJsBundle: true, wasmOutFile: path.join(ovDir, 'wasm.hotswap.js') });
    if (!reb.ok) {
      return {
        ok: false,
        rejected: true,
        mode: 'mode_b_rebundle_failed',
        gate: {
          ok: false,
          diagnostics: (reb.errors || [{ file: 'workspace', error: reb.error }]).map((e) => ({
            file: e.file || 'workspace', kind: reb.stage === 'syntax' ? 'syntax_error' : 'esbuild_error',
            line: e.line || 0, col: e.col || 0, message: e.error || reb.error || 'rebuild_failed',
          })),
        },
        overrides: {},
      };
    }
    wasmHotswap = reb.wasm_hotswap_out && fs.existsSync(reb.wasm_hotswap_out) ? fs.readFileSync(reb.wasm_hotswap_out, 'utf8') : null;
  }

  return {
    ok: true,
    rejected: false,
    mode,
    gate,
    rebundle_ok: true,
    rebundle_bytes: rebundleBytes,
    wasm_hotswap: wasmHotswap,
    ...(siteInjections.length ? { siteInjections } : {}),
    spliceReports,
    overrides: urlOverrides,
  };
}
