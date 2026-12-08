/**
 * The shared AST engine: structural normalization, scope-safe lexical renaming and Source Map v3
 * builders. Sliverback's offline/pre-heal workspace projection and Vitamin's research pipelines
 * both run on this one implementation; neither keeps a private copy.
 *
 * Full semantic recovery and verification are delegated to `@vitamin-browser/sourcemedic`.
 *
 * Analyses that live outside this package (reflection hazards, closure-shape property planning)
 * plug in through two explicit hooks instead of being copied here:
 *   - `hazards(ast)`: a rename-hazard analyzer (see `protectedRenameBindings` in
 *     `@vitamin-browser/sourcemedic-service/rename_hazards.mjs`) returning a Set of bindings that
 *     must keep their names, with optional `sourceSensitive` / `nameSensitive` flags.
 *   - `extend(ctx)`: called after binding renames with the AST and the MagicString being edited, so
 *     a caller can add its own span edits (property renames, cross-chunk globals, ...).
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import remapping from '@jridgewell/remapping';
import { GenMapping, addMapping, setSourceContent, toEncodedMap } from '@jridgewell/gen-mapping';
import { TraceMap, eachMapping } from '@jridgewell/trace-mapping';

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
  allowSuperOutsideMethod: true,
  errorRecovery: true,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'classPrivateProperties',
    'classPrivateMethods', 'optionalChaining', 'nullishCoalescingOperator',
    'topLevelAwait', 'decorators-legacy', 'dynamicImport', 'objectRestSpread',
  ],
};

/**
 * Names a readable binding must never take (keywords, contextual keywords, JS and DOM builtins,
 * common framework globals) and that normalization keeps in bracket form.
 */
export const RESERVED_AND_BUILTINS = new Set([
  // JS keywords & reserved
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'await', 'async', 'implements', 'interface', 'package', 'private', 'protected', 'public',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'of', 'from', 'as', 'get', 'set',
  // Critical browser & JS globals (never shadow)
  'window', 'document', 'globalThis', 'self', 'navigator', 'location', 'history', 'screen',
  'localStorage', 'sessionStorage', 'console', 'alert', 'confirm', 'prompt', 'fetch',
  'XMLHttpRequest', 'WebSocket', 'EventSource', 'URL', 'URLSearchParams', 'Headers', 'Request', 'Response',
  'FormData', 'Blob', 'File', 'FileReader', 'AbortController', 'CustomEvent', 'Event',
  'HTMLElement', 'Element', 'Node', 'NodeList', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  'queueMicrotask', 'atob', 'btoa', 'structuredClone', 'crypto', 'performance', 'Intl',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Function',
  'Math', 'Date', 'RegExp', 'JSON', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Proxy', 'Reflect', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
  'Uint8Array', 'Int32Array', 'Float32Array', 'Float64Array', 'ArrayBuffer', 'DataView',
  'Audio', 'Image', 'CanvasRenderingContext2D', 'CSS', 'DOMParser', 'Storage',
  'React', 'ReactDOM', 'Vue', 'Preact', 'Svelte', 'Solid', 'Alpine', 'd3', 'Chart', 'THREE', 'L',
  '__webpack_modules__', '__webpack_require__', '__webpack_module_cache__', '__webpack_exports__',
]);

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Host (browser / worker) globals a readable name must never shadow: a local named `location`
 * would silently capture a later `location.reload()` the agent writes inside that function.
 */
export const BROWSER_GLOBALS = new Set([
  'window', 'self', 'top', 'parent', 'frames', 'globalThis', 'document', 'location', 'history',
  'navigator', 'screen', 'console', 'fetch', 'localStorage', 'sessionStorage', 'indexedDB',
  'caches', 'crypto', 'performance', 'origin', 'name', 'status', 'event', 'external', 'opener',
  'alert', 'confirm', 'prompt', 'print', 'open', 'close', 'stop', 'focus', 'blur', 'postMessage',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame',
  'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'queueMicrotask',
  'structuredClone', 'atob', 'btoa', 'getComputedStyle', 'matchMedia', 'scroll', 'scrollTo',
  'scrollBy', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'scrollX', 'scrollY',
  'pageXOffset', 'pageYOffset', 'devicePixelRatio', 'customElements', 'visualViewport',
  'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'Image', 'Audio',
  'Option', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData', 'Headers',
  'Request', 'Response', 'AbortController', 'AbortSignal', 'Event', 'CustomEvent',
  'EventTarget', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver', 'TextEncoder',
  'TextDecoder', 'Node', 'Element', 'HTMLElement', 'Document', 'Window', 'module', 'exports',
  'require', 'process', 'global', 'importScripts', 'chrome', 'browser', 'cookieStore',
  'arguments', 'undefined', 'NaN', 'Infinity', 'eval',
]);

/**
 * Parse leniently (error recovery, TS + JSX + modern syntax). Recovered errors are kept on
 * `ast.errors`; `applyJsManifest` refuses a rewrite that adds new ones.
 */
export function parseJsSafe(code) {
  return parser.parse(String(code || ''), PARSE_OPTS);
}

function identityMap(src, source) {
  return new MagicString(src).generateMap({ source, includeContent: true, hires: true });
}

/**
 * The statements `normalizeJs` splits `stmt` into, in the statement list of `parent`; null to keep it.
 * `var a, b` and `a, b;` split in any statement list (never inside a `for (...)` head), `return a, b`
 * only inside a function body block or a switch case.
 */
function splitParts(stmt, parent) {
  if (t.isVariableDeclaration(stmt)) {
    return stmt.declarations.length >= 2 ? stmt.declarations.map((d) => t.variableDeclaration(stmt.kind, [d])) : null;
  }
  if (t.isExpressionStatement(stmt)) {
    const expr = stmt.expression;
    return t.isSequenceExpression(expr) && expr.expressions.length >= 2 ? expr.expressions.map((e) => t.expressionStatement(e)) : null;
  }
  if (t.isReturnStatement(stmt) && t.isSequenceExpression(stmt.argument) && !t.isProgram(parent)) {
    const exprs = stmt.argument.expressions;
    if (exprs.length < 2) return null;
    return [...exprs.slice(0, -1).map((e) => t.expressionStatement(e)), t.returnStatement(exprs[exprs.length - 1])];
  }
  return null;
}

