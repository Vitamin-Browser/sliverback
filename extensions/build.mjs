#!/usr/bin/env node
/**
 * Validate and build standalone Firefox & Chrome MV3 extensions into `extensions/dist/`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');

function buildTarget(name, files) {
  const srcDir = path.join(__dirname, name);
  const outDir = path.join(DIST, name);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
  if (manifest.manifest_version !== 3) throw new Error(`${name}/manifest.json must be MV3`);

  for (const rel of files) {
    const src = path.join(srcDir, rel);
    const dst = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (rel.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', dst], { stdio: 'pipe' });
    }
  }
  return { name, outDir, files: files.length, version: manifest.version };
}

const results = [
  buildTarget('firefox', ['manifest.json', 'background.js', 'popup.html', 'popup.js']),
  buildTarget('chrome', ['manifest.json', 'background.js', 'popup.html', 'popup.js']),
];
console.log(JSON.stringify({ ok: true, built: results }, null, 2));
