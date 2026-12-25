/**
 * Fast Indexed EasyList / uBlock Origin Network & Cosmetic Filter Engine (`src/filter_lists.mjs`).
 *
 * Parses standard ABP / EasyList / uBO filter syntax into host-bucketed & token-bucketed indexes
 * for O(1) average URL lookup, with `$badfilter` cancellation, unsupported-modifier guards
 * (`$csp`, `$redirect`, `$popup`, `$generichide`, etc.), two-part public-suffix `thirdParty()`
 * matching, and bounded generic cosmetic CSS generation.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isCruftPixel, isCruftUrl } from './ux_hygiene.mjs';

export const DEFAULT_FILTER_LISTS = Object.freeze([
  'https://easylist.to/easylist/easylist.txt',
  'https://easylist.to/easylist/easyprivacy.txt',
  'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',
  'https://secure.fanboy.co.nz/fanboy-annoyance.txt',
  'https://ublockorigin.github.io/uAssets/filters/filters.txt',
  'https://ublockorigin.github.io/uAssets/filters/privacy.txt',
  'https://ublockorigin.github.io/uAssets/filters/annoyances-cookies.txt',
  'https://ublockorigin.github.io/uAssets/filters/annoyances.txt',
]);

export const BUILTIN_FALLBACK_FILTERS = `
||googletagmanager.com^
||google-analytics.com^
||doubleclick.net^
||googlesyndication.com^
||facebook.net^
||hotjar.com^
||cookielaw.org^
||cookiebot.com^
||onetrust.com^
||didomi.io^
###global-cookie-message
##.govuk-cookie-banner
##.cookie-banner
###cookie-banner
##.cc-banner
###onetrust-banner-sdk
###CybotCookiebotDialog
##.qc-cmp2-container
`;

const SKIP_COSMETIC = /#\?#|#@\?#|:-abp-|:has\(|:has-text|:xpath|:style|:remove|:matches-css|:nth-ancestor|:upward|:watch-attr|##\^/;

const TYPE_OF = {
  script: 'script', stylesheet: 'stylesheet', image: 'image', font: 'font', media: 'media',
  xhr: 'xmlhttprequest', fetch: 'xmlhttprequest', websocket: 'websocket', eventsource: 'xmlhttprequest',
  document: 'document', subdocument: 'subdocument', ping: 'ping', other: 'other',
};

const UNSUPPORTED_OPT = /^(?:badfilter|csp(?:=.*)?|redirect(?:-rule)?(?:=.*)?|removeparam(?:=.*)?|popup|popunder|generichide|ghide|elemhide|ehide|specifichide|shide|inline-script|inline-font|webrtc|cname|all|denyallow=.*|replace=.*|uritransform=.*|header=.*|permissions=.*|method=.*|to=.*|from=.*)$/;

const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au',
  'co.jp', 'ne.jp', 'or.jp',
  'com.br', 'net.br', 'org.br',
  'co.nz', 'co.in', 'com.sg', 'com.hk', 'com.mx', 'co.kr', 'com.tw',
]);

const GENERIC_COOKIE_RE = /cookie|consent|gdpr|onetrust|cookiebot|didomi|usercentrics|qc-cmp|sp_message|truste|osano|iubenda|cc-banner|cc-window|privacy-banner/i;
const MAX_GENERIC_HIDES = 400;

const hostOf = (url) => {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
};

const registrable = (host) => {
  const h = String(host || '').replace(/\.$/, '');
  if (!h || h === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.');
  if (parts.length < 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  return TWO_PART_SUFFIXES.has(lastTwo) && parts.length >= 3 ? parts.slice(-3).join('.') : lastTwo;
};

const domainMatch = (host, domain) => {
  if (!domain.includes('*')) return host === domain || host.endsWith(`.${domain}`);
  const want = domain.split('.');
  const have = host.split('.');
  if (have.length < want.length) return false;
  const tail = have.slice(-want.length);
  return want.every((part, i) => part === '*' || part === tail[i]);
};

const isThirdParty = (url, from) => {
  const a = hostOf(url);
  const b = hostOf(from);
  if (!a || !b) return false;
  return registrable(a) !== registrable(b);
};

const escapeRe = (s) => s.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');

function extractHostKey(raw) {
  if (!raw.startsWith('||')) return null;
  const m = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?:[/:^?]|$)/i.exec(raw.slice(2));
  return m ? m[1].toLowerCase() : null;
}

function extractTokenKey(raw) {
  const tokens = raw.toLowerCase().match(/[a-z0-9]{4,}/g);
  if (!tokens?.length) return null;
  let best = tokens[0];
  for (const t of tokens) if (t.length > best.length) best = t;
  return best;
}

function patternOf(raw) {
  let p = raw;
  if (!p || p === '*' || p === '||') return null;
  let start = false;
  let host = false;
  if (p.startsWith('||')) { host = true; p = p.slice(2); }
  else if (p.startsWith('|')) { start = true; p = p.slice(1); }
  const end = p.endsWith('|');
  if (end) p = p.slice(0, -1);
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') re += '.*';
    else if (c === '^') re += '(?:[^\\w.%_-]|$)';
    else re += escapeRe(c);
  }
  try {
    return new RegExp(`${start || host ? '^' : ''}${host ? '(?:[^:/?#]+://)?(?:[^/?#]*\\.)?' : ''}${re}${end ? '$' : ''}`, 'i');
  } catch {
    return null;
  }
}

function splitOptions(text) {
  const at = text.lastIndexOf('$');
  if (at === -1) return [text, ''];
  const tail = text.slice(at + 1);
  if (!tail || /[/?#]/.test(tail.split(',')[0] ?? '')) return [text, ''];
  return [text.slice(0, at), tail];
}

function parseNet(line, badFilters) {
  let allow = false;
  let text = line;
  if (text.startsWith('@@')) { allow = true; text = text.slice(2); }
  if (!text || text.startsWith('!') || text.startsWith('[') || text.includes('##') || text.includes('#@#') || text.includes('#$#')) return null;
  if (text.startsWith('/') && text.lastIndexOf('/') > 0) return null;
  const [rawPattern, optionText] = splitOptions(text);
  const pattern = rawPattern.trim();
  const opts = optionText ? optionText.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (opts.some((o) => o.toLowerCase() === 'badfilter')) {
    const clean = opts.filter((o) => o.toLowerCase() !== 'badfilter').join(',');
    badFilters.add(`${allow ? '@@' : ''}${pattern}${clean ? `$${clean}` : ''}`);
    return null;
  }
  const types = new Set();
  const notTypes = new Set();
  let third = null;
  let domains = null;
  const notDomains = [];
  for (const opt of opts) {
    const not = opt.startsWith('~');
    const name = (not ? opt.slice(1) : opt).toLowerCase();
    if (name === 'important' || name === 'match-case') continue;
    if (name === 'third-party' || name === '3p') third = !not;
    else if (name === 'first-party' || name === '1p') third = not;
    else if (name.startsWith('domain=')) {
      domains = [];
      for (const d of name.slice(7).split('|')) {
        if (!d) continue;
        if (d.startsWith('~')) notDomains.push(d.slice(1));
        else domains.push(d);
      }
      if (!domains.length) domains = null;
    } else if (TYPE_OF[name] || /^(?:xmlhttprequest|subdocument|stylesheet|websocket|document|script|image|font|media|ping|other)$/.test(name)) {
      const normalized = TYPE_OF[name] ?? name;
      if (normalized === 'document' && !not) return null;
      (not ? notTypes : types).add(normalized);
    } else if (UNSUPPORTED_OPT.test(name)) {
      return null;
    } else {
      return null;
    }
  }
  const regex = patternOf(pattern);
  if (!regex) return null;
  const hostKey = extractHostKey(pattern);
  const tokenKey = hostKey ? null : extractTokenKey(pattern);
  return { raw: line, allow, regex, types: types.size ? types : null, notTypes, thirdParty: third, domains, notDomains, hostKey, tokenKey };
}

function parseHide(line) {
  const allow = line.includes('#@#');
  const sep = allow ? '#@#' : '##';
  const at = line.indexOf(sep);
  if (at === -1 || SKIP_COSMETIC.test(line)) return null;
  const selector = line.slice(at + sep.length).trim();
  if (!selector || selector.length > 400) return null;
  const head = line.slice(0, at);
  const domains = [];
  const notDomains = [];
  if (head) {
    for (const d of head.split(',')) {
      const name = d.trim().toLowerCase();
      if (!name) continue;
      if (name.startsWith('~')) notDomains.push(name.slice(1));
      else domains.push(name);
    }
  }
  return { selector, domains: domains.length ? domains : null, notDomains, allow };
}

function domainOk(host, domains, notDomains) {
  if (notDomains.some((d) => domainMatch(host, d))) return false;
  if (!domains) return true;
  return domains.some((d) => domainMatch(host, d));
}

function indexRules(rules) {
  const byHost = new Map();
  const byToken = new Map();
  const fallback = [];
  const push = (map, key, rule) => {
    const list = map.get(key);
    if (list) list.push(rule);
    else map.set(key, [rule]);
  };
  for (const rule of rules) {
    if (rule.hostKey) push(byHost, rule.hostKey, rule);
    else if (rule.tokenKey) push(byToken, rule.tokenKey, rule);
    else fallback.push(rule);
  }
  return { byHost, byToken, fallback };
}

function hostSuffixes(host) {
  const parts = String(host || '').split('.').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(i).join('.'));
  return out;
}

function matchIndex(index, url, urlHost, fromHost, type, third) {
  const check = (rules) => {
    if (!rules) return false;
    for (const rule of rules) {
      if (rule.types && !rule.types.has(type)) continue;
      if (rule.notTypes.has(type)) continue;
      if (rule.thirdParty !== null && rule.thirdParty !== third) continue;
      if (!domainOk(fromHost, rule.domains, rule.notDomains)) continue;
      if (rule.regex.test(url)) return true;
    }
    return false;
  };
  for (const suffix of hostSuffixes(urlHost)) {
    if (check(index.byHost.get(suffix))) return true;
  }
  if (index.byToken.size) {
    const seen = new Set();
    for (const token of url.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []) {
      if (seen.has(token)) continue;
      seen.add(token);
      if (check(index.byToken.get(token))) return true;
    }
  }
  return check(index.fallback);
}

async function fetchList(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { 'user-agent': 'sliverback' } });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > 40 ? text : null;
  } catch {
    return null;
  }
}

/**
 * Indexed EasyList / uBlock Origin network + cosmetic filter engine.
 * Set `autoLoad: true` to asynchronously fetch/cache upstream filter lists to `folder`.
 */
