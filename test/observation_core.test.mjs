import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  COLLECT_OBSERVATION_PAGE_FN_SOURCE,
  HASHED_CSS_CLASS_PATTERNS,
  OBSERVATION_CORE_SOURCE,
  formatObservationForPrompt,
  isHashedCssClass,
} from '../src/browser_observation_collector.mjs';
import { closeAllPersistentSessions, discoverBrowserBinaries, openPersistentBrowserSession } from '../src/browser_driver.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_FILE = path.join(ROOT, 'extensions', 'shared', 'sliverback_observation_core.js');
const CORE_API = [
  'HASHED_CSS_CLASS_PATTERNS', 'SCHEMA_VERSION', 'auditPageAccessibility', 'collectBrowserObservation', 'computeAccessibleName',
  'formatObservationForPrompt', 'isHashedCssClass', 'readDiagnostics', 'readPageDiagnostics', 'safeStr',
];

const bins = discoverBrowserBinaries();
const ENGINES = [...(bins.chromium ? ['chromium'] : []), ...(bins.firefox ? ['firefox'] : [])];

// Evaluate the shared classic script the way a content script / vm test does: against a context
// whose `globalThis` is the sandbox itself.
function loadCoreIn(sandbox = {}) {
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE_FILE, 'utf8'), sandbox, { filename: CORE_FILE });
  return sandbox;
}

test('the observation core is a browser-safe classic script that publishes one frozen namespace', () => {
  const text = fs.readFileSync(CORE_FILE, 'utf8');
  assert.ok(!/^\s*(?:import|export)\s/m.test(text), 'no ES module syntax: content scripts cannot import');
  assert.ok(!/\brequire\s*\(|\bprocess\./.test(text), 'no Node APIs');

  const sandbox = loadCoreIn({});
  const core = sandbox.SliverbackObservationCore;
  assert.deepEqual(Object.keys(core).sort(), CORE_API);
  assert.ok(Object.isFrozen(core));
  assert.equal(core.SCHEMA_VERSION, 'browser_observation_v1');
  assert.equal(typeof core.collectBrowserObservation, 'function');
});

test('package.json exposes the core as `observation-core` next to `observation`', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./observation-core'], './extensions/shared/sliverback_observation_core.js');
  assert.equal(pkg.exports['./observation'], './src/browser_observation_collector.mjs');
  assert.ok(pkg.files.includes('extensions/shared/') && pkg.files.includes('src/'), 'both files ship in the package');
  assert.ok(fs.existsSync(path.join(ROOT, pkg.exports['./observation-core'])));
});

