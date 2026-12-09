#!/usr/bin/env node
/**
 * Verify the package as users get it: `npm pack`, install the tarball into an empty project, then
 * run both bins and import every `exports` entry from the installed copy. Catches files missing
 * from package.json `files`, imports of devDependencies or sibling checkouts, and broken bins.
 *
 * Dependencies that are dev-linked (`npm run dev:link`) are packed from their checkouts and
 * installed beside the tarball, so the smoke test also runs before a sibling release is published.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), `${pkg.name.replace(/\W/g, '-')}-pack-`));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const keep = process.argv.includes('--keep');

try {
  const packed = JSON.parse(execFileSync(npm, ['pack', '--json', '--pack-destination', work], { cwd: root, encoding: 'utf8' }));
  const tarball = path.join(work, packed[0].filename);
  console.log(`packed ${packed[0].filename}: ${packed[0].entryCount} files, ${(packed[0].size / 1024).toFixed(0)} KiB`);
  const banned = packed[0].files.map((f) => f.path).filter((p) => /^(test|scripts|\.github)\/|\.dev-links\.json$|(^|\/)node_modules\//.test(p));
  if (banned.length) throw new Error(`tarball contains files that should not ship: ${banned.slice(0, 10).join(', ')}`);

  // Dev-linked siblings, packed from their checkouts (possibly not on the registry yet).
  const siblings = Object.keys(pkg.devLinks || {}).flatMap((name) => {
    const linked = path.join(root, 'node_modules', ...name.split('/'));
    let isLink = false;
    try {
      isLink = fs.lstatSync(linked).isSymbolicLink();
    } catch {}
    if (!isLink) return [];
    const sib = JSON.parse(execFileSync(npm, ['pack', '--json', '--pack-destination', work], { cwd: fs.realpathSync(linked), encoding: 'utf8' }));
    console.log(`dev-linked ${name}: installing ${sib[0].filename} from ${fs.realpathSync(linked)}`);
    return [path.join(work, sib[0].filename)];
  });

  const app = path.join(work, 'app');
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'pack-smoke', private: true, type: 'module' }));
  execFileSync(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball, ...siblings], { cwd: app, stdio: 'inherit' });

  const installed = path.join(app, 'node_modules', ...pkg.name.split('/'));
  const failures = [];
  const imports = Object.entries(pkg.exports || {})
    .filter(([, target]) => !String(target).startsWith('./bin/'))
    .map(([key]) => (key === '.' ? pkg.name : `${pkg.name}/${key.slice(2)}`));
  const probe = `for (const spec of ${JSON.stringify(imports)}) { try { await import(spec); } catch (e) { console.log(spec + ': ' + e.message); process.exitCode = 1; } }`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: app, encoding: 'utf8' });
  if (res.status !== 0) failures.push(`imports failed:\n${res.stdout}${res.stderr}`);

  const binDir = path.join(app, 'node_modules', '.bin');
  for (const [name] of Object.entries(pkg.bin || {})) {
    const args = name === 'git-remote-sliverback' ? [] : ['--version'];
    const run = spawnSync(path.join(binDir, name), args, { cwd: app, encoding: 'utf8', env: { ...process.env, SLIVERBACK_HOME: path.join(work, 'home') } });
    const expected = name === 'git-remote-sliverback' ? 2 : 0;
    if (run.status !== expected) failures.push(`bin ${name} exited ${run.status}: ${(run.stderr || run.stdout).trim().slice(0, 300)}`);
    else if (expected === 0 && run.stdout.trim() !== pkg.version) failures.push(`bin ${name} --version printed "${run.stdout.trim()}", expected ${pkg.version}`);
  }
  if (!fs.existsSync(path.join(installed, 'extensions', 'build.mjs'))) failures.push('extensions/build.mjs missing from the tarball');
  if (fs.existsSync(path.join(root, 'extensions', 'dist', 'chrome', 'manifest.json'))
      && !fs.existsSync(path.join(installed, 'extensions', 'dist', 'chrome', 'sliverback_ext_core.js'))) {
    failures.push('built extensions (extensions/dist/chrome incl. the shared core) missing from the tarball');
  }

  if (failures.length) {
    console.error(`pack smoke test failed:\n${failures.join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(`pack smoke test ok: ${imports.length} entry points import, ${Object.keys(pkg.bin || {}).length} bins run from the installed tarball`);
  }
} finally {
  if (!keep) fs.rmSync(work, { recursive: true, force: true });
  else console.log(`kept ${work}`);
}