export class FilterEngine {
  constructor({
    folder = join(homedir(), '.sliverback', 'filters'),
    lists = DEFAULT_FILTER_LISTS,
    autoLoad = false,
    includeCruftHeuristics = true,
  } = {}) {
    this.folder = folder;
    this.lists = Array.isArray(lists) ? lists : DEFAULT_FILTER_LISTS;
    this.includeCruftHeuristics = includeCruftHeuristics;
    this.blockIndex = { byHost: new Map(), byToken: new Map(), fallback: [] };
    this.allowIndex = { byHost: new Map(), byToken: new Map(), fallback: [] };
    this.hidesByDomain = new Map();
    this.wildcardHides = [];
    this.genericHides = [];
    this._loading = null;
    this.use(BUILTIN_FALLBACK_FILTERS);
    this.ready = autoLoad ? this.load() : Promise.resolve();
  }

  /** Parse raw EasyList/uBO rules into indexed lookup structures. */
  use(raw) {
    const badFilters = new Set();
    const parsed = [];
    const hidesByDomain = new Map();
    const wildcardHides = [];
    const genericAllows = [];
    const genericPriority = [];
    const genericOther = [];
    const addDomainHide = (d, rule) => {
      if (d.includes('*')) { wildcardHides.push(rule); return; }
      const list = hidesByDomain.get(d);
      if (list) list.push(rule);
      else hidesByDomain.set(d, [rule]);
    };
    for (const line of String(raw || '').split(/\r?\n/)) {
      const text = line.trim();
      if (!text || text.startsWith('!') || text.startsWith('[')) continue;
      const hide = parseHide(text);
      if (hide) {
        if (hide.domains) {
          for (const d of hide.domains) addDomainHide(d, hide);
        } else if (hide.allow) {
          genericAllows.push(hide);
        } else if (GENERIC_COOKIE_RE.test(hide.selector)) {
          if (genericPriority.length < MAX_GENERIC_HIDES) genericPriority.push(hide);
        } else if (genericOther.length < MAX_GENERIC_HIDES) {
          genericOther.push(hide);
        }
        continue;
      }
      const net = parseNet(text, badFilters);
      if (net) parsed.push(net);
    }
    const genericHides = [
      ...genericAllows,
      ...genericPriority,
      ...genericOther.slice(0, Math.max(0, MAX_GENERIC_HIDES - genericPriority.length)),
    ];
    const blocks = [];
    const allows = [];
    for (const rule of parsed) {
      if (badFilters.has(rule.raw)) continue;
      if (rule.allow) allows.push(rule);
      else blocks.push(rule);
    }
    this.blockIndex = indexRules(blocks);
    this.allowIndex = indexRules(allows);
    this.hidesByDomain = hidesByDomain;
    this.wildcardHides = wildcardHides;
    this.genericHides = genericHides;
  }