/**
 * Append `stmt` to `out`, split as `splitParts` says and each part split again (`a, (b, c);`), with
 * comments passed on exactly as Babel's `replaceWithMultiple` does: leading ones to the first part,
 * trailing ones to the last.
 */
function pushSplit(stmt, parent, out) {
  const parts = splitParts(stmt, parent);
  if (!parts) {
    out.push(stmt);
    return;
  }
  t.inheritLeadingComments(parts[0], stmt);
  t.inheritTrailingComments(parts[parts.length - 1], stmt);
  for (const part of parts) pushSplit(part, parent, out);
}

/**
 * Normalize minified JavaScript into readable formatted code: `!0 -> true`, `obj["prop"] -> obj.prop`, `var a=1,b=2` and comma sequences split into statements, statement-level
 * `a && b()` / `a ? b() : c()` expanded to `if`, `return a, b` split, `\x41`/`0x1f`/`1e3` literals
 * written plainly. The text never depends on `sourceMap`, so a map built later by normalizing the
 * same input again addresses exactly the code returned here.
 *
 * `hazards(ast)` may veto the rewrite (`sourceSensitive`: the program reads function source text,
 * which any reprint would change).
 */
export function normalizeJs(code, { sourceMap = false, sourceFileName = 'original.min.js', hazards = null } = {}) {
  const src = String(code || '');
  if (!src.trim()) return { ok: true, code: src, sourcemap: null };
  try {
    const ast = parseJsSafe(src);
    if (hazards?.(ast)?.sourceSensitive) {
      return { ok: true, code: src, sourcemap: sourceMap ? identityMap(src, sourceFileName) : null };
    }
    const inStatementList = (parent) => t.isBlockStatement(parent) || t.isProgram(parent) || t.isSwitchCase(parent);
    // No rewrite here needs scope information, so the traversal skips Babel's scope analysis: on a
    // multi-megabyte bundle that crawl costs more time and heap than the rewrites themselves.
    // `void 0` is kept as written: the earlier `!scope.hasBinding('undefined')` guard never held,
    // because Babel counts `undefined` as a context variable bound in every scope.
    traverse(ast, {
      noScope: true,
      UnaryExpression(p) {
        const { operator, argument } = p.node;
        if (operator === '!' && t.isNumericLiteral(argument)) {
          if (argument.value === 0) p.replaceWith(t.booleanLiteral(true));
          else if (argument.value === 1) p.replaceWith(t.booleanLiteral(false));
        }
      },
      MemberExpression(p) {
        if (p.node.computed && t.isStringLiteral(p.node.property)) {
          const prop = p.node.property.value;
          if (IDENT_RE.test(prop) && !RESERVED_AND_BUILTINS.has(prop)) {
            p.node.computed = false;
            p.node.property = t.identifier(prop);
          }
        }
      },
      // Split statements (`var a, b`, `a, b;`, `return a, b`) are rebuilt a whole statement list at a
      // time. Babel's `replaceWithMultiple` renumbers every sibling path on each call, which made
      // a flat bundle with tens of thousands of top-level statements quadratic.
      'Program|BlockStatement|SwitchCase'(p) {
        const key = t.isSwitchCase(p.node) ? 'consequent' : 'body';
        const list = p.node[key];
        if (!list.some((stmt) => splitParts(stmt, p.node))) return;
        const out = [];
        for (const stmt of list) pushSplit(stmt, p.node, out);
        p.node[key] = out;
      },
      ExpressionStatement(p) {
        if (!inStatementList(p.parent)) return;
        const expr = p.node.expression;
        if (t.isLogicalExpression(expr) && expr.operator === '&&' && !t.isAssignmentExpression(expr.left)) {
          p.replaceWith(t.ifStatement(expr.left, t.blockStatement([t.expressionStatement(expr.right)])));
        } else if (t.isConditionalExpression(expr)) {
          p.replaceWith(t.ifStatement(
            expr.test,
            t.blockStatement([t.expressionStatement(expr.consequent)]),
            t.blockStatement([t.expressionStatement(expr.alternate)]),
          ));
        }
      },
      StringLiteral(p) {
        // Drop the raw text of escaped strings so the printer writes them plainly (JSX attribute
        // strings have no escapes, so their raw text is the value).
        if (t.isJSXAttribute(p.parent)) return;
        if (typeof p.node.extra?.raw === 'string' && /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}/i.test(p.node.extra.raw)) {
          delete p.node.extra;
        }
      },
      NumericLiteral(p) {
        const raw = p.node.extra?.raw;
        if (typeof raw === 'string'
          && (/^0x[0-9a-f]+$/i.test(raw) || (/^\d+e\+?\d+$/i.test(raw) && Number.isSafeInteger(p.node.value)))) {
          delete p.node.extra;
        }
      },
    });
    const out = generate(ast, {
      comments: true,
      compact: false,
      concise: false,
      retainLines: false,
      sourceMaps: Boolean(sourceMap),
      sourceFileName,
      jsescOption: { minimal: true },
    }, src);
    return { ok: true, code: out.code, sourcemap: out.map || null };
  } catch (err) {
    return {
      ok: false,
      code: src,
      sourcemap: sourceMap ? identityMap(src, sourceFileName) : null,
      error: String(err?.message || err).slice(0, 140),
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Scope analysis primitives (shared by extraction and application so both agree on scope keys)
// ---------------------------------------------------------------------------------------------

/**
 * Deterministic DFS scope numbering (`s0` = program): extraction, pre-naming and application
 * must all agree on these ids, because manifests are keyed `s<N>:<name>`.
 */
export function indexScopes(ast) {
  const scopeToId = new Map();
  const idToScope = new Map();
  traverse(ast, { enter: scopeIndexer(scopeToId, idToScope) });
  return { scopeToId, idToScope };
}

function scopeIndexer(scopeToId, idToScope) {
  return (path) => {
    const scope = path.scope;
    if (!scope || scopeToId.has(scope)) return;
    const id = `s${scopeToId.size}`;
    scopeToId.set(scope, id);
    idToScope.set(id, scope);
  };
}

/**
 * Scopes whose subtree holds a direct `eval(...)` or a `with` statement. Names inside them can be
 * reached by text or by dynamic scope, so none of them may be renamed.
 */
export function findEvalScopes(ast) {
  const unsafe = new Set();
  traverse(ast, evalScopeVisitor(unsafe));
  return unsafe;
}

function evalScopeVisitor(unsafe) {
  const mark = (scope) => {
    for (let s = scope; s && !unsafe.has(s); s = s.parent) unsafe.add(s);
  };
  return {
    WithStatement(p) { mark(p.scope); },
    CallExpression(p) { if (t.isIdentifier(p.node.callee, { name: 'eval' })) mark(p.scope); },
  };
}

/**
 * Exact per-scope subtree free (unbound) identifier map. Babel's `scope.globals` is only populated
 * on the program scope, so every unbound read/write/update is propagated up `scope.parent`: that
 * gives collision detection for every lexical scope without over-blocking sibling scopes.
 */
export function collectFreeGlobalsByScope(ast) {
  const freeByScope = new Map();
  traverse(ast, freeGlobalsVisitor(freeByScope));
  return freeByScope;
}

function freeGlobalsVisitor(freeByScope) {
  const addFree = (scope, name) => {
    for (let cur = scope; cur; cur = cur.parent) {
      let s = freeByScope.get(cur);
      if (!s) freeByScope.set(cur, (s = new Set()));
      // Every name is added along the whole chain, so an ancestor that has it already means all do.
      else if (s.has(name)) return;
      s.add(name);
    }
  };
  const walkLhs = (lhs, scope) => {
    if (!lhs) return;
    if (t.isIdentifier(lhs)) {
      if (!scope.hasBinding(lhs.name)) addFree(scope, lhs.name);
    } else if (t.isArrayPattern(lhs)) {
      lhs.elements.forEach((el) => walkLhs(el, scope));
    } else if (t.isObjectPattern(lhs)) {
      lhs.properties.forEach((pr) => walkLhs(t.isObjectProperty(pr) ? pr.value : pr.argument, scope));
    } else if (t.isAssignmentPattern(lhs)) {
      walkLhs(lhs.left, scope);
    } else if (t.isRestElement(lhs)) {
      walkLhs(lhs.argument, scope);
    }
  };
  return {
    ReferencedIdentifier(p) {
      if (!p.scope.hasBinding(p.node.name)) addFree(p.scope, p.node.name);
    },
    AssignmentExpression(p) { walkLhs(p.node.left, p.scope); },
    UpdateExpression(p) {
      if (t.isIdentifier(p.node.argument) && !p.scope.hasBinding(p.node.argument.name)) {
        addFree(p.scope, p.node.argument.name);
      }
    },
    ForXStatement(p) {
      if (!t.isVariableDeclaration(p.node.left)) walkLhs(p.node.left, p.scope);
    },
  };
}

/** `indexScopes`, `findEvalScopes` and `collectFreeGlobalsByScope` in one traversal. */
function analyzeScopes(ast) {
  const scopeToId = new Map();
  const idToScope = new Map();
  const evalScopes = new Set();
  const freeGlobalsByScope = new Map();
  // The visitors handle disjoint node types, so merging them keeps each one's visiting order.
  traverse(ast, {
    enter: scopeIndexer(scopeToId, idToScope),
    ...evalScopeVisitor(evalScopes),
    ...freeGlobalsVisitor(freeGlobalsByScope),
  });
  return { scopeToId, idToScope, evalScopes, freeGlobalsByScope };
}

/** The declaration and first two uses of a binding, collapsed to one line (collision diagnostics). */
export function collectSnippet(code, binding) {
  const parts = [];
  try {
    const declNode = binding.path.node;
    if (declNode && typeof declNode.start === 'number' && typeof declNode.end === 'number') {
      const s = code.slice(declNode.start, Math.min(declNode.end, declNode.start + 95)).replace(/\s+/g, ' ').trim();
      if (s) parts.push(s);
    }
    for (const ref of (binding.referencePaths || []).slice(0, 2)) {
      const parent = ref.parentPath?.node ? ref.parentPath.node : ref.node;
      if (parent && typeof parent.start === 'number' && typeof parent.end === 'number') {
        const rs = code.slice(parent.start, Math.min(parent.end, parent.start + 75)).replace(/\s+/g, ' ').trim();
        if (rs && !parts.includes(rs)) parts.push(rs);
      }
    }
  } catch { /* diagnostics only */ }
  return parts.join(' | ').slice(0, 170);
}

/**
 * The scopes a binding's references and assignments sit in, cached per binding for one planning
 * pass. Planning asks "is this binding used inside that scope?" and "which scopes lie between its
 * uses and its own scope?" for every candidate name; walking every reference again for each
 * question made planning quadratic on bindings with thousands of uses.
 */
class ReferenceScopes {
  constructor() {
    this.toRoot = new Map(); // Binding -> Set of every scope on a use's way up to the program
    this.below = new Map(); // Binding -> { stop, scopes }: the same walks, stopped below `stop`
  }

  /** Is `binding` referenced or assigned anywhere inside `scope`'s subtree? */
  referencedIn(binding, scope) {
    if (!binding) return false;
    let scopes = this.toRoot.get(binding);
    if (!scopes) {
      scopes = new Set();
      // A scope already collected has its whole ancestor chain collected too.
      for (const rp of useSites(binding)) for (let cur = rp.scope; cur && !scopes.has(cur); cur = cur.parent) scopes.add(cur);
      this.toRoot.set(binding, scopes);
    }
    return scopes.has(scope);
  }

  /** The scopes from each use of `binding` up to, not including, `stop`; in first-visit order. */
  between(binding, stop) {
    const cached = this.below.get(binding);
    if (cached?.stop === stop) return cached.scopes;
    const scopes = new Set();
    for (const rp of useSites(binding)) {
      for (let cur = rp.scope; cur && cur !== stop && !scopes.has(cur); cur = cur.parent) scopes.add(cur);
    }
    this.below.set(binding, { stop, scopes });
    return scopes;
  }
}

const useSites = (binding) => [...(binding.referencePaths || []), ...(binding.constantViolations || [])];

// A name Babel counts as bound but that has no declaration: a JS builtin or `arguments`/`undefined`.
const isBuiltinName = (scope, name) => scope.hasBinding(name) && !scope.getBinding(name);

function collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses = new ReferenceScopes()) {
  const forb = new Set([...plannedInScope]);
  for (const n of Object.keys(scope.bindings || {})) {
    if (n !== binding.identifier?.name) forb.add(n);
  }
  for (const g of freeGlobalsByScope?.get(scope) || []) forb.add(g);
  if (plannedBindingByScope) {
    for (let anc = scope.parent; anc; anc = anc.parent) {
      const ancMap = plannedBindingByScope.get(anc);
      if (!ancMap) continue;
      for (const [nm, ancB] of ancMap.entries()) {
        if (uses.referencedIn(ancB, scope)) forb.add(nm);
      }
    }
  }
  for (const cur of uses.between(binding, scope)) {
    for (const n of Object.keys(cur.bindings || {})) forb.add(n);
    if (plannedBindingByScope?.has(cur)) {
      for (const nm of plannedBindingByScope.get(cur).keys()) forb.add(nm);
    }
  }
  return [...forb].filter((n) => !RESERVED_AND_BUILTINS.has(n)).slice(0, 30);
}

/**
 * Is renaming `binding` in `scope` to `newName` lexically safe: no clash with a sibling binding, a
 * referenced outer binding, a child scope that references `binding`, a planned name, a builtin or
 * host global, or a free global read anywhere in the scope's subtree?
 */
function isScopeSafeRename(scope, binding, newName, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses = new ReferenceScopes()) {
  if (!IDENT_RE.test(newName)) return { safe: false, reason: 'invalid_id' };
  if (RESERVED_AND_BUILTINS.has(newName)) return { safe: false, reason: 'reserved_or_builtin' };
  if (plannedInScope.has(newName)) return { safe: false, reason: 'duplicate_in_scope' };
  if (scope.hasOwnBinding(newName) && newName !== binding.identifier.name) {
    return { safe: false, reason: 'own_binding_collision' };
  }
  if (BROWSER_GLOBALS.has(newName) || isBuiltinName(scope, newName)) {
    return { safe: false, reason: 'global_shadow_collision' };
  }
  if (freeGlobalsByScope?.get(scope)?.has(newName)) return { safe: false, reason: 'global_shadow_collision' };
  if (scope.globals && Object.hasOwn(scope.globals, newName)) return { safe: false, reason: 'global_shadow_collision' };
  // A renamed ancestor binding only matters if it is actually referenced inside `scope`.
  if (plannedBindingByScope) {
    for (let anc = scope.parent; anc; anc = anc.parent) {
      const ancB = plannedBindingByScope.get(anc)?.get(newName);
      if (ancB && uses.referencedIn(ancB, scope)) {
        return { safe: false, reason: 'ancestor_planned_shadow_collision' };
      }
    }
  }
  if (scope.hasBinding(newName) && !scope.hasOwnBinding(newName)) {
    if (uses.referencedIn(scope.getBinding(newName), scope)) {
      return { safe: false, reason: 'outer_ref_shadow_collision' };
    }
  }
  // A child scope that references `binding` must not capture it with its own `newName`.
  for (const cur of uses.between(binding, scope)) {
    if (cur.hasOwnBinding(newName)) return { safe: false, reason: 'child_capture_collision' };
    if (plannedBindingByScope?.get(cur)?.has(newName)) return { safe: false, reason: 'child_planned_capture_collision' };
  }
  return { safe: true, reason: 'ok' };
}

/**
 * Every source span that names `binding`: its declaration, references (JSX tags included),
 * assignment targets in any pattern shape, updates, `for-in/of` heads and redeclarations; each
 * with the role that decides how shorthand, import and export forms are rewritten.
 */
function collectBindingIdNodes(binding) {
  const nodes = [];
  const seen = new Set();
  const name = binding.identifier?.name;
  const addNode = (node, role, parentNode = null) => {
    if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return;
    if (seen.has(node.start)) return;
    seen.add(node.start);
    nodes.push({ node, role, parentNode });
  };
  const isShorthandValue = (parent, grandParent, node) =>
    (t.isObjectProperty(parent) && parent.shorthand && parent.value === node)
    || (t.isAssignmentPattern(parent) && parent.left === node && t.isObjectProperty(grandParent)
      && grandParent.shorthand && grandParent.value === parent);

  if (binding.identifier) {
    let declRole = 'decl';
    let declParent = binding.path.parent || null;
    if (t.isImportSpecifier(binding.path.node)) {
      const { imported, local } = binding.path.node;
      if (imported && local && imported.start === local.start) declRole = 'import_shorthand';
    } else {
      const locate = (np) => {
        if (np.node !== binding.identifier) return;
        const p = np.parent;
        declParent = p;
        if (isShorthandValue(p, np.parentPath?.parent, np.node)) declRole = 'shorthand_decl';
      };
      if (binding.path.node === binding.identifier) {
        locate(binding.path);
      } else {
        try {
          binding.path.traverse({ Identifier(np) { if (np.node === binding.identifier) { locate(np); np.stop(); } } });
        } catch { /* keep the plain declaration role */ }
      }
    }
    addNode(binding.identifier, declRole, declParent);
  }

  for (const rp of binding.referencePaths || []) {
    if (!t.isIdentifier(rp.node) && !t.isJSXIdentifier(rp.node)) continue;
    let role = 'ref';
    if (t.isObjectProperty(rp.parent) && rp.parent.shorthand && rp.parent.value === rp.node) {
      role = 'shorthand_ref';
    } else if (t.isExportSpecifier(rp.parent) && rp.parent.local === rp.node && rp.parent.exported.start === rp.node.start) {
      role = 'export_shorthand';
    }
    addNode(rp.node, role, rp.parent);
  }

  // Assignment targets: any destructuring shape, rest elements and for-in/of heads included.
  const collectPattern = (node, parent, grandParent) => {
    if (!node) return;
    if (t.isIdentifier(node)) {
      if (node.name === name) addNode(node, isShorthandValue(parent, grandParent, node) ? 'shorthand_decl' : 'assign', parent);
    } else if (t.isArrayPattern(node)) {
      for (const el of node.elements) collectPattern(el, node, parent);
    } else if (t.isObjectPattern(node)) {
      for (const prop of node.properties) {
        if (t.isObjectProperty(prop)) collectPattern(prop.value, prop, node);
        else if (t.isRestElement(prop)) collectPattern(prop.argument, prop, node);
      }
    } else if (t.isRestElement(node)) {
      collectPattern(node.argument, node, parent);
    } else if (t.isAssignmentPattern(node)) {
      collectPattern(node.left, node, parent);
    }
  };
  for (const cv of binding.constantViolations || []) {
    const n = cv.node;
    if (t.isAssignmentExpression(n)) collectPattern(n.left, n, null);
    else if (t.isUpdateExpression(n)) { if (t.isIdentifier(n.argument, { name })) addNode(n.argument, 'update', n); }
    else if (t.isVariableDeclarator(n)) collectPattern(n.id, n, null);
    else if (t.isForXStatement(n)) { if (!t.isVariableDeclaration(n.left)) collectPattern(n.left, n, null); }
    else if ((t.isFunctionDeclaration(n) || t.isClassDeclaration(n)) && n.id?.name === name) addNode(n.id, 'decl', n);
    else collectPattern(n, cv.parent, null); // a redeclared parameter
  }
  return nodes;
}

// The `export <declaration>` statement that names `binding` (null for default exports and others).
function exportingDeclaration(binding) {
  let p = binding.path;
  if (p?.isVariableDeclarator()) p = p.parentPath;
  const parent = p?.parentPath;
  return parent?.isExportNamedDeclaration() && parent.node.declaration === p.node ? parent.node : null;
}

// Record the replaced text as the `names` entry of the edit, so the map keeps the original name.
const STORE_NAME = { storeName: true };

/**
 * The map of a MagicString edit, kept to the start of every word-like token (identifier, keyword,
 * string, number, template, regexp) of the output. A per-character map would also pin punctuation to
 * whatever segment precedes it once chained through another stage, which misaligns later token pairing.
 *
 * `spans` holds `[line, column, endLine, endColumn]` per word-like token (see `wordTokenSpans`). The
 * edit's map is read in `hires: 'boundary'` mode, which keeps every per-character segment except
 * those inside a run of word characters; with identical values. A token starts and ends either next
 * to a non-word character or at an edit, so no position looked up here is ever one of the dropped
 * segments, and the boundary map is a fraction of the per-character one on a large file.
 */
function wordTokenMap(ms, spans, { source, file, content }) {
  const decoded = ms.generateDecodedMap({ source, file, includeContent: true, hires: 'boundary' });
  const gen = new GenMapping({ file });
  setSourceContent(gen, source, content);
  const byColumn = new Map(); // line -> Map<generated column, segment>, built on first use
  const at = (line, column) => {
    let columns = byColumn.get(line);
    if (!columns) {
      columns = new Map((decoded.mappings[line - 1] || []).filter((s) => s.length >= 4).map((s) => [s[0], s]));
      byColumn.set(line, columns);
    }
    return columns.get(column);
  };
  for (let i = 0; i < spans.length; i += 4) {
    const line = spans[i];
    const column = spans[i + 1];
    const start = at(line, column);
    if (start) {
      const entry = { generated: { line, column }, source, original: { line: start[2] + 1, column: start[3] } };
      if (start.length === 5) entry.name = decoded.names[start[4]];
      addMapping(gen, entry);
    }
    // The end of the token pins whatever follows it to the right place when this map is chained.
    const endLine = spans[i + 2];
    const end = endLine ? at(endLine, spans[i + 3]) : null;
    if (end) addMapping(gen, { generated: { line: endLine, column: spans[i + 3] }, source, original: { line: end[2] + 1, column: end[3] } });
  }
  return toEncodedMap(gen);
}

/**
 * The word-like tokens (`tokensOf` kinds starting with a letter) of a parse made with `tokens: true`,
 * packed as `[line, column, endLine, endColumn]` (endLine 0: unknown) so the parse itself, and its
 * per-token objects, can be dropped before the map is built.
 */
function wordTokenSpans(tokens) {
  const spans = new Int32Array((tokens?.length || 0) * 4);
  let n = 0;
  for (const tok of tokens || []) {
    if (!tok?.loc?.start || tok.type?.label === 'eof') continue;
    const kind = tok.type?.label === 'name' ? 'id' : String(tok.type?.label || 'tok');
    if (!/^[A-Za-z]/.test(kind)) continue;
    spans[n++] = tok.loc.start.line;
    spans[n++] = tok.loc.start.column;
    spans[n++] = tok.loc.end?.line || 0;
    spans[n++] = tok.loc.end?.column || 0;
  }
  return spans.slice(0, n);
}

/** Parse the rewritten code; throws if it gained syntax errors. Returns its word-like token spans. */
function verifiedWordTokenSpans(code, inputErrors) {
  const verified = parser.parse(code, { ...PARSE_OPTS, tokens: true });
  if ((verified.errors?.length || 0) > inputErrors) throw new Error('rewrite introduced a syntax error');
  return wordTokenSpans(verified.tokens);
}

// ---------------------------------------------------------------------------------------------
// Manifest application
// ---------------------------------------------------------------------------------------------

/**
 * Apply a rename manifest to normalized code with exact span edits (MagicString), so everything
 * but the renamed identifiers stays byte-identical, and verify the result still parses.
 *
 * `bindingsMap` keys: `s<N>:<name>` (scoped, see `indexScopes`), `<name>@<line>`, or a bare `<name>`
 * (every scope, or only the program scope with `bareKeyScope: 'root'`).
 *
 * A rename that would collide (sibling, captured, shadowed or free-global name, builtin) is skipped
 * and counted, so the projection always matches the manifest; with `disambiguate: true` it instead
 * takes the first free `<name>2..39` and records that in `stats.applied_map`.
 *
 * Renames never change a module's interface: `export const a` becomes `const x; export { x as a }`.
 * Scopes containing `eval`/`with`, names the `hazards` analyzer protects, `inlineHandlerNames`
 * (globals named by HTML attributes) and `forbiddenRootNames` (another chunk's top level) are left alone.
 *
 * `propRenames` renames the property name at every non-computed position (member access, object and
 * class keys). A caller needing smarter planning passes `extend(ctx)` instead, which runs after the
 * binding edits with `{ ast, code, ms, stats, shorthandOverwrites, plannedBindingByScope, hazards,
 * scopeToId, idToScope }` and may add its own edits to `ms`.
 */
export function applyJsManifest(normalizedCode, bindingsMap = {}, {
  virtualPath = 'src/module.js',
  propRenames = {},
  normSourceMap = null,
  forbiddenRootNames = new Set(),
  inlineHandlerNames = new Set(),
  recordCollisions = true,
  disambiguate = false,
  bareKeyScope = 'all',
  hazards = null,
  extend = null,
} = {}) {
  const src = String(normalizedCode || '');
  const stats = {
    requested: Object.keys(bindingsMap || {}).length,
    applied: 0,
    props_applied: 0,
    collisions: 0,
    invalid_names: 0,
    skipped: 0,
    syntax_verified: false,
    sourcemap_chained: false,
    applied_map: {},
    applied_prop_map: {},
    collision_details: [],
  };
  if (!src.trim()) {
    stats.syntax_verified = true;
    return { ok: true, code: src, sourcemap: null, stats };
  }
  const hasBindings = Boolean(bindingsMap) && Object.keys(bindingsMap).length > 0;
  const hasProps = Boolean(propRenames) && Object.keys(propRenames).length > 0;
  const noop = (extra = {}) => {
    stats.syntax_verified = true;
    Object.assign(stats, extra);
    return { ok: true, code: src, sourcemap: normSourceMap || identityMap(src, virtualPath), stats };
  };
  if (!hasBindings && !hasProps && !extend) return noop();

  const planned = planManifestEdits(src, bindingsMap, stats, noop, hasProps, {
    propRenames, forbiddenRootNames, inlineHandlerNames, recordCollisions, disambiguate, bareKeyScope, hazards, extend,
  });
  if (planned.result) return planned.result;
  const { ms, inputErrors } = planned;

  const outCode = ms.toString();
  let spans;
  try {
    spans = verifiedWordTokenSpans(outCode, inputErrors);
    stats.syntax_verified = true;
  } catch (err) {
    return { ok: false, error: `post_rename_syntax_error: ${err.message}`, code: src, sourcemap: null, stats };
  }

  let sourcemap = wordTokenMap(ms, spans, { source: normSourceMap ? 'normalized.js' : virtualPath, file: virtualPath, content: src });
  if (normSourceMap) {
    // Chain normalize (`original.min.js -> normalized.js`) with this stage (`normalized.js -> renamed.js`).
    try {
      const chained = remapping([sourcemap, normSourceMap], () => null);
      if (chained?.mappings) {
        sourcemap = chained;
        stats.sourcemap_chained = true;
      }
    } catch { /* keep the single-stage map */ }
  }
  return { ok: true, code: outCode, sourcemap, stats };
}

/**
 * The span edits of `applyJsManifest` (binding renames, export rewrites, `extend` and property
 * renames) on a MagicString; or `result` when the manifest cannot be applied. Kept apart so the AST
 * and its scope analysis are garbage once planning is done: the verification parse that follows
 * needs as much memory again on a large bundle.
 */
function planManifestEdits(src, bindingsMap, stats, noop, hasProps, {
  propRenames, forbiddenRootNames, inlineHandlerNames, recordCollisions, disambiguate, bareKeyScope, hazards, extend,
}) {
  let ast;
  try {
    ast = parseJsSafe(src);
  } catch (err) {
    return { result: { ok: false, error: `parse_error: ${err.message}`, code: src, sourcemap: null, stats } };
  }
  const inputErrors = ast.errors?.length || 0;

  const { scopeToId, idToScope, evalScopes, freeGlobalsByScope } = analyzeScopes(ast);
  const hz = hazards ? hazards(ast) : null;
  if (hz?.sourceSensitive) {
    return { result: noop({ skipped: stats.requested, noop_reason: 'observed_function_source' }) };
  }
  const uses = new ReferenceScopes();

  // Scoped (`s2:e`), line-keyed (`e@14`) and bare (`e`) manifest keys.
  const scopedLookup = new Map();
  const linedLookup = new Map();
  const bareLookup = new Map();
  for (const [rawKey, rawVal] of Object.entries(bindingsMap || {})) {
    if (typeof rawVal !== 'string' || !rawVal.trim()) continue;
    const val = rawVal.trim();
    if (rawKey.includes(':')) scopedLookup.set(rawKey, val);
    else if (/@\d+$/.test(rawKey)) linedLookup.set(rawKey, val);
    else bareLookup.set(rawKey, val);
  }

  const ms = new MagicString(src);
  const plannedBindingByScope = new Map(); // Babel Scope -> Map<chosen name, Binding>
  const shorthandOverwrites = new Map(); // start offset -> { origKey, valName }
  const renamedIdentifiers = new Set(); // a class name is one identifier bound in two scopes: rename it once
  const exportedRenames = new Map(); // ExportNamedDeclaration -> Map<declared name, new name>
  // `end` of an identifier span: type annotations and `?` are part of the node but not of the name.
  const nameEnd = (node) => (typeof node.name === 'string' && src.startsWith(node.name, node.start) ? node.start + node.name.length : node.end);

  const detail = (scopedKey, origName, proposed, reason, scope, binding, plannedInScope) => {
    if (!recordCollisions || stats.collision_details.length >= 40) return;
    stats.collision_details.push({
      key: scopedKey,
      orig_name: origName,
      attempted_name: proposed,
      reason,
      parent_scope: scope.parent ? (scopeToId.get(scope.parent) || null) : null,
      kind: binding.kind,
      snippet: collectSnippet(src, binding),
      forbidden_names: collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses),
    });
  };

  for (const [sid, scope] of idToScope.entries()) {
    if (evalScopes.has(scope)) continue;
    const isRoot = sid === 's0';
    const plannedInScope = new Set();
    const plannedMap = new Map();
    plannedBindingByScope.set(scope, plannedMap);

    for (const [origName, binding] of Object.entries(scope.bindings)) {
      if (isRoot && inlineHandlerNames.has(origName)) continue;
      const scopedKey = `${sid}:${origName}`;
      const line = binding.identifier?.loc?.start?.line;
      let proposed = scopedLookup.get(scopedKey)
        ?? (line ? linedLookup.get(`${origName}@${line}`) : undefined)
        ?? (bareKeyScope === 'all' || isRoot ? bareLookup.get(origName) : undefined);
      if (!proposed) continue;
      if (hz?.has?.(binding) && proposed !== origName) {
        stats.skipped++;
        (stats.reflection_excluded_bindings ||= []).push(scopedKey);
        continue;
      }
      if (proposed === origName) {
        (stats.kept_map ||= {})[scopedKey] = origName;
        plannedInScope.add(origName);
        plannedMap.set(origName, binding);
        continue;
      }
      if (binding.identifier && renamedIdentifiers.has(binding.identifier)) continue;

      if (!IDENT_RE.test(proposed) || RESERVED_AND_BUILTINS.has(proposed)) {
        stats.invalid_names++;
        detail(scopedKey, origName, proposed, 'invalid_or_reserved', scope, binding, plannedInScope);
        continue;
      }

      const rootClash = (name) => isRoot && forbiddenRootNames?.has(name);
      let check = isScopeSafeRename(scope, binding, proposed, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses);
      if (check.safe && rootClash(proposed)) check = { safe: false, reason: 'cross_chunk_root_collision' };
      if (!check.safe) {
        stats.collisions++;
        detail(scopedKey, origName, proposed, check.reason, scope, binding, plannedInScope);
        let fixed = null;
        if (disambiguate) {
          for (let suffix = 2; suffix <= 39 && !fixed; suffix++) {
            const cand = `${proposed}${suffix}`;
            const res = isScopeSafeRename(scope, binding, cand, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses);
            if (res.safe && !rootClash(cand)) fixed = cand;
          }
        }
        if (!fixed) {
          stats.skipped++;
          continue;
        }
        proposed = fixed;
      }

      const sites = collectBindingIdNodes(binding);
      if (!sites.length) {
        stats.skipped++;
        continue;
      }
      let okEdit = true;
      for (const { node, role } of sites) {
        try {
          const end = nameEnd(node);
          if (role === 'shorthand_ref' || role === 'shorthand_decl') {
            ms.overwrite(node.start, end, `${origName}: ${proposed}`, STORE_NAME);
            shorthandOverwrites.set(node.start, { origKey: origName, valName: proposed });
          } else if (role === 'export_shorthand') {
            ms.overwrite(node.start, end, `${proposed} as ${origName}`, STORE_NAME);
          } else if (role === 'import_shorthand') {
            ms.overwrite(node.start, end, `${origName} as ${proposed}`, STORE_NAME);
          } else {
            ms.overwrite(node.start, end, proposed, STORE_NAME);
          }
        } catch {
          okEdit = false;
        }
      }
      if (!okEdit) continue;
      if (binding.identifier) renamedIdentifiers.add(binding.identifier);
      plannedInScope.add(proposed);
      plannedMap.set(proposed, binding);
      stats.applied++;
      stats.applied_map[scopedKey] = proposed;
      const exporting = exportingDeclaration(binding);
      if (exporting) {
        if (!exportedRenames.has(exporting)) exportedRenames.set(exporting, new Map());
        exportedRenames.get(exporting).set(origName, proposed);
      }
    }
  }

  // `export function a(){}` with `a` renamed: keep the exported name by declaring plainly and
  // exporting `x as a`, for every name the declaration exports.
  for (const [exporting, renamed] of exportedRenames) {
    const specifiers = Object.keys(t.getBindingIdentifiers(exporting.declaration))
      .map((name) => (renamed.has(name) ? `${renamed.get(name)} as ${name}` : name));
    ms.remove(exporting.start, exporting.declaration.start);
    ms.appendLeft(exporting.end, `\nexport { ${specifiers.join(', ')} };`);
  }

  if (typeof extend === 'function') {
    extend({ ast, code: src, ms, stats, shorthandOverwrites, plannedBindingByScope, hazards: hz, scopeToId, idToScope });
  }

  if (hasProps) {
    if (hz?.nameSensitive) stats.property_renames_excluded = 'name_reflection';
    else renamePropertyPositions(ast, ms, propRenames, stats, shorthandOverwrites);
  }
  return { ms, inputErrors };
}

