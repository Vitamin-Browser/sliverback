// The shared override-delivery engine and HTML rewrite (extensions/shared/sliverback_ext_core.js):
// one implementation used by the Firefox/Chrome extensions, Vitamin's built-in extension and the
// Node delivery paths (daemon, CDP, BiDi, MITM proxy).
import test from 'node:test';
import assert from 'node:assert/strict';
import '../extensions/shared/sliverback_ext_core.js';
import { getHtmlAssets } from '../src/html_assets.mjs';
import { rewriteHtmlForOverrides, spliceInlineScriptsIntoLiveHtml } from '../src/sliverback_daemon.mjs';

const Core = globalThis.SliverbackExtCore;
const silent = { warn() {} };

// Like Gecko's StreamFilter: write(), close() and disconnect() throw until the filter has started
// (`onstart`), and `refuseDisconnect` models a filter that will not let go of the stream.
function mockFilter({ disconnect = true, refuseDisconnect = false } = {}) {
  const f = {
    written: [], closed: false, disconnected: false, status: 'uninitialized',
    started() { if (this.status !== 'transferringdata') throw new Error('Invalid StreamFilter state: ' + this.status); },
    start() { this.status = 'transferringdata'; this.onstart?.(); },
    write(b) { this.started(); this.written.push(Buffer.from(b)); },
    close() { this.started(); this.closed = true; this.status = 'closed'; },
    output() { return Buffer.concat(this.written); },
  };
  if (disconnect) f.disconnect = function () {
    this.started();
    if (refuseDisconnect) throw new Error('disconnect refused');
    this.disconnected = true; this.status = 'disconnected';
  };
  return f;
}

// Drive one request through the engine the way Firefox does: onBeforeRequest, onHeadersReceived,
// onstart, the body in chunks, onstop.
async function deliver({ decision, details = {}, headers = [], body = Buffer.alloc(0), chunks = 2, filterOpts, engineOpts = {} }) {
  const outcomes = [];
  let filter;
  const engine = Core.createStreamFilterRewriter({
    openFilter: () => (filter = mockFilter(filterOpts)),
    decide: async () => decision,
    onOutcome: (_d, o) => outcomes.push(o),
    logger: silent,
    ...engineOpts,
  });
  const req = { requestId: 'r1', url: 'https://app.test/', type: 'main_frame', ...details };
  engine.attach(req);
  const headerResult = await engine.headersReceived({ ...req, responseHeaders: headers });
  filter.start();
  const size = Math.ceil(body.length / chunks) || 1;
  let fed = 0;
  for (; fed < body.length && !filter.closed && !filter.disconnected; fed += size) {
    filter.ondata({ data: new Uint8Array(body.subarray(fed, fed + size)).buffer });
  }
  if (!filter.closed && !filter.disconnected) await filter.onstop();
  // After disconnect() the browser delivers the rest of the body itself.
  const out = filter.disconnected ? Buffer.concat([filter.output(), body.subarray(Math.min(fed, body.length))]) : filter.output();
  return { filter, headerResult, outcomes, engine, out };
}

const PAGE = [
  '<!doctype html><html><head>',
  '<meta http-equiv="Content-Security-Policy" content="script-src \'nonce-n1\'">',
  '<script src="/app.3f9a1c2e.js" integrity="sha384-old"></script>',
  '<script src="/vendor.js" integrity="sha384-keep"></script>',
  '</head><body>',
  '<script nonce="n1">window.edited = false;</script>',
  '<script nonce="n1">window.second = 1;</script>',
  '</body></html>',
].join('');
const PATCH = {
  ok: true, hit: false, matched: false, relaxCsp: true,
  stripSriUrls: ['https://app.test/app.77be01aa.js'],
  inlinePatches: [{ index: 0, body: 'window.edited = true;', originalBody: 'window.edited = false;' }],
};

