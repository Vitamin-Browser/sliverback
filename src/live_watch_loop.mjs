#!/usr/bin/env node
/**
 * Turnkey Live Edit Watch-Loop (Edit -> Syntax/Formal Check -> Rebundle -> Live Browser Override)
 * (Web-Deminify v10).
 *
 * Watches an unbundled virtual `src/` workspace (created by `deminify.py --unbundle-dir` or `--url`).
 * Whenever the user saves an edited `.js`/`.ts`/`.jsx`/`.tsx` file:
 *   1. Validates syntax across every module in `src/` (and checks WASM `.ts` hot-swap / recompile if under `src/wasm/`).
 *   2. Rebundles cleanly via `esbuild` (`writeAndRebundleVirtualRepo`) into `<workspace>/dist/bundle.patched.js`
 *      with an updated Source Map v3 (`bundle.patched.js.map`).
 *   3. If `--override-file <path>` is set, writes the live bundle atomically so the browser extension /
 *      companion proxy (`daemon/grease_proxy_daemon.mjs`) serves the user's edit immediately on reload!
 *   4. If `--proxy-url http://127.0.0.1:8787` and `--target-url <scriptUrl>` are set, pushes the live
 *      override directly to the companion proxy over HTTP!
 *
 * CLI:
 *   node src/live_watch_loop.mjs --dir <unbundled_dir> [--once] [--override-file <path>] [--bundler rollup_vite_dag]
 */

import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import * as parser from '@babel/parser';
import { buildWasmHotSwapShim } from './wasm_hotswap.mjs';

