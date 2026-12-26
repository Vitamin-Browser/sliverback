import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSliverbackDaemon, rewriteHtmlForOverrides } from '../src/sliverback_daemon.mjs';
import {
  captureAdditionalRoute,
  captureSiteSnapshot,
  loadSiteHistory,
  loadSnapshotFiles,
  materializeAndPublishPush,
} from '../src/sliverback_store.mjs';
import '../extensions/shared/sliverback_ext_core.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFixtureServer(t) {
  const server = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u.startsWith('/assets/app.a1b2c3d4.js') || u.startsWith('/assets/app.99ff88ee.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('window.__APP = "upstream";\n');
      return;
    }
    if (u.startsWith('/assets/home.css')) {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('body { background: white; }\n');
      return;
    }
    if (u.startsWith('/assets/about.css')) {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('body { color: black; }\n');
      return;
    }
    if (u.startsWith('/settings')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><link rel="stylesheet" href="/assets/home.css"></head><body><h1>Settings</h1><script src="/assets/app.a1b2c3d4.js"></script></body></html>');
      return;
    }
    if (u.startsWith('/bare')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><style>body{margin:0}</style></head><body><h1>Bare</h1></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/assets/home.css"></head><body><h1>Page</h1><script src="/assets/app.a1b2c3d4.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startDaemon(t, opts) {
  const daemon = createSliverbackDaemon({ port: 0, requireToken: true, ...opts });
  const addr = await daemon.start();
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (route, { method = 'GET', body } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { daemon, base, call };
}

test('overridePageScope=origin shares assets across uncaptured sibling paths while isolating captured pages and other origins', async (t) => {
  const origin = await startFixtureServer(t);
  const storeDir = makeTempDir('sb-origin-scope-');
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  const a = await captureSiteSnapshot(`${origin}/a`, { storeDir, useChrome: false });
  const b = await captureSiteSnapshot(`${origin}/b`, { storeDir, useChrome: false });

  // Edit shared CSS, shared hashed JS, and /a's index.html in workspace A (leave B untouched)
  const filesA = loadSnapshotFiles(a.siteKey, a.rev, storeDir);
  const cssKey = Object.keys(filesA).find((k) => !k.startsWith('.sliverback/') && k.endsWith('home.css'));
  const jsKey = Object.keys(filesA).find((k) => !k.startsWith('.sliverback/') && k.includes('app.a1b2c3d4') && k.endsWith('.js'));
  assert.ok(cssKey && jsKey, `Expected css & js files in snapshot, got: ${Object.keys(filesA).join(', ')}`);
  filesA[cssKey] = 'body { background: midnightblue; }\n';
  filesA[jsKey] = 'window.__APP = "custom";\n';
  filesA['index.html'] = filesA['index.html'].replace('<h1>Page</h1>', '<h1>Custom A</h1>');
  const pub = await materializeAndPublishPush(a.siteKey, filesA, { storeDir, daemonUrl: null });
  assert.equal(pub.ok, true);

  const d = await startDaemon(t, { storeDir, overridePageScope: 'origin' });
  const cssUrl = encodeURIComponent(`${origin}/assets/home.css`);
  const cssQueryUrl = encodeURIComponent(`${origin}/assets/home.css?v=42`);
  const jsUrl = encodeURIComponent(`${origin}/assets/app.a1b2c3d4.js`);
  const rotatedJsUrl = encodeURIComponent(`${origin}/assets/app.99ff88ee.js`);
  const page = (p) => encodeURIComponent(`${origin}${p}`);

  // 1. Captured /a gets its overrides (including HTML)
  const aHtml = await d.call(`/v1/override?url=${page('/a')}&pageUrl=${page('/a')}`);
  assert.equal(aHtml.status, 200);
  assert.match(aHtml.json.body, /Custom A/);

  // 2. Separately captured /b stays strictly isolated from A
  const bCss = await d.call(`/v1/override?url=${cssUrl}&pageUrl=${page('/b')}`);
  assert.equal(bCss.status, 404, 'Captured /b must not inherit A overrides');

  // 3. Uncaptured sibling /c inherits shared CSS, query-busted CSS, shared JS, AND bundler-hash-rotated JS!
  const cCss = await d.call(`/v1/override?url=${cssUrl}&pageUrl=${page('/c')}`);
  assert.equal(cCss.status, 200);
  assert.match(cCss.json.body, /midnightblue/);

  const cCssQuery = await d.call(`/v1/override?url=${cssQueryUrl}&pageUrl=${page('/c')}`);
  assert.equal(cCssQuery.status, 200);
  assert.match(cCssQuery.json.body, /midnightblue/);

  const cJs = await d.call(`/v1/override?url=${jsUrl}&pageUrl=${page('/c')}`);
  assert.equal(cJs.status, 200);
  assert.match(cJs.json.body, /custom/);

  const cRotated = await d.call(`/v1/override?url=${rotatedJsUrl}&pageUrl=${page('/c')}`);
  assert.equal(cRotated.status, 200);
  assert.equal(cRotated.json.hashFallback, true);
  assert.match(cRotated.json.body, /custom/);

  // 4. Even if background.js passes B's siteKey on uncaptured /c, origin fallback still finds A's shared CSS
  const cViaBKey = await d.call(`/v1/override?url=${cssUrl}&pageUrl=${page('/c')}&siteKey=${b.siteKey}`);
  assert.equal(cViaBKey.status, 200);
  assert.match(cViaBKey.json.body, /midnightblue/);

  // 5. Uncaptured sibling /c NEVER gets A's HTML body — only passthrough SRI-strip metadata
  const cHtml = await d.call(`/v1/override?url=${page('/c')}&pageUrl=${page('/c')}`);
  assert.equal(cHtml.status, 200);
  assert.equal(cHtml.json.matched, false);
  assert.ok(Array.isArray(cHtml.json.stripSriUrls) && cHtml.json.stripSriUrls.includes(`${origin}/assets/home.css`));

  // 6. Different origin NEVER receives A's overrides
  const otherOrigin = await d.call(`/v1/override?url=${cssUrl}&pageUrl=${encodeURIComponent('https://unrelated.example/c')}`);
  assert.equal(otherOrigin.status, 404);

  // 7. Live ephemeral preview (`POST /v1/preview`) travels to uncaptured /c too!
  const prevRes = await d.call('/v1/preview', {
    method: 'POST',
    body: { siteKey: a.siteKey, files: { [cssKey]: 'body { background: coral; }\n', 'src/styles/extra_preview.css': 'h1 { color: gold; }\n' } },
  });
  assert.equal(prevRes.status, 200);
  const cPreviewCss = await d.call(`/v1/override?url=${cssUrl}&pageUrl=${page('/c')}`);
  assert.equal(cPreviewCss.status, 200);
  assert.equal(cPreviewCss.json.isPreview, true);
  assert.match(cPreviewCss.json.body, /coral/);
  const cPreviewHtml = await d.call(`/v1/override?url=${page('/c')}&pageUrl=${page('/c')}`);
  assert.equal(cPreviewHtml.status, 200);
  assert.ok(cPreviewHtml.json.siteInjections?.some((s) => s.kind === 'css' && s.code.includes('gold')));
});

test('multi-route workspaces (captureAdditionalRoute) match added routes under both origin and strict scopes', async (t) => {
  const origin = await startFixtureServer(t);
  const storeDir = makeTempDir('sb-multi-route-strict-');
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  const a = await captureSiteSnapshot(`${origin}/a`, { storeDir, useChrome: false });
  const added = await captureAdditionalRoute(a.siteKey, `${origin}/settings`, { storeDir });
  assert.equal(added.ok, true);
  assert.equal(added.virtualPath, 'routes/settings.html');

  const files = loadSnapshotFiles(a.siteKey, added.rev, storeDir);
  files['routes/settings.html'] = files['routes/settings.html'].replace('Settings', 'Custom Settings');
  const pub = await materializeAndPublishPush(a.siteKey, files, { storeDir, daemonUrl: null });
  assert.equal(pub.ok, true);

  for (const scopeMode of ['strict', 'origin']) {
    const d = await startDaemon(t, { storeDir, overridePageScope: scopeMode });
    const settingsUrl = encodeURIComponent(`${origin}/settings`);
    const hit = await d.call(`/v1/override?url=${settingsUrl}&pageUrl=${settingsUrl}&siteKey=${a.siteKey}`);
    assert.equal(hit.status, 200, `Added route must match under overridePageScope=${scopeMode}`);
    assert.match(hit.json.body, /Custom Settings/);
    const manifest = await d.call(`/v1/override-manifest?siteKey=${a.siteKey}`);
    assert.ok(manifest.json.manifests[a.siteKey].routes.includes(`${origin}/settings`));
  }
});

test('new standalone CSS & JS files travel site-wide via siteInjections without duplicating on shared-bundle routes', async (t) => {
  const origin = await startFixtureServer(t);
  const storeDir = makeTempDir('sb-site-inject-');
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  // Case 1: Page with external stylesheet + script
  const a = await captureSiteSnapshot(`${origin}/a`, { storeDir, useChrome: false });
  const filesA = loadSnapshotFiles(a.siteKey, a.rev, storeDir);
  filesA['src/styles/site_theme.css'] = 'body { font-family: Georgia, serif !important; }\n';
  filesA['src/site_helper.js'] = 'window.__SITE_HELPER = true;\n';
  const pubA = await materializeAndPublishPush(a.siteKey, filesA, { storeDir, daemonUrl: null });
  assert.equal(pubA.ok, true);

  const d = await startDaemon(t, { storeDir, overridePageScope: 'origin' });
  const mf = (await d.call(`/v1/override-manifest?siteKey=${a.siteKey}`)).json.manifests[a.siteKey];
  assert.equal(mf.hasSiteInjections, true);

  const pageC = encodeURIComponent(`${origin}/other-route`);
  const patchC = await d.call(`/v1/override?url=${pageC}&pageUrl=${pageC}`);
  assert.equal(patchC.status, 200);
  assert.equal(patchC.json.matched, false);
  assert.ok(Array.isArray(patchC.json.siteInjections) && patchC.json.siteInjections.length === 2);

  // Route with DIFFERENT stylesheet + no shared JS -> both CSS and JS are injected!
  const diffRouteHtml = '<!doctype html><html><head><link rel="stylesheet" href="/assets/about.css"></head><body><h1>About</h1></body></html>';
  const rewrittenDiff = rewriteHtmlForOverrides(diffRouteHtml, patchC.json.stripSriUrls, {
    siteInjections: patchC.json.siteInjections,
  });
  assert.match(rewrittenDiff, /<style data-sliverback-site-css="1">[\s\S]*Georgia[\s\S]*<\/style>/);
  assert.match(rewrittenDiff, /<script data-sliverback-site-js="1">[\s\S]*__SITE_HELPER[\s\S]*<\/script>/);

  // Route that ALREADY loads /assets/home.css and /assets/app.a1b2c3d4.js -> ZERO duplication!
  const sharedRouteHtml = '<!doctype html><html><head><link rel="stylesheet" href="/assets/home.css"></head><body><script src="/assets/app.a1b2c3d4.js"></script></body></html>';
  const rewrittenShared = rewriteHtmlForOverrides(sharedRouteHtml, patchC.json.stripSriUrls, {
    siteInjections: patchC.json.siteInjections,
  });
  assert.doesNotMatch(rewrittenShared, /data-sliverback-site-css/);
  assert.doesNotMatch(rewrittenShared, /data-sliverback-site-js/);

  // Case 2: Bare page with NO external CSS and NO external JS -> standalone CSS is NOT dropped!
  const bareStore = makeTempDir('sb-site-inject-bare-');
  t.after(() => fs.rmSync(bareStore, { recursive: true, force: true }));
  const bare = await captureSiteSnapshot(`${origin}/bare`, { storeDir: bareStore, useChrome: false });
  const bareFiles = loadSnapshotFiles(bare.siteKey, bare.rev, bareStore);
  bareFiles['src/styles/bare_theme.css'] = 'body { background: #111; }\n';
  const barePub = await materializeAndPublishPush(bare.siteKey, bareFiles, { storeDir: bareStore, daemonUrl: null });
  assert.equal(barePub.ok, true);
  const bareDaemon = await startDaemon(t, { storeDir: bareStore, overridePageScope: 'origin' });
  const bareHtmlOv = await bareDaemon.call(`/v1/override?url=${encodeURIComponent(`${origin}/bare`)}&pageUrl=${encodeURIComponent(`${origin}/bare`)}`);
  assert.equal(bareHtmlOv.status, 200);
  assert.match(bareHtmlOv.json.body, /data-sliverback-site-css="1"/);
  assert.match(bareHtmlOv.json.body, /background: #111/);
  const bareSibling = await bareDaemon.call(`/v1/override?url=${encodeURIComponent(`${origin}/bare-2`)}&pageUrl=${encodeURIComponent(`${origin}/bare-2`)}`);
  assert.equal(bareSibling.status, 200);
  assert.ok(bareSibling.json.siteInjections?.some((s) => s.kind === 'css' && s.code.includes('#111')));
});

test('passive speculative capture never shadows edits, and privileged captureAdditionalRoute folds auth/lazy chunks into one origin workspace', async (t) => {
  const origin = await startFixtureServer(t);
  const storeDir = makeTempDir('sb-spec-and-lazy-');
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  const a = await captureSiteSnapshot(`${origin}/a`, { storeDir, useChrome: false });
  const filesA = loadSnapshotFiles(a.siteKey, a.rev, storeDir);
  const cssKey = Object.keys(filesA).find((k) => !k.startsWith('.sliverback/') && k.endsWith('home.css'));
  filesA[cssKey] = 'body { background: forestgreen; }\n';
  assert.equal((await materializeAndPublishPush(a.siteKey, filesA, { storeDir, daemonUrl: null })).ok, true);

  // Passive speculative capture on sibling /watch with zero edits must NOT block /a's overrides!
  const spec = await captureSiteSnapshot(`${origin}/watch`, { storeDir, useChrome: false, speculative: true });
  assert.equal(loadSiteHistory(spec.siteKey, storeDir).speculative, true);

  const d = await startDaemon(t, { storeDir, overridePageScope: 'origin' });
  const watchCss = await d.call(`/v1/override?url=${encodeURIComponent(`${origin}/assets/home.css`)}&pageUrl=${encodeURIComponent(`${origin}/watch`)}`);
  assert.equal(watchCss.status, 200, 'Passive speculative capture must NOT shadow active origin edits');
  assert.match(watchCss.json.body, /forestgreen/);

  // Privileged captureAdditionalRoute + dynamicScripts folds auth-gated HTML & lazy SPA chunks into workspace A
  const addRes = await d.call('/v1/routes/add', {
    method: 'POST',
    body: {
      siteKey: a.siteKey,
      url: `${origin}/dashboard`,
      privileged_snapshot: {
        url: `${origin}/dashboard`,
        html: '<!doctype html><html><body><h1>Private Dashboard</h1></body></html>',
        styles: [{ url: `${origin}/assets/dashboard.css`, code: '.dash { padding: 12px; }' }],
        scripts: [{ src: `${origin}/assets/dash.chunk.js`, code: 'window.__DASH = 1;' }],
      },
      dynamicScripts: [
        { url: `${origin}/assets/lazy-modal.chunk.js`, code: 'window.__LAZY_MODAL = 1;' },
      ],
    },
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.json.ok, true);
  assert.equal(addRes.json.virtualPath, 'routes/dashboard.html');
  const latestFiles = loadSnapshotFiles(a.siteKey, addRes.json.rev, storeDir);
  assert.match(latestFiles['routes/dashboard.html'], /Private Dashboard/);
  assert.ok(Object.keys(latestFiles).some((k) => k.includes('dashboard.css')));
  assert.ok(Object.keys(latestFiles).some((k) => k.includes('dash.chunk.js')));
  assert.ok(Object.keys(latestFiles).some((k) => k.includes('lazy-modal.chunk.js')));
});

test('one-workspace-per-origin: /v1/agents/open on a sibling path reuses the origin workspace and attaches the new route', async (t) => {
  const origin = await startFixtureServer(t);
  const storeDir = makeTempDir('sb-one-ws-origin-');
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));

  const a = await captureSiteSnapshot(`${origin}/a`, { storeDir, useChrome: false });
  const d = await startDaemon(t, { storeDir, overridePageScope: 'origin' });

  const opened = await d.call('/v1/agents/open', {
    method: 'POST',
    body: { url: `${origin}/settings`, waitMs: 500 },
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(opened.json.siteKey, a.siteKey, 'Opening sibling /settings must reuse /a origin workspace');
  assert.equal(opened.json.routeAdded, true);
  assert.equal(opened.json.routeVirtualPath, 'routes/settings.html');
  assert.ok(fs.existsSync(path.join(opened.json.workspaceDir, 'routes', 'settings.html')),
    'Attached sibling route must be synced into the Git workspace clone');
});

test('route-aware self-healing watchdog detects cross-route selector drift and produces repairs', async (t) => {
  const storeDir = makeTempDir('sb-route-drift-');
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));
  const d = await startDaemon(t, { storeDir, overridePageScope: 'origin' });

  // Route 1 (/home): `.promo-card` matches cleanly
  const r1 = await d.call('/v1/self-heal/route-telemetry', {
    method: 'POST',
    body: {
      siteKey: 'example_com',
      pageUrl: 'https://example.com/home',
      matchedSelectors: ['.promo-card'],
      zeroMatchSelectors: [],
      savedAnchors: {
        '.promo-card': { tag: 'aside', role: 'complementary', dataTestId: 'promo-banner', text: 'Sponsored offer' },
      },
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.driftedHere.length, 0);

  // Route 2 (/article): `.promo-card` zero-matches, but candidate element has matching data-testid="promo-banner"
  const r2 = await d.call('/v1/self-heal/route-telemetry', {
    method: 'POST',
    body: {
      siteKey: 'example_com',
      pageUrl: 'https://example.com/article',
      matchedSelectors: [],
      zeroMatchSelectors: ['.promo-card'],
      candidateElements: [
        { tag: 'aside', role: 'complementary', dataTestId: 'promo-banner', text: 'Sponsored offer', classes: ['article-promo'] },
      ],
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.driftedHere.length, 1);
  assert.equal(r2.json.driftedHere[0].selector, '.promo-card');
  assert.deepEqual(r2.json.driftedHere[0].matchedRoutes, ['/home']);
  assert.deepEqual(r2.json.driftedHere[0].zeroMatchRoutes, ['/article']);
  assert.ok(r2.json.healResult?.heal?.selectorRepairs?.some((rep) => rep.healed),
    'Watchdog must generate a selector repair for drifted domain selector');

  const driftStatus = await d.call('/v1/self-heal/route-drift?siteKey=example_com');
  assert.equal(driftStatus.status, 200);
  assert.equal(driftStatus.json.routesTracked, 2);
  assert.equal(driftStatus.json.driftedSelectors.length, 1);
});
