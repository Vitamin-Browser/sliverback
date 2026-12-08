/**
 * Standalone AST normalization, scope-safe lexical renaming, and Source Map v3 builder
 * for Sliverback's offline/pre-heal workspace projection.
 *
 * Full semantic recovery and verification are delegated to `@vitamin-browser/sourcemedic`.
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

export const RESERVED_AND_BUILTINS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'await',
  'implements', 'interface', 'package', 'private', 'protected', 'public', 'arguments', 'eval',
  'undefined', 'NaN', 'Infinity', 'globalThis', 'window', 'document', 'console',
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

export function parseJsSafe(code) {
  return parser.parse(String(code || ''), PARSE_OPTS);
}

/**
 * Normalize minified JavaScript into readable formatted code (`!0 -> true`, comma-split,
 * bracket-to-dot property access, clean indentation).
 */
export function normalizeJs(code, { sourceMap = false, sourceFileName = 'original.min.js' } = {}) {
  const src = String(code || '');
  if (!src.trim()) return { ok: true, code: src, sourcemap: null };
  try {
    const ast = parseJsSafe(src);
    traverse(ast, {
      UnaryExpression(p) {
        const { operator, argument } = p.node;
        if (operator === '!' && t.isNumericLiteral(argument)) {
          if (argument.value === 0) p.replaceWith(t.booleanLiteral(true));
          else if (argument.value === 1) p.replaceWith(t.booleanLiteral(false));
        } else if (operator === 'void' && t.isNumericLiteral(argument, { value: 0 })) {
          if (!p.scope.hasBinding('undefined')) p.replaceWith(t.identifier('undefined'));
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
      VariableDeclaration(p) {
        if (
          p.node.declarations.length >= 2 &&
          (t.isBlockStatement(p.parent) || t.isProgram(p.parent) || t.isSwitchCase(p.parent))
        ) {
          p.replaceWithMultiple(p.node.declarations.map((d) => t.variableDeclaration(p.node.kind, [d])));
        }
      },
      ExpressionStatement(p) {
        const inBlock = t.isBlockStatement(p.parent) || t.isProgram(p.parent) || t.isSwitchCase(p.parent);
        if (!inBlock) return;
        const expr = p.node.expression;
        if (t.isSequenceExpression(expr) && expr.expressions.length >= 2) {
          p.replaceWithMultiple(expr.expressions.map((e) => t.expressionStatement(e)));
        }
      },
    });
    const out = generate(ast, {
      comments: true,
      compact: false,
      retainLines: false,
      sourceMaps: Boolean(sourceMap),
      sourceFileName,
    }, src);
    return { ok: true, code: out.code, sourcemap: out.map || null };
  } catch (err) {
    return {
      ok: false,
      code: src,
      sourcemap: sourceMap ? new MagicString(src).generateMap({ source: sourceFileName, includeContent: true, hires: true }) : null,
      error: String(err?.message || err),
    };
  }
}

/**
 * Scope-safe lexical rename manifest applier for offline deterministic prenaming & inline repair.
 */
export function applyJsManifest(normalizedCode, bindingsMap = {}, {
  virtualPath = 'src/module.js',
  propRenames = {},
  normSourceMap = null,
  forbiddenRootNames = new Set(),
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
  const hasBindings = bindingsMap && Object.keys(bindingsMap).length > 0;
  const hasProps = propRenames && Object.keys(propRenames).length > 0;
  if (!hasBindings && !hasProps) {
    stats.syntax_verified = true;
    const identityMap = normSourceMap || new MagicString(src).generateMap({
      source: virtualPath,
      includeContent: true,
      hires: true,
    });
    return { ok: true, code: src, sourcemap: identityMap, stats };
  }

  let ast;
  try {
    ast = parseJsSafe(src);
  } catch (err) {
    return { ok: false, code: src, sourcemap: null, stats, error: String(err?.message || err) };
  }

  // Collect bindings by scope-prefixed `s0:name`, line-keyed `name@line`, or plain `name`
  const visitedScopes = new Set();
  const renamesToApply = [];
  let nextScopeIdx = 0;
  const scheduledIdentifiers = new Set();
  const collectScope = (scope) => {
    if (!scope || visitedScopes.has(scope)) return;
    visitedScopes.add(scope);
    const scopeId = `s${nextScopeIdx++}`;
    for (const [name, binding] of Object.entries(scope.bindings)) {
      const line = binding.identifier?.loc?.start?.line;
      const target =
        bindingsMap[`${scopeId}:${name}`] ||
        (line && bindingsMap[`${name}@${line}`]) ||
        bindingsMap[name];
      if (!target || typeof target !== 'string' || target === name) continue;
      // A class declaration's name is bound both outside and inside its class scope through one
      // identifier: rename it once (the outermost key wins), or the two halves would diverge.
      if (binding.identifier && scheduledIdentifiers.has(binding.identifier)) continue;
      if (!IDENT_RE.test(target) || RESERVED_AND_BUILTINS.has(target)) {
        stats.invalid_names++;
        continue;
      }
      if (scope.parent === null && forbiddenRootNames.has(target)) {
        stats.collisions++;
        continue;
      }
      if (shadowsGlobal(target) || scope.hasBinding(target) || scope.hasReference(target)) {
        stats.collisions++;
        stats.collision_details.push({ from: name, to: target });
        continue;
      }
      if (binding.identifier) scheduledIdentifiers.add(binding.identifier);
      renamesToApply.push({ scope, from: name, to: target });
    }
  };

  // Unbound names the program reads (`location`, `fetch`, cross-chunk globals) plus host
  // globals: renaming a binding to one would capture those references.
  let programScope = null;
  const shadowsGlobal = (name) => BROWSER_GLOBALS.has(name) || Boolean(programScope?.globals?.[name]);
  // Renaming `from` to `to` must not let an inner binding named `to` capture one of its references.
  const capturedInside = (binding, scope, to) => [...binding.referencePaths, ...binding.constantViolations].some((ref) => {
    for (let s = ref.scope; s && s !== scope; s = s.parent) if (s.hasOwnBinding(to)) return true;
    return false;
  });

  traverse(ast, {
    Scope(p) {
      if (!programScope) programScope = p.scope.getProgramParent();
      collectScope(p.scope);
    },
  });

  for (const { scope, from, to } of renamesToApply) {
    const binding = scope.getOwnBinding(from);
    if (!binding || shadowsGlobal(to) || scope.hasBinding(to) || scope.hasReference(to) || capturedInside(binding, scope, to)) {
      stats.collisions++;
      continue;
    }
    try {
      scope.rename(from, to);
      stats.applied++;
      stats.applied_map[from] = to;
    } catch {
      stats.skipped++;
    }
  }

  if (hasProps) {
    // Property renames cover every non-computed property-name position, so that the
    // reverse map (reverse_splice_engine) can invert exactly the same set of positions.
    const renameProp = (id) => {
      if (!t.isIdentifier(id)) return false;
      const next = Object.hasOwn(propRenames, id.name) ? propRenames[id.name] : null;
      if (!next || typeof next !== 'string' || !IDENT_RE.test(next) || RESERVED_AND_BUILTINS.has(next)) return false;
      stats.applied_prop_map[id.name] = next;
      id.name = next;
      stats.props_applied++;
      return true;
    };
    traverse(ast, {
      'MemberExpression|OptionalMemberExpression'(p) {
        if (!p.node.computed) renameProp(p.node.property);
      },
      ObjectProperty(p) {
        if (!p.node.computed && renameProp(p.node.key)) {
          if (p.node.shorthand) {
            p.node.shorthand = false;
            if (p.node.extra) p.node.extra.shorthand = false;
          }
        }
      },
      'ObjectMethod|ClassMethod|ClassProperty|ClassAccessorProperty'(p) {
        if (!p.node.computed && !(p.node.type === 'ClassMethod' && p.node.kind === 'constructor')) renameProp(p.node.key);
      },
    });
  }

  const out = generate(ast, {
    comments: true,
    compact: false,
    sourceMaps: true,
    sourceFileName: virtualPath,
  }, src);

  let finalMap = out.map || null;
  if (finalMap && normSourceMap) {
    try {
      finalMap = remapping([finalMap, normSourceMap], () => null);
      stats.sourcemap_chained = true;
    } catch { /* keep single-stage map */ }
  }

  try {
    parseJsSafe(out.code);
    stats.syntax_verified = true;
  } catch (err) {
    return { ok: false, code: src, sourcemap: null, stats, error: String(err?.message || err) };
  }

  return { ok: true, code: out.code, sourcemap: finalMap, stats };
}

function lexSimple(code) {
  try {
    const ast = parser.parse(String(code || ''), { ...PARSE_OPTS, tokens: true });
    return (ast.tokens || [])
      .filter((tok) => tok?.loc?.start && tok.type?.label !== 'eof')
      .map((tok) => ({
        line: tok.loc.start.line,
        column: tok.loc.start.column,
        kind: tok.type?.label === 'name' ? 'id' : String(tok.type?.label || 'tok'),
        value: String(tok.value ?? tok.type?.label ?? ''),
      }));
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
        // Only token starts that agree on kind (identifier vs punctuation/keyword) are trusted.
        if (!rt || !st || (rt.kind === 'id') !== (st.kind === 'id')) { dropped++; return; }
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
