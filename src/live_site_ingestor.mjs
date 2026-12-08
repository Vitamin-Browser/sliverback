/**
 * Live Website Ingestor for Sliverback.
 *
 * Uses `@vitamin-browser/sourcemedic/app`'s `collectFromUrl` (headless Chromium CDP with
 * static HTTP fetch fallback) plus stylesheet extraction so any live website can be
 * mounted cleanly as a `sliverback://` Git remote.
 */

import { collectFromUrl, findBrowserBinary } from '@vitamin-browser/sourcemedic/app';
import { getHtmlAssets } from './html_assets.mjs';

export async function ingestLiveUrl(targetUrl, {
  timeoutMs = 20000,
  waitAfterLoadMs = 600,
  maxAssets = 120,
  browser = 'auto',
  fetch: customFetch,
} = {}) {
  const t0 = Date.now();
  const collected = await collectFromUrl(targetUrl, {
    maxAssets,
    browser,
    timeoutMs,
    waitAfterLoadMs,
    includeInline: true,
    ...(customFetch ? { fetch: customFetch } : {}),
  });

  const finalUrl = collected.page?.url || targetUrl;
  const html = collected.page?.html || '';
  const send = customFetch || globalThis.fetch;

  const htmlAssets = html ? getHtmlAssets(html) : { baseHref: null, styles: [], scripts: [] };
  const docBase = htmlAssets.baseHref ? new URL(htmlAssets.baseHref, finalUrl).href : finalUrl;
  const stylesheets = [];
  const rawAssets = Object.create(null);

  for (const href of htmlAssets.styles || []) {
    if (!href) continue;
    let absUrl = '';
    try { absUrl = new URL(href, docBase).href; } catch { continue; }
    try {
      const resp = await send(absUrl, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (!resp.ok) continue;
      const css = await resp.text();
      stylesheets.push({ url: absUrl, code: css });
      rawAssets[absUrl] = css;
    } catch { /* ignore unreachable stylesheet */ }
  }

  const modules = [];
  const scripts = [];
  const nativeFiles = [];
  for (const asset of collected.assets || []) {
    const code = String(asset.code || '');
    if (!code.trim()) continue;
    if (asset.url) rawAssets[asset.url] = code;
    scripts.push({
      url: asset.url || '',
      path: asset.path,
      inline: Boolean(asset.inline),
      raw_code: code,
      sourcemap: asset.sourcemap || null,
    });
    if (!asset.inline) {
      modules.push({
        id: asset.path,
        virtualPath: `src/${asset.path.replace(/^\/+/, '').replace(/^src\//, '')}`,
        url: asset.url || '',
        code,
        sourcemap: asset.sourcemap || null,
        isVendor: false,
      });
    }
  }

  let title = '';
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) title = titleMatch[1].trim();

  return {
    ok: true,
    url: targetUrl,
    finalUrl,
    title,
    html,
    capture: collected.capture || 'fetch',
    browserAvailable: Boolean(findBrowserBinary()),
    modules,
    first_party_modules: modules,
    native_files: nativeFiles,
    wasm_modules: [],
    scripts,
    stylesheets,
    rawAssets,
    wasmAssets: [],
    shadows: [],
    cssomRules: [],
    pageContext: collected.page || null,
    screenshotDataUrl: collected.screenshotDataUrl || '',
    stats: { capture: collected.capture || 'fetch', assets: modules.length, stylesheets: stylesheets.length },
    live_ui: { title, url: finalUrl },
    skipped: collected.skipped || [],
    elapsedMs: Date.now() - t0,
  };
}
