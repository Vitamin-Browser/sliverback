#!/usr/bin/env node
/**
 * Syntax-Aware Three-Way AST Merger (PCS Triples) & Origin-Scoped AST Security Gate (monkey.md M5 & §8.3).
 *
 * 1. `threeWayAstMerge(baseCode, leftUserCode, rightUpstreamCode)`:
 *    Merges `left` (user/mods) onto `right` (upstream@v2) relative to `base` (upstream@v1)
 *    at the AST declaration/statement level using Parent-Child-Successor (PCS) structural matching:
 *      - Immune to whitespace, indentation, and formatting shifts (unlike line-based `git diff3`)!
 *      - Automatically accepts untouched upstream changes & preserves non-overlapping user edits.
 *      - Emits structured conflict objects `{ id, base, left, right }` ONLY on true concurrent
 *        modifications to the same declaration/statement (ready for holistic intent-aware fixup!).
 *      - Statements are paired by name first, then by SourceMedic's structural fingerprints
 *        (`unit_fingerprint.mjs`: alpha-equivalent, canonical, then similar), so a declaration a
 *        new deploy recovered under another name is still the same declaration, and an upstream
 *        change that only renames counts as untouched.
 *
 * 2. `scanPatchSecurity(baseCode, patchedCode)`:
 *    Deterministic AST static security gate (§8.3): flags newly introduced `document.cookie`,
 *    third-party `fetch`/`sendBeacon`/`WebSocket` exfiltration, `eval`/`new Function`, or
 *    dynamic remote `<script>` injection that did NOT exist in `baseCode`!
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isAllowedAssetOrigin } from './html_assets.mjs';

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

/**
 * Self-contained alpha-equivalent & structural AST fingerprint for statement pairing
 * across upstream minifier re-runs (replaces external unit_fingerprint dependency).
 */
function fingerprint(code) {
  const ast = parser.parse(String(code || ''), { ...PARSE_OPTS, errorRecovery: true });
  const alphaMap = new Map();
  let nextSlot = 0;
  const nodeTypes = [];
  const literals = [];
  const cloned = parser.parse(String(code || ''), { ...PARSE_OPTS, errorRecovery: true });

  traverse(cloned, {
    enter(p) {
      nodeTypes.push(p.node.type);
      if (t.isStringLiteral(p.node)) literals.push(`s:${p.node.value}`);
      else if (t.isNumericLiteral(p.node)) literals.push(`n:${p.node.value}`);
    },
    Identifier(p) {
      if (p.parentPath?.isMemberExpression({ property: p.node, computed: false })) return;
      if (p.parentPath?.isObjectProperty({ key: p.node, computed: false, shorthand: false })) return;
      if (p.parentPath?.isClassMethod({ key: p.node, computed: false })) return;
      if (p.parentPath?.isClassProperty({ key: p.node, computed: false })) return;
      const binding = p.scope.getBinding(p.node.name);
      const isDecl = p.parentPath?.isFunctionDeclaration({ id: p.node }) ||
        p.parentPath?.isClassDeclaration({ id: p.node }) ||
        p.parentPath?.isVariableDeclarator({ id: p.node });
      if (binding || isDecl) {
        const key = binding ? `${binding.scope.uid}:${p.node.name}` : `decl:${p.node.name}`;
        let slot = alphaMap.get(key);
        if (!slot) { slot = `_v${nextSlot++}`; alphaMap.set(key, slot); }
        p.node.name = slot;
      }
    },
  });

  const alphaCode = generate(cloned, { comments: false, compact: true }).code;
  const canonCode = generate(ast, { comments: false, compact: true }).code;
  const bag = new Map();
  for (const tok of [...nodeTypes, ...literals]) bag.set(tok, (bag.get(tok) || 0) + 1);
  return {
    alpha: sha256Hex(alphaCode),
    canon: sha256Hex(canonCode),
    bag,
  };
}

