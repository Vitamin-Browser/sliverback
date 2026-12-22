/**
 * Capture-time normalization (`normalizeJs` + deterministic pre-naming + manifest application) for a
 * script of any size, run on a worker thread.
 *
 * There is no size limit: big bundles are exactly the ones that need readable names. Cost grows with
 * the bundle (measured: 2.3 MB ~7 s, 5.5 MB minified ~40 s and 2.7 GB of heap, 13 MB unminified
 * ~23 s), and an 11 MB minified bundle exhausts a 4 GB V8 heap. Running it on a worker turns that
 * one catastrophe (a fatal out-of-memory abort of the whole daemon or CLI) into a failure of that one
 * script, which keeps its shipped code and is reported back as a warning with the reason; the
 * daemon's event loop also stays free while a large bundle is normalized.
 */
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./capture_normalizer_worker.mjs', import.meta.url);

// A worker inherits the parent's flags, but one started from a file refuses those about the parent's
// own entry point (`-e <code>`, `--input-type`). V8 flags such as the heap size are process-wide and
// apply either way, so a parent started like that gives its worker no flags of its own.
const workerOptions = () => (process.execArgv.some((a) => /^(?:-e|-p|--eval|--print|--input-type)(?:=|$)/.test(a)) ? { execArgv: [] } : {});

let worker = null;
let nextId = 1;
const pending = new Map();

/** Reject the jobs of one worker (never those already queued on its replacement). */
function failAll(w, error) {
  for (const [id, job] of pending) {
    if (job.worker !== w) continue;
    pending.delete(id);
    job.reject(error);
  }
}

function getWorker() {
  if (worker) return worker;
  // At its heap limit V8 lets a worker grow a little more so it can stop cleanly. A larger young
  // generation (Node 24's default) can overshoot that at once, which aborts the whole process.
  const w = new Worker(WORKER_URL, { ...workerOptions(), resourceLimits: { maxYoungGenerationSizeMb: 8 } });
  w.on('message', ({ id, ok, result, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (![...pending.values()].some((p) => p.worker === w)) w.unref();
    if (ok) job.resolve(result);
    else job.reject(new Error(error));
  });
  w.on('error', (error) => {
    if (worker === w) worker = null;
    const outOfMemory = error?.code === 'ERR_WORKER_OUT_OF_MEMORY' || /heap out of memory|out of memory/i.test(String(error?.message));
    failAll(w, Object.assign(new Error(outOfMemory
      ? 'ran out of memory normalizing this script (the process is unaffected)'
      : String(error?.message || error)), { code: outOfMemory ? 'normalize_out_of_memory' : 'normalize_failed' }));
  });
  w.on('exit', (code) => {
    if (worker === w) worker = null;
    failAll(w, Object.assign(new Error(`normalizer worker exited (${code})`), { code: 'normalize_failed' }));
  });
  w.unref();
  worker = w;
  return w;
}

/**
 * Normalize one script and apply its renames.
 * @param {object} job
 * @param {string} job.code
 * @param {string} job.filename           virtual path, used for names and the source map
 * @param {boolean} [job.prename=true]   run deterministic pre-naming
 * @param {object} [job.baseBindings]    renames applied under the pre-names (e.g. an earlier capture's)
 * @param {object} [job.bindings]        renames applied over the pre-names (e.g. a SourceMedic manifest's)
 * @param {object} [job.applyOptions]    `applyJsManifest` options: propRenames, cssRenames, closureMode
 * @returns {Promise<{code: string, sourcemap: object|null, preRenames: object, bindings: object, applied: boolean}>}
 *   Rejects (with `code` `normalize_out_of_memory` or `normalize_failed`) when the script cannot be
 *   normalized; the caller keeps the shipped code and reports the reason.
 */
export function normalizeCapturedScript({ code, filename, prename = true, baseBindings, bindings, applyOptions } = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    let w;
    try {
      w = getWorker();
    } catch (error) {
      reject(Object.assign(error, { code: 'normalize_failed' }));
      return;
    }
    pending.set(id, { resolve, reject, worker: w });
    w.ref();
    w.postMessage({ id, job: { code: String(code ?? ''), filename, prename, baseBindings, bindings, applyOptions } });
  });
}

/** A capture warning for a script kept as shipped because it could not be normalized. */
export function normalizeWarning({ url, path: virtualPath, error }) {
  return {
    ...(url ? { url } : {}),
    path: virtualPath,
    kind: 'not_normalized',
    reason: `kept as shipped, without readable formatting or names: ${error?.message || error}`,
  };
}
