/**
 * Standing overlay hygiene for live pages (`src/ux_hygiene.mjs`).
 *
 * Consent banners, ad slots, and chat widgets sit on top of the page's own UX.
 * The runtime hides those overlays, leaves content roots alone, and restores
 * scrolling when an overlay locked `html`/`body`. Mixed first-party app modules
 * stay in place: hiding the overlay is enough for the page to keep working.
 */

export const CONTENT_ROOT_SELECTOR = 'html, body, article, main, [role="main"]';

const HOST = ':not(html):not(body):not(article):not(main):not([role="main"])';

export const OVERLAY_SELECTORS = [
  'ghcc-consent', 'cookie-consent', 'cookie-consent-link',
  '#ghcc', '#global-cookie-message', '#moz-consent-banner', '#siteNotice',
  '#onetrust-consent-sdk', '#onetrust-banner-sdk', '#onetrust-pc-sdk', '.onetrust-pc-dark-filter',
  '#CybotCookiebotDialog', '#CybotCookiebotDialogBodyUnderlay', '#cookie-law-info-bar', '#cookie-law-info-again',
  '[id^="sp_message_container"]', '#qc-cmp2-container', '.qc-cmp2-container',
  '#truste-consent-track', '#consent_blackbar', '#didomi-host', '#usercentrics-root', '#iubenda-cs-banner',
  '.osano-cm-window', '#osano-cm-dialog',
  '.govuk-cookie-banner', '.gem-c-cookie-banner', '.moz-consent-banner', '.consent-banner',
  '#cookie-banner', '.cookie-banner', '#cookieBanner', '.cc-banner', '#cc-banner', '.cc-window',
  '.artdeco-global-alert--cookie_consent',
  '[data-module="cookie-banner"]', '[data-testid="consent-banner"]', '[aria-label="Cookie Banner"]',
  '[data-component="ad-slot"]', '[data-testid="ad-unit"]', '[data-testid="dotcom-interstitial"]',
  '.adsbygoogle', 'ins.adsbygoogle', '[id^="div-gpt-ad"]', '[id^="google_ads_"]',
  '.ad-slot', '[class*="ad-slot"]', '[class*="AdSlot"]', '.ds-ad-slot', '.dfp-slot',
  '#intercom-container', '.intercom-lightweight-app', '#hubspot-messages-iframe-container',
  '#credential_picker_container', '#dux-privacy',
  `[class*="cookie-banner" i]${HOST}`, `[id*="cookie-banner" i]${HOST}`,
  `[class*="consent-banner" i]${HOST}`, `[id*="consent-banner" i]${HOST}`,
];

export const OVERLAY_SELECTOR = OVERLAY_SELECTORS.join(',');

export const OVERLAY_CSS = `${OVERLAY_SELECTOR}{display:none!important;visibility:hidden!important;pointer-events:none!important}`;

const CONTENT_ROOT = /^(?:html|body|article|main)$/i;
const OVERLAY_TOKEN = /(?:cookie-banner|consent-banner|cookie-consent|onetrust|cookiebot|didomi|usercentrics)/i;

/** True when this element is a consent, ad, or chat overlay the page can hide. */
export function isOverlayMarkup(name, attr = () => null) {
  const tag = String(name || '').toLowerCase();
  if (CONTENT_ROOT.test(tag) || String(attr('role') || '') === 'main') return false;
  if (['ghcc-consent', 'cookie-consent', 'cookie-consent-link'].includes(tag)) return true;
  const id = String(attr('id') || '');
  const cls = String(attr('class') || '');
  if (OVERLAY_TOKEN.test(id) || OVERLAY_TOKEN.test(cls)) return true;
  if (/(?:^|\s)(?:adsbygoogle|ad-slot|adslot|ds-ad-slot|dfp-slot)(?:\s|$)/i.test(cls)) return true;
  if ((attr('data-component') || '') === 'ad-slot') return true;
  if ((attr('data-testid') || '') === 'ad-unit' || (attr('data-testid') || '') === 'consent-banner') return true;
  if (/cookie banner/i.test(String(attr('aria-label') || ''))) return true;
  return false;
}

/** Boot-critical first-party SDKs an agent should keep even when the filename looks like flags or security. */
export function isBootCriticalAsset(url = '') {
  return /(?:^|\/)flags-[a-f0-9]+\.js(?:$|[?#])/i.test(url)
    || /secsdk_runtime_bundler/i.test(url)
    || /webmssdk/i.test(url);
}
