/**
 * Live Website Ingestor for Sliverback.
 *
 * Uses `@vitamin-browser/sourcemedic/app`'s `collectFromUrl` (headless Chromium CDP with
 * static HTTP fetch fallback) plus stylesheet extraction so any live website can be
 * mounted cleanly as a `sliverback://` Git remote.
 */

import { loadSourceMedicApp } from './sourcemedic_bridge.mjs';
import { getHtmlAssets, isAllowedAssetOrigin } from './html_assets.mjs';

export async function ingestLiveUrl(targetUrl, {
  timeoutMs = 20000,
  waitAfterLoadMs = 600,
  maxAssets = Infinity,
  browser = 'auto',
  includeHosts = [],
  includeSubdomains = true,
  fetch: customFetch,
} = {}) {
  const t0 = Date.now();
  const { collectFromUrl, findBrowserBinary } = await loadSourceMedicApp(['collectFromUrl', 'findBrowserBinary']);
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
  // Every asset that could not be captured is reported (the capture lists them as warnings).
  const warnings = [];

  for (const href of htmlAssets.styles || []) {
    if (!href) continue;
    let absUrl = '';
    try { absUrl = new URL(href, docBase).href; } catch { continue; }
    if (!isAllowedAssetOrigin(absUrl, finalUrl, { includeHosts, includeSubdomains })) continue;
    try {
      const resp = await send(absUrl, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (!resp.ok) { warnings.push({ url: absUrl, reason: `HTTP ${resp.status}` }); continue; }
      const css = await resp.text();
      stylesheets.push({ url: absUrl, code: css });
      rawAssets[absUrl] = css;
    } catch (error) { warnings.push({ url: absUrl, reason: String(error?.message || error) }); }
  }

  const modules = [];
  const scripts = [];
  const nativeFiles = [];
  const seenScriptUrls = new Set();
  for (const asset of collected.assets || []) {
    const code = String(asset.code || '');
    if (!code.trim()) continue;
    if (asset.url) {
      rawAssets[asset.url] = code;
      seenScriptUrls.add(asset.url);
    }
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

  // Also capture allowed cross-origin CDN subdomain / --include-hosts scripts that collectFromUrl skipped
  const candidateCrossOriginUrls = new Set();
  for (const sc of htmlAssets.scripts || []) {
    if (!sc.src) continue;
    try { candidateCrossOriginUrls.add(new URL(sc.src, docBase).href); } catch {}
  }
  for (const sk of collected.skipped || []) {
    if (sk?.url) candidateCrossOriginUrls.add(sk.url);
  }
  for (const absUrl of candidateCrossOriginUrls) {
    if (seenScriptUrls.has(absUrl)) continue;
    if (!isAllowedAssetOrigin(absUrl, finalUrl, { includeHosts, includeSubdomains })) continue;
    try {
      const resp = await send(absUrl, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (!resp.ok) { warnings.push({ url: absUrl, reason: `HTTP ${resp.status}` }); continue; }
      const code = await resp.text();
      if (!code.trim()) continue;
      seenScriptUrls.add(absUrl);
      rawAssets[absUrl] = code;
      const uObj = new URL(absUrl);
      const cleanName = uObj.pathname.replace(/^\/+/, '') || 'cdn_script.js';
      scripts.push({ url: absUrl, path: cleanName, inline: false, raw_code: code, sourcemap: null });
      modules.push({
        id: `${uObj.host}/${cleanName}`,
        virtualPath: `src/${cleanName}`,
        url: absUrl,
        code,
        sourcemap: null,
        isVendor: false,
      });
    } catch (error) { warnings.push({ url: absUrl, reason: String(error?.message || error) }); }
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
    warnings: [
      ...warnings,
      // Same-origin skips were fetched above; what is left (inline scripts, failed bodies) is reported.
      ...(collected.skipped || []).filter((sk) => !(sk?.url && seenScriptUrls.has(sk.url)) && sk?.reason !== 'cross_origin')
        .map((sk) => ({ url: sk.url || sk.path || '', reason: sk.reason })),
    ],
    elapsedMs: Date.now() - t0,
  };
}