function similarity(a, b) {
  if (!a || !b) return 0;
  if (a.alpha === b.alpha) return 1;
  let inter = 0;
  let union = 0;
  const keys = new Set([...a.bag.keys(), ...b.bag.keys()]);
  for (const k of keys) {
    const va = a.bag.get(k) || 0;
    const vb = b.bag.get(k) || 0;
    inter += Math.min(va, vb);
    union += Math.max(va, vb);
  }
  return union ? inter / union : 0;
}

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
};

function canonicalPrint(node) {
  return generate(node, { comments: false, compact: true }).code;
}

function prettyPrint(node) {
  return generate(node, { comments: true, compact: false }).code;
}

function stmtIdentityKey(stmt, idx) {
  if (t.isFunctionDeclaration(stmt) && stmt.id) return `fn:${stmt.id.name}`;
  if (t.isClassDeclaration(stmt) && stmt.id) return `cls:${stmt.id.name}`;
  if (t.isImportDeclaration(stmt)) return `imp:${stmt.source.value}`;
  if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
    return 'exp:' + stmtIdentityKey(stmt.declaration, idx);
  }
  if (t.isExportDefaultDeclaration(stmt)) return 'exp:default';
  if (t.isVariableDeclaration(stmt) && stmt.declarations.length === 1 && t.isIdentifier(stmt.declarations[0].id)) {
    return `var:${stmt.declarations[0].id.name}`;
  }
  // Structural anchor for unnamed statements (expression statements, assignments, calls, control flow)
  // so concurrent edits to the SAME statement share an identity key and surface a real conflict!
  if (t.isExpressionStatement(stmt)) {
    const ex = stmt.expression;
    if (t.isAssignmentExpression(ex)) {
      const lhs = canonicalPrint(ex.left).slice(0, 48);
      return `expr:assign:${lhs}`;
    }
    if (t.isCallExpression(ex)) {
      const callee = canonicalPrint(ex.callee).slice(0, 48);
      return `expr:call:${callee}`;
    }
    if (t.isUpdateExpression(ex)) {
      return `expr:upd:${canonicalPrint(ex.argument).slice(0, 48)}`;
    }
    return `expr:pos:${idx}`;
  }
  return `stmt:${stmt.type}:${idx}`;
}

function memberKey(m, idx) {
  const name = m.key?.type === 'Identifier' ? m.key.name : m.key?.type === 'PrivateName' ? `#${m.key.id.name}` : m.key?.value ?? null;
  if (name == null || m.computed) return `member:${m.type}:${idx}`;
  return `${t.isClassMethod(m) || t.isClassPrivateMethod(m) ? `m:${m.kind}` : 'p'}:${m.static ? 'static:' : ''}${name}`;
}

// Items of a statement list (or class body): identity keys, canonical and pretty text, and a lazy
// structural fingerprint.
function indexItems(nodes, keyOf = stmtIdentityKey) {
  const items = [];
  const byKey = new Map();
  const seenKeyCounts = new Map();
  nodes.forEach((node, idx) => {
    let key = keyOf(node, idx);
    const cnt = seenKeyCounts.get(key) || 0;
    seenKeyCounts.set(key, cnt + 1);
    if (cnt > 0) key = `${key}#${cnt}`;
    const entry = {
      key,
      idx,
      canonical: canonicalPrint(node),
      pretty: prettyPrint(node),
      node,
      get fp() {
        if (this._fp === undefined) {
          const text = t.isClassMethod(node) || t.isClassProperty(node) || t.isClassPrivateMethod(node) ? `(class{${this.canonical}})` : this.canonical;
          try { this._fp = fingerprint(text); } catch { this._fp = null; }
        }
        return this._fp;
      },
    };
    items.push(entry);
    byKey.set(key, entry);
  });
  return { items, byKey };
}