/**
 * Rename property names at every non-computed property-name position (member access, object and
 * class keys), the exact set of positions the reverse splice engine inverts. A shorthand `{ a }`
 * is desugared to `{ next: a }`, coordinated with any binding rename of the same span.
 */
function renamePropertyPositions(ast, ms, propRenames, stats, shorthandOverwrites) {
  const rename = (id, { shorthand = false } = {}) => {
    if (!t.isIdentifier(id) || typeof id.start !== 'number') return;
    const next = Object.hasOwn(propRenames, id.name) ? propRenames[id.name] : null;
    if (!next || typeof next !== 'string' || !IDENT_RE.test(next) || RESERVED_AND_BUILTINS.has(next)) return;
    const value = shorthand ? `${next}: ${shorthandOverwrites.get(id.start)?.valName ?? id.name}` : next;
    ms.overwrite(id.start, id.start + id.name.length, value, STORE_NAME);
    stats.applied_prop_map[id.name] = next;
    stats.props_applied++;
  };
  traverse(ast, {
    'MemberExpression|OptionalMemberExpression'(p) {
      if (!p.node.computed) rename(p.node.property);
    },
    ObjectProperty(p) {
      if (!p.node.computed) rename(p.node.key, { shorthand: p.node.shorthand });
    },
    'ObjectMethod|ClassMethod|ClassProperty|ClassAccessorProperty'(p) {
      if (!p.node.computed && !(p.node.type === 'ClassMethod' && p.node.kind === 'constructor')) rename(p.node.key);
    },
  });
}

