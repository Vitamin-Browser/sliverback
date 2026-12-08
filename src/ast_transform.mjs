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
      if (!IDENT_RE.test(target) || RESERVED_AND_BUILTINS.has(target)) {
        stats.invalid_names++;
        continue;
      }
      if (scope.parent === null && forbiddenRootNames.has(target)) {
        stats.collisions++;
        continue;
      }
      if (scope.hasBinding(target) || scope.hasReference(target)) {
        stats.collisions++;
        stats.collision_details.push({ from: name, to: target });
        continue;
      }
      renamesToApply.push({ scope, from: name, to: target });
    }
  };

  traverse(ast, {
    Scope(p) {
      collectScope(p.scope);
    },
  });

  for (const { scope, from, to } of renamesToApply) {
    if (!scope.hasOwnBinding(from) || scope.hasBinding(to) || scope.hasReference(to)) {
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
    traverse(ast, {
      MemberExpression(p) {
        if (!p.node.computed && t.isIdentifier(p.node.property)) {
          const next = propRenames[p.node.property.name];
          if (next && IDENT_RE.test(next) && !RESERVED_AND_BUILTINS.has(next)) {
            stats.applied_prop_map[p.node.property.name] = next;
            p.node.property.name = next;
            stats.props_applied++;
          }
        }
      },
      ObjectProperty(p) {
        if (!p.node.computed && t.isIdentifier(p.node.key)) {
          const next = propRenames[p.node.key.name];
          if (next && IDENT_RE.test(next) && !RESERVED_AND_BUILTINS.has(next)) {
            stats.applied_prop_map[p.node.key.name] = next;
            p.node.key.name = next;
            p.node.shorthand = false;
            stats.props_applied++;
          }
        }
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

/**
 * Build a Source Map v3 mapping shipped asset tokens back to readable workspace module sources.
 */
export function buildShippedMap({ shipped, file, modules = [] }) {
  const shippedTokens = lexSimple(shipped);
  if (!shippedTokens || !modules.length) {
    return { map: null, report: { ok: false, error: 'shipped_code_not_lexable' } };
  }
  const gen = new GenMapping({ file: file || undefined });
  let mapped = 0;
  for (const mod of modules) {
    setSourceContent(gen, mod.path, mod.code);
    const recTokens = lexSimple(mod.code);
    if (!recTokens) continue;
    const count = Math.min(shippedTokens.length, recTokens.length);
    for (let i = 0; i < count; i++) {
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
  map.sourcesContent = modules.map((m) => m.code);
  return { map, report: { ok: true, mapped, total: shippedTokens.length } };
}