function indexTopLevelStatements(code) {
  const ast = parser.parse(code, PARSE_OPTS);
  const directives = (ast.program.directives || []).map((d) => String(d.value?.value || '')).filter(Boolean);
  return { directives, ...indexItems(ast.program.body) };
}

// Re-key statements of `side` that have no same-named counterpart in `base` to the base statement
// they are structurally: hash-equal first (unique on both sides), then the most similar of the
// same statement type.
function pairByStructure(base, side, minSimilarity = 0.7) {
  const freeBase = base.items.filter((b) => !side.byKey.has(b.key));
  const freeSide = side.items.filter((x) => !base.byKey.has(x.key));
  if (!freeBase.length || !freeSide.length) return;
  const taken = new Set();
  const rekey = (x, b) => {
    side.byKey.delete(x.key);
    x.key = b.key;
    side.byKey.set(b.key, x);
    taken.add(b);
  };
  for (const level of ['alpha', 'canon']) {
    const group = (list) => {
      const m = new Map();
      for (const e of list) if (e.fp) m.set(e.fp[level], [...(m.get(e.fp[level]) || []), e]);
      return m;
    };
    const bs = group(freeBase.filter((b) => !taken.has(b)));
    const xs = group(freeSide.filter((x) => !base.byKey.has(x.key)));
    for (const [h, list] of xs) {
      const cands = (bs.get(h) || []).filter((b) => !taken.has(b));
      if (list.length === 1 && cands.length === 1) rekey(list[0], cands[0]);
    }
  }
  const pairs = [];
  for (const x of freeSide) {
    if (base.byKey.has(x.key) || !x.fp) continue;
    for (const b of freeBase) {
      if (taken.has(b) || !b.fp || b.node.type !== x.node.type) continue;
      const sim = similarity(b.fp, x.fp);
      if (sim >= minSimilarity) pairs.push({ x, b, sim });
    }
  }
  pairs.sort((u, v) => v.sim - u.sim);
  for (const { x, b } of pairs) if (!taken.has(b) && !base.byKey.has(x.key)) rekey(x, b);
}

// `r` changed nothing of `b` but names (or nothing at all).
function untouched(r, b) {
  return r.canonical === b.canonical || (Boolean(r.fp && b.fp) && r.fp.alpha === b.fp.alpha);
}

// The binding a top-level declaration introduces (`function a`, `class A`, `const a = ...`, optionally
// exported), or null.
function declaredBindingName(node) {
  let n = node;
  if (t.isExportNamedDeclaration(n) && n.declaration) n = n.declaration;
  if ((t.isFunctionDeclaration(n) || t.isClassDeclaration(n)) && n.id) return n.id.name;
  if (t.isVariableDeclaration(n) && n.declarations.length === 1 && t.isIdentifier(n.declarations[0].id)) {
    return n.declarations[0].id.name;
  }
  return null;
}

// Rename the top-level binding `from` to `to` in `code` (declaration and every reference), or null when
// that isn't clean (no such binding, or `to` is already bound somewhere in the code).
function renameTopLevelBinding(code, from, to) {
  try {
    const ast = parser.parse(code, PARSE_OPTS);
    let renamed = false;
    traverse(ast, {
      Program(path) {
        let clash = path.scope.hasOwnBinding(to);
        path.traverse({ Scope(p) { if (p.scope.hasOwnBinding(to)) clash = true; } });
        if (!clash && path.scope.hasOwnBinding(from)) {
          path.scope.rename(from, to);
          renamed = true;
        }
        path.stop();
      },
    });
    return renamed ? prettyPrint(ast.program.body.length === 1 ? ast.program.body[0] : ast.program) : null;
  } catch {
    return null;
  }
}

