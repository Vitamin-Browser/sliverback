import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { createScopedMitmProxy, ensureLocalCa, issueHostCertificate } from '../src/scoped_mitm_proxy.mjs';

function httpsViaConnectProxy({ proxyPort, targetHost, targetPort, requestPath, caCert }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    let headerBuf = '';
    const onData = (chunk) => {
      headerBuf += chunk.toString('utf8');
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      socket.off('data', onData);
      const statusLine = headerBuf.slice(0, headerBuf.indexOf('\r\n'));
      const statusCode = Number(statusLine.split(' ')[1] || 0);
      if (statusCode !== 200) {
        socket.destroy();
        resolve({ connectStatus: statusCode, raw: headerBuf });
        return;
      }
      const tlsSock = tls.connect({
        socket,
        ca: caCert,
        host: targetHost,
        servername: net.isIP(targetHost) ? undefined : targetHost,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert),
        rejectUnauthorized: true,
      }, () => {
        const req = https.request({
          host: targetHost,
          port: targetPort,
          path: requestPath,
          method: 'GET',
          createConnection: () => tlsSock,
          headers: { Host: `${targetHost}:${targetPort}`, Connection: 'close' },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({
            connectStatus: 200,
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
        });
        req.on('error', reject);
        req.end();
      });
      tlsSock.on('error', reject);
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

test('scoped local HTTPS MITM proxy enforces host allowlist, signs leaf certs, rewrites overrides & strips SRI', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-mitm-test-'));
  const caDir = path.join(tmpRoot, 'ca');
  const upstreamCaDir = path.join(tmpRoot, 'upstream-ca');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // Spin up a real HTTPS upstream server on 127.0.0.1
  const upCa = ensureLocalCa(upstreamCaDir);
  const upLeaf = issueHostCertificate('127.0.0.1', upCa);
  const upstream = https.createServer({ key: upLeaf.key, cert: upLeaf.cert }, (req, res) => {
    if (req.url === '/') {
      assert.equal(req.headers['if-none-match'], undefined, 'proxy stripped If-None-Match to prevent 304');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "script-src 'self'",
      });
      res.end('<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'"></head><script src="/app.js" integrity="sha384-abc123"></script></html>');
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('console.log("upstream");');
    } else if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.write('event: ping\ndata: ok\n\n');
      setTimeout(() => res.end('event: done\ndata: bye\n\n'), 60);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections?.(); upstream.close(); });
  const upPort = upstream.address().port;

  const proxy = createScopedMitmProxy({
    port: 0,
    caDir,
    allowlist: ['127.0.0.1'],
    upstreamTlsRejectUnauthorized: false,
    lookupOverride: (url) => {
      if (url === `https://127.0.0.1:${upPort}/app.js`) {
        return { body: 'console.log("mitm-overridden");', contentType: 'application/javascript; charset=utf-8' };
      }
      if (url === `https://127.0.0.1:${upPort}/`) {
        return { passthroughHtmlSriStrip: true, modifiedUrls: [`https://127.0.0.1:${upPort}/app.js`] };
      }
      return null;
    },
  });
  const info = await proxy.start();
  t.after(() => proxy.stop());

  const caCert = fs.readFileSync(info.caCertPath, 'utf8');

  // 1. PAC routes allowlisted hosts to proxy and unrelated hosts DIRECT
  const pacText = await (await fetch(info.pacUrl)).text();
  assert.ok(pacText.includes(`PROXY 127.0.0.1:${info.port}`), 'PAC points to proxy port');
  assert.ok(pacText.includes('return "DIRECT"'), 'PAC defaults to DIRECT');

  // 2. Non-allowlisted host CONNECT is refused with 403 Forbidden (fail-closed!)
  const blocked = await httpsViaConnectProxy({
    proxyPort: info.port,
    targetHost: 'bank.example',
    targetPort: 443,
    requestPath: '/',
    caCert,
  });
  assert.equal(blocked.connectStatus, 403, 'non-allowlisted CONNECT must return 403');

  // 3. Allowlisted HTTPS JS request returns overridden body verified against local Root CA!
  const jsRes = await httpsViaConnectProxy({
    proxyPort: info.port,
    targetHost: '127.0.0.1',
    targetPort: upPort,
    requestPath: '/app.js',
    caCert,
  });
  assert.equal(jsRes.connectStatus, 200);
  assert.equal(jsRes.statusCode, 200);
  assert.equal(jsRes.headers['x-sliverback-override'], '1');
  assert.equal(jsRes.body, 'console.log("mitm-overridden");');

  // 4. Allowlisted HTTPS HTML request passes through with SRI & <meta CSP> stripped & CSP header relaxed
  const htmlRes = await httpsViaConnectProxy({
    proxyPort: info.port,
    targetHost: '127.0.0.1',
    targetPort: upPort,
    requestPath: '/',
    caCert,
  });
  assert.equal(htmlRes.statusCode, 200);
  assert.ok(!htmlRes.body.includes('integrity='), 'SRI stripped on HTML for modified script');
  assert.ok(!htmlRes.body.includes('http-equiv="Content-Security-Policy"'), '<meta CSP> stripped on mounted origin');
  assert.equal(htmlRes.headers['content-security-policy'], undefined, 'CSP relaxed on mounted origin');

  // 5. Streaming SSE endpoint pipes through HTTPS MITM without buffering/hanging
  const sseRes = await httpsViaConnectProxy({
    proxyPort: info.port,
    targetHost: '127.0.0.1',
    targetPort: upPort,
    requestPath: '/events',
    caCert,
  });
  assert.equal(sseRes.statusCode, 200);
  assert.ok(sseRes.body.includes('event: ping') && sseRes.body.includes('event: done'), 'SSE streamed through MITM cleanly');
});
