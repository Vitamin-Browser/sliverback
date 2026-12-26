/**
 * Lightweight document_start error collector for Sliverback browser extensions.
 * Captures uncaught runtime errors and unhandled promise rejections on the page into
 * `globalThis.__sliverbackPageErrors` so `sliverback tab console` and Point & Send
 * include early errors even on unmounted pages. Private/incognito tabs are excluded.
 */
(() => {
  const ext = globalThis.browser || globalThis.chrome;
  if (ext?.extension?.inIncognitoContext) return;
  if (Array.isArray(globalThis.__sliverbackPageErrors)) return;
  const errors = globalThis.__sliverbackPageErrors = [];
  const note = (text) => {
    const clean = String(text || '').trim().slice(0, 600);
    if (clean && errors.length < 50 && !errors.includes(clean)) errors.push(clean);
  };
  addEventListener('error', (e) => {
    if (e?.message) {
      const loc = e.filename ? ` (${e.filename}:${e.lineno || 0}:${e.colno || 0})` : '';
      note(`${e.message}${loc}`);
    }
  });
  addEventListener('unhandledrejection', (e) => {
    let reason = '';
    try { reason = String(e?.reason?.message || e?.reason || ''); } catch {}
    if (reason) note(`Unhandled promise rejection: ${reason}`);
  });
})();
