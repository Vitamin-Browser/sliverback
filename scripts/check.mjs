#!/usr/bin/env node
/**
 * Fast pre-test sanity check (no browsers, no network):
 *   1. `node --check` every JS/MJS source file.
 *   2. Import every entry in package.json `exports` (catches missing/renamed exports that
 *      only fail at import time, e.g. a re-export of a function that no longer exists).
 *   3. Run each `bin` entry with `--version` / no args to make sure it starts.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const failures = [];

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (/\.(?:m?js)$/.test(ent.name)) out.push(full);
  }
  return out;
}

const sources = [
  ...['bin', 'src', 'scripts', 'test', 'extensions'].flatMap((d) => (fs.existsSync(path.join(root, d)) ? walk(path.join(root, d)) : [])),
  path.join(root, 'bin', 'git-remote-sliverback'),
];
for (const file of sources) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failures.push(`syntax: ${path.relative(root, file)}\n${String(err.stderr || err.message).trim()}`);
  }
}

for (const [name, target] of Object.entries(pkg.exports || {})) {
  if (target.startsWith('./bin/')) continue; // executables, checked below
  try {
    await import(pathToFileURL(path.join(root, target)).href);
  } catch (err) {
    failures.push(`export "${name}" (${target}) fails to import: ${err.message}`);
  }
}

for (const [name, rel] of Object.entries(pkg.bin || {})) {
  const args = name === 'sliverback' ? ['--version'] : [];
  const res = spawnSync(process.execPath, [path.join(root, rel), ...args], { encoding: 'utf8', timeout: 20_000 });
  const expectedCode = name === 'sliverback' ? 0 : 2; // git-remote-sliverback prints usage and exits 2 without args
  if (res.status !== expectedCode) {
    failures.push(`bin "${name}" exited ${res.status} (expected ${expectedCode}): ${(res.stderr || res.stdout || '').trim().slice(0, 400)}`);
  }
}

// Dev links (scripts/dev-link.mjs) that `npm install` has silently replaced with registry copies.
const marker = path.join(root, '.dev-links.json');
if (fs.existsSync(marker)) {
  for (const name of JSON.parse(fs.readFileSync(marker, 'utf8')).linked || []) {
    const target = path.join(root, 'node_modules', ...name.split('/'));
    let isLink = false;
    try {
      isLink = fs.lstatSync(target).isSymbolicLink();
    } catch {}
    if (!isLink) console.warn(`warning: ${name} is no longer dev-linked (npm install replaced it); run \`npm run dev:link\` to use the sibling checkout again.`);
  }
}

if (failures.length) {
  console.error(`check failed (${failures.length}):\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log(`check ok: ${sources.length} files parsed, ${Object.keys(pkg.exports || {}).length} exports, ${Object.keys(pkg.bin || {}).length} bins`);
