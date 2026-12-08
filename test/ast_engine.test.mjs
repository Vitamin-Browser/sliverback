import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { TraceMap, eachMapping } from '@jridgewell/trace-mapping';
import {
  RESERVED_AND_BUILTINS,
  BROWSER_GLOBALS,
  normalizeJs,
  applyJsManifest,
  buildShippedMap,
  indexScopes,
  findEvalScopes,
  collectFreeGlobalsByScope,
  parseJsSafe,
} from '../src/ast_transform.mjs';

const run = (code, globals = {}) => vm.runInNewContext(code, { console, ...globals });

// ---------------------------------------------------------------- normalizeJs

test('normalize: statement-level && / ?: / return sequences become statements', () => {
  const raw = 'function f(a,b){a&&b();a?b():a();return a(),b(),7}';
  const { ok, code } = normalizeJs(raw);
  assert.ok(ok);
  assert.match(code, /if \(a\) \{\s*b\(\);\s*\}/);
  assert.match(code, /if \(a\) \{\s*b\(\);\s*\} else \{\s*a\(\);\s*\}/);
  assert.match(code, /a\(\);\s*b\(\);\s*return 7;/);
  const calls = [];
  const probe = (name) => () => calls.push(name);
  assert.equal(run(`${code};f(a,b)`, { a: probe('a'), b: probe('b') }), 7);
  assert.deepEqual(calls, ['b', 'b', 'a', 'b']);
});

test('normalize: escaped strings and hex/exponent numbers are written plainly, JSX attribute text is untouched', () => {
  const { code } = normalizeJs('var a="\\x41\\u0042",b=0x1f,c=1e3,d=0b11;');
  assert.match(code, /var a = "AB";/);
  assert.match(code, /var b = 31;/);
  assert.match(code, /var c = 1000;/);
  assert.match(code, /var d = 0b11;/);
  // Lone surrogates and control characters stay escaped so the file stays valid UTF-8 text.
  const odd = normalizeJs('var s="\\ud800\\x00\\u2028";').code;
  assert.equal(run(`${odd};s`), run('var s="\\ud800\\x00\\u2028";s'));
  const jsx = normalizeJs('var el=<a title="C:\\x41\\u0042">x</a>;');
  assert.ok(jsx.ok);
  assert.ok(jsx.code.includes('"C:\\x41\\u0042"'), jsx.code);
});

test('normalize: the text never depends on sourceMap, so a later map addresses the code returned earlier', () => {
  const raw = 'var a=!0,b=void 0;a&&f(b);function f(x){return x?1:2}';
  const plain = normalizeJs(raw);
  const mapped = normalizeJs(raw, { sourceMap: true, sourceFileName: 'x.js' });
  assert.equal(plain.code, mapped.code);
  assert.equal(plain.sourcemap, null);
  assert.ok(mapped.sourcemap?.mappings);
});

