import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  isCruftUrl,
  isCruftInline,
  isCruftMarkup,
  isWallMarkup,
  isBootCriticalAsset,
  relaxWallFlags,
  refusesCookieConsent,
  isAboutCookies,
} from '../src/ux_hygiene.mjs';
import { FilterEngine } from '../src/filter_lists.mjs';
import {
  isMutativeRequest,
  sameImageVariant,
  isAlikeSummary,
  isSettledSummary,
  recoverMojibakeBytes,
  isBotChallengePage,
} from '../src/page_adaptation.mjs';
import { getHtmlAssets, isThirdPartyTracker } from '../src/html_assets.mjs';
import { RUNTIME_JS_PATH } from '../src/runtime_bridge.mjs';

test('ux_hygiene classifies cruft URLs, inline bootstraps, walls, and boot-critical exceptions', () => {
  assert.equal(isCruftUrl('https://sdk.privacy-center.org/loader.js', 'https://news.example/'), true);
  assert.equal(isCruftUrl('https://cdn.tinypass.com/api/tinypass.min.js', 'https://news.example/'), true);
  assert.equal(isCruftUrl('https://news.example/assets/gtm-snippet.js', 'https://news.example/'), true);
  assert.equal(isCruftUrl('https://maps.googleapis.com/maps/api/js', 'https://trip.example/'), false);
  assert.equal(isCruftUrl('https://js.stripe.network/v3/', 'https://stripe.com/docs'), false);
  assert.equal(isCruftUrl('https://js.stripe.network/v3/', 'https://shop.example/'), true);
  assert.equal(isBootCriticalAsset('https://cdn.site.example/flags-a1b2c3d4.js'), true);
  assert.equal(isCruftUrl('https://cdn.site.example/flags-a1b2c3d4.js', 'https://site.example/'), false);

  assert.equal(isCruftInline('window.dataLayer = []; gtag("js", new Date());', 'https://news.example/'), true);
  assert.equal(isCruftInline('document.querySelector("#app").textContent = "hi"; gtag("event", "x");', 'https://news.example/'), false);

  assert.equal(isWallMarkup('div', (k) => (k === 'class' ? 'tp-modal paywall-gate' : null)), true);
  assert.equal(isWallMarkup('article', (k) => (k === 'class' ? 'paywall-article' : null)), false);
  assert.equal(isCruftMarkup('ytd-consent-bump-renderer', () => null), true);

  assert.equal(
    relaxWallFlags('{"paywallOff":false,"enablePaywall":true,"disableRegwall":false} data-show-paywall="true"'),
    '{"paywallOff":true,"enablePaywall":false,"disableRegwall":true} data-show-paywall="false"',
  );
});

test('multilingual necessary-only cookie refusal never matches accept-all', () => {
  for (const ok of [
    'Reject all',
    'Only necessary cookies',
    'Continue without accepting',
    'Nur technisch notwendige Cookies akzeptieren',
    'Tout refuser',
    'Rechazar todo',
    'Solo i cookie necessari',
    'Alles weigeren',
  ]) {
    assert.equal(refusesCookieConsent(ok), true, `expected refusal: ${ok}`);
  }
  for (const no of ['Accept all cookies', 'Allow all', 'Alle akzeptieren', 'Tout accepter', 'Manage settings']) {
    assert.equal(refusesCookieConsent(no), false, `must not match: ${no}`);
  }
  assert.equal(isAboutCookies('We use cookies and similar technologies (GDPR).'), true);
  assert.equal(isAboutCookies('Sign up for our newsletter'), false);
});