function walkJsFiles(dir, baseDir = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '_esm_rebundle') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsFiles(full, baseDir));
    else if (/\.(?:m?js|jsx|ts|tsx)$/.test(ent.name) && !ent.name.endsWith('.map')) {
      out.push({ abs: full, rel: path.relative(baseDir, full).replace(/\\/g, '/') });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function validateSyntax(code, relPath) {
  try {
    parser.parse(code, {
      sourceType: 'unambiguous',
      errorRecovery: false,
      allowReturnOutsideFunction: true,
      plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait'],
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, file: relPath, error: String(err?.message || err).slice(0, 160) };
  }
}

/**
 * Single deterministic rebuild & live-patch pass over `workspaceDir`.
 */
export async function rebuildWorkspaceOnce(workspaceDir, {
  entryFile = '',
  outFile = '',
  overrideFile = '',
  wasmOutFile = '',
} = {}) {
  const t0 = Date.now();
  const root = path.resolve(workspaceDir);
  const files = walkJsFiles(root);
  if (!files.length) {
    return { ok: false, error: `No editable JS/TS files found under ${root}` };
  }

  // Separate regular JS/TS modules vs lifted WASM modules under `src/wasm/`
  const wasmFiles = files.filter((f) => f.rel.startsWith('src/wasm/') || f.rel.startsWith('wasm/'));
  const jsFiles = files.filter((f) => !wasmFiles.includes(f));

  const syntaxErrors = [];
  for (const f of files) {
    const code = fs.readFileSync(f.abs, 'utf8');
    const v = validateSyntax(code, f.rel);
    if (!v.ok) syntaxErrors.push(v);
  }
  if (syntaxErrors.length) {
    return { ok: false, stage: 'syntax', errors: syntaxErrors, latency_ms: Date.now() - t0 };
  }

  const distDir = path.join(root, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const targetOut = outFile ? path.resolve(outFile) : path.join(distDir, 'bundle.patched.js');

  let bundledCode = '';
  let bundledBytes = 0;
  if (jsFiles.length) {
    // Pick explicit entry or create a deterministic barrel importing all edited modules
    let entryAbs = entryFile ? path.resolve(root, entryFile) : '';
    let tempEntry = '';
    if (!entryAbs || !fs.existsSync(entryAbs)) {
      const hasEsm = jsFiles.some((f) => /\b(?:import|export)\b/.test(fs.readFileSync(f.abs, 'utf8')));
      if (hasEsm) {
        tempEntry = path.join(distDir, '_wdm_watch_entry.js');
        const lines = jsFiles.map((f) => `import ${JSON.stringify(path.relative(distDir, f.abs).replace(/\\/g, '/'))};`);
        fs.writeFileSync(tempEntry, lines.join('\n') + '\n', 'utf8');
        entryAbs = tempEntry;
      } else {
        // Flat non-ESM concatenation preserving exact file order
        tempEntry = path.join(distDir, '_wdm_watch_flat.js');
        const combined = jsFiles.map((f) => `// === ${f.rel} ===\n${fs.readFileSync(f.abs, 'utf8')}`).join('\n;\n');
        fs.writeFileSync(tempEntry, combined, 'utf8');
        entryAbs = tempEntry;
      }
    }
    try {
      await esbuild.build({
        entryPoints: [entryAbs],
        outfile: targetOut,
        bundle: true,
        sourcemap: true,
        format: 'iife',
        target: 'es2020',
        logLevel: 'silent',
      });
      bundledCode = fs.readFileSync(targetOut, 'utf8');
      bundledBytes = Buffer.byteLength(bundledCode, 'utf8');
    } catch (err) {
      return { ok: false, stage: 'esbuild', error: String(err?.message || err).slice(0, 220), latency_ms: Date.now() - t0 };
    } finally {
      if (tempEntry) { try { fs.unlinkSync(tempEntry); } catch {} }
    }
  }

  let wasmShimWritten = null;
  if (wasmFiles.length) {
    let targets = {};
    const targetPath = path.join(root, '.sliverback', 'wasm_targets.json');
    if (fs.existsSync(targetPath)) {
      try { targets = JSON.parse(fs.readFileSync(targetPath, 'utf8')); } catch {
        return { ok: false, stage: 'wasm', error: 'Invalid .sliverback/wasm_targets.json' };
      }
    }
    const shims = [];
    for (const file of wasmFiles) {
      const stem = file.rel.replace(/\.[^.]+$/, '');
      const binaryPath = path.join(root, `${stem}.wasm`);
      const wasmBinary = fs.existsSync(binaryPath) ? fs.readFileSync(binaryPath) : null;
      const { url, sha256 } = targets[stem] || {};
      if (!url && !sha256 && !wasmBinary) {
        return { ok: false, stage: 'wasm', error: `Missing target for ${file.rel}. Add a URL or hash in .sliverback/wasm_targets.json, or supply the matching .wasm file.` };
      }
      let editedJsCode = fs.readFileSync(file.abs, 'utf8');
      if (/\.tsx?$/.test(file.rel)) {
        const loader = file.rel.endsWith('.tsx') ? 'tsx' : 'ts';
        try { editedJsCode = (await esbuild.transform(editedJsCode, { loader })).code; } catch (error) {
          return { ok: false, stage: 'wasm', error: String(error.message || error) };
        }
      }
      shims.push(buildWasmHotSwapShim({ editedJsCode, wasmUrl: url, wasmSha256: sha256, wasmBinary }));
    }
    wasmShimWritten = wasmOutFile ? path.resolve(wasmOutFile) : path.join(distDir, 'wasm.hotswap.js');
    fs.writeFileSync(wasmShimWritten, shims.join('\n'));
  }

  // Atomic live override write (so browser extension / companion proxy serves the new bundle immediately!)
  if (overrideFile && bundledCode) {
    const absOv = path.resolve(overrideFile);
    fs.mkdirSync(path.dirname(absOv), { recursive: true });
    const tmpOv = `${absOv}.tmp.${process.pid}`;
    fs.writeFileSync(tmpOv, bundledCode, 'utf8');
    fs.renameSync(tmpOv, absOv);
  }

  return {
    ok: true,
    files_checked: files.length,
    bundle_out: jsFiles.length ? targetOut : null,
    bundle_bytes: bundledBytes,
    override_written: overrideFile ? path.resolve(overrideFile) : null,
    wasm_hotswap_out: wasmShimWritten,
    latency_ms: Date.now() - t0,
  };
}

/**
 * Start persistent debounced `fs.watch` live edit-loop over `workspaceDir`.
 */
export function startWatchLoop(workspaceDir, opts = {}) {
  const root = path.resolve(workspaceDir);
  let timer = null;
  let running = false;

  const trigger = async (reason = 'init') => {
    if (running) return;
    running = true;
    try {
      const res = await rebuildWorkspaceOnce(root, opts);
      if (res.ok) {
        console.log(`[watch:${reason}] Rebuilt ${res.files_checked} files -> ${res.bundle_bytes}B in ${res.latency_ms}ms (0 errors)`);
      } else {
        console.error(`[watch:${reason}] BUILD FAILED (${res.stage}):`, res.error || JSON.stringify(res.errors));
      }
    } finally {
      running = false;
    }
  };

  trigger('init');
  const watcher = fs.watch(root, { recursive: true }, (_ev, fname) => {
    if (!fname || fname.includes('dist') || fname.includes('_esm_rebundle') || fname.endsWith('.map')) return;
    if (!/\.(?:m?js|jsx|ts|tsx)$/.test(fname)) return;
    clearTimeout(timer);
    timer = setTimeout(() => trigger(fname), 120);
  });
  return { close: () => watcher.close() };
}

if (process.argv[1] && process.argv[1].endsWith('live_watch_loop.mjs')) {
  const args = process.argv.slice(2);
  let dir = '';
  let once = false;
  let entryFile = '';
  let outFile = '';
  let overrideFile = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir') dir = args[++i];
    else if (args[i] === '--once') once = true;
    else if (args[i] === '--entry') entryFile = args[++i];
    else if (args[i] === '--out') outFile = args[++i];
    else if (args[i] === '--override-file') overrideFile = args[++i];
  }
  if (!dir) {
    console.error('Usage: node src/live_watch_loop.mjs --dir <unbundled_dir> [--once] [--entry rel.js] [--out bundle.js] [--override-file path.js]');
    process.exit(2);
  }
  if (once) {
    rebuildWorkspaceOnce(dir, { entryFile, outFile, overrideFile }).then((res) => {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    });
  } else {
    console.log(`[watch] Watching ${path.resolve(dir)} for live edits... (Ctrl+C to stop)`);
    startWatchLoop(dir, { entryFile, outFile, overrideFile });
  }
}