test('normalize: hazards can veto the rewrite; failure returns the raw code with an identity map', () => {
  const raw = 'function a( b ){return b+1}console.log(a.toString())';
  const vetoed = normalizeJs(raw, { sourceMap: true, hazards: () => ({ sourceSensitive: true }) });
  assert.equal(vetoed.code, raw);
  assert.ok(vetoed.sourcemap?.mappings);
  const bad = normalizeJs('function (', { sourceMap: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'function (');
  assert.ok(bad.sourcemap?.mappings);
});

// ---------------------------------------------------------------- reserved names and globals

test('reserved: JS builtins, contextual keywords and host globals are never taken as new names', () => {
  for (const name of ['Object', 'Promise', 'Map', 'JSON', 'async', 'of', 'get', 'React', 'location', 'fetch', 'window']) {
    assert.ok(RESERVED_AND_BUILTINS.has(name), name);
  }
  for (const name of ['name', 'status', 'event', 'top', 'parent', 'origin']) assert.ok(BROWSER_GLOBALS.has(name), name);
  const src = 'function f(e,t,n){return e+t+n}';
  for (const target of ['Object', 'Promise', 'async', 'location']) {
    const res = applyJsManifest(src, { 's1:e': target });
    assert.equal(res.stats.applied, 0, target);
    assert.match(res.code, /function f\(e,t,n\)/);
  }
  // Host globals that are not reserved words still count as shadowing.
  for (const target of ['name', 'status', 'event']) {
    const res = applyJsManifest(src, { 's1:e': target });
    assert.equal(res.stats.applied, 0, target);
    assert.equal(res.stats.collisions, 1, target);
  }
  // A JS builtin Babel knows but the reserved list does not (here `Atomics`) is a collision.
  const atomics = applyJsManifest(src, { 's1:e': 'Atomics' });
  assert.equal(atomics.stats.applied, 0);
  assert.equal(atomics.stats.collisions, 1);
});

// ---------------------------------------------------------------- scope safety

test('apply: scopes containing eval or with are left alone, siblings are renamed', () => {
  const src = 'function f(e){var t=1;return eval("e+t")}function g(n){return n*2}';
  assert.deepEqual([...findEvalScopes(parseJsSafe(src))].length > 0, true);
  const res = applyJsManifest(src, { 's1:e': 'alpha', 's1:t': 'beta', 's2:n': 'num' });
  assert.equal(res.stats.applied, 1);
  assert.match(res.code, /function f\(e\)/);
  assert.match(res.code, /function g\(num\)\{return num\*2\}/);
  assert.equal(run(`${res.code};f(41)`), 42);
  const withRes = applyJsManifest('function f(e){with(e){return a}}', { 's1:e': 'obj' });
  assert.equal(withRes.stats.applied, 0);
});

test('apply: renames follow for-in/of heads, rest elements, redeclarations and shorthand patterns', () => {
  const src = 'var e;var t=[];for(e of [1,2,3])t.push(e);var r;[...r]=t;var o;for(o in {a:1,b:2})t.push(o);var {u=5}={};function f(n,n){return n}console.log(e,r.length,t.length,u,f(1,2))';
  const norm = normalizeJs(src).code;
  const { idToScope } = indexScopes(parseJsSafe(norm));
  const bindings = {};
  for (const name of Object.keys(idToScope.get('s0').bindings)) bindings[`s0:${name}`] = `${name}Readable`;
  const res = applyJsManifest(norm, bindings);
  assert.ok(res.ok, res.error);
  assert.equal(res.stats.applied, Object.keys(bindings).length);
  const exec = (code) => { const log = []; run(code, { console: { log: (...x) => log.push(x) } }); return log; };
  assert.deepEqual(exec(res.code), exec(norm));
  assert.match(res.code, /for \(eReadable of/);
  assert.match(res.code, /\[\.\.\.rReadable\] = /);
});

test('apply: TypeScript annotations on a renamed identifier survive', () => {
  const res = applyJsManifest('function f(e:number,t?:string):number{return e}', { 's1:e': 'count', 's1:t': 'label' });
  assert.equal(res.stats.applied, 2);
  assert.match(res.code, /function f\(count:number,label\?:string\):number\{return count\}/);
});

test('apply: renaming an exported declaration keeps the module interface', () => {
  const src = 'export const a=1,b=2;export function c(){return a+b}export class D{}export default function e(){return c()}export {a as z};';
  const res = applyJsManifest(src, { 's0:a': 'alpha', 's0:c': 'compute', 's0:D': 'Dee', 's0:e': 'main' });
  assert.ok(res.ok, res.error);
  assert.equal(res.stats.applied, 4);
  const exportsOf = (code) => {
    const names = new Set();
    for (const node of parseJsSafe(code).program.body) {
      if (node.type === 'ExportNamedDeclaration') {
        if (node.declaration) {
          for (const d of node.declaration.declarations || [node.declaration]) names.add(d.id.name);
        }
        for (const s of node.specifiers) names.add(s.exported.name);
      } else if (node.type === 'ExportDefaultDeclaration') names.add('default');
    }
    return [...names].sort();
  };
  assert.deepEqual(exportsOf(res.code), exportsOf(src));
  assert.match(res.code, /const alpha=1,b=2;/);
  assert.match(res.code, /export \{ alpha as a, b \};/);
  assert.match(res.code, /export \{ compute as c \};/);
  assert.match(res.code, /export \{ Dee as D \};/);
  assert.match(res.code, /export default function main\(\)\{return compute\(\)\}/);
  assert.match(res.code, /export \{alpha as z\};/);
});

test('apply: a class name bound in two scopes is renamed once, everywhere', () => {
  const src = 'class h{m(){return h}}var x=new h().m()===h;';
  const res = applyJsManifest(src, { 's0:h': 'Widget', 's1:h': 'Other' });
  assert.equal(res.stats.applied, 1);
  assert.equal(res.code, 'class Widget{m(){return Widget}}var x=new Widget().m()===Widget;');
});

// ---------------------------------------------------------------- manifest keys

test('apply: scoped, line-keyed and bare keys; bare keys can be limited to the program scope', () => {
  const src = 'var e=1;function f(e,t){\nreturn e+t}';
  const scoped = applyJsManifest(src, { 's1:e': 'inner' });
  assert.equal(scoped.code, 'var e=1;function f(inner,t){\nreturn inner+t}');
  const lined = applyJsManifest(src, { 't@2': 'wrong', 't@1': 'second' }); // `t` is declared on line 1
  assert.equal(lined.code, 'var e=1;function f(e,second){\nreturn e+second}');
  const bare = applyJsManifest(src, { e: 'item' });
  assert.equal(bare.stats.applied, 2, 'a bare key names every scope');
  assert.equal(bare.code, 'var item=1;function f(item,t){\nreturn item+t}');
  const rootOnly = applyJsManifest(src, { e: 'item' }, { bareKeyScope: 'root' });
  assert.equal(rootOnly.stats.applied, 1);
  assert.equal(rootOnly.code, 'var item=1;function f(e,t){\nreturn e+t}');
});

test('apply: inline-handler names and cross-chunk root names are protected', () => {
  const src = 'var go=1;function f(e){return e+go}';
  const res = applyJsManifest(src, { 's0:go': 'navigate', 's0:f': 'run' }, { inlineHandlerNames: new Set(['go']), forbiddenRootNames: new Set(['run']) });
  assert.equal(res.stats.applied, 0);
  assert.equal(res.stats.collisions, 1);
  assert.equal(res.code, src);
});

test('apply: collisions are skipped by default and, on request, take a free numeric suffix', () => {
  const src = 'function f(e,t){return e+t}var count=1;function g(n){return n+count}';
  const manifest = { 's1:e': 'x', 's1:t': 'x', 's2:n': 'count' };
  const skipped = applyJsManifest(src, manifest);
  assert.equal(skipped.stats.collisions, 2);
  assert.equal(skipped.stats.applied, 1);
  assert.deepEqual(skipped.stats.applied_map, { 's1:e': 'x' });
  assert.match(skipped.code, /function f\(x,t\)\{return x\+t\}/);
  const reason = skipped.stats.collision_details.map((d) => `${d.key}:${d.reason}`);
  assert.deepEqual(reason, ['s1:t:duplicate_in_scope', 's2:n:outer_ref_shadow_collision']);
  assert.match(skipped.stats.collision_details[0].snippet, /t/);

  const fixed = applyJsManifest(src, manifest, { disambiguate: true });
  assert.equal(fixed.stats.collisions, 2);
  assert.equal(fixed.stats.applied, 3);
  assert.deepEqual(fixed.stats.applied_map, { 's1:e': 'x', 's1:t': 'x2', 's2:n': 'count2' });
  assert.equal(run(`${fixed.code};f(1,2)+g(3)`), 7);
});

// ---------------------------------------------------------------- hazards and extension hooks

test('apply: the hazards hook keeps protected bindings and can veto the whole rewrite', () => {
  const src = 'function a(b){return b+1}function c(d){return d}';
  const protect = (ast) => {
    const names = new Set();
    const { idToScope } = indexScopes(ast);
    for (const scope of idToScope.values()) for (const [name, binding] of Object.entries(scope.bindings)) if (name === 'a') names.add(binding.identifier);
    return { has: (binding) => names.has(binding.identifier) };
  };
  const res = applyJsManifest(src, { 's0:a': 'inc', 's0:c': 'id', 's1:b': 'n' }, { hazards: protect });
  assert.equal(res.stats.applied, 2);
  assert.deepEqual(res.stats.reflection_excluded_bindings, ['s0:a']);
  assert.match(res.code, /function a\(n\)\{return n\+1\}function id\(d\)/);

  const vetoed = applyJsManifest(src, { 's0:a': 'inc' }, { hazards: () => ({ sourceSensitive: true }) });
  assert.equal(vetoed.code, src);
  assert.equal(vetoed.stats.noop_reason, 'observed_function_source');
  assert.equal(vetoed.stats.applied, 0);
  assert.ok(vetoed.sourcemap?.mappings);
});

test('apply: simple property renames cover member, object and class positions and compose with binding renames', () => {
  const src = 'function f(a){var b=a.x;class K{x(){}static x=1}return {x:1,b,"x":2,[a.x]:3,y:a?.x,...{x}}}';
  const norm = normalizeJs(src).code;
  const res = applyJsManifest(norm, { 's1:b': 'count', 's1:a': 'item' }, { propRenames: { x: 'width', y: 'height' } });
  assert.ok(res.ok, res.error);
  assert.equal(res.stats.props_applied > 0, true);
  assert.deepEqual(res.stats.applied_prop_map, { x: 'width', y: 'height' });
  assert.match(res.code, /var count = item\.width;/);
  assert.match(res.code, /width\(\) \{\}/);
  assert.match(res.code, /static width = 1;/);
  assert.match(res.code, /b: count/);
  assert.match(res.code, /item\?\.width/);
  assert.match(res.code, /height: item\?\.width/);
  const shorthand = applyJsManifest('var x=1,o={x};', { 's0:x': 'size' }, { propRenames: { x: 'width' } });
  assert.equal(shorthand.code, 'var size=1,o={width: size};');
  const reflective = applyJsManifest('var o={x:1};', {}, { propRenames: { x: 'width' }, hazards: () => ({ has: () => false, nameSensitive: true }) });
  assert.equal(reflective.code, 'var o={x:1};');
  assert.equal(reflective.stats.property_renames_excluded, 'name_reflection');
});

test('apply: extend(ctx) adds edits to the same pass, and an output with new syntax errors is refused', () => {
  const src = 'var a=1;function f(){return a}';
  let seen;
  const res = applyJsManifest(src, { 's0:a': 'count' }, {
    extend(ctx) {
      seen = Object.keys(ctx).sort();
      ctx.ms.overwrite(src.indexOf('f()'), src.indexOf('f()') + 1, 'readCount');
      ctx.stats.custom = true;
    },
  });
  assert.deepEqual(seen, ['ast', 'code', 'hazards', 'idToScope', 'ms', 'plannedBindingByScope', 'scopeToId', 'shorthandOverwrites', 'stats']);
  assert.equal(res.code, 'var count=1;function readCount(){return count}');
  assert.equal(res.stats.custom, true);
  assert.equal(res.stats.syntax_verified, true);

  const broken = applyJsManifest(src, { 's0:a': 'count' }, { extend: (ctx) => ctx.ms.append('\nlet q;let q;') });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /^post_rename_syntax_error/);
  assert.equal(broken.code, src);
  assert.equal(applyJsManifest('var a=;', { 's0:a': 'b' }).ok, false);
});

test('apply: unchanged input keeps the normalize map; edited input chains through it with original names', () => {
  const shipped = 'var a=!0;f(a);function f(x){return x}';
  const norm = normalizeJs(shipped, { sourceMap: true, sourceFileName: 'shipped.js' });
  const none = applyJsManifest(norm.code, {}, { normSourceMap: norm.sourcemap });
  assert.equal(none.sourcemap, norm.sourcemap);
  const res = applyJsManifest(norm.code, { 's0:a': 'enabled' }, { virtualPath: 'src/x.js', normSourceMap: norm.sourcemap });
  assert.equal(res.stats.sourcemap_chained, true);
  const tm = new TraceMap(res.sourcemap);
  const named = [];
  eachMapping(tm, (m) => { if (m.name) named.push(`${m.source}:${m.name}`); });
  assert.ok(named.includes('shipped.js:a'), JSON.stringify(named));
  const lines = res.code.split('\n');
  assert.match(lines[0], /^var enabled = true;/);
});

// ---------------------------------------------------------------- shared primitives

test('primitives: scope ids, free globals and the shipped map', () => {
  const ast = parseJsSafe('function f(e){return g(e)+h}function k(){return h}');
  const { scopeToId, idToScope } = indexScopes(ast);
  assert.equal(idToScope.get('s0').path.node.type, 'Program');
  assert.deepEqual([...idToScope.keys()], ['s0', 's1', 's2']);
  assert.equal(scopeToId.get(idToScope.get('s2')), 's2');
  const free = collectFreeGlobalsByScope(ast);
  assert.deepEqual([...free.get(idToScope.get('s1'))].sort(), ['g', 'h']);
  assert.deepEqual([...free.get(idToScope.get('s2'))], ['h']);

  const shipped = 'var a=!0;f(a);g(a);';
  const norm = normalizeJs(shipped);
  const applied = applyJsManifest(norm.code, { a: 'enabled' }, { virtualPath: 'src/x.js' });
  const built = buildShippedMap({ shipped, file: 'x.js', modules: [{ path: 'src/x.js', code: applied.code, map: applied.sourcemap }] });
  assert.ok(built.map);
  const readable = applied.code.split('\n');
  const pairs = [];
  eachMapping(new TraceMap(built.map), (m) => pairs.push(readable[m.originalLine - 1].slice(m.originalColumn, m.originalColumn + 4)));
  // `true` came from `!0`: no shipped token is claimed to be it.
  assert.ok(!pairs.some((p) => p === 'true'), JSON.stringify(pairs));
  assert.ok(pairs.includes('f(en'));
});