test('filter path applies an inline patch, strips SRI only for the overridden asset, and relaxes CSP', async () => {
  const { out, headerResult, outcomes, filter, engine } = await deliver({
    decision: { ov: PATCH },
    headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'Content-Security-Policy', value: "script-src 'nonce-n1'" }, { name: 'Content-Length', value: String(PAGE.length) }],
    body: Buffer.from(PAGE),
  });
  const html = out.toString('utf8');
  assert.ok(html.includes('<script nonce="n1">window.edited = true;</script>'), 'patched by originalBody, nonce kept');
  assert.ok(html.includes('<script nonce="n1">window.second = 1;</script>'));
  assert.ok(html.includes('<script src="/app.3f9a1c2e.js"></script>'), 'SRI stripped via bundler-hash stem after a redeploy');
  assert.ok(html.includes('integrity="sha384-keep"'), 'unrelated SRI kept');
  assert.ok(!/http-equiv="Content-Security-Policy"/i.test(html), 'meta CSP removed');
  assert.notDeepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 pages stay BOM-free');
  const names = headerResult.responseHeaders.map((h) => h.name.toLowerCase());
  assert.ok(!names.includes('content-security-policy') && !names.includes('content-length'));
  assert.equal(filter.closed, true);
  assert.deepEqual(outcomes.map((o) => o.kind), ['rewrite']);
  assert.equal(engine.pending.size, 0);
});

test('filter path decodes a non-UTF-8 page with its real charset and re-declares UTF-8', async () => {
  const cyrillic = Buffer.concat([
    Buffer.from('<html><head><meta charset="windows-1251"></head><body><p>'),
    Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), // "Привет"
    Buffer.from('</p><script>window.edited = false;</script></body></html>'),
  ]);
  const { out, headerResult } = await deliver({
    decision: { ov: { ...PATCH, stripSriUrls: [] } },
    headers: [{ name: 'Content-Type', value: 'text/html; charset=windows-1251' }],
    body: cyrillic,
    chunks: 3,
  });
  assert.deepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM outranks any stale charset');
  const html = out.subarray(3).toString('utf8');
  assert.match(html, /<p>Привет<\/p>/);
  assert.match(html, /window\.edited = true;/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.equal(headerResult.responseHeaders.find((h) => /^content-type$/i.test(h.name)).value, 'text/html; charset=utf-8');
});

test('an undecodable page is delivered untouched and the dropped edit is reported', async () => {
  const undeclared = Buffer.from('<html><body>caf\xe9<script>window.edited = false;</script></body></html>', 'latin1');
  const { out, outcomes, engine } = await deliver({ decision: { ov: PATCH }, headers: [{ name: 'Content-Type', value: 'text/html' }], body: undeclared });
  assert.deepEqual([...out], [...undeclared]);
  assert.deepEqual(outcomes, [{ kind: 'passthrough', reason: 'undeclared_charset', degraded: true, bytes: undeclared.length }]);
  assert.equal(engine.stats.degraded, 1);
  assert.equal(engine.stats.lastDegraded.reason, 'undeclared_charset');
});

test('a full override is written at onstart without reading the original body', async () => {
  const { out, headerResult, filter, outcomes } = await deliver({
    details: { type: 'script', url: 'https://app.test/app.js' },
    decision: { ov: { hit: true, matched: true, body: 'console.log("é");', contentType: 'application/javascript', relaxCsp: true } },
    headers: [{ name: 'Content-Type', value: 'text/javascript; charset=iso-8859-1' }, { name: 'Content-Security-Policy', value: "default-src 'self'" }],
    body: Buffer.from('original()'),
  });
  assert.equal(out.toString('utf8'), 'console.log("é");');
  assert.equal(filter.closed, true);
  assert.equal(headerResult.responseHeaders.find((h) => /^content-type$/i.test(h.name)).value, 'application/javascript; charset=utf-8');
  assert.deepEqual(outcomes.map((o) => o.kind), ['override']);
});

