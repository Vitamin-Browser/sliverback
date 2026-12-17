import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureSiteSnapshot, loadSnapshotFiles } from '../src/sliverback_store.mjs';
import { integrateAgentPush } from '../src/reverse_splice_engine.mjs';

test('dist_src layout isolates raw capture under dist/ and keeps src/ clean for healed source & CSS', async () => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sliverback-dist-src-'));
  try {
    const snap = await captureSiteSnapshot('https://demo.example/', {
      storeDir,
      useChrome: false,
      layout: 'dist_src',
      privilegedSnapshot: {
        browser: 'vitamin-wolf',
        layout: 'dist_src',
        html: '<!doctype html><html><head><link rel="stylesheet" href="/site.css"><script src="/app.js"></script></head><body><div id="app"></div></body></html>',
        styles: [{ url: 'https://demo.example/site.css', code: 'body { color: #111; }' }],
        scripts: [
          { src: 'https://demo.example/app.js', code: 'function renderFeed(a){return a.filter(Boolean);} function playVideo(b){return b+1;}' },
          { inline: true, code: 'window.__INIT__ = { nonce: "abc123" };' },
        ],
      },
    });
    assert.equal(snap.ok, true);
    const files = loadSnapshotFiles(snap.siteKey, snap.rev, storeDir);
    assert.ok(files['dist/index.html'], 'raw HTML stored under dist/index.html');
    assert.ok(!files['index.html'], 'no root index.html in dist_src layout');
    assert.ok(files['dist/app.js'], 'raw JS stored under dist/app.js');
    assert.ok(!files['src/app.js'], 'raw JS NOT placed in src/ before healing');
    assert.ok(files['src/styles/site.css'], 'CSS stored cleanly in src/styles/');
    assert.ok(files['.sliverback/heal_status.json'], 'heal_status.json initialized');
    const healStatus = JSON.parse(files['.sliverback/heal_status.json']);
    assert.equal(healStatus.layout, 'dist_src');
    assert.equal(healStatus.bundles['dist/app.js'].status, 'pending');
    assert.ok(healStatus.bundles['dist/app.js'].contentHash.length === 64);
  } finally {
    await fs.rm(storeDir, { recursive: true, force: true });
  }
});

test('integrateAgentPush destructively splices edited split healed src/ modules back into parent dist/ bundle', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sliverback-split-splice-'));
  try {
    const rawBundle = 'function a(x){return x+1;} function b(y){return y*2;}';
    const baseModA = 'function incrementCount(value) {\n  return value + 1;\n}\n';
    const editedModA = 'function incrementCount(value) {\n  return value + 100;\n}\n';
    const baseModB = 'function doubleCount(value) {\n  return value * 2;\n}\n';

    const assetUrl = 'https://demo.example/app.js';
    const res = await integrateAgentPush({
      siteKey: 'demo_example',
      baseFiles: {
        'dist/app.js': rawBundle,
        'src/counter/increment.js': baseModA,
        'src/counter/double.js': baseModB,
      },
      editedFiles: {
        'dist/app.js': rawBundle,
        'src/counter/increment.js': editedModA,
        'src/counter/double.js': baseModB,
      },
      symbolTable: {
        global_reverse: { bindings: { incrementCount: 'a', doubleCount: 'b' }, prop_renames: {}, classes: {} },
        files: {
          'dist/app.js': {
            assetUrl,
            forward: { bindings: { 's0:a': 'incrementCount', 's0:b': 'doubleCount' }, prop_renames: {}, classes: {} },
            reverse: { bindings: { incrementCount: 'a', doubleCount: 'b' }, prop_renames: {}, classes: {} },
          },
          'src/counter/increment.js': {
            parent_asset_url: assetUrl,
            parent_virtual_path: 'dist/app.js',
            forward: { bindings: { 's0:a': 'incrementCount' }, prop_renames: {}, classes: {} },
            reverse: { bindings: { incrementCount: 'a' }, prop_renames: {}, classes: {} },
          },
          'src/counter/double.js': {
            parent_asset_url: assetUrl,
            parent_virtual_path: 'dist/app.js',
            forward: { bindings: { 's0:b': 'doubleCount' }, prop_renames: {}, classes: {} },
            reverse: { bindings: { doubleCount: 'b' }, prop_renames: {}, classes: {} },
          },
        },
      },
      rawAssetsByUrl: { [assetUrl]: rawBundle },
      assetMap: { [assetUrl]: 'dist/app.js' },
      wsDir: path.join(tmp, 'ws'),
      ovDir: path.join(tmp, 'ov'),
    });

    assert.equal(res.ok, true, `push failed: ${JSON.stringify(res)}`);
    assert.ok(res.overrides[assetUrl]?.changed, 'parent bundle override produced');
    assert.equal(res.overrides[assetUrl].integrationMode, 'mode_a_split_module_splice');
    const outCode = res.overrides[assetUrl].body;
    assert.match(outCode, /100/, 'destructive edit from src/counter/increment.js spliced into parent bundle');
    assert.match(outCode, /function b\(y\)\{return y\*2;\}/, 'untouched function b remains byte-for-byte intact');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
