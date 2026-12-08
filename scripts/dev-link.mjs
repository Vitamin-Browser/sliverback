#!/usr/bin/env node
/**
 * Cross-repo development links.
 *
 * package.json declares normal registry versions, so the package is publishable and CI installs
 * from npm. For local development across sibling checkouts (sourcemedic -> sliverback -> vitamin),
 * `npm run dev:link` swaps node_modules/<dep> for a symlink to the sibling checkout named in
 * package.json "devLinks", so edits there are picked up immediately:
 *
 *   "devLinks": { "@vitamin-browser/sourcemedic": "../sourcemedic" }
 *
 *   node scripts/dev-link.mjs [link]   link every devLink whose checkout exists (default)
 *   node scripts/dev-link.mjs unlink   restore the registry copies stashed by `link`
 *   node scripts/dev-link.mjs status   show what each dependency currently resolves to
 *
 * Options: --only <name>[,<name>]   limit to some packages
 *          --path <name>=<dir>      override a checkout location (repeatable), or set
 *                                   DEV_LINK_<NAME>=<dir> (name upper-cased, non-alnum -> _)
 *
 * `npm install` / `npm ci` replace the links with registry copies again; re-run `dev:link`
 * afterwards (`npm run check` warns when links you created have been replaced).
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const pkgPath = path.join(root, 'package.json');
if (!fs.existsSync(pkgPath)) {
  console.error('dev-link: run this from a package root (no package.json here).');
  process.exit(2);
}
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const args = process.argv.slice(2);
const command = args.find((a) => !a.startsWith('-') && !args[args.indexOf(a) - 1]?.match(/^--(only|path)$/)) || 'link';
const flagValues = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : a.startsWith(`${name}=`) ? [a.slice(name.length + 1)] : [])).filter(Boolean);
const only = new Set(flagValues('--only').flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean));
const pathOverrides = Object.fromEntries(flagValues('--path').map((v) => {
  const i = v.lastIndexOf('=');
  return [v.slice(0, i), v.slice(i + 1)];
}));

const STASH = path.join(root, 'node_modules', '.dev-link-stash');
const MARKER = path.join(root, '.dev-links.json');
const declared = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies, ...pkg.devDependencies };

function envOverride(name) {
  return process.env[`DEV_LINK_${name.replace(/[^a-z0-9]/gi, '_').toUpperCase()}`];
}

function entries() {
  return Object.entries(pkg.devLinks || {})
    .filter(([name]) => !only.size || only.has(name))
    .map(([name, rel]) => ({
      name,
      checkout: path.resolve(root, pathOverrides[name] || envOverride(name) || rel),
      target: path.join(root, 'node_modules', ...name.split('/')),
      range: declared[name],
    }));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseVersion(v) {
  const m = String(v).trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] } : null;
}

function compare(a, b) {
  for (const k of ['major', 'minor', 'patch']) if (a[k] !== b[k]) return a[k] - b[k];
  if (!a.pre.length || !b.pre.length) return (a.pre.length ? -1 : 0) - (b.pre.length ? -1 : 0);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && +x !== +y) return +x - +y;
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Minimal check for `^x.y.z`, `~x.y.z`, `>=x.y.z` and exact ranges; anything else is "unknown". */
function satisfies(version, range) {
  const v = parseVersion(version);
  const r = String(range || '').trim();
  const op = r.match(/^(\^|~|>=)?/)[0];
  const base = parseVersion(r.slice(op.length));
  if (!v || !base) return null;
  if (compare(v, base) < 0) return false;
  if (op === '>=') return true;
  if (op === '') return compare(v, base) === 0;
  if (op === '~') return v.major === base.major && v.minor === base.minor;
  if (base.major > 0) return v.major === base.major;
  if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
  return v.major === 0 && v.minor === 0 && v.patch === base.patch;
}