  load() {
    return this._loading ??= this._read().catch(() => {});
  }

  async _read() {
    if (process.env.SLIVERBACK_FILTERS === 'off') return;
    await mkdir(this.folder, { recursive: true });
    const parts = await Promise.all(this.lists.map(async (url) => {
      const base = (String(url).split(/[?#]/)[0].split('/').pop() || 'list.txt').replace(/[^a-zA-Z0-9._-]/g, '_');
      const dupes = this.lists.filter((u) => (String(u).split(/[?#]/)[0].split('/').pop() || 'list.txt') === base).length > 1;
      const name = dupes || /[?#]/.test(String(url)) ? `${createHash('sha1').update(String(url)).digest('hex').slice(0, 8)}-${base}` : base;
      const filePath = join(this.folder, name);
      const cached = await readFile(filePath, 'utf8').catch(() => '');
      if (cached.length > 40) {
        void fetchList(url).then((fresh) => { if (fresh) return writeFile(filePath, fresh); }).catch(() => {});
        return cached;
      }
      const fresh = await fetchList(url);
      if (fresh) await writeFile(filePath, fresh).catch(() => {});
      return fresh ?? '';
    }));
    const raw = [BUILTIN_FALLBACK_FILTERS, ...parts].filter(Boolean).join('\n');
    if (raw.length > BUILTIN_FALLBACK_FILTERS.length) this.use(raw);
  }

  /** True when `url` (requested from `from` with resource `kind`) should be blocked. */
  blocked(url, from = '', kind = 'other') {
    if (!/^https?:/i.test(String(url || ''))) return false;
    const type = TYPE_OF[kind] ?? kind;
    const urlHost = hostOf(url);
    const fromHost = hostOf(from);
    const third = isThirdParty(url, from);
    const hit = (this.includeCruftHeuristics && (isCruftUrl(url, from) || isCruftPixel(url, from)))
      || matchIndex(this.blockIndex, url, urlHost, fromHost, type, third);
    if (!hit) return false;
    return !matchIndex(this.allowIndex, url, urlHost, fromHost, type, third);
  }

  /** Cosmetic hide selectors matching `pageUrl`, rendered as a stylesheet string. */
  css(pageUrl) {
    const host = hostOf(pageUrl);
    const hide = new Set();
    const show = new Set();
    const collect = (rules) => {
      if (!rules) return;
      for (const rule of rules) {
        if (!domainOk(host, rule.domains, rule.notDomains)) continue;
        if (rule.allow) show.add(rule.selector);
        else hide.add(rule.selector);
      }
    };
    collect(this.genericHides);
    for (const suffix of hostSuffixes(host)) collect(this.hidesByDomain.get(suffix));
    collect(this.wildcardHides);
    const kept = [...hide].filter((s) => !show.has(s));
    if (!kept.length) return '';
    const chunks = [];
    for (let i = 0; i < kept.length; i += 200) {
      chunks.push(`${kept.slice(i, i + 200).join(',')}{display:none!important;visibility:hidden!important;pointer-events:none!important}`);
    }
    return chunks.join('');
  }
}

export function createFilterEngine(opts) {
  return new FilterEngine(opts);
}