// What a declaration's body is, for merging inside it: a function's statements or a class's
// members. `{kind, nodes, holder}`: `holder(clone)` is the clone's body node to fill.
function bodyOf(node) {
  let n = node;
  if (t.isExportNamedDeclaration(n) && n.declaration) n = n.declaration;
  if (t.isExportDefaultDeclaration(n)) n = n.declaration;
  if (t.isVariableDeclaration(n) && n.declarations.length === 1) n = n.declarations[0].init;
  const path = [];
  const step = (x) => {
    if (t.isExportNamedDeclaration(x) || t.isExportDefaultDeclaration(x)) { path.push('declaration'); return step(x.declaration); }
    if (t.isVariableDeclaration(x)) { path.push('declarations', 0, 'init'); return step(x.declarations[0].init); }
    return x;
  };
  step(node);
  if ((t.isFunction(n)) && t.isBlockStatement(n.body)) return { kind: 'block', nodes: n.body.body, path: [...path, 'body', 'body'] };
  if (t.isClass(n)) return { kind: 'class', nodes: n.body.body, path: [...path, 'body', 'body'] };
  if (t.isClassMethod(n) || t.isClassPrivateMethod(n) || t.isObjectMethod(n)) return { kind: 'block', nodes: n.body.body, path: ['body', 'body'] };
  return null;
}

// A declaration with its body replaced by a placeholder, printed; and the placeholder.
const PLACEHOLDER = '__sliverback_merged_body__';
function headerOf(node, body) {
  const clone = t.cloneNode(node, true);
  let holder = clone;
  for (const k of body.path.slice(0, -1)) holder = holder[k];
  holder[body.path[body.path.length - 1]] = body.kind === 'class'
    ? [t.classProperty(t.identifier(PLACEHOLDER))]
    : [t.expressionStatement(t.identifier(PLACEHOLDER))];
  return prettyPrint(clone);
}

// Both sides changed one declaration: merge inside it when its header (name, parameters,
// superclass) is the same on both sides or changed on one side only.
function mergeInside(b, l, r, key, depth) {
  if (depth > 6) return null;
  const bb = bodyOf(b.node); const lb = bodyOf(l.node); const rb = bodyOf(r.node);
  if (!bb || !lb || !rb || bb.kind !== lb.kind || bb.kind !== rb.kind) return null;
  const [bh, lh, rh] = [headerOf(b.node, bb), headerOf(l.node, lb), headerOf(r.node, rb)];
  let header;
  if (lh === rh || lh === bh) header = rh;
  else if (rh === bh) header = lh;
  else return null;
  const keyOf = bb.kind === 'class' ? memberKey : stmtIdentityKey;
  const merged = mergeLists(indexItems(bb.nodes, keyOf), indexItems(lb.nodes, keyOf), indexItems(rb.nodes, keyOf), depth + 1, `${key}/`);
  const body = merged.parts.join(bb.kind === 'class' ? '\n\n' : '\n');
  const line = header.split('\n').find((x) => x.includes(PLACEHOLDER)) || PLACEHOLDER;
  const indent = line.match(/^\s*/)[0];
  const indented = body.split('\n').map((x) => (x ? indent + x : x)).join('\n');
  // Function replacer: the merged body is site code, and `$$` / `$&` / `$'` in it must stay literal.
  const text = header.replace(line, () => indented);
  return { text, conflicts: merged.conflicts, stats: merged.stats };
}

