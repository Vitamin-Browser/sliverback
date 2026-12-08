/**
 * Catastrophe guards for capture-time normalization (`normalizeJs`, deterministic pre-naming and
 * `applyJsManifest`): time must grow roughly linearly with bundle size. A flat, scope-hoisted top
 * level once cost quadratic time (Babel renumbered every sibling statement on each split): a 0.5 MB
 * bundle took 14 s and a 1 MB one 90 s. Neither test asserts a tight timing, so a slow or busy CI
 * runner cannot fail them; only a super-linear regression can.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeJs, applyJsManifest } from '../src/ast_transform.mjs';
import { deterministicPreName } from '../src/deterministic_prenamer.mjs';
import { normalizeCapturedScript } from '../src/capture_normalizer.mjs';

/**
 * A minified-style bundle of about `bytes` bytes on one line: a flat, scope-hoisted top level (as
 * esbuild and Rollup ship) with every statement form normalization splits, plus nested functions.
 * Deterministic: the same size always gives the same code.
 */
function minifiedBundle(bytes) {
  const parts = [];
  for (let i = 0, n = 0; n < bytes; i++) {
    const p = `var a${i}=${i},b${i}=!0;f(a${i}),g(b${i});a${i}&&h(${i});`
      + `function F${i}(e,t,n){var r=e+t,o=!1;e?(t(),n(r)):o=e["k${i}"];r&&n(o);return t(e),r}`;
    parts.push(p);
    n += p.length;
  }
  return parts.join('');
}

/** The capture pipeline in this thread, as the normalizer worker runs it. */
function capturePipeline(code) {
  const norm = normalizeJs(code);
  assert.ok(norm.ok, norm.error);
  const pre = deterministicPreName(norm.code, { filename: 'src/bundle.js' });
  const applied = applyJsManifest(norm.code, pre.pre_renames || {}, { virtualPath: 'src/bundle.js' });
  assert.ok(applied.ok, applied.error);
}

/** Best of `runs` wall times, which drops the noise of a busy machine. */
function bestMs(fn, runs) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    fn();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

test('capture normalization time scales roughly linearly with bundle size', (t) => {
  const small = minifiedBundle(64 * 1024);
  const large = minifiedBundle(512 * 1024);
  capturePipeline(minifiedBundle(16 * 1024)); // warm up the JIT so it is not billed to the small run
  const smallMs = bestMs(() => capturePipeline(small), 3);
  const largeMs = bestMs(() => capturePipeline(large), 2);
  // 8x the input takes about 8x the time (less, as fixed costs amortize); quadratic work takes far more.
  const ratio = largeMs / smallMs;
  t.diagnostic(`64 KiB: ${Math.round(smallMs)} ms, 512 KiB: ${Math.round(largeMs)} ms, ratio ${ratio.toFixed(2)}`);
  assert.ok(ratio < 16, `8x the input took ${ratio.toFixed(1)}x the time (${Math.round(smallMs)} ms -> ${Math.round(largeMs)} ms)`);
});

test('a 1 MB minified bundle normalizes, pre-names and renames in the worker well inside the bound', async (t) => {
  // About 20 times what this takes on a developer machine: a catastrophe guard, not a benchmark.
  const CATASTROPHE_BOUND_MS = 60_000;
  const code = minifiedBundle(1024 * 1024);
  const started = performance.now();
  const out = await normalizeCapturedScript({ code, filename: 'src/bundle.js' });
  const elapsed = performance.now() - started;
  t.diagnostic(`1 MiB in the worker: ${Math.round(elapsed)} ms`);
  assert.ok(out.applied, 'renames applied and the result verified');
  assert.ok(out.code.split('\n').length > 30_000, 'formatted one statement per line');
  assert.match(out.code, /\nvar b0 = true;\nf\(a0\);\ng\(b0\);\nif \(a0\) \{\n {2}h\(0\);\n\}\n/);
  assert.ok(out.sourcemap?.mappings, 'with a source map');
  assert.ok(elapsed < CATASTROPHE_BOUND_MS, `took ${Math.round(elapsed)} ms (bound ${CATASTROPHE_BOUND_MS} ms)`);
});
