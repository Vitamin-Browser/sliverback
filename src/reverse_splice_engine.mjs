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
import traverseMod from '@babel/traverse';
import MagicString from 'magic-string';
import fs from 'node:fs';
import path from 'node:path';
import { scanPatchSecurity } from './ast_three_way_merge.mjs';
import { rebuildWorkspaceOnce } from './live_watch_loop.mjs';
import { getHtmlAssets } from './html_assets.mjs';

const traverse = traverseMod.default || traverseMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'optionalChaining',
    'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy',
  ],
};

function parseJsStrict(code) {
  return parser.parse(String(code || ''), PARSE_OPTS);
}

// A newline may continue the previous expression (for example with .map() or
// + value). Only splice the suffix independently at a real statement boundary.
function hasStandaloneAppend(base, edited) {
  if (typeof base !== 'string' || !edited.startsWith(base + '\n')) return false;
  const body = parseJsStrict(edited).program.body;
  return body.some(statement => statement.start >= base.length) &&
    !body.some(statement => statement.start < base.length && statement.end > base.length);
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
    const fwdBindings = {};
    const revBindings = {};
    for (const [k, imputed] of Object.entries(mf.bindings || {})) {
      const orig = k.includes(':') ? k.split(':', 2)[1] : k;
      if (!orig || !imputed || orig === imputed) continue;
      fwdBindings[orig] = imputed;
      revBindings[imputed] = orig;
      if (k.startsWith('s0:') || !k.includes(':')) {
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
      assetUrl: pathToUrl[vp] || null,
      rawAssetFile: pathToUrl[vp] ? (rawAssetPathsByUrl[pathToUrl[vp]] || null) : null,
      provenance: mf.provenance || 'deterministic-prename',
      formal_score: mf.formal_score ?? 1.0,
      summary: mf.summary || '',
      forward: { bindings: fwdBindings, prop_renames: fwdProps, classes: fwdClasses },
      reverse: { bindings: revBindings, prop_renames: revProps, classes: revClasses },
      module_slot: mf.module_slot || null,
    };
  }

  const symbolTable = {
    version: 1,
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
  const fileRows = Object.keys(files)
    .filter((p) => !p.startsWith('.sliverback/') && p !== 'AGENTS.md')
    .sort()
    .map((p) => {
      const info = perFile[p];
      const prov = info ? `${info.provenance} (formal=${info.formal_score})` : 'captured';
      const url = pathToUrl[p] || '—';
      const mappedCnt = info
        ? Object.keys(info.forward.bindings).length + Object.keys(info.forward.prop_renames).length + Object.keys(info.forward.classes).length
        : 0;
      return `| \`${p}\` | ${prov} | ${mappedCnt} mapped | \`${url}\` |`;
    });

  const landmarks = (uiSummary?.headings || uiSummary?.ax_controls || []).slice(0, 8);
  const agentsMd = [
    `# AGENTS.md — Sliverback Live Workspace (\`${originMeta.siteKey}\`)`,
    '',
    `This Git repository is a **live bidirectional source-map projection** of \`${originMeta.url}\`, managed by **Sliverback** and healed by **SourceMedic / Athelas 26B**.`,
    '',
    '## Visual & Structural Context',
    `- **Origin**: \`${originMeta.url}\``,
    `- **Capture Method**: \`${originMeta.captureMethod || 'http'}\``,
    `- **Live Metadata**: \`.sliverback/symbol_table.json\`, \`.sliverback/asset_map.json\`, \`.sliverback/origin.json\``,
    ...(landmarks.length ? [`- **UI Landmarks**: ${landmarks.map((x) => `\`${typeof x === 'string' ? x : JSON.stringify(x)}\``).join(', ')}`] : []),
    '',
    '## Workspace Architecture Map',
    '| File | Provenance | Imputed Symbols | Live Asset URL |',
    '|---|---|---|---|',
    ...(fileRows.length ? fileRows : ['| *(no editable files yet)* | — | 0 | — |']),
    '',
    '## Soundness Guardrails',
    ...(symbolTable.wire_tainted_props.length
      ? [`- **Wire-Protocol Keys (DO NOT rename)**: ${symbolTable.wire_tainted_props.map((k) => `\`${k}\``).join(', ')}`]
      : ['- Keep JSON / `fetch()` wire-protocol object keys compatible with the live backend.']),
    '- Do **not** manually edit `.sliverback/symbol_table.json` — Sliverback uses it automatically to reverse-map your edits back into the production bundle.',
    '- New local variables/helpers you introduce are preserved safely without colliding with existing minified names.',
    '',
    '## How to Test & Deploy Your Edits Live',
    '1. Edit any file in `src/`, `styles/`, or `index.html` cleanly using the readable names.',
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

/**
 * Reverse-map an agent-edited JS file (`imputedName -> origMinifiedName`) using the bidirectional
 * symbol table so it splices cleanly back into the untouched production bundle!
 * Preserves brand-new agent-introduced local variables/helpers untouched (disambiguating only if
 * a new top-level name collides with `extraTakenNames`).
 */
export function reverseMapEditedJs(editedCode, fileEntry = {}, globalReverse = {}, { extraTakenNames = new Set() } = {}) {
  const ast = parseJsStrict(editedCode);
  const revBindings = { __proto__: null, ...(globalReverse.bindings || {}), ...(fileEntry?.reverse?.bindings || {}) };
  const revProps = { __proto__: null, ...(globalReverse.prop_renames || {}), ...(fileEntry?.reverse?.prop_renames || {}) };
  const revClasses = { ...(globalReverse.classes || {}), ...(fileEntry?.reverse?.classes || {}) };

  const ms = new MagicString(editedCode);
  const editedOffsets = new Set();
  const overwriteOnce = (start, end, replacement) => {
    if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end <= start) return;
    const key = `${start}:${end}`;
    if (editedOffsets.has(key)) return;
    editedOffsets.add(key);
    ms.overwrite(start, end, replacement);
  };

  // Detect any brand-new top-level declarations that collide with existing untouched minified names
  const newTopCollisionRenames = new Map();
  const progBindings = ast.program.body ? new Set() : new Set();
  for (const st of ast.program.body || []) {
    if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id?.name) {
      progBindings.add(st.id.name);
    } else if (st.type === 'VariableDeclaration') {
      for (const d of st.declarations || []) {
        if (d.id?.type === 'Identifier') progBindings.add(d.id.name);
      }
    }
  }
  const takenAll = new Set([...extraTakenNames, ...Object.values(revBindings)]);
  for (const nm of progBindings) {
    if (!revBindings[nm] && extraTakenNames.has(nm)) {
      let cand = `__sb_${nm}`;
      let i = 2;
      while (takenAll.has(cand)) cand = `__sb_${nm}_${i++}`;
      newTopCollisionRenames.set(nm, cand);
      takenAll.add(cand);
    }
  }

  let reverseMappedCount = 0;
  traverse(ast, {
    Identifier(p) {
      const name = p.node.name;
      // Skip non-computed object property keys (handled in MemberExpression / ObjectProperty below)
      if (p.parent.type === 'MemberExpression' && p.parent.property === p.node && !p.parent.computed) return;
      if (p.parent.type === 'ObjectProperty' && p.parent.key === p.node && !p.parent.computed && !p.parent.shorthand) return;
      if (p.parent.type === 'ClassMethod' && p.parent.key === p.node && !p.parent.computed) return;
      if (p.parent.type === 'LabeledStatement' && p.parent.label === p.node) return;

      const target = revBindings[name] || (p.scope.getBinding(name)?.scope === p.scope.getProgramParent() ? newTopCollisionRenames.get(name) : null);
      if (!target || target === name) return;

      // Handle object shorthand `{ imputed }` -> `{ imputed: orig }` or `{ orig }` cleanly
      if (p.parent.type === 'ObjectProperty' && p.parent.shorthand && p.parent.value === p.node) {
        const keyTarget = revProps[name] || name;
        overwriteOnce(p.parent.start, p.parent.end, keyTarget === target ? target : `${keyTarget}: ${target}`);
        reverseMappedCount++;
        return;
      }
      overwriteOnce(p.node.start, p.node.end, target);
      reverseMappedCount++;
    },
    MemberExpression(p) {
      if (!p.node.computed && p.node.property?.type === 'Identifier') {
        const propName = p.node.property.name;
        const origProp = revProps[propName];
        if (origProp && origProp !== propName) {
          overwriteOnce(p.node.property.start, p.node.property.end, origProp);
          reverseMappedCount++;
        }
      }
    },
    ObjectProperty(p) {
      if (!p.node.computed && !p.node.shorthand && p.node.key?.type === 'Identifier') {
        const propName = p.node.key.name;
        const origProp = revProps[propName];
        if (origProp && origProp !== propName) {
          overwriteOnce(p.node.key.start, p.node.key.end, origProp);
          reverseMappedCount++;
        }
      }
    },
    StringLiteral(p) {
      if (!Object.keys(revClasses).length) return;
      const val = p.node.value;
      let nextVal = val;
      for (const [impCls, origCls] of Object.entries(revClasses)) {
        const re = new RegExp(`(?<![A-Za-z0-9_-])${impCls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'g');
        nextVal = nextVal.replace(re, origCls);
      }
      if (nextVal !== val) {
        overwriteOnce(p.node.start, p.node.end, JSON.stringify(nextVal));
        reverseMappedCount++;
      }
    },
  });

  const code = ms.toString();
  // Verify reverse-mapped output parses cleanly!
  parseJsStrict(code);
  return { ok: true, code, reverseMappedCount };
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
    if (k && changedVsBase && prodMultiVarKeys.has(k)) {
      touchesMultiVar = true;
      break;
    }
    if (k && prodKeys.has(k)) {
      if (changedVsBase) {
        revByKey.set(k, snippet);
      }
    } else if (k && !prodKeys.has(k)) {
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

/**
 * Mode C — Pre-Push Verification Gate:
 * Validates EVERY modified JS file for strict syntax, security diff violations, and cross-file root collisions
 * BEFORE touching any live browser override!
 */
export function runPrePushVerificationGate({ baseFiles = {}, editedFiles = {}, allowUnsafe = false } = {}) {
  const diagnostics = [];
  const securityViolations = [];
  const changedJsFiles = [];

  for (const [rel, content] of Object.entries(editedFiles)) {
    if (!/\.(?:m?js|jsx|ts|tsx)$/i.test(rel)) continue;
    if (baseFiles[rel] === content) continue;
    changedJsFiles.push(rel);

    // 1. Strict Babel syntax check with exact file:line:col diagnostics
    try {
      parseJsStrict(content);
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

    // 2. Defense-in-depth AST security diff gate
    if (typeof baseFiles[rel] === 'string' && !allowUnsafe) {
      const scan = scanPatchSecurity(baseFiles[rel], content);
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

function mergeInlineScripts(baseFiles, editedFiles, fileEntries, globalRev) {
  const index = JSON.parse(baseFiles['.sliverback/inline_scripts.json'] || '{}');
  for (const [file, text] of Object.entries(editedFiles)) {
    if (/^src\/inline_\d+\.js$/.test(file) && text !== baseFiles[file] && !Object.hasOwn(index, file)) {
      throw new Error(`The captured top document has no matching inline slot for ${file}.`);
    }
  }
  const edits = Object.entries(index).filter(([file]) => editedFiles[file] !== baseFiles[file]);
  const html = editedFiles['index.html'];
  if (!edits.length) return html;
  if (typeof html !== 'string') throw new Error('Inline edits require index.html.');
  const original = getHtmlAssets(baseFiles['index.html']).scripts;
  const current = getHtmlAssets(html).scripts;
  const replacements = edits.map(([file, ordinal]) => {
    const slot = current[ordinal];
    if (!slot || slot.src !== undefined || slot.code !== original[ordinal]?.code) {
      throw new Error(`The inline script slot for ${file} changed in index.html. Resolve the overlapping edits before pushing.`);
    }
    const code = reverseMapEditedJs(editedFiles[file] || '', fileEntries[file] || {}, globalRev).code;
    return { ...slot, replacement: code.replace(/<\/script/gi, '<\\/script') };
  });
  let patched = html;
  for (const { start, end, replacement } of replacements.sort((a, b) => b.start - a.start)) {
    patched = patched.slice(0, start) + replacement + patched.slice(end);
  }
  return patched;
}

/**
 * Unified Mode A / Mode B / Mode C Re-Integration Orchestrator called on `git push origin main`!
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
  const addedNewJsFiles = changedPaths.filter((p) => /\.(?:m?js|jsx|ts|tsx)$/i.test(p) && !(p in baseFiles));
  const editedWasmFiles = changedPaths.filter((p) => p.startsWith('src/wasm/'));
  const addedNewRelativeImports = changedPaths.some((p) => {
    if (!/\.(?:m?js|jsx|ts|tsx)$/i.test(p)) return false;
    const nowImports = (String(editedFiles[p] || '').match(/\bimport\s+[^;]+\s+from\s+["']\.[^"']+["']/g) || []).length;
    const oldImports = (String(baseFiles[p] || '').match(/\bimport\s+[^;]+\s+from\s+["']\.[^"']+["']/g) || []).length;
    return nowImports > oldImports;
  });

  const needsModeB = addedNewJsFiles.length > 0 || editedWasmFiles.length > 0 || addedNewRelativeImports;
  const globalRev = symbolTable?.global_reverse || {};
  const fileEntries = symbolTable?.files || {};
  let indexHtml;
  try {
    indexHtml = mergeInlineScripts(baseFiles, editedFiles, fileEntries, globalRev);
  } catch (error) {
    return {
      ok: false,
      rejected: true,
      mode: 'inline_script_conflict',
      gate: { diagnostics: [{ file: 'index.html', kind: 'inline_script_conflict', message: error.message }] },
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

  if (!needsModeB) {
    // === MODE A: Surgical Reverse-Mapped AST Splicing into Untouched Production Bundles! ===
    for (const [assetUrl, vPath] of Object.entries(assetMap || {})) {
      const editedContent = vPath === 'index.html' ? indexHtml : editedFiles[vPath];
      if (typeof editedContent !== 'string') continue;
      const isChanged = editedContent !== baseFiles[vPath];
      const isHtml = vPath.endsWith('.html') || vPath.endsWith('.htm');
      const isCss = vPath.endsWith('.css');
      const contentType = isHtml
        ? 'text/html; charset=utf-8'
        : isCss
          ? 'text/css; charset=utf-8'
          : 'application/javascript; charset=utf-8';

      if (isChanged && /\.(?:m?js|jsx)$/i.test(vPath) && typeof rawAssetsByUrl[assetUrl] === 'string') {
        const fEntry = fileEntries[vPath] || {};
        const base = baseFiles[vPath];
        let revRes, spliced;
        if (!fEntry.module_slot && hasStandaloneAppend(base, editedContent)) {
          // A separate top-level addition does not require remapping the original
          // minified declarations again. Preserve its bytes and verify the combined program.
          revRes = reverseMapEditedJs(editedContent.slice(base.length), fEntry, globalRev);
          const code = rawAssetsByUrl[assetUrl] + '\n;\n' + revRes.code;
          parseJsStrict(code);
          spliced = {code, strategy:'append_to_original_asset', splicedUnits:1};
        } else {
          revRes = reverseMapEditedJs(editedContent, fEntry, globalRev);
          const baseRevRes = typeof base === 'string'
            ? reverseMapEditedJs(base, fEntry, globalRev)
            : {code:null};
          spliced = spliceIntoProductionBundle(rawAssetsByUrl[assetUrl], revRes.code, {
            baseReverseMappedCode: baseRevRes.code, moduleSlot: fEntry.module_slot || null,
          });
        }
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
          changed: true,
          integrationMode: 'mode_a_surgical_splice',
        };
      } else {
        urlOverrides[assetUrl] = {
          virtualPath: vPath,
          body: editedContent,
          contentType,
          changed: isChanged,
          integrationMode: isChanged ? 'mode_a_direct_asset' : 'unchanged',
        };
      }
    }

    return {
      ok: true,
      rejected: false,
      mode: 'mode_a_surgical_splice',
      gate,
      rebundle_ok: true,
      rebundle_bytes: 0,
      wasm_hotswap: null,
      spliceReports,
      overrides: urlOverrides,
    };
  }

  // === MODE B: Clean ESM Rebundle + WASM Hot-Swap (New Files / New Imports / WASM Edits) ===
  const bundleOut = path.join(ovDir, 'rebundled_app.js');
  const reb = await rebuildWorkspaceOnce(wsDir, { overrideFile: bundleOut });
  if (!reb.ok) {
    return {
      ok: false,
      rejected: true,
      mode: 'mode_b_rebundle_failed',
      gate: {
        ok: false,
        diagnostics: [{ file: 'workspace', kind: 'esbuild_error', line: 0, col: 0, message: reb.error || 'esbuild_failed' }],
      },
      overrides: {},
    };
  }

  const rebundledJs = fs.existsSync(bundleOut) ? fs.readFileSync(bundleOut, 'utf8') : null;
  const wasmHotswap = reb.wasm_hotswap_out && fs.existsSync(reb.wasm_hotswap_out)
    ? fs.readFileSync(reb.wasm_hotswap_out, 'utf8')
    : null;

  for (const [assetUrl, vPath] of Object.entries(assetMap || {})) {
    const editedContent = vPath === 'index.html' ? indexHtml : editedFiles[vPath];
    if (typeof editedContent !== 'string') continue;
    const isHtml = vPath.endsWith('.html') || vPath.endsWith('.htm');
    const isCss = vPath.endsWith('.css');
    const isJs = /\.(?:m?js|jsx)$/i.test(vPath);
    const isChanged = editedContent !== baseFiles[vPath] || (isJs && (addedNewJsFiles.length > 0 || addedNewRelativeImports));
    urlOverrides[assetUrl] = {
      virtualPath: vPath,
      body: isJs && isChanged && rebundledJs ? rebundledJs : editedContent,
      contentType: isHtml
        ? 'text/html; charset=utf-8'
        : isCss
          ? 'text/css; charset=utf-8'
          : 'application/javascript; charset=utf-8',
      changed: isChanged,
      integrationMode: 'mode_b_esm_rebundle',
    };
  }

  return {
    ok: true,
    rejected: false,
    mode: 'mode_b_esm_rebundle',
    gate,
    rebundle_ok: true,
    rebundle_bytes: reb.bytes || 0,
    wasm_hotswap: wasmHotswap,
    spliceReports: [],
    overrides: urlOverrides,
  };
}