// Merge three indexed item lists (statements or members): Right's order, with Left's additions
// after their predecessors; concurrent changes to one declaration merge inside it.
function mergeLists(B, L, R, depth = 0, prefix = '') {
  pairByStructure(B, L);
  pairByStructure(B, R);
  const orderedKeys = [];
  const seen = new Set();
  for (const rItem of R.items) {
    orderedKeys.push(rItem.key);
    seen.add(rItem.key);
  }
  for (let i = 0; i < L.items.length; i++) {
    const lItem = L.items[i];
    const k = lItem.key;
    if (seen.has(k)) continue;
    const bItem = B.byKey.get(k);
    // Left's additions, and declarations Left modified that Right deleted (a modify_delete conflict).
    if (!bItem || lItem.canonical !== bItem.canonical) {
      const prevKey = i > 0 ? L.items[i - 1].key : null;
      const insIdx = prevKey ? orderedKeys.indexOf(prevKey) : -1;
      if (insIdx >= 0) orderedKeys.splice(insIdx + 1, 0, k);
      else orderedKeys.push(k);
      seen.add(k);
    }
  }

  const parts = [];
  const conflicts = [];
  const stats = { auto_upstream: 0, preserved_user: 0, unchanged: 0, conflicts: 0, merged_inside: 0 };
  for (const k of orderedKeys) {
    const b = B.byKey.get(k);
    const l = L.byKey.get(k);
    const r = R.byKey.get(k);
    const id = prefix + k;
    if (!b && l && !r) { parts.push(l.pretty); stats.preserved_user++; continue; }
    if (!b && !l && r) { parts.push(r.pretty); stats.auto_upstream++; continue; }
    // Deleted by the user, untouched upstream: the deletion stands.
    if (b && !l && r && untouched(r, b)) { stats.preserved_user++; continue; }
    if (b && !l && r && !untouched(r, b)) {
      conflicts.push({ id, kind: 'delete_modify', base: b.pretty, left: '', right: r.pretty });
      parts.push(`/* <<< CONFLICT (${id}: user deleted, upstream modified) >>> */\n${r.pretty}\n/* <<< END CONFLICT >>> */`);
      stats.conflicts++;
      continue;
    }
    if (b && l && !r && l.canonical !== b.canonical) {
      conflicts.push({ id, kind: 'modify_delete', base: b.pretty, left: l.pretty, right: '' });
      parts.push(`/* <<< CONFLICT (${id}: user modified, upstream deleted) >>> */\n${l.pretty}\n/* <<< END CONFLICT >>> */`);
      stats.conflicts++;
      continue;
    }
    if (l && r) {
      if (l.canonical === r.canonical) { parts.push(r.pretty); stats.unchanged++; continue; }
      if (b && l.canonical === b.canonical) { parts.push(r.pretty); stats.auto_upstream++; continue; }
      // Upstream didn't touch it (or only renamed): the user's version stands. If upstream renamed the
      // declared binding itself, Right's other statements now use the new name, so carry the rename into
      // the user's version, or conflict when that isn't clean (keeping the old name would leave a dangling
      // reference in an otherwise "clean" merge).
      if (b && untouched(r, b)) {
        const baseName = declaredBindingName(b.node);
        const rightName = declaredBindingName(r.node);
        if (!baseName || !rightName || baseName === rightName) { parts.push(l.pretty); stats.preserved_user++; continue; }
        const renamed = declaredBindingName(l.node) === baseName ? renameTopLevelBinding(l.pretty, baseName, rightName) : null;
        if (renamed) { parts.push(renamed); stats.preserved_user++; continue; }
        conflicts.push({ id, kind: 'modify_rename', base: b.pretty, left: l.pretty, right: r.pretty });
        parts.push(`/* <<<<<<< USER (user/mods) [${id}] */\n${l.pretty}\n/* ======= */\n${r.pretty}\n/* >>>>>>> UPSTREAM (upstream@v2) [${id}] */`);
        stats.conflicts++;
        continue;
      }
      const inside = b ? mergeInside(b, l, r, k, depth) : null;
      if (inside) {
        parts.push(inside.text);
        conflicts.push(...inside.conflicts);
        stats.merged_inside++;
        stats.conflicts += inside.stats.conflicts;
        continue;
      }
      conflicts.push({ id, kind: 'modify_modify', base: b ? b.pretty : '', left: l.pretty, right: r.pretty });
      parts.push(`/* <<<<<<< USER (user/mods) [${id}] */\n${l.pretty}\n/* ======= */\n${r.pretty}\n/* >>>>>>> UPSTREAM (upstream@v2) [${id}] */`);
      stats.conflicts++;
    }
  }
  return { parts, conflicts, stats };
}

