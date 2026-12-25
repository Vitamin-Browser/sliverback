import { parse as parseHtml } from 'parse5';
import { CRUFT_HOSTS, isBootCriticalAsset, isCruftUrl } from './ux_hygiene.mjs';

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au',
  'co.jp', 'ne.jp', 'or.jp',
  'com.br', 'net.br', 'org.br',
  'co.nz', 'co.in', 'com.sg', 'com.hk', 'com.mx', 'co.kr', 'com.tw',
]);

const KNOWN_TRACKER_DOMAINS = CRUFT_HOSTS;

function isIpOrLocalhost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(':')) return true; // IPv6
  return false;
}

export function getRegistrableDomain(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h || isIpOrLocalhost(h)) return '';
  const parts = h.split('.').filter(Boolean);
  if (parts.length < 2) return '';
  const lastTwo = parts.slice(-2).join('.');
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function isKnownTrackerHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return KNOWN_TRACKER_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

/** True when `assetUrl` is a third-party tracker or cruft script relative to `pageUrl`. */
export function isThirdPartyTracker(assetUrl, pageUrl) {
  try {
    const asset = new URL(assetUrl, pageUrl);
    const page = new URL(pageUrl);
    if (isBootCriticalAsset(asset.href)) return false;
    const pageSite = getRegistrableDomain(page.hostname);
    const assetSite = getRegistrableDomain(asset.hostname);
    if (pageSite && assetSite && pageSite === assetSite) return false;
    return isKnownTrackerHost(asset.hostname) || isCruftUrl(asset.href, page.href);
  } catch {
    return false;
  }
}

export function normalizeHostPattern(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return u.port ? u.host.toLowerCase() : u.hostname.toLowerCase();
    } catch {}
  }
  s = s.replace(/\/.*$/, '');
  return s;
}

export function matchesHostPattern(urlObj, rawPattern) {
  const pat = normalizeHostPattern(rawPattern);
  if (!pat) return false;
  const hostname = urlObj.hostname.toLowerCase();
  const hostPort = urlObj.host.toLowerCase();
  if (pat === '*') return true;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  if (pat.includes(':')) {
    return hostPort === pat;
  }
  return hostname === pat;
}

/**
 * Determine whether an asset URL (JS/CSS) should be captured & mounted alongside `pageUrl`.
 *
 * Allows:
 *   1. Exact same origin (`asset.origin === page.origin`)
 *   2. Explicit `--include-hosts` entries (supports exact host, `host:port`, `*.cdn.example.com`, or full origin)
 *   3. Same-site sibling subdomains (e.g. `app.example.com` <-> `cdn.example.com`) when `includeSubdomains` is true.
 *      A site's own registrable domain stays even when that domain is also on the tracker list.
 */
export function isAllowedAssetOrigin(assetUrl, pageUrl, { includeHosts = [], includeSubdomains = true } = {}) {
  let asset;
  let page;
  try {
    asset = new URL(assetUrl, pageUrl);
    page = new URL(pageUrl);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(asset.protocol)) return false;
  if (asset.origin === page.origin) return true;

  const list = Array.isArray(includeHosts) ? includeHosts : String(includeHosts || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const pat of list) {
    if (matchesHostPattern(asset, pat)) return true;
  }

  if (includeSubdomains) {
    const pageSite = getRegistrableDomain(page.hostname);
    const assetSite = getRegistrableDomain(asset.hostname);
    // A site's own sibling hosts stay, even when that registrable domain is also on the tracker list
    // (`tiktok.com`, `hubspot.com`). Tracker skipping applies only to third-party hosts.
    if (pageSite && assetSite && pageSite === assetSite) return true;
  }

  return false;
}

/**
 * Collect unique `origin` strings (`scheme://host[:port]`) referenced by an asset map + extra URLs.
 */
export function extractOriginsFromAssetMap(assetMap = {}, extraUrls = []) {
  const origins = new Set();
  const add = (u) => {
    if (!u || typeof u !== 'string') return;
    try {
      const parsed = new URL(u);
      if (['http:', 'https:'].includes(parsed.protocol)) origins.add(parsed.origin);
    } catch {}
  };
  if (assetMap && typeof assetMap === 'object') {
    for (const key of Object.keys(assetMap)) add(key);
  }
  for (const u of extraUrls || []) add(u);
  return [...origins].sort();
}

/**
 * True for `<script type>` values browsers execute as JavaScript: absent/empty, `module`,
 * or one of the HTML spec's JavaScript MIME type essence matches (including the legacy
 * `text/javascript1.0`-`1.5` and `text/livescript`). Shared with the browser extensions' inline-script splicer.
 */
export function isJavaScriptScriptType(typeAttr = '') {
  const type = String(typeAttr || '').trim().toLowerCase().split(';')[0].trim();
  return !type || type === 'module' || /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/javascript1\.[0-5]|text\/jscript|text\/livescript)$/.test(type);
}

export function getHtmlAssets(html) {
  const found = { baseHref: null, styles: [], scripts: [], importMaps: [] };
  let inlineOrdinal = 0;
  const visit = (node) => {
    const attrs = Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
    if (node.tagName === 'base' && found.baseHref === null && attrs.href !== undefined) found.baseHref = attrs.href;
    if (node.tagName === 'link' && attrs.href && attrs.rel?.toLowerCase().split(/\s+/).includes('stylesheet')) {
      found.styles.push(attrs.href);
    }
    if (node.tagName === 'script') {
      const location = node.sourceCodeLocation;
      const code = location?.endTag ? html.slice(location.startTag.endOffset, location.endTag.startOffset) : '';
      // Native capture numbers nonempty inline elements, including non-JavaScript script types.
      const inline = attrs.src === undefined && code ? inlineOrdinal++ : null;
      const typeNorm = String(attrs.type || '').trim().toLowerCase().split(';')[0].trim();
      if (typeNorm === 'importmap' && code.trim()) {
        try {
          const parsed = JSON.parse(code);
          if (parsed && typeof parsed === 'object') found.importMaps.push(parsed);
        } catch {}
      }
      if (isJavaScriptScriptType(attrs.type) && location?.endTag) {
        const start = location.startTag.endOffset;
        const end = location.endTag.startOffset;
        const nomodule = Object.prototype.hasOwnProperty.call(attrs, 'nomodule');
        found.scripts.push({ src: attrs.src, start, end, code, inlineOrdinal: inline, ...(nomodule ? { nomodule: true } : {}) });
      }
    }
    for (const child of node.childNodes || []) visit(child);
  };
  visit(parseHtml(html, { sourceCodeLocationInfo: true }));
  return found;
}
