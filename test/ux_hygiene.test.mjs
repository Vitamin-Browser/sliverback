import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { isOverlayMarkup, isBootCriticalAsset, OVERLAY_SELECTOR } from '../src/ux_hygiene.mjs';
import { isAllowedAssetOrigin, isThirdPartyTracker } from '../src/html_assets.mjs';
import { RUNTIME_JS_PATH } from '../src/runtime_bridge.mjs';

test('overlay hygiene spares content roots and keeps boot-critical SDKs', () => {
  assert.equal(isOverlayMarkup('article', (name) => name === 'class' ? 'user-account-reg-wall--activated cookie-banner' : null), false);
  assert.equal(isOverlayMarkup('div', (name) => name === 'class' ? 'cookie-banner' : null), true);
  assert.equal(isOverlayMarkup('div', (name) => name === 'id' ? 'onetrust-banner-sdk' : null), true);
  assert.equal(isOverlayMarkup('main', (name) => name === 'class' ? 'consent-banner' : null), false);
  assert.equal(isBootCriticalAsset('https://assets.twitch.tv/assets/flags-b2e89051bdd09747bf5c.js'), true);
  assert.equal(isBootCriticalAsset('https://example.com/secsdk_runtime_bundler.js'), true);
  assert.equal(isBootCriticalAsset('https://example.com/webmssdk.js'), true);
  assert.equal(isBootCriticalAsset('https://cdn.example.com/app.js'), false);
  assert.match(OVERLAY_SELECTOR, /:not\(article\)/);
});

test('capture keeps a site\'s own sibling hosts and still skips third-party trackers', () => {
  assert.equal(isAllowedAssetOrigin('https://www.tiktok.com/app.js', 'https://shop.tiktok.com/'), true);
  assert.equal(isThirdPartyTracker('https://www.tiktok.com/app.js', 'https://shop.tiktok.com/'), false);
  assert.equal(isThirdPartyTracker('https://www.googletagmanager.com/gtag/js', 'https://shop.tiktok.com/'), true);
});

test('runtime ships overlay hygiene and behavior checks', () => {
  const runtime = fs.readFileSync(RUNTIME_JS_PATH, 'utf8');
  assert.match(runtime, /installUxHygiene/);
  assert.match(runtime, /scroll_locked/);
  assert.match(runtime, /content_root_hidden/);
  assert.match(runtime, /visible_overlays/);
  assert.match(runtime, /:not\(article\)/);
});

test('runtime overlay hygiene boots on a partial document', () => {
  const runtime = fs.readFileSync(RUNTIME_JS_PATH, 'utf8');
  const noop = () => {};
  const document = {
    readyState: 'complete',
    head: { appendChild: noop },
    body: { appendChild: noop, style: {} },
    documentElement: { appendChild: noop, style: {} },
    createElement: () => ({ setAttribute: noop, style: {}, appendChild: noop }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
  };
  const sandbox = {
    window: null,
    globalThis: null,
    document,
    location: { href: 'https://example.com/', origin: 'https://example.com', hostname: 'example.com', pathname: '/', search: '', hash: '' },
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
  assert.equal(typeof sandbox.__sliverback?.applyPlan, 'function');
});