/**
 * Syntax-aware three-way AST merge over `(base, left, right)` using PCS declaration order triples;
 * concurrent edits to one function or class merge inside it, member by member and statement by
 * statement, and conflict only where both sides changed the same statement.
 */
export function threeWayAstMerge(baseCode, leftCode, rightCode) {
  let B, L, R;
  try {
    B = indexTopLevelStatements(baseCode);
    L = indexTopLevelStatements(leftCode);
    R = indexTopLevelStatements(rightCode);
  } catch (err) {
    return { ok: false, clean: false, error: `parse_error: ${err.message}`, merged_code: null, conflicts: [] };
  }

  // Merge program directives (e.g., `"use strict";`) cleanly across (Base, Left, Right)
  const bDirs = new Set(B.directives);
  const lDirs = new Set(L.directives);
  const rDirs = new Set(R.directives);
  const mergedDirectives = [];
  for (const d of [...new Set([...R.directives, ...L.directives])]) {
    if (lDirs.has(d) && rDirs.has(d)) mergedDirectives.push(d);
    else if (!bDirs.has(d) && (lDirs.has(d) || rDirs.has(d))) mergedDirectives.push(d);
    // Present in Base and deleted by one side: the deletion stands.
  }
  const { parts, conflicts, stats } = mergeLists(B, L, R);
  const mergedParts = [...mergedDirectives.map((d) => `${JSON.stringify(d)};`), ...parts];
  return {
    ok: true,
    clean: conflicts.length === 0,
    merged_code: mergedParts.length ? mergedParts.join('\n\n') + '\n' : '',
    conflicts,
    stats,
  };
}

const GLOBAL_OBJECTS = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);
const HTTP_METHODS = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i;

// `x.name`, `x["name"]` or `x[`name`]` -> "name"; otherwise null.
function memberPropName(node) {
  if (!node || !(t.isMemberExpression(node) || t.isOptionalMemberExpression(node))) return null;
  if (!node.computed && t.isIdentifier(node.property)) return node.property.name;
  return staticString(node.property);
}

function staticString(node) {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  return null;
}

// `window.x`, `self.x`, `globalThis.x`, `window.document.x`... -> true when the object is a global object.
function isGlobalObject(node) {
  if (t.isIdentifier(node)) return GLOBAL_OBJECTS.has(node.name);
  const prop = memberPropName(node);
  return Boolean(prop && GLOBAL_OBJECTS.has(prop) && isGlobalObject(node.object));
}

// `name`, `window.name`, `window["name"]`, `(0, name)` -> true when the callee is the global `name`.
function isGlobalRef(node, name) {
  if (t.isSequenceExpression(node)) return isGlobalRef(node.expressions.at(-1), name);
  if (t.isIdentifier(node, { name })) return true;
  return memberPropName(node) === name && isGlobalObject(node.object);
}

function isLocationExpr(node, props) {
  const prop = memberPropName(node);
  if (!prop || !props.includes(prop)) return false;
  const obj = node.object;
  return t.isIdentifier(obj, { name: 'location' }) || (memberPropName(obj) === 'location' && (isGlobalObject(obj.object) || t.isIdentifier(obj.object, { name: 'document' })));
}

// Leading static text of a URL expression: `"https://" + host + "/x"` -> { text: "https://", rest: host }.
function urlPrefix(node) {
  if (t.isStringLiteral(node)) return { text: node.value, complete: true };
  if (t.isTemplateLiteral(node)) {
    const text = node.quasis[0]?.value?.cooked ?? '';
    return node.expressions.length ? { text, complete: false, rest: node.expressions[0] } : { text, complete: true };
  }
  if (t.isBinaryExpression(node, { operator: '+' })) {
    const left = urlPrefix(node.left);
    if (!left.complete) return left;
    const right = urlPrefix(node.right);
    return { text: left.text + right.text, complete: right.complete, rest: right.rest };
  }
  return { text: '', complete: false, rest: node };
}