test('a full HTML document override loses its SRI; a script override is left alone', async () => {
  const doc = await deliver({
    decision: { ov: { hit: true, body: '<script src="/a.js" integrity="sha384-x"></script>', contentType: 'text/html', stripSri: true } },
    headers: [{ name: 'Content-Type', value: 'text/html' }],
  });
  assert.equal(doc.out.toString('utf8'), '<script src="/a.js"></script>');
  const js = await deliver({
    details: { type: 'script' },
    decision: { ov: { hit: true, body: 'x = \' integrity="a"\'', contentType: 'application/javascript', stripSri: true } },
    headers: [{ name: 'Content-Type', value: 'application/javascript' }],
  });
  assert.equal(js.out.toString('utf8'), 'x = \' integrity="a"\'');
});

test('nothing to change: the stream is handed back at header time without buffering', async () => {
  const counts = {};
  const { filter, headerResult, outcomes } = await deliver({
    decision: { ov: null },
    headers: [{ name: 'Content-Type', value: 'text/html' }, { name: 'Content-Security-Policy', value: "default-src 'self'" }],
    body: Buffer.from(PAGE),
    engineOpts: { count: (n, a) => { counts[n] = (counts[n] || 0) + a; } },
  });
  assert.deepEqual(headerResult, {}, 'CSP untouched');
  assert.equal(filter.disconnected, true);
  assert.equal(counts.bufferedBytes, undefined);
  assert.deepEqual(outcomes, [{ kind: 'passthrough', reason: 'no_override', degraded: false, bytes: 0 }]);
});

// Gecko refuses write()/disconnect() before a StreamFilter starts, and the decision usually lands in
// onHeadersReceived, before that. Handing back too early used to throw past the bookkeeping, and the
// page got its whole body but never the end of its response: it stayed "loading" forever.
test('a pass-through decided before the stream starts hands back at onstart, and the response ends', async () => {
  const { out, filter, outcomes, engine } = await deliver({
    decision: { ov: null }, headers: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from(PAGE),
  });
  assert.equal(filter.disconnected, true);
  assert.equal(out.toString('utf8'), PAGE);
  assert.deepEqual(outcomes.map((o) => [o.kind, o.reason]), [['passthrough', 'no_override']]);
  assert.equal(engine.pending.size, 0);
});

test('a filter that refuses disconnect() forwards the body and is closed at the end', async () => {
  for (const decision of [{ ov: null }, { ov: null, transformDocument: (html) => html, headInsert: () => '<script>boot()</script>' }]) {
    const { out, filter, outcomes, engine } = await deliver({
      decision, headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'Content-Length', value: String(PAGE.length) }],
      body: Buffer.from(PAGE), chunks: 3, filterOpts: { refuseDisconnect: true },
    });
    assert.equal(filter.disconnected, false);
    assert.equal(filter.closed, true, 'the page sees the end of its response');
    const expected = decision.headInsert ? PAGE.replace('<head>', '<head><script>boot()</script>') : PAGE;
    assert.equal(out.toString('utf8'), expected);
    assert.equal(outcomes.length, 1);
    assert.equal(engine.pending.size, 0);
  }
});

test('the buffer cap is a reported catastrophe line, by header and while streaming', async () => {
  const byHeader = await deliver({
    decision: { ov: PATCH },
    headers: [{ name: 'Content-Type', value: 'text/html' }, { name: 'Content-Length', value: String(Core.MAX_REWRITE_BUFFER_BYTES + 1) }],
    body: Buffer.from(PAGE),
  });
  assert.deepEqual(byHeader.headerResult, {});
  assert.equal(byHeader.out.toString('utf8'), PAGE);
  assert.equal(byHeader.engine.stats.lastDegraded.reason, 'buffer_cap');

  const streaming = await deliver({
    decision: { ov: PATCH }, headers: [{ name: 'Content-Type', value: 'text/html' }],
    body: Buffer.from(PAGE), chunks: 4, filterOpts: { disconnect: false }, engineOpts: { maxBufferBytes: 64 },
  });
  assert.equal(streaming.out.toString('utf8'), PAGE, 'everything buffered so far, then the rest, unmodified');
  assert.equal(streaming.filter.closed, true);
  assert.deepEqual(streaming.outcomes.map((o) => [o.kind, o.reason, o.degraded]), [['passthrough', 'buffer_cap', true]]);
});