test('FilterEngine indexes EasyList/uBO rules, honors $badfilter, public suffixes, and cosmetic CSS', () => {
  const f = new FilterEngine({ autoLoad: false, includeCruftHeuristics: false });
  f.use([
    '||ads.example.net^$third-party',
    '||cancelled.example.net^',
    '||cancelled.example.net^$badfilter',
    '||csp-only.example.net^$csp=script-src none',
    '@@||ads.example.net/ok.js$domain=allowed.example.com',
    '##.cookie-banner',
    'example.com##.promo-box',
    'example.com#@#.cookie-banner',
  ].join('\n'));

  assert.equal(f.blocked('https://ads.example.net/a.js', 'https://news.bbc.co.uk/', 'script'), true);
  assert.equal(f.blocked('https://cdn.ads.example.net/a.js', 'https://www.ads.example.net/', 'script'), false);
  assert.equal(f.blocked('https://cancelled.example.net/a.js', 'https://site.example/', 'script'), false);
  assert.equal(f.blocked('https://csp-only.example.net/a.js', 'https://site.example/', 'script'), false);
  assert.equal(f.blocked('https://ads.example.net/ok.js', 'https://allowed.example.com/', 'script'), false);

  const css = f.css('https://www.example.com/page');
  assert.match(css, /\.promo-box/);
  assert.doesNotMatch(css, /\.cookie-banner/);
});

