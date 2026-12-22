import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureSiteSnapshot, createImmutableSnapshotRevision, loadSnapshotFiles, materializeAndPublishPush } from '../src/sliverback_store.mjs';
import { createSliverbackDaemon, spliceInlineScriptsIntoLiveHtml } from '../src/sliverback_daemon.mjs';
import { integrateAgentPush } from '../src/reverse_splice_engine.mjs';
import { skeletonMountedSite, healMountedSite } from '../src/sourcemedic_bridge.mjs';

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
    assert.match(files['AGENTS.md'], /\.sliverback\/module_plan\.json/, 'AGENTS.md documents locked module_plan.json');
    assert.match(files['AGENTS.md'], /window\.sliverback/, 'AGENTS.md documents window.sliverback SDK');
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

test('a split module edit that cannot be located in its bundle is rejected, never served as the whole bundle', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sliverback-split-iife-'));
  try {
    const assetUrl = 'https://demo.example/app.js';
    const raw = '(function(){function a(x){return x+1;}function b(y){return y*2;}window.o=a(b(1));})();';
    const base = { 'dist/app.js': raw, 'src/a.js': 'function a(x) {\n  return x + 1;\n}\n', 'src/b.js': 'function b(y) {\n  return y * 2;\n}\n' };
    const mod = { parent_asset_url: assetUrl, parent_virtual_path: 'dist/app.js', forward: {}, reverse: {} };
    const push = (files) => integrateAgentPush({
      siteKey: 'demo_example',
      baseFiles: base,
      editedFiles: { ...base, 'src/a.js': 'function a(x) {\n  return x + 100;\n}\n' },
      symbolTable: { global_reverse: {}, files: { 'dist/app.js': { assetUrl, forward: {}, reverse: {} }, ...files } },
      rawAssetsByUrl: { [assetUrl]: raw },
      assetMap: { [assetUrl]: 'dist/app.js' },
      wsDir: path.join(tmp, 'ws'),
      ovDir: path.join(tmp, 'ov'),
    });
    const res = await push({ 'src/a.js': mod, 'src/b.js': mod });
    assert.equal(res.ok, false, JSON.stringify(res.overrides));
    assert.match(JSON.stringify(res), /split_module_not_spliceable/);
    // The only module recovered from a bundle is the whole bundle, so replacing it is right.
    const single = await push({ 'src/a.js': mod });
    assert.equal(single.ok, true, JSON.stringify(single));
    assert.match(single.overrides[assetUrl].body, /100/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('skeletonMountedSite persists .sliverback/module_plan.json and healMountedSite forwards locked modulePlan + priorityModuleId', async () => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sliverback-plan-lock-'));
  try {
    const rawCode = 'function a(x){return x+1;} function b(y){return y*2;}';
    const snap = await captureSiteSnapshot('https://demo.example/', {
      storeDir,
      useChrome: false,
      layout: 'dist_src',
      privilegedSnapshot: {
        browser: 'vitamin-wolf',
        layout: 'dist_src',
        html: '<!doctype html><html><head><script src="/app.js"></script></head><body></body></html>',
        scripts: [{ src: 'https://demo.example/app.js', code: rawCode }],
      },
    });
    assert.equal(snap.ok, true);

    const requests = [];
    const mockFetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {};
      requests.push({ url: String(url), body });
      if (String(url).endsWith('/v1/skeleton')) {
        return new Response(JSON.stringify({
          ok: true,
          modules: [
            {
              id: 'mod_alpha',
              path: 'src/counter/increment.js',
              summary: 'Increments counters',
              layer: 'core',
              unitIds: ['u_1'],
              code: '/* [sourcemedic: skeleton] */\nfunction a(x){return x+1;}\n',
              slots: [{ start: 0, end: 26 }],
              lineCount: 2,
            },
            {
              id: 'mod_beta',
              path: 'src/counter/double.js',
              summary: 'Doubles counters',
              layer: 'core',
              unitIds: ['u_2'],
              code: '/* [sourcemedic: skeleton] */\nfunction b(y){return y*2;}\n',
              slots: [{ start: 27, end: 53 }],
              lineCount: 2,
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url).endsWith('/v1/map')) {
        const oneResult = {
          schema_version: 'sourcemedic.map.v1',
          ok: true,
          origin: 'recovered',
          filename: 'dist/app.js',
          source_map: { version: 3, sources: ['src/counter/increment.js'], sourcesContent: ['function incrementCount(value){return value+1;}'], mappings: 'AAAA' },
          modules: [
            {
              id: 'mod_alpha',
              virtualPath: 'src/counter/increment.js',
              summary: 'Increments counters',
              code: 'function incrementCount(value) {\n  return value + 1;\n}\n',
              slots: [{ start: 0, end: 26 }],
            },
            {
              id: 'mod_beta',
              virtualPath: 'src/counter/double.js',
              summary: 'Doubles counters',
              code: 'function doubleCount(value) {\n  return value * 2;\n}\n',
              slots: [{ start: 27, end: 53 }],
            },
          ],
        };
        const payload = Array.isArray(body.assets) ? { ok: true, results: [oneResult] } : oneResult;
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const skel = await skeletonMountedSite(snap.siteKey, {
      storeDir,
      baseUrl: 'http://mock-sourcemedic.local',
      useEnv: false,
      fetch: mockFetch,
    });
    assert.equal(skel.ok, true);
    const skelFiles = loadSnapshotFiles(snap.siteKey, skel.rev, storeDir);
    assert.ok(skelFiles['.sliverback/module_plan.json'], 'module_plan.json persisted');
    const planDoc = JSON.parse(skelFiles['.sliverback/module_plan.json']);
    assert.equal(planDoc.bundles['dist/app.js'].length, 2);
    assert.equal(planDoc.byModulePath['src/counter/double.js'].moduleId, 'mod_beta');
    assert.equal(planDoc.byModulePath['src/counter/double.js'].parentBundle, 'dist/app.js');

    // Now fast-track heal by modulePath alone: Sliverback should look up parentBundle + moduleId
    // from module_plan.json and pass both locked module_plan and priority_module_id to SourceMedic.
    const healed = await healMountedSite(snap.siteKey, {
      storeDir,
      baseUrl: 'http://mock-sourcemedic.local',
      useEnv: false,
      modulePath: 'src/counter/double.js',
      fetch: mockFetch,
    });
    assert.equal(healed.ok, true);
    const mapReq = requests.find((r) => r.url.endsWith('/v1/map'));
    assert.ok(mapReq, 'POST /v1/map was sent');
    assert.equal(mapReq.body.priority_module_id, 'mod_beta', 'priority_module_id forwarded from module_plan.json');
    assert.equal(mapReq.body.module_plan.length, 2, 'locked module_plan forwarded to SourceMedic');
    assert.equal(mapReq.body.module_plan[1].path, 'src/counter/double.js');

    // Simulate an upstream site deploy rotating the bundle hash (`app.a1b2c3d4.js` -> `app.99ee88ff.js`):
    // `skeletonMountedSite` should carry forward `prior_module_plan` by canonical slot key!
    const snap2 = await captureSiteSnapshot('https://demo.example/', {
      storeDir,
      useChrome: false,
      layout: 'dist_src',
      privilegedSnapshot: {
        browser: 'vitamin-wolf',
        layout: 'dist_src',
        html: '<!doctype html><html><head><script src="/app.99ee88ff.js"></script></head><body></body></html>',
        scripts: [{ src: 'https://demo.example/app.99ee88ff.js', code: 'function a(x){return x+2;} function b(y){return y*3;}' }],
      },
    });
    assert.equal(snap2.ok, true);
    requests.length = 0;
    const skel2 = await skeletonMountedSite(snap2.siteKey, {
      storeDir,
      baseUrl: 'http://mock-sourcemedic.local',
      useEnv: false,
      fetch: mockFetch,
    });
    assert.equal(skel2.ok, true);
    const skelReq2 = requests.find((r) => r.url.endsWith('/v1/skeleton'));
    assert.ok(skelReq2, 'second /v1/skeleton sent');
    assert.ok(Array.isArray(skelReq2.body.assets[0].prior_module_plan), 'prior_module_plan carried forward across upstream deploy');
    assert.equal(skelReq2.body.assets[0].prior_module_plan[0].path, 'src/counter/increment.js');
  } finally {
    await fs.rm(storeDir, { recursive: true, force: true });
  }
});

// Inline scripts have no URL of their own: an edit is delivered in the page they came in.
async function inlineSite(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sliverback-inline-dist-'));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const url = 'https://inline.example/';
  const body = 'function a(x){return x+1;}function b(y){return y*2;}window.original=true;';
  const snap = await captureSiteSnapshot(url, {
    storeDir, useChrome: false, layout: 'dist_src',
    privilegedSnapshot: {
      browser: 'vitamin-chromagnon', layout: 'dist_src',
      html: `<!doctype html><html><head><title>t</title></head><body><script>window.first=1;</script><script nonce="old">${body}</script></body></html>`,
      scripts: [{ inline: true, code: 'window.first=1;' }, { inline: true, code: body }],
    },
  });
  assert.equal(snap.ok, true);
  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  t.after(() => daemon.stop());
  const { port, token } = await daemon.start();
  // What the browser shows: today's page, with the edits the daemon hands it for this address.
  const served = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/override?url=${encodeURIComponent(url)}`, { headers: { 'X-Sliverback-Token': token } });
    const override = await res.json();
    assert.equal(override.inlinePatches?.length, 1, `delivered as a splice, not as a frozen page: ${JSON.stringify(override)}`);
    return spliceInlineScriptsIntoLiveHtml(`<!doctype html><title>today</title><script>window.first=1;</script><script nonce="fresh">${body}</script>`, override.inlinePatches);
  };
  const override = async () => (await fetch(`http://127.0.0.1:${port}/v1/override?url=${encodeURIComponent(url)}`, { headers: { 'X-Sliverback-Token': token } })).text();
  return { storeDir, url, body, siteKey: snap.siteKey, rev: snap.rev, served, override };
}

test('dist_src layout: an edited inline script is published as a splice into the live page', async (t) => {
  const s = await inlineSite(t);
  const files = loadSnapshotFiles(s.siteKey, s.rev, s.storeDir);
  const push = await materializeAndPublishPush(s.siteKey,
    { ...files, 'dist/inline_1.js': files['dist/inline_1.js'].replace('window.original', 'window.edited') }, { storeDir: s.storeDir, baseRev: s.rev });
  assert.equal(push.ok, true, JSON.stringify(push));
  assert.deepEqual(push.changed_urls, [s.url]);
  const manifest = JSON.parse(await fs.readFile(push.override_file, 'utf8'));
  assert.match(manifest.overrides[s.url].body, /window\.edited=true/);
  assert.match(manifest.overrides[s.url].body, /window\.first=1/);
  const text = await s.served();
  assert.match(text, /window\.edited=true/);
  assert.match(text, /<title>today<\/title>.*nonce="fresh"/);
});

test('dist_src layout: an edit to a module recovered from an inline script reaches the page', async (t) => {
  const s = await inlineSite(t);
  const mod = 'function b(y) {\n  return y * 2;\n}\n';
  const next = createImmutableSnapshotRevision(s.siteKey, { 'src/a.js': 'function a(x) {\n  return x + 1;\n}\n', 'src/b.js': mod }, {
    storeDir: s.storeDir,
    manifestsByPath: Object.fromEntries(['src/a.js', 'src/b.js'].map((p) => [p, { bindings: {}, parent_virtual_path: 'dist/inline_1.js', heal_status: 'healed' }])),
  });
  assert.equal(next.ok, true, JSON.stringify(next));
  const files = loadSnapshotFiles(s.siteKey, next.rev, s.storeDir);
  const push = await materializeAndPublishPush(s.siteKey, { ...files, 'src/b.js': mod.replace('* 2', '* 50') }, { storeDir: s.storeDir, baseRev: next.rev });
  assert.equal(push.ok, true, JSON.stringify(push));
  assert.deepEqual(push.changed_urls, [s.url]);
  const text = await s.served();
  assert.match(text, /y\s*\*\s*50/);
  assert.match(text, /window\.original\s*=\s*true/, 'the rest of the script is kept');
});

test('dist_src layout: a new module and an inline edit published together both reach the page', async (t) => {
  const s = await inlineSite(t);
  const files = loadSnapshotFiles(s.siteKey, s.rev, s.storeDir);
  const push = await materializeAndPublishPush(s.siteKey, { ...files,
    'dist/inline_1.js': files['dist/inline_1.js'].replace('window.original', 'window.edited'),
    'src/extra.js': 'window.extraModule = "added";\n' }, { storeDir: s.storeDir, baseRev: s.rev });
  assert.equal(push.ok, true, JSON.stringify(push));
  const served = await s.override();
  assert.match(served, /window\.edited/);
  assert.match(served, /extraModule/);
});
