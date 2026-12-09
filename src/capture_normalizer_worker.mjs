/** Worker thread of `capture_normalizer.mjs`: normalizes one script per message. */
import { parentPort } from 'node:worker_threads';
import { normalizeJs, applyJsManifest } from '@vitamin-browser/js-ast';
import { deterministicPreName } from './deterministic_prenamer.mjs';

parentPort.on('message', ({ id, job }) => {
  try {
    const norm = normalizeJs(job.code);
    const pre = job.prename ? deterministicPreName(norm.code, { filename: job.filename }) : { pre_renames: {} };
    const bindings = { ...(job.baseBindings || {}), ...(pre.pre_renames || {}), ...(job.bindings || {}) };
    const applied = applyJsManifest(norm.code, bindings, {
      virtualPath: job.filename,
      ...(job.applyOptions || {}),
      normSourceMap: norm.sourcemap || null,
    });
    parentPort.postMessage({ id, ok: true, result: {
      code: applied.ok ? applied.code : norm.code,
      sourcemap: applied.sourcemap || norm.sourcemap || null,
      preRenames: pre.pre_renames || {},
      bindings,
      applied: Boolean(applied.ok),
    } });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: String(error?.message || error) });
  }
});