test('page_adaptation classifies GraphQL reads vs mutations, image variants, summaries, mojibake, and WAF pages', () => {
  assert.equal(isMutativeRequest({ method: 'GET' }), false);
  assert.equal(isMutativeRequest({ method: 'POST', body: JSON.stringify({ query: 'query GetTrips { trips { id } }' }) }), false);
  assert.equal(isMutativeRequest({ method: 'POST', body: 'query=query+Feed+%7B+items+%7B+id+%7D+%7D' }), false);
  assert.equal(isMutativeRequest({ method: 'POST', body: JSON.stringify({ query: 'mutation BookTrip { book { id } }' }) }), true);
  assert.equal(isMutativeRequest({ method: 'POST', body: JSON.stringify({ action: 'delete' }) }), true);

  assert.equal(sameImageVariant('https://img.example/p.jpg?w=400&dpr=1', 'https://img.example/p.jpg?w=800&dpr=2'), true);
  assert.equal(sameImageVariant('https://lh3.googleusercontent.com/abc=w400-h300', 'https://lh3.googleusercontent.com/abc=w800-h600'), true);
  assert.equal(sameImageVariant('https://img.example/a.jpg?w=400', 'https://img.example/b.jpg?w=400'), false);

  assert.equal(isAlikeSummary({ lines: ['A', 'B', 'C', 'D', 'E'], over: [] }, { lines: ['A', 'B', 'C', 'X'], over: [] }), true);
  assert.equal(isAlikeSummary({ lines: ['A', 'B', 'C', 'D', 'E'], over: [] }, { lines: ['A', 'B', 'C', 'D', 'E'], over: ['#modal'] }), false);
  assert.equal(isSettledSummary({ lines: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'], over: [] }, { lines: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'K'], over: [] }), true);

  const original = Buffer.from('Hello · World — Test', 'utf8');
  const misdecoded = Buffer.from(new TextDecoder('windows-1252').decode(original), 'utf8');
  assert.equal(new TextDecoder('utf8').decode(recoverMojibakeBytes(misdecoded, 'application/javascript')), 'Hello · World — Test');
  assert.deepEqual(recoverMojibakeBytes(misdecoded, 'application/javascript; charset=utf-8'), misdecoded);

  assert.equal(isBotChallengePage({ status: 403, headers: { 'content-type': 'text/html' }, body: '<html><script>challenge()</script>Just a moment...</html>' }), true);
  assert.equal(isBotChallengePage({ status: 403, headers: { 'content-type': 'text/html' }, body: `<main>${'Readable article paragraph. '.repeat(40)}</main><script>x()</script>` }), false);
});

test('html_assets extracts importMaps, marks nomodule scripts, and upgrades tracker detection', () => {
  const html = `<!doctype html><head>
    <script type="importmap">{"imports":{"app":"/assets/app.mjs"}}</script>
    <script nomodule src="/legacy.js"></script>
    <script type="module" src="/modern.js"></script>
  </head>`;
  const assets = getHtmlAssets(html);
  assert.deepEqual(assets.importMaps, [{ imports: { app: '/assets/app.mjs' } }]);
  assert.equal(assets.scripts.find((s) => s.src === '/legacy.js')?.nomodule, true);
  assert.equal(assets.scripts.find((s) => s.src === '/modern.js')?.nomodule, undefined);
  assert.equal(isThirdPartyTracker('https://cdn.didomi.io/sdk.js', 'https://news.example/'), true);
  assert.equal(isThirdPartyTracker('https://cdn.site.example/flags-deadbeef.js', 'https://other.example/'), false);
});

test('sliverback_runtime exposes blur/hide redactions, covering overlays, resilient anchors, and page summary', () => {
  const runtime = fs.readFileSync(RUNTIME_JS_PATH, 'utf8');
  const styles = new Map();
  const makeNode = (tag, attrs = {}) => {
    const attrMap = new Map(Object.entries(attrs));
    const inline = new Map();
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      localName: tag.toLowerCase(),
      id: attrs.id || '',
      textContent: attrs.text || '',
      innerText: attrs.text || '',
      children: [],
      parentNode: null,
      parentElement: null,
      getRootNode() { return document; },
      hasAttribute: (k) => attrMap.has(k),
      getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => attrMap.set(k, String(v)),
      removeAttribute: (k) => attrMap.delete(k),
      matches: () => false,
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      style: {
        getPropertyValue: (k) => inline.get(k)?.v || '',
        getPropertyPriority: (k) => inline.get(k)?.p || '',
        setProperty: (k, v, p = '') => inline.set(k, { v, p }),
        removeProperty: (k) => inline.delete(k),
      },
    };
  };
  const card = makeNode('div', { id: ':r12:', 'data-testid': 'price-card', text: '$420/night' });
  const article = makeNode('article', { id: 'main-story', text: 'Story' });
  const noop = () => {};
  const document = {
    readyState: 'complete',
    head: { appendChild: (el) => { if (el.id) styles.set(el.id, el); } },
    body: { appendChild: noop, children: [card, article], style: {}, innerText: 'Trip Planner\n$420/night', querySelectorAll: () => [] },
    documentElement: { appendChild: noop, style: {}, clientWidth: 1280, clientHeight: 800 },
    getElementById: (id) => styles.get(id) || (id === 'main-story' ? article : null),
    createElement: (tag) => makeNode(tag),
    querySelector: (sel) => (sel === '.price' ? card : null),
    querySelectorAll: (sel) => {
      if (sel === '.price') return [card];
      if (sel === 'article') return [article];
      if (sel.includes('data-testid="price-card"')) return [card];
      return [];
    },
    addEventListener: noop,
  };
  card.parentNode = document.body;
  card.parentElement = document.body;
  const sandbox = {
    window: null,
    globalThis: null,
    document,
    Element: function Element() {},
    location: { href: 'https://trip.example/', origin: 'https://trip.example', hostname: 'trip.example', pathname: '/', search: '', hash: '' },
    history: { pushState: noop, replaceState: noop },
    URL,
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(runtime, sandbox);

  const api = sandbox.__sliverback;
  assert.ok(api.capabilities.includes('privacy_blur'));
  assert.ok(api.capabilities.includes('resilient_anchors'));
  assert.equal(api.blurElement('.price'), true);
  assert.equal(card.getAttribute('data-sliverback-redacted'), 'blur');
  assert.equal(card.style.getPropertyValue('filter'), 'blur(12px)');
  assert.equal(api.unhideElement('.price'), true);
  assert.equal(card.style.getPropertyValue('filter'), '');

  // Content roots are never hidden or blurred, including in comma-separated selector lists
  api.hideElement('article, .price');
  assert.equal(article.getAttribute('data-sliverback-redacted'), null);
  assert.match(styles.get('sliverback-element-redactions').textContent, /:is\(article, \.price\):not\(html\):not\(body\):not\(article\):not\(main\):not\(\[role="main"\]\)/);
  api.unhideElement('article, .price');

  // Generated `:r12:` ID is ignored in favor of `data-testid`
  const anchor = api.anchorElement(card);
  assert.equal(anchor.id, undefined);
  assert.equal(anchor.testId, 'price-card');
  assert.equal(api.resolveAnchor(anchor), card);

  const sum = api.summarizePage();
  assert.deepEqual([...sum.lines], ['Trip Planner', '$420/night']);
});