/**
 * Classify a URL argument: 'relative' and 'same' (same site) are local; 'external' leaves the
 * site; 'dynamic' cannot be decided statically.
 */
function classifyUrl(node, siteOrigin) {
  if (!node) return 'dynamic';
  const { text, complete, rest } = urlPrefix(node);
  if (!text) {
    // `location.origin + "/x"` or `location.href` stays on the page's own origin.
    let head = rest;
    while (t.isBinaryExpression(head, { operator: '+' })) head = head.left;
    if (isLocationExpr(head, ['origin', 'href'])) return 'same';
    return complete ? 'relative' : 'dynamic';
  }
  const trimmed = text.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  if (!scheme && !trimmed.startsWith('//')) {
    return trimmed.startsWith('\\') ? 'external' : 'relative';
  }
  if (scheme && !['http', 'https', 'ws', 'wss'].includes(scheme)) {
    return ['data', 'blob', 'about'].includes(scheme) ? 'relative' : 'external';
  }
  const afterSlashes = trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, '');
  if (!afterSlashes.startsWith('//')) return 'external';
  const hostPart = afterSlashes.slice(2);
  const hostEnd = hostPart.search(/[/?#]/);
  if (hostEnd < 0 && !complete) {
    // `"wss://" + location.host + "/ws"`: the host is the page's own.
    if (!hostPart && isLocationExpr(rest, ['host', 'hostname'])) return 'same';
    return 'external';
  }
  if (!siteOrigin) return 'external';
  const host = hostEnd < 0 ? hostPart : hostPart.slice(0, hostEnd);
  const httpScheme = scheme === 'wss' ? 'https' : scheme === 'ws' ? 'http' : (scheme || 'https');
  try {
    return isAllowedAssetOrigin(`${httpScheme}://${host}/`, siteOrigin) ? 'same' : 'external';
  } catch {
    return 'external';
  }
}

const leavesSite = (kind) => kind === 'external' || kind === 'dynamic';

export function collectSecurityFindings(code, { siteOrigin = '' } = {}) {
  const counts = {
    document_cookie: 0,
    eval_or_function: 0,
    send_beacon: 0,
    websocket: 0,
    remote_script_inject: 0,
    external_fetch: 0,
  };
  const ast = parser.parse(String(code || ''), PARSE_OPTS);
  const isStringish = (node) => t.isStringLiteral(node) || t.isTemplateLiteral(node) ||
    (t.isBinaryExpression(node, { operator: '+' }) && (isStringish(node.left) || isStringish(node.right)));
  const onCall = (node, isNew) => {
    const { callee } = node;
    const args = node.arguments || [];
    if (isGlobalRef(callee, 'Function')) counts.eval_or_function++;
    if (!isNew && ['setTimeout', 'setInterval', 'setImmediate', 'execScript'].some((n) => isGlobalRef(callee, n)) && isStringish(args[0])) {
      counts.eval_or_function++;
    }
    if (!isNew && (isGlobalRef(callee, 'fetch') || isGlobalRef(callee, 'importScripts')) && args[0] &&
      classifyUrl(args[0], siteOrigin) === 'external') {
      if (isGlobalRef(callee, 'importScripts')) counts.remote_script_inject++;
      else counts.external_fetch++;
    }
    if (isNew && isGlobalRef(callee, 'Request') && args[0] && classifyUrl(args[0], siteOrigin) === 'external') counts.external_fetch++;
    if (isNew && (isGlobalRef(callee, 'WebSocket') || isGlobalRef(callee, 'EventSource')) && leavesSite(classifyUrl(args[0], siteOrigin))) {
      counts.websocket++;
    }
    const method = memberPropName(callee);
    if (!isNew && method === 'sendBeacon' && leavesSite(classifyUrl(args[0], siteOrigin))) counts.send_beacon++;
    // XMLHttpRequest#open(method, url)
    if (!isNew && method === 'open' && args.length >= 2 && HTTP_METHODS.test(staticString(args[0]) || '') &&
      classifyUrl(args[1], siteOrigin) === 'external') counts.external_fetch++;
    if (!isNew && (method === 'createElement' || method === 'createElementNS')) {
      const tag = staticString(method === 'createElement' ? args[0] : args[1]);
      if (tag && tag.trim().toLowerCase() === 'script') counts.remote_script_inject++;
    }
  };
  traverse(ast, {
    'MemberExpression|OptionalMemberExpression'(p) {
      const prop = memberPropName(p.node);
      if (prop === 'cookie') counts.document_cookie++;
      if (prop === 'eval' && isGlobalObject(p.node.object)) counts.eval_or_function++;
    },
    Identifier(p) {
      if (!p.isReferencedIdentifier() || p.scope.getBinding(p.node.name)) return;
      if (p.node.name === 'eval') counts.eval_or_function++;
      if (p.node.name === 'cookieStore') counts.document_cookie++;
    },
    'CallExpression|OptionalCallExpression'(p) {
      const { callee } = p.node;
      if (t.isImport(callee) && p.node.arguments[0] && classifyUrl(p.node.arguments[0], siteOrigin) === 'external') {
        counts.remote_script_inject++;
        return;
      }
      onCall(p.node, false);
    },
    NewExpression(p) {
      onCall(p.node, true);
    },
    ImportExpression(p) {
      if (classifyUrl(p.node.source, siteOrigin) === 'external') counts.remote_script_inject++;
    },
    'ImportDeclaration|ExportAllDeclaration|ExportNamedDeclaration'(p) {
      if (p.node.source && classifyUrl(p.node.source, siteOrigin) === 'external') counts.remote_script_inject++;
    },
  });
  return counts;
}

/**
 * Defense-in-Depth Static AST Heuristic Lint for User Patches (NOT a standalone security boundary).
 * Flags newly introduced cookie reads, `eval`/`Function`/string timers (also via `window.eval`,
 * `(0, eval)`), external `fetch`/`XMLHttpRequest`/`import()`, beacons and sockets leaving the site,
 * and `createElement('script')` relative to `baseCode`. Relative and same-site URLs are not flagged.
 * Because JS is dynamic, real isolation relies on user diff approval & CSP.
 *
 * `baseCode` / `patchedCode` may each be one source or an array of sources (e.g. every inline
 * `<script>` of a page); counts are summed. `siteOrigin` lets same-site absolute URLs pass.
 */
export function scanPatchSecurity(baseCode, patchedCode, { siteOrigin = '' } = {}) {
  const sum = (codes) => {
    const total = {};
    for (const code of Array.isArray(codes) ? codes : [codes]) {
      for (const [k, v] of Object.entries(collectSecurityFindings(code || '', { siteOrigin }))) total[k] = (total[k] || 0) + v;
    }
    return total;
  };
  try {
    const b = sum(baseCode);
    const p = sum(patchedCode);
    const violations = [];
    for (const k of Object.keys(p)) {
      if (p[k] > (b[k] || 0)) {
        violations.push({ rule: k, added_count: p[k] - (b[k] || 0) });
      }
    }
    return { ok: true, blocked: violations.length > 0, violations };
  } catch (err) {
    return { ok: false, blocked: true, violations: [{ rule: 'parse_error', detail: String(err.message || err) }] };
  }
}

if (process.argv[1] && process.argv[1].endsWith('ast_three_way_merge.mjs')) {
  const args = process.argv.slice(2);
  let mode = 'merge';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode') mode = args[++i];
  }
  const req = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const out = mode === 'security-gate'
    ? scanPatchSecurity(req.base || '', req.patched || '', { siteOrigin: req.site_origin || '' })
    : threeWayAstMerge(req.base || '', req.left || '', req.right || '');
  process.stdout.write(JSON.stringify(out));
}
