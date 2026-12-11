/**
 * Regression tests for the browser delivery layer hardening (CDP interceptor, Firefox BiDi interceptor,
 * Chrome attach, managed session, scoped MITM proxy, pure-Node X.509).
 *
 * Browser-backed tests use the real Chromium / Firefox found on the machine and a tiny fake daemon
 * (`/v1/status`, `/v1/events`, `/v1/override`, `/v1/telemetry`, `/v1/toggle`) so every scenario is deterministic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { discoverBrowserBinaries } from '../src/browser_driver.mjs';
import {
  attachSliverbackCdp,
  buildReloadMatcher,
  corsReflectHeaders,
  decodeHtmlBody,
  normalizeHtmlCharsetDeclarations,
} from '../src/cdp_interceptor.mjs';
import { discoverLiveChromeEndpoints, parseDevToolsActivePort, resolveChromeWsUrl } from '../src/chrome_attach.mjs';
import * as protocol from '../src/browser_protocol.mjs';
import { normalizeEngineName } from '../src/browser_protocol.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';
import { buildScopedWhitelistPacScript, createScopedMitmProxy, decodeContentEncoding, ensureLocalCa, issueHostCertificate } from '../src/scoped_mitm_proxy.mjs';
import { generateHostLeafCert, generateRootCa, validateCaPair } from '../src/x509_certs.mjs';

import { removeWithRetry, useLifoTeardown } from './teardown_helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(fn, pred = Boolean, { timeout = 10_000, interval = 80 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (pred(last)) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw new Error(`pollUntil timed out; last value: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  useLifoTeardown(t);
  t.after(() => removeWithRetry(dir));
  return dir;
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------------------------------------
// Fake Sliverback daemon + fake upstream website
// ---------------------------------------------------------------------------------------------------------

async function startFakeDaemon(t) {
  const state = {
    sites: [],
    statusCode: 200,
    overrideFn: () => null,
    telemetry: [],
    toggles: [],
    loaded: [],
    overrideCalls: [],
  };
  const sse = new Set();
  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/v1/status') {
      if (state.statusCode !== 200) { res.writeHead(state.statusCode); res.end('{}'); return; }
      json(200, { ok: true, authenticated: true, sites: state.sites });
    } else if (u.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      sse.add(res);
      req.on('close', () => sse.delete(res));
    } else if (u.pathname === '/v1/override') {
      const target = u.searchParams.get('url') || '';
      state.overrideCalls.push(target);
      const hit = state.overrideFn(target);
      if (hit) json(200, { ok: true, ...hit });
      else json(404, { ok: false, hit: false });
    } else if (u.pathname === '/v1/telemetry' && req.method === 'POST') {
      state.telemetry.push(JSON.parse((await readBody(req)) || '{}'));
      json(200, { ok: true });
    } else if (u.pathname === '/v1/toggle' && req.method === 'POST') {
      state.toggles.push(JSON.parse((await readBody(req)) || '{}'));
      json(200, { ok: true });
    } else if (u.pathname === '/v1/sites/publication-loaded' && req.method === 'POST') {
      state.loaded.push(JSON.parse((await readBody(req)) || '{}'));
      json(200, { ok: true });
    } else {
      json(404, { ok: false });
    }
  });
  const port = await listen(server);
  t.after(() => closeServer(server));
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    emit(event, data = {}) {
      for (const res of sse) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    dropStreams() { for (const res of [...sse]) { res.end(); sse.delete(res); } },
    get streams() { return sse.size; },
  };
}

async function startSite(t) {
  const hits = new Map();
  const seen = { lastHeaders: {} };
  const count = (p) => hits.set(p, (hits.get(p) || 0) + 1);
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    count(`${req.method} ${p}`);
    if (p === '/') {
      seen.lastHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="c">cookie=${req.headers.cookie}</div><script src="/app.js" integrity="sha384-INVALID"></script></body></html>`);
    } else if (p === '/latin1') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=iso-8859-1' });
      res.end(Buffer.from('<!doctype html><html><head><meta charset="iso-8859-1"></head><body><div id="c">caf\xe9</div><script src="/app.js" integrity="sha384-INVALID"></script></body></html>', 'latin1'));
    } else if (p === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('window.__app = 1;');
    } else if (p === '/api') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(req.method === 'POST' ? 'upstream-post' : 'upstream-get');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const port = await listen(server);
  t.after(() => closeServer(server));
  const origin = `http://127.0.0.1:${port}`;
  return { origin, url: `${origin}/`, port, hits: (p, method = 'GET') => hits.get(`${method} ${p}`) || 0, seen };
}

const siteRecord = (siteKey, origin, enabled = true) => ({
  siteKey,
  url: `${origin}/`,
  origin,
  assetOrigins: [origin],
  enabled,
  overrideUrls: [],
  overrideCount: 1,
});

async function launchChromium(t) {
  const bins = discoverBrowserBinaries();
  if (!bins.chromium) return null;
  const profile = tmpDir(t, 'sb-hardening-chrome-');
  const child = spawn(bins.chromium, [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`,
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    'about:blank',
  ], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const portFile = path.join(profile, 'DevToolsActivePort');
  // Chrome may be caught mid-write: accept the file only once both lines (port + ws path) are present.
  const wsUrl = await pollUntil(() => parseDevToolsActivePort(portFile)?.wsUrl || null, Boolean, { timeout: 20_000 });
  return { child, wsUrl, profile };
}

async function evalIn(ctl, sessionId, expression) {
  const res = await ctl.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  return res?.result?.value;
}

// ---------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------

test('reload matcher filters by siteKey, treats * as all known sites and refuses to guess', () => {
  const siteOrigins = new Map([
    ['a', new Set(['https://a.example'])],
    ['b', new Set(['https://b.example', 'https://cdn.b.example'])],
  ]);
  const mountedOrigins = new Set(['https://a.example']);
  const forA = buildReloadMatcher({ siteKey: 'a', mountedOrigins, siteOrigins });
  assert.equal(forA('https://a.example/page'), true);
  assert.equal(forA('https://b.example/'), false);
  assert.equal(forA('about:blank'), false);
  assert.equal(forA('chrome://settings'), false);

  // b is toggled off (not mounted any more) but its own tab must still be matched
  const forB = buildReloadMatcher({ siteKey: 'b', mountedOrigins, siteOrigins });
  assert.equal(forB('https://b.example/x'), true);
  assert.equal(forB('https://a.example/'), false);

  const all = buildReloadMatcher({ siteKey: '*', mountedOrigins, siteOrigins });
  assert.equal(all('https://a.example/'), true);
  assert.equal(all('https://unrelated.example/'), false);

  assert.equal(buildReloadMatcher({ siteKey: 'unknown', mountedOrigins, siteOrigins }), null, 'unknown site: no filter, no reload');
  assert.equal(buildReloadMatcher({ siteKey: '*', mountedOrigins: new Set(), siteOrigins: new Map() }), null, 'nothing mounted: no filter, no reload');
  const unscoped = buildReloadMatcher({ siteKey: '*', mountedOrigins: new Set(), siteOrigins: new Map(), unscoped: true });
  assert.equal(unscoped('https://anything.example/'), true);
  assert.equal(unscoped('about:blank'), false);
  assert.equal(buildReloadMatcher({ origin: 'https://a.example', mountedOrigins, siteOrigins })('https://a.example.evil.test/'), false);
});

test('HTML charset handling: header, BOM and <meta> prescan decode correctly; unknown charsets are refused', () => {
  const latin1 = Buffer.from('<html><head><meta charset="iso-8859-1"></head><body>caf\xe9</body></html>', 'latin1');
  assert.ok(decodeHtmlBody(latin1, 'text/html').text.includes('café'), 'meta prescan');
  assert.ok(decodeHtmlBody(Buffer.from('caf\xe9', 'latin1'), 'text/html; charset=ISO-8859-1').text.includes('café'), 'header');
  const sjis = Buffer.from([0x82, 0xa0]); // "あ"
  assert.equal(decodeHtmlBody(sjis, 'text/html; charset=shift_jis').text, 'あ');
  assert.equal(decodeHtmlBody(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('héllo')]), 'text/html; charset=iso-8859-1').text, 'héllo', 'BOM wins over header');
  assert.equal(decodeHtmlBody(Buffer.from('plain utf8 é'), 'text/html').text, 'plain utf8 é', 'undeclared valid UTF-8');
  assert.equal(decodeHtmlBody(Buffer.from('x'), 'text/html; charset=not-a-charset').ok, false, 'unknown charset => skip rewrite');
  assert.equal(
    normalizeHtmlCharsetDeclarations('<meta charset="iso-8859-1"><meta http-equiv="Content-Type" content="text/html; charset=windows-1251">'),
    '<meta charset="utf-8"><meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
  );
  assert.deepEqual(corsReflectHeaders('https://app.example').map((h) => h.name), ['Access-Control-Allow-Origin', 'Access-Control-Allow-Credentials', 'Vary']);
  assert.deepEqual(corsReflectHeaders('').map((h) => h.name), ['Vary']);
});

test('one implementation each: CdpConnection is the browser-protocol class (still exported from index), the PAC builder is the extension-core one', async () => {
  const index = await import('../src/index.mjs');
  const { BidiConnection } = protocol;
  assert.equal(index.CdpConnection, protocol.CdpConnection, 'src/index.mjs keeps exporting CdpConnection (re-exported shared class)');
  assert.equal(typeof BidiConnection, 'function');
  const cdp = new index.CdpConnection('ws://127.0.0.1:1/devtools/browser/x');
  await assert.rejects(cdp.send('Browser.getVersion'), (err) => err.code === 'session_closed', 'unconnected connections reject with the shared session_closed code');
  const core = (await import('../extensions/shared/sliverback_ext_core.js'), globalThis.SliverbackExtCore);
  assert.equal(buildScopedWhitelistPacScript, core.buildScopedWhitelistPacScript, 'proxy PAC builder IS the extension core function');
  const pac = buildScopedWhitelistPacScript(['A.example', 'a.example', ''], 4242);
  assert.match(pac, /shExpMatch\(host, "a\.example"\)/);
  assert.match(pac, /PROXY 127\.0\.0\.1:4242; DIRECT/);
  assert.match(pac, /host === "127\.0\.0\.1"[\s\S]*return "DIRECT"/);
});

// ---------------------------------------------------------------------------------------------------------
// X.509
// ---------------------------------------------------------------------------------------------------------

const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

function opensslSki(file) {
  const out = spawnSync('openssl', ['x509', '-in', file, '-noout', '-ext', 'subjectKeyIdentifier'], { encoding: 'utf8' }).stdout;
  return (out.match(/([0-9A-F]{2}(?::[0-9A-F]{2}){19})/i) || [])[1]?.toLowerCase() || '';
}
function opensslAki(file) {
  const out = spawnSync('openssl', ['x509', '-in', file, '-noout', '-ext', 'authorityKeyIdentifier'], { encoding: 'utf8' }).stdout;
  return (out.match(/([0-9A-F]{2}(?::[0-9A-F]{2}){19})/i) || [])[1]?.toLowerCase() || '';
}

test('x509: SKI is the RFC 5280 key hash openssl computes, and leaf AKI/issuer chain verifies', { skip: !hasOpenssl && 'openssl not installed' }, (t) => {
  const dir = tmpDir(t, 'sb-x509-');
  const ca = generateRootCa();
  fs.writeFileSync(path.join(dir, 'ca.crt'), ca.cert);
  fs.writeFileSync(path.join(dir, 'ca.key'), ca.key);

  // openssl computing `subjectKeyIdentifier=hash` over the very same key is the reference value.
  const ref = spawnSync('openssl', ['req', '-x509', '-new', '-key', path.join(dir, 'ca.key'), '-subj', '/CN=ref', '-days', '2',
    '-addext', 'subjectKeyIdentifier=hash', '-out', path.join(dir, 'ref.crt')], { encoding: 'utf8' });
  assert.equal(ref.status, 0, ref.stderr);
  assert.equal(opensslSki(path.join(dir, 'ca.crt')), opensslSki(path.join(dir, 'ref.crt')), 'CA SKI matches openssl hash of the subjectPublicKey bits');

  const leaf = generateHostLeafCert('leaf.example.test', { caKeyPem: ca.key, caCertPem: ca.cert });
  fs.writeFileSync(path.join(dir, 'leaf.crt'), leaf.cert);
  assert.equal(opensslAki(path.join(dir, 'leaf.crt')), opensslSki(path.join(dir, 'ca.crt')), 'leaf AKI == CA SKI');
  const verify = spawnSync('openssl', ['verify', '-CAfile', path.join(dir, 'ca.crt'), path.join(dir, 'leaf.crt')], { encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
});

test('x509: a CA produced elsewhere (older/openssl release) gets leaves whose AKI and issuer name match it exactly', { skip: !hasOpenssl && 'openssl not installed' }, (t) => {
  const dir = tmpDir(t, 'sb-x509-old-');
  const customSki = '0102030405060708090a0b0c0d0e0f1011121314';
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'old.key'), '-out', path.join(dir, 'old.crt'),
    '-subj', '/C=US/O=Legacy Release/CN=Legacy Sliverback CA', '-days', '3650',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-addext', `subjectKeyIdentifier=${customSki}`, '-addext', 'authorityKeyIdentifier=none'], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const leaf = generateHostLeafCert('legacy.example.test', {
    caKeyPem: fs.readFileSync(path.join(dir, 'old.key'), 'utf8'),
    caCertPem: fs.readFileSync(path.join(dir, 'old.crt'), 'utf8'),
  });
  fs.writeFileSync(path.join(dir, 'leaf.crt'), leaf.cert);
  assert.equal(opensslAki(path.join(dir, 'leaf.crt')).replaceAll(':', ''), customSki, 'AKI copied from the CA\'s real SKI extension');
  const verify = spawnSync('openssl', ['verify', '-CAfile', path.join(dir, 'old.crt'), path.join(dir, 'leaf.crt')], { encoding: 'utf8' });
  assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr} (issuer name must be copied from the CA subject)`);
});

test('x509: leaf cache re-issues before expiry; ensureLocalCa replaces expired/mismatched CAs atomically and keeps good ones', (t) => {
  const ca = generateRootCa();
  const cache = new Map();
  const first = issueHostCertificate('cache.example.test', ca, cache);
  assert.equal(issueHostCertificate('cache.example.test', ca, cache), first, 'fresh entry is served from cache');
  first.notAfter = new Date(Date.now() + 60 * 60 * 1000); // < 24h left
  const second = issueHostCertificate('cache.example.test', ca, cache);
  assert.notEqual(second, first, 'entry close to notAfter is re-issued');
  assert.ok(second.notAfter.getTime() > Date.now() + 20 * 24 * 60 * 60 * 1000);

  const dir = tmpDir(t, 'sb-ca-');
  const created = ensureLocalCa(dir);
  assert.equal(created.created, true);
  assert.equal(fs.statSync(path.join(dir, 'ca.key')).mode & 0o777, 0o600);
  const again = ensureLocalCa(dir);
  assert.equal(again.created, false);
  assert.equal(again.cert, created.cert, 'a healthy CA is never regenerated');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-') || f.endsWith('.lock')), [], 'no temp/lock files left behind');

  // expired CA => regenerated (old files kept as *.invalid-*)
  const expired = generateRootCa({ validDays: -2 });
  assert.equal(validateCaPair({ keyPem: expired.key, certPem: expired.cert }).reason, 'expired');
  fs.writeFileSync(path.join(dir, 'ca.key'), expired.key);
  fs.writeFileSync(path.join(dir, 'ca.crt'), expired.cert);
  const regen = ensureLocalCa(dir);
  assert.equal(regen.created, true);
  assert.equal(regen.regeneratedReason, 'expired');
  assert.notEqual(regen.cert, expired.cert);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('ca.crt.invalid-')));

  // key that does not belong to the cert => regenerated
  const other = generateRootCa();
  assert.equal(validateCaPair({ keyPem: other.key, certPem: regen.cert }).reason, 'key_mismatch');
  fs.writeFileSync(path.join(dir, 'ca.key'), other.key);
  const regen2 = ensureLocalCa(dir);
  assert.equal(regen2.regeneratedReason, 'key_mismatch');
  assert.equal(validateCaPair({ keyPem: regen2.key, certPem: regen2.cert }).ok, true);
});

// ---------------------------------------------------------------------------------------------------------
// Scoped MITM proxy
// ---------------------------------------------------------------------------------------------------------

function proxyRequest(proxyPort, targetUrl, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method,
      path: targetUrl,
      headers: { Host: new URL(targetUrl).host, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('aborted', () => reject(new Error('response aborted')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function controlRequest(proxyPort, pathName, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: pathName, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('proxy: a client reset while the allowlist is being resolved (allowed or refused CONNECT) never crashes the process', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-reset-');
  const proxy = createScopedMitmProxy({
    port: 0,
    caDir: path.join(dir, 'ca'),
    resolveAllowlist: async () => { await sleep(300); return ['allowed.example']; },
    allowlistTtlMs: 1,
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  for (const target of ['allowed.example:443', 'refused.example:443']) {
    const sock = net.connect(info.port, '127.0.0.1');
    await new Promise((resolve) => sock.once('connect', resolve));
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    await sleep(60);
    sock.resetAndDestroy(); // RST while the proxy is still awaiting the allowlist
  }
  await sleep(900);
  const health = await controlRequest(info.port, '/health');
  assert.equal(health.status, 200, 'proxy survived both resets');
});

test('proxy: >10MiB HTML completes (overflow chunk kept), mid-stream upstream errors terminate the client, stop() closes tunnels', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-big-');
  const BIG = 11 * 1024 * 1024;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const chunk = Buffer.alloc(64 * 1024, 'a');
      let sent = 0;
      const pump = () => {
        while (sent < BIG) {
          sent += chunk.length;
          if (!res.write(chunk)) { res.once('drain', pump); return; }
        }
        res.end('</body></html>');
      };
      res.write('<html><body>');
      pump();
    } else if (req.url === '/broken') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000000' });
      res.write(Buffer.alloc(1000, 'x'));
      setTimeout(() => res.socket.destroy(), 50);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const upPort = await listen(upstream);
  t.after(() => closeServer(upstream));
  const proxy = createScopedMitmProxy({
    port: 0,
    caDir: path.join(dir, 'ca'),
    allowlist: ['127.0.0.1'],
    enableHttpsMitm: false,
    lookupOverride: (url) => (url.endsWith('/big') ? { passthroughHtmlSriStrip: true, modifiedUrls: ['http://127.0.0.1/app.js'] } : null),
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  const big = await proxyRequest(info.port, `http://127.0.0.1:${upPort}/big`);
  assert.equal(big.status, 200);
  assert.ok(big.body.length >= BIG, `expected the whole >10MiB document, got ${big.body.length}`);
  assert.ok(big.body.subarray(big.body.length - 14).toString().includes('</body></html>'), 'tail of the document delivered');

  const broken = await proxyRequest(info.port, `http://127.0.0.1:${upPort}/broken`).then(() => 'completed', () => 'terminated');
  assert.equal(broken, 'terminated', 'truncated upstream must abort the client response instead of hanging');

  // Blind tunnels (enableHttpsMitm:false) are hijacked sockets: stop() has to destroy them.
  const echo = net.createServer((s) => s.on('data', (d) => s.write(d)));
  const echoPort = await listen(echo);
  t.after(() => closeServer(echo));
  const tunnel = net.connect(info.port, '127.0.0.1');
  await new Promise((resolve) => tunnel.once('connect', resolve));
  tunnel.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
  await new Promise((resolve) => tunnel.once('data', resolve));
  const closed = new Promise((resolve) => tunnel.once('close', resolve));
  const stopped = proxy.stop();
  const winner = await Promise.race([Promise.all([stopped, closed]).then(() => 'closed'), sleep(4000).then(() => 'hung')]);
  assert.equal(winner, 'closed', 'stop() must close open CONNECT tunnels and resolve');
});

test('proxy: overrides answer GET only, reflect CORS Origin, rewrite non-UTF-8 HTML safely, POSTs reach upstream', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-sem-');
  const upstream = http.createServer((req, res) => {
    if (req.url === '/latin1') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=iso-8859-1', 'Content-Security-Policy': "default-src 'self'" });
      res.end(Buffer.from('<html><head><meta charset="iso-8859-1"></head><body>caf\xe9 <script src="/app.js" integrity="sha384-x"></script></body></html>', 'latin1'));
    } else if (req.url === '/empty') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`upstream-${req.method.toLowerCase()}`);
    }
  });
  const upPort = await listen(upstream);
  t.after(() => closeServer(upstream));
  const base = `http://127.0.0.1:${upPort}`;
  const proxy = createScopedMitmProxy({
    port: 0,
    caDir: path.join(dir, 'ca'),
    allowlist: ['127.0.0.1'],
    enableHttpsMitm: false,
    lookupOverride: (url) => {
      if (url === `${base}/api`) return { body: 'override-body', contentType: 'text/plain' };
      if (url === `${base}/latin1` || url === `${base}/empty`) return { passthroughHtmlSriStrip: true, modifiedUrls: [`${base}/app.js`] };
      return null;
    },
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  const get = await proxyRequest(info.port, `${base}/api`, { headers: { Origin: 'https://app.example' } });
  assert.equal(get.body.toString(), 'override-body');
  assert.equal(get.headers['access-control-allow-origin'], 'https://app.example');
  assert.equal(get.headers['access-control-allow-credentials'], 'true');
  assert.match(get.headers.vary, /Origin/);
  const noOrigin = await proxyRequest(info.port, `${base}/api`);
  assert.equal(noOrigin.headers['access-control-allow-origin'], undefined);

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await proxyRequest(info.port, `${base}/api`, { method, body: method === 'DELETE' ? null : 'payload' });
    assert.equal(res.body.toString(), `upstream-${method.toLowerCase()}`, `${method} must not be answered from an override`);
  }

  const latin1 = await proxyRequest(info.port, `${base}/latin1`);
  assert.equal(latin1.headers['content-type'], 'text/html; charset=utf-8');
  const html = latin1.body.toString('utf8');
  assert.ok(html.includes('café'), `non-UTF-8 text must survive the rewrite: ${html}`);
  assert.ok(html.includes('<meta charset="utf-8">'), 'meta charset rewritten');
  assert.ok(!html.includes('integrity='), 'SRI stripped');
  assert.equal(latin1.headers['content-security-policy'], undefined);

  const empty = await proxyRequest(info.port, `${base}/empty`);
  assert.equal(empty.headers['content-length'], '0', 'empty rewritten body is framed with Content-Length: 0');
});

test('proxy: allowlist is cached, last good answer survives daemon failures, control endpoints validate Host', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-allow-');
  let calls = 0;
  let failing = false;
  const echo = net.createServer((s) => s.on('data', (d) => s.write(d)));
  const echoPort = await listen(echo);
  t.after(() => closeServer(echo));
  const proxy = createScopedMitmProxy({
    port: 0,
    caDir: path.join(dir, 'ca'),
    enableHttpsMitm: false,
    allowlistTtlMs: 250,
    resolveAllowlist: async () => {
      calls++;
      if (failing) throw new Error('daemon down');
      return ['127.0.0.1'];
    },
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  const connect = async (target) => {
    const sock = net.connect(info.port, '127.0.0.1');
    await new Promise((resolve) => sock.once('connect', resolve));
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    const first = await new Promise((resolve) => sock.once('data', (d) => resolve(d.toString())));
    sock.destroy();
    return Number(first.split(' ')[1]);
  };

  for (let i = 0; i < 5; i++) assert.equal(await connect('burst.example:443'), 403);
  assert.ok(calls <= 2, `allowlist lookups must be cached within the TTL, saw ${calls}`);
  assert.equal(await connect(`127.0.0.1:${echoPort}`), 200, 'allowlisted host tunnels');

  await sleep(350);
  failing = true;
  assert.equal(await connect(`127.0.0.1:${echoPort}`), 200, 'a daemon blip must not turn an allowlisted host into 403');
  assert.equal(await connect('other.example:443'), 403, 'hosts that were never allowlisted stay refused');

  // Host header validation on control endpoints (DNS rebinding)
  assert.equal((await controlRequest(info.port, '/pac.js', { Host: 'evil.example' })).status, 403);
  assert.equal((await controlRequest(info.port, '/health', { Host: `evil.example:${info.port}` })).status, 403);
  assert.equal((await controlRequest(info.port, '/pac.js', { Host: `127.0.0.1:${info.port}` })).status, 200);
  assert.equal((await controlRequest(info.port, '/health', { Host: `localhost:${info.port}` })).status, 200);
  assert.equal((await controlRequest(info.port, '/health', { Host: '127.0.0.1:1' })).status, 403, 'wrong port');
  const pac = await controlRequest(info.port, '/pac.js', { Host: `127.0.0.1:${info.port}` });
  assert.ok(pac.body.includes('127.0.0.1'), 'PAC still lists the last good allowlist while the daemon is down');
});

test('proxy: WebSocket upgrades are tunnelled for allowlisted hosts (ws:// absolute-form and wss:// via CONNECT)', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-ws-');
  const handshake = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n';
  const onUpgrade = (req, socket) => {
    socket.write(handshake);
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
    socket.on('end', () => socket.end()); // http server sockets are half-open; close like a real WebSocket server would
    socket.on('error', () => {});
  };
  const plain = http.createServer();
  plain.on('upgrade', onUpgrade);
  const plainPort = await listen(plain);
  t.after(() => closeServer(plain));

  const upCa = ensureLocalCa(path.join(dir, 'up-ca'));
  const upLeaf = issueHostCertificate('127.0.0.1', upCa);
  const secure = https.createServer({ key: upLeaf.key, cert: upLeaf.cert });
  secure.on('upgrade', onUpgrade);
  const securePort = await listen(secure);
  t.after(() => closeServer(secure));

  const proxy = createScopedMitmProxy({
    port: 0,
    caDir: path.join(dir, 'ca'),
    allowlist: ['127.0.0.1'],
    upstreamTlsRejectUnauthorized: false,
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  const upgradeRequest = (target, hostHeader) => `GET ${target} HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
  const readUntil = (sock, marker) => new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString('latin1');
      if (buf.includes(marker)) { sock.off('data', onData); resolve(buf); }
    };
    sock.on('data', onData);
    sock.once('error', reject);
  });

  // 1. ws:// absolute-form request to the proxy
  const ws1 = net.connect(info.port, '127.0.0.1');
  await new Promise((resolve) => ws1.once('connect', resolve));
  ws1.write(upgradeRequest(`ws://127.0.0.1:${plainPort}/socket`, `127.0.0.1:${plainPort}`));
  assert.match(await readUntil(ws1, '\r\n\r\n'), /^HTTP\/1\.1 101/);
  ws1.write('ping');
  assert.ok((await readUntil(ws1, 'echo:ping')).includes('echo:ping'));
  ws1.destroy();

  // 2. wss:// = CONNECT + MITM TLS + upgrade inside the tunnel
  const caCert = fs.readFileSync(info.caCertPath, 'utf8');
  const tunnel = net.connect(info.port, '127.0.0.1');
  await new Promise((resolve) => tunnel.once('connect', resolve));
  tunnel.write(`CONNECT 127.0.0.1:${securePort} HTTP/1.1\r\nHost: 127.0.0.1:${securePort}\r\n\r\n`);
  assert.match(await readUntil(tunnel, '\r\n\r\n'), /^HTTP\/1\.1 200/);
  const tlsSock = tls.connect({ socket: tunnel, ca: caCert, servername: undefined, checkServerIdentity: () => undefined });
  await new Promise((resolve, reject) => { tlsSock.once('secureConnect', resolve); tlsSock.once('error', reject); });
  tlsSock.write(upgradeRequest('/socket', `127.0.0.1:${securePort}`));
  assert.match(await readUntil(tlsSock, '\r\n\r\n'), /^HTTP\/1\.1 101/);
  tlsSock.write('pong');
  assert.ok((await readUntil(tlsSock, 'echo:pong')).includes('echo:pong'));
  tlsSock.destroy();

  // 3. non-allowlisted hosts are refused
  const refused = net.connect(info.port, '127.0.0.1');
  await new Promise((resolve) => refused.once('connect', resolve));
  refused.write(upgradeRequest('ws://not-allowed.example/socket', 'not-allowed.example'));
  assert.match(await readUntil(refused, '\r\n'), /^HTTP\/1\.1 403/);
  refused.destroy();
});

test('proxy: compressed HTML is inflated before rewriting; unknown encodings pass through untouched', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-gzip-');
  const html = '<html><head><script src="/app.js" integrity="sha384-abc" crossorigin="anonymous"></script></head><body>gz-marker</body></html>';
  const upstream = http.createServer((req, res) => {
    if (req.url === '/gz') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync(html));
    } else if (req.url === '/br') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'br' });
      res.end(zlib.brotliCompressSync(html));
    } else if (req.url === '/zstd') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'x-unknown' });
      res.end(Buffer.from('opaque-bytes'));
    } else { res.writeHead(404); res.end(); }
  });
  const upPort = await listen(upstream);
  t.after(() => closeServer(upstream));
  const origin = `http://127.0.0.1:${upPort}`;
  const proxy = createScopedMitmProxy({
    port: 0,
    caDir: path.join(dir, 'ca'),
    allowlist: ['127.0.0.1'],
    lookupOverride: (url) => (url.endsWith('/app.js') ? null : { passthroughHtmlSriStrip: true, modifiedUrls: [`${origin}/app.js`] }),
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());
  const viaProxy = (p) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: `${origin}${p}`, headers: { Host: `127.0.0.1:${upPort}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  for (const p of ['/gz', '/br']) {
    const r = await viaProxy(p);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined, `${p}: served decoded`);
    const text = r.body.toString('utf8');
    assert.match(text, /gz-marker/, `${p}: body is readable HTML`);
    assert.doesNotMatch(text, /integrity=/, `${p}: SRI stripped for the modified script`);
  }
  const opaque = await viaProxy('/zstd');
  assert.equal(opaque.headers['content-encoding'], 'x-unknown');
  assert.equal(opaque.body.toString('utf8'), 'opaque-bytes');

  assert.deepEqual(decodeContentEncoding(Buffer.from('x'), 'identity'), { ok: true, body: Buffer.from('x') });
  assert.equal(decodeContentEncoding(zlib.deflateSync('d'), 'deflate').body.toString(), 'd');
  assert.equal(decodeContentEncoding(zlib.deflateRawSync('r'), 'deflate').body.toString(), 'r');
  assert.equal(decodeContentEncoding(Buffer.from('not gzip'), 'gzip').ok, false);
});

test('proxy: a refused WebSocket upgrade with a chunked body reaches the client intact', async (t) => {
  const dir = tmpDir(t, 'sb-proxy-ws-refused-');
  const upstream = http.createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'text/plain' }); // no Content-Length: Node sends chunked
    res.write('not ');
    res.end('authorized');
  });
  // No 'upgrade' listener: Node answers the upgrade request with this ordinary response.
  const upPort = await listen(upstream);
  t.after(() => closeServer(upstream));
  const proxy = createScopedMitmProxy({ port: 0, caDir: path.join(dir, 'ca'), allowlist: ['127.0.0.1'] });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  const sock = net.connect(info.port, '127.0.0.1');
  await new Promise((resolve) => sock.once('connect', resolve));
  sock.write(`GET ws://127.0.0.1:${upPort}/socket HTTP/1.1\r\nHost: 127.0.0.1:${upPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const raw = await new Promise((resolve, reject) => {
    let buf = '';
    sock.on('data', (d) => { buf += d.toString('latin1'); });
    sock.once('close', () => resolve(buf));
    sock.once('error', reject);
  });
  const [head, body] = raw.split('\r\n\r\n');
  assert.match(head, /^HTTP\/1\.1 401/);
  assert.doesNotMatch(head, /transfer-encoding/i, 'the de-chunked body must not be labelled chunked');
  assert.match(head, /^Connection: close$/mi);
  assert.equal(body, 'not authorized');
});

test('protocol: a malformed WebSocket URL rejects with ws_connect_failed instead of a bare TypeError', async () => {
  const conn = new protocol.CdpConnection('ws://127.0.0.1:9222undefined');
  await assert.rejects(conn.connect(500), (err) => err.code === 'ws_connect_failed');
});

// ---------------------------------------------------------------------------------------------------------
// chrome_attach / managed_session
// ---------------------------------------------------------------------------------------------------------

test('attach: stale DevToolsActivePort files are ignored, IPv6 loopback accepted, non-loopback CDP URLs refused', async (t) => {
  const dir = tmpDir(t, 'sb-attach-');
  // a port nobody listens on
  const probe = net.createServer();
  const deadPort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${deadPort}\n/devtools/browser/stale-id\n`);
  assert.deepEqual(await discoverLiveChromeEndpoints({ userDataDir: dir }), [], 'stale file => not live');
  await assert.rejects(resolveChromeWsUrl({ userDataDir: dir }), (err) => err.code === 'chrome_not_discoverable');

  const live = net.createServer((s) => s.destroy());
  const livePort = await listen(live);
  t.after(() => closeServer(live));
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${livePort}\n/devtools/browser/live-id\n`);
  const found = await resolveChromeWsUrl({ userDataDir: dir });
  assert.equal(found.source, 'devtools_active_port');
  assert.equal(found.wsUrl, `ws://127.0.0.1:${livePort}/devtools/browser/live-id`);

  assert.equal((await resolveChromeWsUrl({ wsUrl: 'ws://[::1]:9222/devtools/browser/x' })).wsUrl, 'ws://[::1]:9222/devtools/browser/x');
  await assert.rejects(resolveChromeWsUrl({ wsUrl: 'ws://example.com:9222/devtools/browser/x' }), /non-loopback/);
  await assert.rejects(resolveChromeWsUrl({ wsUrl: 'ws://[2001:db8::1]:9222/devtools/browser/x' }), /non-loopback/);

  // /json/version answering with a non-loopback debugger URL must not redirect us off-box
  const evil = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ Browser: 'Chrome/999', webSocketDebuggerUrl: 'ws://attacker.example:9222/devtools/browser/x' }));
  });
  const evilPort = await listen(evil);
  t.after(() => closeServer(evil));
  await assert.rejects(resolveChromeWsUrl({ port: evilPort }), /non-loopback/);
});

test('managed session: engine aliases normalise, bogus engines fail before touching disk, instant browser exit explains the profile clash', async (t) => {
  assert.equal(normalizeEngineName('Chrome'), 'chromium');
  assert.equal(normalizeEngineName('google-chrome'), 'chromium');
  assert.equal(normalizeEngineName('ff'), 'firefox');
  assert.equal(normalizeEngineName(''), 'auto');
  assert.equal(normalizeEngineName('Edge'), 'chromium');
  assert.equal(normalizeEngineName('netscape'), 'netscape', 'the shared helper passes unknown names through; the managed session rejects them');

  const store = tmpDir(t, 'sb-managed-');
  await assert.rejects(openManagedBrowser({ engine: 'netscape', storeDir: store }), /Unsupported browser engine/);
  assert.equal(fs.existsSync(path.join(store, 'profiles')), false, 'no profile dir for an unsupported engine');

  const savedChrome = process.env.CHROME_BIN;
  t.after(() => { if (savedChrome === undefined) delete process.env.CHROME_BIN; else process.env.CHROME_BIN = savedChrome; });

  // CHROME_BIN pointing nowhere: the error says how to fix it
  process.env.CHROME_BIN = path.join(store, 'does-not-exist');
  await assert.rejects(openManagedBrowser({ engine: 'chrome', storeDir: store }), /CHROME_BIN/);

  // A browser that hands off to an already-running instance and exits immediately (profile in use)
  const stub = path.join(store, 'chrome-stub.sh');
  fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  process.env.CHROME_BIN = stub;
  const started = Date.now();
  await assert.rejects(
    openManagedBrowser({ engine: 'chrome', headless: true, storeDir: store }),
    /exited before it was ready[\s\S]*profile may be in use by another browser window[\s\S]*--profile <dir>/,
  );
  assert.ok(Date.now() - started < 8000, 'fails fast instead of waiting for the 15s generic timeout');
});

// ---------------------------------------------------------------------------------------------------------
// CDP (real Chromium + fake daemon)
// ---------------------------------------------------------------------------------------------------------

test('CDP: reloads follow the event siteKey; disabling the last site / status blips / unknown sites never reload unrelated tabs; one session per page', { timeout: 120_000 }, async (t) => {
  const chrome = await launchChromium(t);
  if (!chrome) { t.skip('no Chromium installed'); return; }
  const daemon = await startFakeDaemon(t);
  const siteA = await startSite(t);
  const siteB = await startSite(t);
  const siteC = await startSite(t); // never mounted
  daemon.state.sites = [siteRecord('site-a', siteA.origin), siteRecord('site-b', siteB.origin)];

  const ctl = await attachSliverbackCdp({ wsUrl: chrome.wsUrl, daemonUrl: daemon.url, daemonToken: 'tok' });
  t.after(() => ctl.close());
  assert.deepEqual(ctl.mountedOrigins.sort(), [siteA.origin, siteB.origin].sort());

  const tabA = await ctl.openTab(siteA.url);
  const tabB = await ctl.openTab(siteB.url);
  const tabC = await ctl.openTab(siteC.url);
  await pollUntil(() => [siteA, siteB, siteC].every((s) => s.hits('/') === 1));

  // --- one armed session per page (auto-attach vs explicit attach) ---
  const { targetInfos } = await ctl.cdp.send('Target.getTargets');
  const pages = targetInfos.filter((x) => x.type === 'page');
  const armedPages = ctl.listTargets().filter((x) => x.type === 'page');
  assert.equal(new Set(armedPages.map((x) => x.targetId)).size, armedPages.length, 'no target has two sessions');
  assert.equal(armedPages.length, pages.length, 'every page armed exactly once');
  assert.notEqual(tabA.sessionId, tabB.sessionId);

  await pollUntil(() => daemon.streams >= 1);

  // --- push to site A reloads A only ---
  daemon.emit('push_published', { siteKey: 'site-a', publicationId: 'p1' });
  await pollUntil(() => siteA.hits('/') === 2);
  await sleep(500);
  assert.equal(siteB.hits('/'), 1, 'push to A must not reload B');
  assert.equal(siteC.hits('/'), 1, 'unmounted tab untouched');
  assert.ok(daemon.state.loaded.some((l) => l.siteKey === 'site-a' && l.reloaded === 1), 'publication-loaded ack sent for site-a');

  // --- siteKey '*' => every mounted site, still not the unmounted one ---
  daemon.emit('preview_cleared', { siteKey: '*' });
  await pollUntil(() => siteA.hits('/') === 3 && siteB.hits('/') === 2);
  await sleep(500);
  assert.equal(siteC.hits('/'), 1);

  // --- the last mounted site gets disabled: only its own tab reloads (it must also come back un-overridden) ---
  daemon.state.sites = [siteRecord('site-a', siteA.origin, false)];
  daemon.emit('site_toggled', { siteKey: 'site-a', enabled: false });
  await pollUntil(() => siteA.hits('/') === 4);
  await sleep(600);
  assert.equal(siteB.hits('/'), 2, 'disabling A must not reload B');
  assert.equal(siteC.hits('/'), 1, 'disabling the last mounted site must not hard-reload every tab');
  assert.deepEqual(ctl.mountedOrigins, [], 'nothing mounted any more');

  // --- status blip + unknown site: nothing may be reloaded, nothing may be un-mounted by mistake ---
  daemon.state.statusCode = 500;
  daemon.emit('site_toggled', { siteKey: 'site-zzz', enabled: false });
  daemon.emit('preview_cleared', { siteKey: '*' });
  await sleep(700);
  assert.equal(siteA.hits('/'), 4 + 1, 'preview_cleared * reloads the (known, disabled) site A only');
  assert.equal(siteB.hits('/'), 2);
  assert.equal(siteC.hits('/'), 1);
  void tabC;
});

test('CDP: status failures keep the previous mounts and the event stream resyncs on reconnect', { timeout: 60_000 }, async (t) => {
  const chrome = await launchChromium(t);
  if (!chrome) { t.skip('no Chromium installed'); return; }
  const daemon = await startFakeDaemon(t);
  const siteA = await startSite(t);

  daemon.state.statusCode = 500; // daemon not usable at attach time
  const ctl = await attachSliverbackCdp({ wsUrl: chrome.wsUrl, daemonUrl: daemon.url, daemonToken: 'tok' });
  t.after(() => ctl.close());
  assert.deepEqual(ctl.mountedOrigins, []);
  await pollUntil(() => daemon.streams >= 1);

  daemon.state.statusCode = 200;
  daemon.state.sites = [siteRecord('site-a', siteA.origin)];
  daemon.dropStreams(); // connection lost; the client reconnects with backoff and must resync on `connected`
  await pollUntil(() => ctl.mountedOrigins.includes(siteA.origin), Boolean, { timeout: 12_000 });

  daemon.state.statusCode = 503; // blip: previous mounts must survive
  daemon.emit('site_purged', { siteKey: 'whatever' });
  await sleep(500);
  assert.deepEqual(ctl.mountedOrigins, [siteA.origin], 'a failed /v1/status must not empty the mounted set');
});

test('CDP attach mode: only mounted tabs are armed or reported on; arming follows navigation; forged pill bindings are ignored', { timeout: 90_000 }, async (t) => {
  const chrome = await launchChromium(t);
  if (!chrome) { t.skip('no Chromium installed'); return; }
  const daemon = await startFakeDaemon(t);
  const siteA = await startSite(t);
  const siteB = await startSite(t);
  const unmounted = await startSite(t);
  daemon.state.sites = [siteRecord('site-a', siteA.origin), siteRecord('site-b', siteB.origin)];

  const ctl = await attachSliverbackCdp({ wsUrl: chrome.wsUrl, daemonUrl: daemon.url, daemonToken: 'tok', showPill: true });
  t.after(() => ctl.close());

  const tabA = await ctl.openTab(siteA.url);
  const tabU = await ctl.openTab(unmounted.url);
  await pollUntil(() => siteA.hits('/') === 1 && unmounted.hits('/') === 1);
  const armedOf = (tab) => ctl.listTargets().find((x) => x.sessionId === tab.sessionId)?.armed;
  assert.equal(armedOf(tabA), true, 'mounted tab armed');
  assert.equal(armedOf(tabU), false, 'unmounted tab left alone (no Runtime/Debugger/Network, no cache or SW bypass)');

  // console errors: telemetry for mounted tabs only
  await evalIn(ctl, tabA.sessionId, 'console.error("boom-mounted")');
  await evalIn(ctl, tabU.sessionId, 'console.error("boom-unmounted")');
  await pollUntil(() => daemon.state.telemetry.some((e) => e.message === 'boom-mounted'));
  await sleep(500);
  assert.equal(daemon.state.telemetry.find((e) => e.message === 'boom-mounted').siteKey, 'site-a');
  assert.ok(!daemon.state.telemetry.some((e) => e.message === 'boom-unmounted'), 'nothing from unrelated tabs is sent to the daemon');
  assert.ok(!daemon.state.telemetry.some((e) => String(e.url || '').startsWith(unmounted.origin)), 'no URL of an unrelated tab leaks');

  // arming follows navigation both ways
  await ctl.cdp.send('Page.navigate', { url: siteB.url }, tabU.sessionId);
  await pollUntil(() => armedOf(tabU) === true);
  await ctl.cdp.send('Page.navigate', { url: unmounted.url }, tabU.sessionId);
  await pollUntil(() => armedOf(tabU) === false);

  // pill binding: a page may only toggle the site that owns its own origin
  const call = (siteKey, enabled) => evalIn(ctl, tabA.sessionId,
    `window.__sliverbackPillAction(JSON.stringify({ action: 'toggle', siteKey: ${JSON.stringify(siteKey)}, enabled: ${enabled} })), 'sent'`);
  await pollUntil(() => evalIn(ctl, tabA.sessionId, 'typeof window.__sliverbackPillAction'), (v) => v === 'function');
  await call('site-b', false); // forged: another mounted site
  await call('site-a', false); // legitimate
  await pollUntil(() => daemon.state.toggles.length >= 1);
  await sleep(400);
  assert.deepEqual(daemon.state.toggles.map((x) => x.siteKey), ['site-a'], 'only the calling frame\'s own site can be toggled');
});

test('CDP overrides: GET only, CORS origin reflection for cross-origin fetches, non-UTF-8 HTML survives the rewrite', { timeout: 90_000 }, async (t) => {
  const chrome = await launchChromium(t);
  if (!chrome) { t.skip('no Chromium installed'); return; }
  const daemon = await startFakeDaemon(t);
  const siteA = await startSite(t);
  const siteB = await startSite(t);
  daemon.state.sites = [siteRecord('site-a', siteA.origin), siteRecord('site-b', siteB.origin)];
  daemon.state.overrideFn = (url) => {
    if (url === `${siteA.origin}/api` || url === `${siteB.origin}/api`) return { hit: true, body: 'override-body', contentType: 'text/plain', relaxCsp: true };
    if (url === `${siteA.origin}/latin1`) return { hit: false, stripSriUrls: [`${siteA.origin}/app.js`], relaxCsp: true };
    return null;
  };
  const ctl = await attachSliverbackCdp({ wsUrl: chrome.wsUrl, daemonUrl: daemon.url, daemonToken: 'tok', autoReload: false });
  t.after(() => ctl.close());

  const tab = await ctl.openTab(siteA.url);
  await pollUntil(() => siteA.hits('/') === 1);
  await pollUntil(() => evalIn(ctl, tab.sessionId, 'document.readyState'), (v) => v === 'complete');

  const result = await evalIn(ctl, tab.sessionId, `(async () => {
    const get = await (await fetch('/api')).text();
    const post = await (await fetch('/api', { method: 'POST' })).text();
    let cross;
    try { cross = await (await fetch(${JSON.stringify(`${siteB.origin}/api`)})).text(); } catch (e) { cross = 'ERR:' + e.name; }
    return JSON.stringify({ get, post, cross });
  })()`);
  assert.deepEqual(JSON.parse(result), { get: 'override-body', post: 'upstream-post', cross: 'override-body' });
  assert.equal(siteA.hits('/api', 'POST'), 1, 'POST reached the real upstream');

  await ctl.cdp.send('Page.navigate', { url: `${siteA.origin}/latin1` }, tab.sessionId);
  const page = await pollUntil(() => evalIn(ctl, tab.sessionId, 'JSON.stringify({ text: document.getElementById("c")?.textContent, cs: document.characterSet, integrity: document.querySelector("script").hasAttribute("integrity") })'),
    (v) => v && JSON.parse(v).text);
  assert.deepEqual(JSON.parse(page), { text: 'café', cs: 'UTF-8', integrity: false });
});

// ---------------------------------------------------------------------------------------------------------
// Firefox BiDi (real Firefox + fake daemon)
// ---------------------------------------------------------------------------------------------------------

test('Firefox BiDi: scoped intercept, browser headers/cookies forwarded on HTML rewrite, subresources not double-fetched, all matching tabs reload', { timeout: 120_000 }, async (t) => {
  const bins = discoverBrowserBinaries();
  if (!bins.firefox) { t.skip('no Firefox installed'); return; }
  const store = tmpDir(t, 'sb-ff-hardening-');
  const daemon = await startFakeDaemon(t);
  const siteA = await startSite(t);
  const siteB = await startSite(t);
  const unmounted = await startSite(t);
  daemon.state.sites = [siteRecord('site-a', siteA.origin), siteRecord('site-b', siteB.origin)];
  daemon.state.overrideFn = (url) => {
    const u = new URL(url);
    if (u.pathname === '/' && [siteA.origin, siteB.origin].includes(u.origin)) {
      return { hit: false, stripSriUrls: [`${u.origin}/app.js`], relaxCsp: true };
    }
    return null;
  };

  const session = await openManagedBrowser({
    engine: 'firefox',
    headless: true,
    showPill: false,
    storeDir: store,
    daemonUrl: daemon.url,
    daemonToken: 'tok',
  });
  t.after(() => session.close());
  const ctl = session.controller;
  const navigate = (context, url) => ctl.bidi.send('browsingContext.navigate', { context, url, wait: 'complete' });

  // unmounted origin: no daemon round trip at all (scoped urlPatterns)
  await ctl.navigate(`${unmounted.origin}/`);
  assert.equal(unmounted.hits('/'), 1);
  assert.ok(!daemon.state.overrideCalls.some((u) => u.startsWith(unmounted.origin)), 'unmounted origins never block on the daemon');

  // mounted origin: HTML is fetched with the browser's own headers (UA, language) and cookies
  await ctl.navigate(`${siteA.origin}/`);
  assert.match(String(siteA.seen.lastHeaders['user-agent']), /Firefox/, 'real browser User-Agent forwarded, not the Node fetch one');
  assert.ok(siteA.seen.lastHeaders['accept-language'], 'Accept-Language forwarded');
  assert.equal(await ctl.evaluate('document.querySelector("script").hasAttribute("integrity")'), false, 'SRI stripped by the rewrite');
  await ctl.evaluate('document.cookie = "sid=secret123; path=/"; 1');
  const before = siteA.hits('/');
  await ctl.reload({ siteKey: 'site-a' });
  assert.equal(siteA.hits('/'), before + 1, 'exactly one upstream request per reload (no duplicate fetch)');
  assert.equal(await ctl.evaluate('document.getElementById("c").textContent'), 'cookie=sid=secret123', 'logged-in cookie reached the server through the rewrite path');
  assert.equal(siteA.hits('/app.js'), 2, 'subresources are not fetched twice (once per page load)');

  // every matching tab reloads, other sites do not
  const second = (await ctl.bidi.send('browsingContext.create', { type: 'tab' })).context;
  await navigate(second, `${siteA.origin}/`);
  const third = (await ctl.bidi.send('browsingContext.create', { type: 'tab' })).context;
  await navigate(third, `${siteB.origin}/`);
  const hitsA = siteA.hits('/');
  const hitsB = siteB.hits('/');
  const reloaded = await ctl.reload({ siteKey: 'site-a' });
  assert.equal(reloaded, 2, 'both site-a tabs reloaded (not just the first browsing context)');
  assert.equal(siteA.hits('/'), hitsA + 2);
  assert.equal(siteB.hits('/'), hitsB, 'site-b tab untouched');
  assert.equal(await ctl.reload({ siteKey: 'no-such-site' }), 0, 'unknown site: nothing reloaded');
});