function tokensOf(ast) {
  return (ast.tokens || [])
    .filter((tok) => tok?.loc?.start && tok.type?.label !== 'eof')
    .map((tok) => ({
      line: tok.loc.start.line,
      column: tok.loc.start.column,
      endLine: tok.loc.end?.line,
      endColumn: tok.loc.end?.column,
      kind: tok.type?.label === 'name' ? 'id' : String(tok.type?.label || 'tok'),
      value: String(tok.value ?? tok.type?.label ?? ''),
    }));
}

function lexSimple(code) {
  try {
    return tokensOf(parser.parse(String(code || ''), { ...PARSE_OPTS, tokens: true }));
  } catch {
    return null;
  }
}

function tokenIndex(tokens) {
  const byPos = new Map();
  for (const tok of tokens || []) byPos.set(`${tok.line}:${tok.column}`, tok);
  return byPos;
}

// Readable positions -> shipped positions, as a decoded TraceMap; null when unavailable.
function readableToShippedMap(shipped, mod) {
  if (!mod?.map) return null;
  let map = typeof mod.map === 'string' ? JSON.parse(mod.map) : mod.map;
  const sources = (map.sources || []).filter(Boolean);
  // A single-stage map (readable -> normalized) still names the workspace file as its source;
  // chain it through a fresh normalize map (normalized -> shipped).
  if (!sources.length || sources.every((src) => src === mod.path)) {
    const norm = normalizeJs(shipped, { sourceMap: true, sourceFileName: 'shipped.js' });
    if (!norm.ok || !norm.sourcemap) return null;
    map = remapping([map, norm.sourcemap], () => null);
  }
  return new TraceMap(map);
}

