#!/usr/bin/env node
/**
 * Generate store-ready extension icons, validate MV3 manifests & JS, build unpacked
 * extensions into `extensions/dist/{firefox,chrome}`, and package store-ready archives:
 *   - `extensions/dist/sliverback-firefox.xpi` (AMO / Firefox)
 *   - `extensions/dist/sliverback-chrome.zip`  (Chrome Web Store)
 *
 * 100% pure Node.js (uses `node:zlib` for PNG & PKZIP — zero external CLI dependencies).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');
const ICON_SIZES = [16, 32, 48, 128];

// ---- Pure-Node CRC32 ----
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- Pure-Node RGBA PNG Encoder ----
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function renderSliverbackIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const rCorner = size * 0.22;
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const half = size / 2;

  const distSeg = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  };

  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0; // PNG filter type 0 (None)
    const ny = (y + 0.5) / size; // 0..1
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      // Rounded square SDF
      const qx = Math.abs(x - cx) - (half - rCorner - 0.5);
      const qy = Math.abs(y - cy) - (half - rCorner - 0.5);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rCorner;

      let r = 0; let g = 0; let b = 0; let a = 0;
      if (sdf <= 0.5) {
        const edgeAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
        // Dark slate vertical gradient background
        r = Math.round(15 + ny * 12);
        g = Math.round(23 + ny * 16);
        b = Math.round(38 + ny * 22);
        a = Math.round(edgeAlpha * 255);

        // Subtle emerald top-rim border highlight
        if (sdf > -Math.max(1.2, size * 0.045)) {
          r = 52; g = 211; b = 153;
        }

        // Stylized git-branch / live-splice emblem in bright emerald (#34d399) + cyan highlight
        const stroke = Math.max(0.065, 1.15 / size);
        const dTrunk = distSeg(nx, ny, 0.34, 0.26, 0.34, 0.74);
        const dBranch = distSeg(nx, ny, 0.34, 0.58, 0.66, 0.34);
        const dNode1 = Math.hypot(nx - 0.34, ny - 0.26);
        const dNode2 = Math.hypot(nx - 0.34, ny - 0.74);
        const dNode3 = Math.hypot(nx - 0.66, ny - 0.34);
        const nodeR = Math.max(0.095, 1.5 / size);

        if (dNode1 <= nodeR || dNode2 <= nodeR || dNode3 <= nodeR) {
          r = 110; g = 231; b = 183; // Mint highlight nodes
        } else if (dTrunk <= stroke || dBranch <= stroke) {
          r = 16; g = 185; b = 129; // Emerald branch strokes
        }
      }

      const off = rowOff + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- Pure-Node PKZIP Archiver (standard Deflate) ----
function createZipArchive(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x5421, 12); // deterministic mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// Icons are committed assets: only generate the ones that are missing so a build never rewrites
// (and dirties) tracked files in the source tree.
function ensureIcons(srcDir) {
  const iconsDir = path.join(srcDir, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  const relPaths = [];
  for (const size of ICON_SIZES) {
    const rel = `icons/${size}.png`;
    const abs = path.join(srcDir, rel);
    if (!fs.existsSync(abs)) fs.writeFileSync(abs, renderSliverbackIconPng(size));
    relPaths.push(rel);
  }
  return relPaths;
}

function readManifest(name) {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, name, 'manifest.json'), 'utf8'));
  if (manifest.manifest_version !== 3) throw new Error(`${name}/manifest.json must be MV3`);
  return manifest;
}

const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
// Manifests only take dot-separated integers, so a prerelease (0.1.0-alpha.0) is stored as its
// numeric core (0.1.0) and the full string rides along as Chrome's display-only `version_name`.
const MANIFEST_VERSION = PKG_VERSION.replace(/[-+].*$/, '');

// Both stores reject mismatched/stale versions late; fail the build early instead.
function validateVersions() {
  const versions = { 'package.json (numeric core)': MANIFEST_VERSION, 'firefox/manifest.json': readManifest('firefox').version, 'chrome/manifest.json': readManifest('chrome').version };
  const distinct = new Set(Object.values(versions));
  if (distinct.size !== 1) {
    throw new Error(`extension versions out of sync with package.json ${PKG_VERSION}: ${JSON.stringify(versions)}`);
  }
}

// Shared by both targets (and by downstream extensions via the `sliverback/extension-core`
// package export). It lives once in `extensions/shared/` and is copied into each build, so the
// unpacked extensions to load are `extensions/dist/{firefox,chrome}`.
const SHARED_DIR = path.join(__dirname, 'shared');
const SHARED_FILES = [
  'sliverback_ext_core.js',
  'sliverback_observation_core.js',
  'sliverback_agent_bridge.js',
  'sliverback_agent_composer.js',
  'sliverback_ext_agents.js',
  'sliverback_popup_agents.js',
  'sliverback_page_errors.js',
];

function atomicWriteFile(dst, data) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, dst);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function pruneStaleFiles(rootDir, keepSet, relPrefix = '') {
  if (!fs.existsSync(rootDir)) return;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.includes('.tmp.')) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      pruneStaleFiles(abs, keepSet, rel);
      try {
        if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
      } catch {}
    } else if (!keepSet.has(rel)) {
      try { fs.rmSync(abs, { force: true }); } catch {}
    }
  }
}

function buildTarget(name, baseFiles, archiveName) {
  const srcDir = path.join(__dirname, name);
  const outDir = path.join(DIST, name);
  fs.mkdirSync(outDir, { recursive: true });

  const iconFiles = ensureIcons(srcDir);
  const files = [...SHARED_FILES, ...baseFiles, ...iconFiles];
  const sourceOf = (rel) => (SHARED_FILES.includes(rel) ? path.join(SHARED_DIR, rel) : path.join(srcDir, rel));

  const manifest = readManifest(name);
  for (const rel of [...SHARED_FILES, ...baseFiles]) {
    if (!fs.existsSync(sourceOf(rel))) throw new Error(`${name}: missing ${rel}`);
    if (fs.existsSync(path.join(srcDir, rel)) && SHARED_FILES.includes(rel)) {
      throw new Error(`${name}/${rel} shadows extensions/shared/${rel}; edit the shared copy instead`);
    }
  }

  const background = manifest.background || {};
  for (const rel of [...(background.scripts || []), ...(background.service_worker ? [background.service_worker] : [])]) {
    if (!files.includes(rel)) throw new Error(`${name}: manifest background script ${rel} is not packaged`);
  }
  for (const cs of manifest.content_scripts || []) {
    for (const rel of cs.js || []) {
      if (!files.includes(rel)) throw new Error(`${name}: manifest content script ${rel} is not packaged`);
    }
  }

  const zipEntries = [];
  for (const rel of files) {
    const src = sourceOf(rel);
    const dst = path.join(outDir, rel);
    const data = rel === 'manifest.json' && name === 'chrome' && PKG_VERSION !== MANIFEST_VERSION
      ? Buffer.from(`${JSON.stringify({ ...manifest, version_name: PKG_VERSION }, null, 2)}\n`, 'utf8')
      : fs.readFileSync(src);
    atomicWriteFile(dst, data);
    if (rel.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', dst], { stdio: 'pipe' });
    }
    zipEntries.push({ name: rel, data });
  }
  pruneStaleFiles(outDir, new Set(files));

  const archivePath = path.join(DIST, archiveName);
  const zipBuf = createZipArchive(zipEntries);
  atomicWriteFile(archivePath, zipBuf);

  return {
    name,
    outDir,
    archivePath,
    archiveBytes: zipBuf.length,
    files: files.length,
    version: manifest.version,
  };
}

validateVersions();
const results = [
  buildTarget('firefox', ['manifest.json', 'background.js', 'popup.html', 'popup.js'], 'sliverback-firefox.xpi'),
  buildTarget('chrome', ['manifest.json', 'background.js', 'popup.html', 'popup.js'], 'sliverback-chrome.zip'),
];
console.log(JSON.stringify({ ok: true, built: results }, null, 2));
