import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

/**
 * node:test runs t.after hooks in registration order, so a temp dir registered first is removed
 * while the browser using it still runs (ENOTEMPTY; the failing hook then skips the hooks that
 * stop the browser and the file hangs). useLifoTeardown(t) makes every later t.after run LIFO
 * (like `defer`); a failing step does not skip the rest.
 */
export function useLifoTeardown(t) {
  if (t.__lifo) return t.__lifo;
  const steps = [];
  const register = t.after.bind(t);
  register(async () => {
    const errors = [];
    for (const fn of steps.reverse()) {
      try { await fn(); } catch (e) { errors.push(e); }
    }
    if (errors.length) throw errors[0];
  });
  t.after = (fn) => { steps.push(fn); };
  t.__lifo = steps;
  return steps;
}

/** rm -rf that retries while straggling browser helper processes release their files. */
export async function removeWithRetry(dir, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; }
    catch (e) { if (Date.now() > end) throw e; await new Promise((r) => setTimeout(r, 200)); }
  }
}

/**
 * makeTempDir for a whole test file: every dir it creates is removed (with retries) once all of the
 * file's tests and their own teardown hooks have finished, so killed browsers have let go of them.
 */
export function createTempDirTracker() {
  const dirs = [];
  after(async () => {
    for (const dir of dirs.splice(0)) await removeWithRetry(dir);
  });
  return (prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}