test('a head-only transform streams a declared-length UTF-8 document instead of buffering it', async () => {
  const counts = {};
  const page = '<!doctype html><html><head><title>é</title></head><body>x</body></html>';
  const { out, filter, outcomes } = await deliver({
    decision: { ov: null, transformDocument: (html) => html.replace(/<head>/, '<head><script>boot()</script>'), headInsert: () => '<script>boot()</script>' },
    headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'Content-Length', value: String(Buffer.byteLength(page)) }],
    body: Buffer.from(page), chunks: 1,
    engineOpts: { count: (n, a) => { counts[n] = (counts[n] || 0) + a; } },
  });
  assert.equal(out.toString('utf8'), page.replace('<head>', '<head><script>boot()</script>'));
  assert.equal(filter.disconnected, true);
  assert.equal(counts.streamedDocuments, 1);
  assert.equal(counts.bufferedBytes, undefined);
  assert.deepEqual(outcomes.map((o) => o.kind), ['stream']);
});

test('a response that starts before its headers were seen is decided lazily', async () => {
  let filter;
  const seen = [];
  const engine = Core.createStreamFilterRewriter({
    openFilter: () => (filter = mockFilter()),
    decide: async (_d, headers) => { seen.push(headers); return { ov: { hit: true, body: 'override()' } }; },
    logger: silent,
  });
  engine.attach({ requestId: 'x', url: 'https://app.test/a.js', type: 'script' });
  filter.start();
  filter.ondata({ data: new TextEncoder().encode('orig').buffer });
  await filter.onstop();
  assert.deepEqual(seen, [null]);
  assert.equal(filter.output().toString(), 'override()');
});

// ---- One HTML rewrite for every delivery path ----

const TRICKY = [
  '<html><head><title><script>NOT_IN_TITLE</script></title>',
  '<script>A</script>',
  '<!-- <script>COMMENTED</script> -->',
  '<style>a{} /* <script>NOT_IN_STYLE</script> */</style>',
  '<noscript><script>NOT_IN_NOSCRIPT</script></noscript>',
  '<template><script>NOT_IN_TEMPLATE</script></template>',
  '<textarea><script>NOT_IN_TEXTAREA</script></textarea>',
  '<script type="application/json">{"j":1}</script>',
  '<script type="module" data-x="a>b">B</script>',
  '<script src="/x.js"></script><script>  </script>',
  '<script>C</script></head></html>',
].join('\n');

test('the extension scanner numbers inline scripts exactly like the daemon HTML parser', () => {
  const scanned = Core.findInlineScriptSlots(TRICKY);
  const parsed = getHtmlAssets(TRICKY).scripts.filter((s) => s.src === undefined && s.code.trim());
  assert.deepEqual(scanned.map((s) => s.code), ['A', 'B', 'C']);
  assert.deepEqual(scanned.map(({ start, end, code }) => ({ start, end, code })), parsed.map(({ start, end, code }) => ({ start, end, code })));
  const patches = [{ index: 1, body: 'B2' }, { index: 0, originalBody: 'C', body: 'C2' }];
  assert.equal(Core.spliceInlineScripts(TRICKY, patches), spliceInlineScriptsIntoLiveHtml(TRICKY, patches));
});

test('the daemon export and the extension core are the same rewrite', () => {
  const html = '<meta http-equiv=content-security-policy content="x"><script src="/a.js" integrity=sha384-unquoted></script><link rel=stylesheet href="/b.css" integrity="sha384-b"><script>s()</script>';
  const opts = { inlinePatches: [{ index: 0, body: 'S()' }] };
  const fromDaemon = rewriteHtmlForOverrides(html, new Set(['https://app.test/a.js']), opts);
  assert.equal(fromDaemon, Core.rewriteHtmlForOverrides(html, ['https://app.test/a.js'], opts));
  assert.equal(fromDaemon, '<script src="/a.js"></script><link rel=stylesheet href="/b.css" integrity="sha384-b"><script>S()</script>');
  assert.equal(Core.stripSriAttributes(html, ['https://app.test/a.js'], opts.inlinePatches), fromDaemon);
  assert.ok(rewriteHtmlForOverrides(html, new Set(), { stripMetaCsp: false }).includes('http-equiv=content-security-policy'));
});