function describe(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 'missing';
  }
  if (stat.isSymbolicLink()) return `link -> ${fs.realpathSync(target)}`;
  const version = readJson(path.join(target, 'package.json'))?.version;
  return `installed ${version || '(unknown version)'}`;
}

function link() {
  const linked = [];
  for (const e of entries()) {
    const sibling = readJson(path.join(e.checkout, 'package.json'));
    if (!sibling) {
      console.log(`- ${e.name}: no checkout at ${e.checkout}, keeping ${describe(e.target)}`);
      continue;
    }
    if (sibling.name !== e.name) {
      console.error(`! ${e.name}: ${e.checkout} contains "${sibling.name}", skipping`);
      continue;
    }
    const ok = satisfies(sibling.version, e.range);
    if (ok === false) {
      console.warn(`! ${e.name}: checkout is ${sibling.version}, outside the declared range ${e.range}. Linking anyway; bump the range before publishing.`);
    }
    if (sibling.dependencies && Object.keys(sibling.dependencies).length && !fs.existsSync(path.join(e.checkout, 'node_modules'))) {
      console.warn(`! ${e.name}: ${e.checkout} has no node_modules. Run \`npm install\` there, or its imports will fail.`);
    }
    fs.mkdirSync(path.dirname(e.target), { recursive: true });
    let current = null;
    try {
      current = fs.lstatSync(e.target);
    } catch {}
    if (current?.isSymbolicLink()) {
      fs.unlinkSync(e.target);
    } else if (current) {
      const stashed = path.join(STASH, ...e.name.split('/'));
      fs.rmSync(stashed, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(stashed), { recursive: true });
      fs.renameSync(e.target, stashed);
    }
    fs.symlinkSync(path.relative(path.dirname(e.target), e.checkout), e.target, 'dir');
    linked.push(e.name);
    console.log(`+ ${e.name} -> ${e.checkout} (${sibling.version})`);
  }
  const previous = readJson(MARKER)?.linked || [];
  fs.writeFileSync(MARKER, `${JSON.stringify({ linked: [...new Set([...previous, ...linked])].sort() }, null, 2)}\n`);
}

function unlink() {
  const remaining = new Set(readJson(MARKER)?.linked || []);
  let needInstall = false;
  for (const e of entries()) {
    let current = null;
    try {
      current = fs.lstatSync(e.target);
    } catch {}
    if (current && !current.isSymbolicLink()) {
      remaining.delete(e.name);
      continue;
    }
    if (current) fs.unlinkSync(e.target);
    const stashed = path.join(STASH, ...e.name.split('/'));
    if (fs.existsSync(stashed)) {
      fs.renameSync(stashed, e.target);
      console.log(`- ${e.name}: restored ${describe(e.target)}`);
    } else if (current) {
      needInstall = true;
      console.log(`- ${e.name}: unlinked (no stashed copy)`);
    }
    remaining.delete(e.name);
  }
  if (remaining.size) fs.writeFileSync(MARKER, `${JSON.stringify({ linked: [...remaining].sort() }, null, 2)}\n`);
  else fs.rmSync(MARKER, { force: true });
  if (needInstall) console.log('Run `npm install` to reinstall the registry copies.');
}

function status() {
  for (const e of entries()) {
    const sibling = readJson(path.join(e.checkout, 'package.json'));
    const range = e.range ? ` (declared ${e.range})` : ' (not declared in dependencies!)';
    console.log(`${e.name}${range}: ${describe(e.target)}; checkout ${sibling ? `${sibling.version} at ${e.checkout}` : `missing (${e.checkout})`}`);
  }
}

if (!pkg.devLinks || !Object.keys(pkg.devLinks).length) {
  console.log('dev-link: package.json has no "devLinks"; nothing to do.');
} else if (command === 'link') link();
else if (command === 'unlink') unlink();
else if (command === 'status') status();
else {
  console.error(`dev-link: unknown command "${command}" (use link, unlink or status).`);
  process.exit(2);
}