test('browser_observation_collector.mjs is an adapter over the shared core, with no second implementation', () => {
  const coreText = fs.readFileSync(CORE_FILE, 'utf8');
  assert.equal(OBSERVATION_CORE_SOURCE, coreText);
  assert.ok(COLLECT_OBSERVATION_PAGE_FN_SOURCE.includes(coreText), 'the page function embeds the core file verbatim');
  assert.match(COLLECT_OBSERVATION_PAGE_FN_SOURCE, /^\(function collectBrowserObservation\(opts\) \{/);

  const adapterText = fs.readFileSync(path.join(ROOT, 'src', 'browser_observation_collector.mjs'), 'utf8');
  assert.ok(!/getComputedStyle|querySelectorAll|getBoundingClientRect/.test(adapterText), 'DOM code lives only in the core');

  const core = loadCoreIn({}).SliverbackObservationCore;
  assert.equal(formatObservationForPrompt.toString(), core.formatObservationForPrompt.toString());
  assert.deepEqual(HASHED_CSS_CLASS_PATTERNS.map(String), [...core.HASHED_CSS_CLASS_PATTERNS].map(String));
});

test('isHashedCssClass flags CSS-in-JS hashes and keeps semantic classes', () => {
  for (const hashed of ['css-1a2b3c', '_a1b2c_', 'xab12cd3', 'sc-AbCdEf', 'Button_root__a1b2c', 'ab-0123ef', '', '  ', 'x'.repeat(49)]) {
    assert.equal(isHashedCssClass(hashed), true, `${JSON.stringify(hashed)} is hashed`);
  }
  for (const clean of ['card', 'nav-link', 'btn-primary', 'product-title']) {
    assert.equal(isHashedCssClass(clean), false, `${clean} is semantic`);
  }
});

test('formatObservationForPrompt renders route, frames, diagnostics and elements within the budget', () => {
  const obs = {
    schema_version: 'browser_observation_v1',
    route: { origin: 'https://shop.test', pathname: '/cart', hash: '#pay', title: 'Cart "A"' },
    viewport: { width: 1000, height: 700, scrollY: 40, horizontalOverflowPx: 12 },
    frames: { iframeCount: 1, shadowHostCount: 1, shadowHosts: [{ tag: 'my-widget', parts: ['inner'], innerSelectors: ['[data-testid="in"]'] }] },
    activeRuleIds: ['hide-ads'],
    visualHealth: { needs_visual_repair: true, horizontal_overflow_px: 12, contrast_failure_count: 2, invert_hack_detected: false },
    liveDiagnostics: { zeroMatchSelectors: ['.gone'], consoleErrors: ['boom'], hydrationErrors: 1 },
    elements: [
      {
        tag: 'button', role: 'button', accessibleName: 'Pay now', visible: true, interactive: true, stickyOrFixed: true, rect: [1, 2, 30, 40],
        semanticAttrs: { id: 'pay', testid: 'pay-btn', classes: ['css-abc123', 'btn'], part: 'cta', inlineStyle: 'width:3px' },
      },
      { tag: 'div', role: '', accessibleName: '', visible: false, interactive: false, inShadow: true, rect: [0, 0, 0, 0], semanticAttrs: {} },
    ],
  };
  const text = formatObservationForPrompt(obs);
  assert.equal(text, [
    'Route: https://shop.test/cart#pay | Title: "Cart \\"A\\""',
    'Viewport: 1000x700 scrollY=40 overflowX=12px | Frames: iframes=1 shadowHosts=1',
    'ShadowHosts: my-widget::part(inner){[data-testid="in"]}',
    'VisualHealth: needs_visual_repair=true overflow=12px contrastFails=2 invertHack=false',
    'Diagnostics: activeRules=[hide-ads] | zeroMatch=[.gone] | consoleErrors=1 | hydrationErrors=1',
    'Elements:',
    'button#pay.btn[role="button" data-testid="pay-btn" part="cta" style="width:3px"] (interactive,sticky) @[1,2,30x40] "Pay now"',
    'div (hidden,shadow) @[0,0,0x0]',
  ].join('\n'));
  assert.ok(formatObservationForPrompt(obs, { maxChars: 260 }).length <= 260);
  assert.equal(formatObservationForPrompt(null), '');
});

test('formatObservationForPrompt renders compact data-* attrs and deduplicates repeated siblings without starving landmarks', () => {
  const repeatedButtons = Array.from({ length: 20 }, (_, i) => ({
    tag: 'button',
    role: 'button',
    accessibleName: 'Inspect',
    visible: true,
    interactive: true,
    rect: [10, 40 + i * 30, 80, 24],
    semanticAttrs: {
      classes: ['inspect-row-btn'],
      data: { 'row-id': String(i + 1), col: 'actions', status: 'open' },
    },
  }));
  const repeatedRows = Array.from({ length: 12 }, (_, i) => ({
    tag: 'tr',
    role: 'row',
    accessibleName: `Ledger Entry ${i + 1} $${(i + 1) * 100}`,
    visible: true,
    interactive: false,
    rect: [0, 40 + i * 30, 900, 28],
    semanticAttrs: {
      classes: ['ledger-row'],
      data: { 'thread-id': `th-${i + 1}`, clutter: 'false', 'item-id': `it-${i + 1}` },
    },
  }));
  const obs = {
    schema_version: 'browser_observation_v1',
    route: { origin: 'https://ledger.test', pathname: '/inbox', hash: '', title: 'Ledger' },
    viewport: {
      width: 1024,
      height: 768,
      scrollY: 0,
      horizontalOverflowPx: 320,
      overflowingElements: [{ selector: '#ledger-scroll', overflowPx: 320, scrollWidth: 1344, clientWidth: 1024 }],
    },
    frames: {
      iframeCount: 0,
      shadowHostCount: 1,
      shadowHosts: [{ tag: 'upsell-card', hostSelector: 'upsell-card#promo-host', parts: ['cta'], innerSelectors: ['button.dismiss'] }],
    },
    activeRuleIds: [],
    visualHealth: null,
    liveDiagnostics: { zeroMatchSelectors: [], consoleErrors: [], hydrationErrors: 0 },
    elements: [
      ...repeatedButtons,
      ...repeatedRows,
      {
        tag: 'div',
        role: '',
        accessibleName: 'Ledger Scroll Area',
        visible: true,
        interactive: false,
        rect: [0, 80, 1024, 500],
        semanticAttrs: { id: 'ledger-scroll', data: { 'thread-id': 'main-thread', clutter: '0', col: 'ledger' } },
      },
      {
        tag: 'aside',
        role: 'complementary',
        accessibleName: 'Upgrade Banner',
        visible: true,
        interactive: false,
        rect: [0, 600, 1024, 80],
        semanticAttrs: { id: 'upsell-banner', data: { clutter: 'upsell' } },
      },
      {
        tag: 'div',
        role: 'dialog',
        accessibleName: 'Confirm Action',
        visible: true,
        interactive: false,
        rect: [200, 200, 400, 250],
        semanticAttrs: { testid: 'confirm-modal' },
      },
    ],
  };

  const out = formatObservationForPrompt(obs, { maxChars: 4200, maxElements: 20 });
  assert.match(out, /Overflow: #ledger-scroll\(\+320px\)/);
  assert.match(out, /ShadowHosts: upsell-card#promo-host::part\(cta\)\{button\.dismiss\}/);
  assert.match(out, /data-row-id="1"/);
  assert.match(out, /data-thread-id="th-1"/);
  assert.match(out, /data-clutter="upsell"/);
  assert.match(out, /\(and 17 more similar button\.inspect-row-btn\)/);
  assert.match(out, /\(and 9 more similar tr\.ledger-row\)/);
  // Critical landmarks & containers MUST NOT be starved out!
  assert.match(out, /div#ledger-scroll\[.*data-thread-id="main-thread"/);
  assert.match(out, /aside#upsell-banner/);
  assert.match(out, /div\[role="dialog" data-testid="confirm-modal"\]/);
  // Only 3 inspect buttons emitted, not 20
  assert.equal((out.match(/button\.inspect-row-btn/g) || []).length, 4); // 3 lines + 1 summary line
});

test('readDiagnostics / readPageDiagnostics read the page runtime, then fall back to a postMessage round trip', async () => {
  // Direct runtime API: returned as a plain clone.
  const direct = loadCoreIn({ window: { __sliverback: { getDiagnostics: () => ({ errors: ['E1'], activeRuleIds: ['r'] }) } } });
  // (objects built inside the vm context have another realm's prototypes: compare their JSON)
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(direct.SliverbackObservationCore.readDiagnostics()), { errors: ['E1'], activeRuleIds: ['r'] });
  assert.deepEqual(plain(await direct.SliverbackObservationCore.readPageDiagnostics()), { errors: ['E1'], activeRuleIds: ['r'] });

  // Isolated world without direct access: a page-world responder answers __sliverback_diag_req.
  const listeners = new Set();
  const win = {
    postMessage(msg) {
      if (!msg.__sliverback_diag_req) return;
      queueMicrotask(() => {
        for (const fn of [...listeners]) fn({ source: win, data: { __sliverback_diag_reply: true, reqId: msg.reqId, diagnostics: { errors: ['via-message'] } } });
      });
    },
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
  };
  const isolated = loadCoreIn({ window: win, setTimeout, clearTimeout });
  assert.equal(isolated.SliverbackObservationCore.readDiagnostics(), null);
  assert.deepEqual(plain(await isolated.SliverbackObservationCore.readPageDiagnostics()), { errors: ['via-message'] });
  assert.equal(listeners.size, 0, 'listener removed after the reply');

  // No responder: resolves null after the timeout and cleans up.
  const silent = loadCoreIn({ window: { postMessage() {}, addEventListener: (_t, fn) => listeners.add(fn), removeEventListener: (_t, fn) => listeners.delete(fn) }, setTimeout, clearTimeout });
  assert.equal(await silent.SliverbackObservationCore.readPageDiagnostics({ timeoutMs: 10 }), null);
  assert.equal(listeners.size, 0);
});

const FIXTURE_HTML = `<!doctype html><html><head><title>Obs "fixture"</title></head><body style="margin:0">
<header id="top" style="position:sticky;top:0;height:50px;background:#eee">Head</header>
<nav aria-label="Main"><a href="/a" class="css-abc123 nav-link">Alpha</a><a href="/b" data-testid="nav-b">Beta</a></nav>
<main>
  <h1>Title</h1>
  <section class="card" data-slot="s1" style="background:red;width:300px;height:80px"><button class="btn primary" part="x">Go</button></section>
  <label for="em">Email</label><input id="em" type="email" name="email" placeholder="you@x.com">
  <input type="hidden" name="h"><textarea aria-labelledby="lbl"></textarea><span id="lbl">Notes</span>
  <div class="promo-x" style="height:60px;width:200px">Promo</div>
  <myapp-overlay style="display:block;height:20px;width:20px">overlay</myapp-overlay>
  <div data-internal="1" id="own-ui" style="position:fixed;top:0;left:0;width:90px;height:90px">own ui</div>
  <my-widget id="mw"></my-widget><iframe></iframe>
  <div style="width:2000px;height:5px"></div>
  <button aria-hidden="true">hidden-btn</button>
</main>
<script>
  const r = document.querySelector('my-widget').attachShadow({ mode: 'open' });
  r.innerHTML = '<button part="inner" data-testid="in">Inside</button><div class="deep" style="height:50px;width:100px">D</div>';
</script></body></html>`;

function startFixtureServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FIXTURE_HTML);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

// What a content script does: run the classic file, then call the namespace it published.
const viaClassicScript = (callSource) => `${OBSERVATION_CORE_SOURCE}\n;JSON.stringify(${callSource});`;

for (const engine of ENGINES) {
  test(`[${engine}] page function and classic-script load produce the same observation; options layer product behaviour`, async (t) => {
    const site = await startFixtureServer();
    t.after(async () => {
      await closeAllPersistentSessions();
      await site.close();
    });
    const session = await openPersistentBrowserSession({ url: `${site.origin}/`, engine });

    // 1. The page function (CDP/BiDi path) and the loaded classic script (content-script path) agree.
    const snap = await session.snapshot({ maxElements: 80 });
    const obs = JSON.parse(JSON.stringify(snap.observation));
    // The page function runs the core against a throwaway namespace: the page's globals stay clean.
    assert.equal((await session.act({ action: 'eval', script: 'typeof globalThis.SliverbackObservationCore' })).result, 'undefined');
    const loaded = await session.act({
      action: 'eval',
      script: viaClassicScript('globalThis.SliverbackObservationCore.collectBrowserObservation({ maxElements: 80 })'),
    });
    assert.equal(loaded.ok, true, loaded.error);
    assert.deepEqual(JSON.parse(loaded.result), obs, 'one implementation: both entry points return the same object');
    assert.equal(snap.formattedObservation.includes('button.btn'), true);

    // 2. The schema and the semantics the implementation owns.
    assert.equal(obs.schema_version, 'browser_observation_v1');
    assert.equal(obs.route.title, 'Obs "fixture"');
    assert.equal(obs.frames.iframeCount, 1);
    assert.ok(obs.frames.shadowHostCount >= 1);
    assert.ok(obs.frames.shadowHosts.some((h) => h.tag === 'my-widget' && h.parts.includes('inner')), 'open shadow host summarized with its parts');
    assert.ok(obs.viewport.horizontalOverflowPx > 0, 'the 2000px-wide block overflows horizontally');
    const el = (pred) => obs.elements.find(pred);
    const top = el((e) => e.semanticAttrs.id === 'top');
    assert.equal(top.stickyOrFixed, true);
    assert.equal(top.role, 'banner');
    const email = el((e) => e.semanticAttrs.id === 'em');
    assert.equal(email.accessibleName, 'Email', '<label for> names the field');
    assert.equal(email.role, 'textbox');
    assert.equal(el((e) => e.tag === 'textarea').accessibleName, 'Notes', 'aria-labelledby resolves');
    const alpha = el((e) => e.accessibleName === 'Alpha');
    assert.deepEqual(alpha.semanticAttrs.classes, ['nav-link'], 'hashed css-* class dropped, semantic one kept');
    assert.ok(el((e) => e.semanticAttrs.testid === 'in' && e.inShadow), 'open shadow DOM content is reached');
    assert.equal(obs.elements.some((e) => e.accessibleName === 'hidden-btn'), false, 'aria-hidden elements skipped');
    assert.equal(obs.elements.some((e) => e.semanticAttrs.name === 'h'), false, 'type=hidden inputs skipped');
    assert.equal(el((e) => e.tag === 'section').semanticAttrs.inlineStyle, 'background:red;width:300px;height:80px');
    assert.equal(obs.visualHealth, null, 'no Sliverback runtime on the page');

    // 3. Embedder options: own UI excluded, extra hooks kept, bad selectors ignored, diagnostics injected.
    const base = JSON.parse((await session.act({
      action: 'eval',
      script: viaClassicScript('globalThis.SliverbackObservationCore.collectBrowserObservation({ maxElements: 120 })'),
    })).result);
    assert.ok(base.elements.some((e) => e.semanticAttrs.id === 'own-ui'), 'by default the fixed overlay is observed');
    assert.ok(base.elements.some((e) => e.tag === 'myapp-overlay'));
    assert.equal(base.elements.some((e) => (e.semanticAttrs.classes || []).includes('promo-x')), true, 'large container found generically');

    const opts = JSON.stringify({
      maxElements: 120,
      internalSelector: '[data-internal="1"]',
      internalTagPrefixes: ['myapp-'],
      extraSelectors: ['.promo-x', ':not([bad'],
      diagnostics: { errors: ['E1', 'E1'], zeroMatchSelectors: ['.gone'], activeRuleIds: ['rule-1'] },
    });
    const tuned = JSON.parse((await session.act({
      action: 'eval',
      script: viaClassicScript(`globalThis.SliverbackObservationCore.collectBrowserObservation(${opts})`),
    })).result);
    assert.equal(tuned.elements.some((e) => e.semanticAttrs.id === 'own-ui'), false, 'internalSelector excludes the embedder UI');
    assert.equal(tuned.elements.some((e) => e.tag === 'myapp-overlay'), false, 'internalTagPrefixes excludes the embedder host');
    assert.ok(tuned.elements.some((e) => (e.semanticAttrs.classes || []).includes('promo-x')), 'extraSelectors keep product hooks (and a bad selector does not break collection)');
    assert.deepEqual(tuned.liveDiagnostics.consoleErrors, ['E1'], 'caller-supplied diagnostics are deduped into consoleErrors');
    assert.deepEqual(tuned.liveDiagnostics.zeroMatchSelectors, ['.gone']);
    assert.deepEqual(tuned.activeRuleIds, ['rule-1']);
  });
}