// ---- Local SRI strip (overridden assets known from a manifest, no daemon lookup) ----

const ASSETS = ['https://app.test/static/app.77be01aa.js'];

test('local SRI strip streams a document, removing integrity only for overridden assets, byte-preserving', async () => {
  const page = Buffer.from('<!doctype html><head></head><body>caf\xe9<script src="/static/app.3f9a1c2e.js" integrity="sha384-old"></script><link rel="stylesheet" href="/x.css" integrity="sha384-keep"></body>', 'latin1');
  for (const chunks of [1, 3, 7, page.length]) {
    const { out, headerResult, outcomes, filter } = await deliver({
      decision: { ov: null, localSriUrls: ASSETS },
      headers: [{ name: 'Content-Type', value: 'text/html' }, { name: 'Content-Security-Policy', value: "script-src 'self'" }, { name: 'Content-Length', value: String(page.length) }],
      body: page, chunks,
    });
    assert.equal(out.toString('latin1'), page.toString('latin1').replace(' integrity="sha384-old"', ''), `chunks=${chunks}`);
    assert.deepEqual(headerResult.responseHeaders.map((h) => h.name), ['Content-Type', 'Content-Security-Policy'], 'only Content-Length dropped, CSP kept');
    assert.deepEqual(outcomes.map((o) => o.kind), ['rewrite']);
    assert.equal(filter.closed, true);
  }
});

test('local SRI strip leaves a document without a matching integrity attribute byte-identical', async () => {
  const page = Buffer.from('<html><head><script src="/vendor.js" integrity="sha384-keep"></script></head><body>é</body></html>');
  const counts = {};
  const { out, headerResult, outcomes, engine } = await deliver({
    decision: { ov: null, localSriUrls: ASSETS },
    headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
    body: page, chunks: 4,
    engineOpts: { count: (n, a) => { counts[n] = (counts[n] || 0) + a; } },
  });
  assert.deepEqual([...out], [...page]);
  assert.deepEqual(headerResult, {}, 'headers untouched');
  assert.equal(counts.bufferedBytes, undefined, 'streamed, not buffered');
  assert.deepEqual(outcomes, [{ kind: 'passthrough', reason: 'no_matching_integrity', degraded: false, bytes: page.length }]);
  assert.equal(engine.stats.degraded, 0);
});

test('a head insert and the local SRI strip stream together', async () => {
  const page = '<!doctype html><html><head><title>t</title></head><body><script src="/static/app.3f9a1c2e.js" integrity="sha384-old"></script></body></html>';
  const { out, filter, outcomes } = await deliver({
    decision: { ov: null, localSriUrls: ASSETS, transformDocument: (h) => h, headInsert: () => '<script>boot()</script>' },
    headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'Content-Length', value: String(page.length) }],
    body: Buffer.from(page), chunks: 3,
  });
  assert.equal(out.toString(), page.replace('<head>', '<head><script>boot()</script>').replace(' integrity="sha384-old"', ''));
  assert.equal(filter.closed, true);
  assert.deepEqual(outcomes.map((o) => o.kind), ['stream']);
});

test('a document with its own daemon answer ignores the local SRI list', async () => {
  const plan = Core.planDelivery({ type: 'main_frame' }, [{ name: 'Content-Type', value: 'text/html' }], { ov: PATCH, localSriUrls: ASSETS });
  assert.equal(plan.patch, true);
  assert.equal(plan.sri, null);
  const js = Core.planDelivery({ type: 'script' }, [{ name: 'Content-Type', value: 'application/javascript' }], { localSriUrls: ASSETS });
  assert.equal(js.rewrite, false, 'only HTML documents');
});