/**
 * Build a Source Map v3 mapping shipped asset tokens back to readable workspace module sources.
 * Positions come from inverting the readable module's own map (readable -> shipped); without one,
 * tokens are paired by index only when both token streams agree on every non-identifier token,
 * and no map is produced otherwise rather than a misaligned one.
 */
export function buildShippedMap({ shipped, file, modules = [] }) {
  const shippedTokens = lexSimple(shipped);
  if (!shippedTokens || !modules.length) {
    return { map: null, report: { ok: false, error: 'shipped_code_not_lexable' } };
  }
  const shippedByPos = tokenIndex(shippedTokens);
  const gen = new GenMapping({ file: file || undefined });
  let mapped = 0;
  let dropped = 0;
  const seen = new Set();
  for (const mod of modules) {
    setSourceContent(gen, mod.path, mod.code);
    const recTokens = lexSimple(mod.code);
    if (!recTokens) continue;
    let inverse = null;
    try { inverse = readableToShippedMap(shipped, mod); } catch { inverse = null; }
    if (inverse) {
      const recByPos = tokenIndex(recTokens);
      eachMapping(inverse, (m) => {
        if (m.originalLine == null || m.source == null) return;
        const rt = recByPos.get(`${m.generatedLine}:${m.generatedColumn}`);
        const st = shippedByPos.get(`${m.originalLine}:${m.originalColumn}`);
        // Only token starts that agree are trusted: identifiers pair with identifiers (they may be
        // renamed); everything else must be the same token (`true` never stands in for `!0`).
        if (!rt || !st || (rt.kind === 'id') !== (st.kind === 'id') || (rt.kind !== 'id' && rt.value !== st.value)) { dropped++; return; }
        const key = `${st.line}:${st.column}`;
        if (seen.has(key)) return;
        seen.add(key);
        const entry = {
          generated: { line: st.line, column: st.column },
          source: mod.path,
          original: { line: rt.line, column: rt.column },
        };
        if (rt.kind === 'id') entry.name = rt.value.replace(/^#/, '');
        addMapping(gen, entry);
        mapped++;
      });
      continue;
    }
    // No readable map: index pairing is only sound when the streams are token-for-token equal
    // up to identifier names (no normalization changed the token sequence).
    if (modules.length !== 1 || recTokens.length !== shippedTokens.length) continue;
    const aligned = recTokens.every((rt, i) => {
      const st = shippedTokens[i];
      return rt.kind === st.kind && (rt.kind === 'id' || rt.value === st.value);
    });
    if (!aligned) continue;
    for (let i = 0; i < recTokens.length; i++) {
      const st = shippedTokens[i];
      const rt = recTokens[i];
      const entry = {
        generated: { line: st.line, column: st.column },
        source: mod.path,
        original: { line: rt.line, column: rt.column },
      };
      if (rt.kind === 'id') entry.name = rt.value.replace(/^#/, '');
      addMapping(gen, entry);
      mapped++;
    }
  }
  if (!mapped) return { map: null, report: { ok: false, error: 'no_tokens_aligned' } };
  const map = toEncodedMap(gen);
  map.sourcesContent = map.sources.map((src) => modules.find((m) => m.path === src)?.code ?? null);
  return { map, report: { ok: true, mapped, dropped, total: shippedTokens.length } };
}
