import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import {
  captureAdditionalRoute, createImmutableSnapshotRevision, loadSiteHistory, loadSnapshotFiles, materializeAndPublishPush, resolveOwnerStoreDir, withSiteHistoryLock,
} from '../src/sliverback_store.mjs';
import { startWorkspaceWatch } from '../src/workspace_watcher.mjs';
import { recordChange } from '../src/change_history.mjs';
import { loadSourceMedic } from '../src/sourcemedic_bridge.mjs';

// Detached daemons started by this file's CLI runs stop when the test process dies (even if killed).
process.env.SLIVERBACK_EXIT_WITH_PID = String(process.pid);

// Heal needs a SourceMedic client with extractSources/mapAssets. CI's registry copy can lag main;
// the `integration (sourcemedic main)` job sets SLIVERBACK_REQUIRE_SOURCEMEDIC=1 so these never skip there.
const sourceMedicMissing = await loadSourceMedic().then(() => null, (e) => e.message);
if (sourceMedicMissing && process.env.SLIVERBACK_REQUIRE_SOURCEMEDIC === '1') {
  throw new Error(`SLIVERBACK_REQUIRE_SOURCEMEDIC=1 but ${sourceMedicMissing}`);
}
const healSkip = sourceMedicMissing ? `SourceMedic unavailable: ${sourceMedicMissing}` : false;

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

async function startSite(t) {
  const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (['/a', '/b', '/c'].includes(p)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${p}</title></head><body><h1>${p}</h1><script src="/shared.js"></script></body></html>`);
    } else if (p === '/shared.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('window.v=1;\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-daemon-plugins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startDaemon(t, opts = {}) {
  const storeDir = opts.storeDir || tempStore(t);
  const daemon = createSliverbackDaemon({ port: 0, requireToken: true, ...opts, storeDir });
  const info = await daemon.start();
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${info.port}`;
  const H = { 'X-Sliverback-Token': info.token, 'Content-Type': 'application/json' };
  const call = async (p, { method = 'GET', body, headers = {}, raw = false } = {}) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { ...H, ...headers },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, json, text: raw ? text : undefined };
  };
  return { daemon, info, base, H, storeDir, call };
}

async function capture(d, pageUrl, headers = {}) {
  const r = await d.call('/v1/capture', { method: 'POST', body: { url: pageUrl, useChrome: false }, headers });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

/** Publish an edit of src/shared.js the way `git push` does (optionally notifying the daemon). */
async function publish(d, siteKey, js, { ownerDir = d.storeDir, notify = true, message = 'edit shared.js' } = {}) {
  const hist = loadSiteHistory(siteKey, ownerDir);
  const files = loadSnapshotFiles(siteKey, hist.latest_upstream, ownerDir);
  files['src/shared.js'] = js;
  const pub = await materializeAndPublishPush(siteKey, files, {
    storeDir: ownerDir,
    commitMessage: message,
    daemonUrl: notify ? d.base : null,
    daemonToken: d.info.token,
  });
  assert.equal(pub.ok, true, JSON.stringify(pub));
  return pub;
}

/** Minimal SSE client: collects frames, optional per-event callback. */
function openSse(t, d, { headers = {}, onEvent = null } = {}) {
  const events = [];
  const waiters = [];
  const req = http.get(`${d.base}/v1/events?token=${d.info.token}`, { headers, agent: false });
  let buf = '';
  const ready = new Promise((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!name) continue;
          const ev = { event: name, data: data ? JSON.parse(data) : null };
          events.push(ev);
          if (name === 'connected') resolve();
          onEvent?.(ev);
          for (const w of [...waiters]) {
            if (w.match(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); }
          }
        }
      });
      res.on('error', () => {});
    });
  });
  const close = () => { try { req.destroy(); } catch {} };
  t.after(close);
  return {
    events,
    ready,
    close,
    waitFor(event, pred = () => true, timeoutMs = 5000) {
      const match = (ev) => ev.event === event && pred(ev.data);
      const hit = events.find(match);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for SSE ${event}; got ${events.map((e) => e.event).join(',')}`)), timeoutMs);
        waiters.push({ match, resolve: (ev) => { clearTimeout(timer); resolve(ev); } });
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Plugin surface
// ---------------------------------------------------------------------------------------------

test('plugin routes: token and public auth, owner on ctx, per-route body limits, helpers', async (t) => {
  const d = await startDaemon(t, {
    plugins: [{
      name: 'demo',
      routes: [
        { method: 'GET', path: '/v1/demo/ping', handler: (ctx) => ({ pong: true, owner: ctx.owner, authenticated: ctx.authenticated, plugin: ctx.plugin }) },
        { method: 'GET', path: '/v1/demo/public', auth: 'public', handler: (ctx) => ctx.send(200, `hello ${ctx.authenticated}`, { 'Content-Type': 'text/plain' }) },
        { method: 'POST', path: '/v1/demo/echo', maxBodyBytes: 64, handler: async (ctx) => ({ body: await ctx.readJsonBody() }) },
        { method: ['GET', 'POST'], prefix: '/v1/demo/fail/', handler: (ctx) => ctx.error(418, 'teapot', 'short and stout', { spout: true }) },
      ],
    }],
  });

  assert.equal((await fetch(`${d.base}/v1/demo/ping`)).status, 401, 'token routes require the token');
  const ping = await d.call('/v1/demo/ping', { headers: { 'X-Sliverback-Trace': 'trace_12345678' } });
  assert.equal(ping.status, 200);
  assert.equal(ping.json.pong, true);
  assert.equal(ping.json.plugin, 'demo');
  assert.equal(ping.json.authenticated, true);
  assert.deepEqual(
    { profileId: ping.json.owner.profileId, containerId: ping.json.owner.containerId, storeDir: ping.json.owner.storeDir, isDefault: ping.json.owner.isDefault },
    { profileId: 'default', containerId: 'firefox-default', storeDir: d.storeDir, isDefault: true },
  );
  assert.equal(ping.json.requestId, 'trace_12345678', 'X-Sliverback-Trace is accepted as the request id and echoed in JSON');
  assert.equal(ping.headers.get('x-request-id'), 'trace_12345678');

  const owned = await d.call('/v1/demo/ping', { headers: { 'X-Vitamin-Container': 'firefox-container-3' } });
  assert.equal(owned.json.owner.containerId, 'firefox-container-3');
  assert.equal(owned.json.owner.storeDir, resolveOwnerStoreDir(d.storeDir, { containerId: 'firefox-container-3', create: false }));
  assert.equal(owned.json.owner.isDefault, false);

  const pub = await fetch(`${d.base}/v1/demo/public`);
  assert.equal(pub.status, 200, 'public routes skip the token');
  assert.equal(await pub.text(), 'hello false');

  const small = await d.call('/v1/demo/echo', { method: 'POST', body: { a: 1 } });
  assert.deepEqual(small.json.body, { a: 1 });
  const big = await d.call('/v1/demo/echo', { method: 'POST', body: { a: 'x'.repeat(200) } });
  assert.equal(big.status, 413);
  assert.equal(big.json.error, 'payload_too_large');
  const arr = await d.call('/v1/demo/echo', { method: 'POST', body: [1] });
  assert.equal(arr.status, 400);
  assert.equal(arr.json.error, 'json_body_must_be_object');

  const fail = await d.call('/v1/demo/fail/anything');
  assert.equal(fail.status, 418);
  assert.equal(fail.json.error, 'teapot');
  assert.equal(fail.json.detail, 'short and stout');
  assert.equal(fail.json.spout, true);

  // Core routes keep their own (smaller) body limits.
  const hugeAck = await d.call('/v1/sites/publication-loaded', { method: 'POST', body: { siteKey: 'x', pad: 'y'.repeat(9000) } });
  assert.equal(hugeAck.status, 413);
});

test('plugin routes cannot shadow core routes; dropped hooks are rejected', async (t) => {
  const storeDir = tempStore(t);
  const make = (plugins) => createSliverbackDaemon({ port: 0, storeDir, plugins });
  const handler = () => ({ ok: true });

  await assert.rejects(make([{ name: 'x', routes: [{ method: 'GET', path: '/v1/status', handler }] }]).start(), /collides with core route GET \/v1\/status/);
  await assert.rejects(make([{ name: 'x', routes: [{ method: '*', prefix: '/v1/sites/', handler }] }]).start(), /collides with core route/);
  await assert.rejects(make([{ name: 'x', routes: [{ method: 'GET', path: '/v1/heal-jobs/x', handler }] }]).start(), /collides with core route/);
  await assert.rejects(make([{ name: 'x', routes: [{ method: 'GET', path: '/v1/status', override: true, handler }] }]).start(), /overrides are not supported/);
  await assert.rejects(make([
    { name: 'a', routes: [{ method: 'GET', path: '/v1/x/y', handler }] },
    { name: 'b', routes: [{ method: 'GET', path: '/v1/x/y', handler }] },
  ]).start(), /duplicates plugin "a"/);
  assert.throws(() => make([{ name: 'x', decorate: { status: () => {} } }]), /"decorate" is not part of the plugin API/);
  assert.throws(() => make([{ name: 'x', heal: { backend: () => {} } }]), /"heal" is not part of the plugin API/);
  assert.equal(fs.existsSync(path.join(storeDir, 'daemon.json')), false, 'nothing was bound');

  // A different method on a core path does not collide.
  const ok = make([{ name: 'x', routes: [{ method: 'POST', path: '/v1/logs', handler }] }]);
  await ok.start();
  await ok.stop();
});

test('eventAliases + owner stamping on SSE, api.on, onStart/onStop, legacy extraRoutes', async (t) => {
  const origin = await startSite(t);
  const lifecycle = [];
  const observed = [];
  const d = await startDaemon(t, {
    extraRoutes: async (ctx) => {
      if (ctx.url.pathname !== '/v1/legacy') return false;
      ctx.sendJson(200, { ok: true, legacy: true, sites: ctx.listSites().length });
      return true;
    },
    onStart: (info) => lifecycle.push(['legacy-start', info.port, info.storeDir]),
    onStop: () => lifecycle.push(['legacy-stop']),
    plugins: [{
      name: 'demo',
      eventAliases: {
        push_published: 'live_override_updated',
        site_purged: (data) => ({ event: 'site_gone', data: { ...data, gone: true } }),
      },
      onStart: (api) => {
        lifecycle.push(['start', api.port, api.token, api.url]);
        api.on('site_purged', (data, meta) => observed.push({ data, owner: meta.owner }));
      },
      onStop: (api) => lifecycle.push(['stop', api.port]),
    }],
  });
  assert.deepEqual(lifecycle[0], ['legacy-start', d.info.port, d.storeDir]);
  assert.deepEqual(lifecycle[1], ['start', d.info.port, d.info.token, `http://127.0.0.1:${d.info.port}`]);
  assert.equal((await d.call('/v1/legacy')).json.legacy, true);

  const sse = openSse(t, d);
  await sse.ready;
  const owner = { 'X-Vitamin-Container': 'firefox-container-9' };
  const ownerDir = resolveOwnerStoreDir(d.storeDir, { containerId: 'firefox-container-9', create: false });
  const cap = await capture(d, `${origin}/a`, owner);
  const pub = await publish(d, cap.siteKey, 'window.v = 2;', { ownerDir, notify: false });

  const notified = await d.call('/v1/notify-push', { method: 'POST', headers: owner, body: { siteKey: cap.siteKey, rev: pub.rev, publicationId: pub.publication_id, commitMessage: 'edit' } });
  assert.equal(notified.status, 200, JSON.stringify(notified.json));
  const core = await sse.waitFor('push_published');
  const alias = await sse.waitFor('live_override_updated');
  assert.equal(core.data.containerId, 'firefox-container-9', 'owner-scoped events carry the containerId');
  assert.equal(core.data.ownerProfile, 'default');
  assert.equal(alias.data.publicationId, pub.publication_id);
  assert.equal(alias.data.rev, pub.rev);
  assert.equal(alias.data.containerId, 'firefox-container-9');

  const purged = await d.call('/v1/sites/purge', { method: 'POST', headers: owner, body: { siteKey: cap.siteKey, confirmSiteKey: cap.siteKey } });
  assert.equal(purged.status, 200);
  const gone = await sse.waitFor('site_gone');
  assert.equal(gone.data.gone, true);
  assert.equal(gone.data.url, `${origin}/a`);
  assert.equal(gone.data.containerId, 'firefox-container-9');
  assert.equal(observed.length, 1, 'api.on sees core events');
  assert.equal(observed[0].data.siteKey, cap.siteKey);
  assert.equal(observed[0].owner.storeDir, ownerDir);

  await d.daemon.stop();
  assert.deepEqual(lifecycle.slice(2), [['stop', d.info.port], ['legacy-stop']], 'onStop runs in reverse order');
});

test('api.notifyPublication waits for the browser ack; status reports browser_loaded_revision', async (t) => {
  const origin = await startSite(t);
  let api = null;
  const d = await startDaemon(t, { plugins: [{ name: 'demo', onStart: (a) => { api = a; } }] });
  const cap = await capture(d, `${origin}/a`);
  const pub = await publish(d, cap.siteKey, 'window.v = 2;', { notify: false });

  // A simulated browser: reload on push_published, then acknowledge.
  const sse = openSse(t, d, {
    onEvent: (ev) => {
      if (ev.event !== 'push_published') return;
      void fetch(`${d.base}/v1/sites/publication-loaded`, {
        method: 'POST',
        headers: d.H,
        body: JSON.stringify({ siteKey: ev.data.siteKey, publicationId: ev.data.publicationId, rev: ev.data.rev }),
      });
    },
  });
  await sse.ready;
  const n = await api.notifyPublication(cap.siteKey, d.storeDir, { source: 'source_hooks' });
  assert.equal(n.browser_loaded, true);
  assert.equal(n.clients, 1);
  assert.equal(n.publicationId, pub.publication_id);
  assert.equal(n.rev, pub.rev);
  const ev = await sse.waitFor('push_published');
  assert.equal(ev.data.source, 'source_hooks');

  const site = api.listSites(d.storeDir)[0];
  assert.equal(site.publication_id, pub.publication_id);
  assert.equal(site.latest_live_push, pub.rev);
  assert.equal(site.browser_loaded_revision, pub.rev);
  assert.equal(site.latestPush, pub.rev, 'listSites reads the real history fields');
  assert.equal(site.activePublication, pub.publication_id);
  assert.equal(site.changed_count, 1);
  assert.equal(site.rebundle_ok, true);

  const stale = await d.call('/v1/sites/publication-loaded', { method: 'POST', body: { siteKey: cap.siteKey, publicationId: 'f'.repeat(32), rev: 'x' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'publication_changed');
});

test('ctx.concurrency: idempotent replay and revision conflicts; unknown change types are not undone by core', async (t) => {
  const origin = await startSite(t);
  const d = await startDaemon(t, {
    plugins: [{
      name: 'demo',
      routes: [{
        method: 'POST',
        path: '/v1/demo/change',
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          const conc = ctx.concurrency(body.siteKey, body);
          if (conc.replay) return { replayed: true, changeId: conc.replay.changeId };
          if (conc.conflict) return ctx.json(409, conc.conflict);
          const change = recordChange(ctx.ownerDir, body.siteKey, {
            kind: 'demo_rule',
            containerId: ctx.owner.containerId,
            baseRevision: conc.baseRevision,
            idempotencyKey: conc.idempotencyKey,
            reverseOp: { type: 'demo_restore' },
          });
          return { replayed: false, changeId: change.changeId, activeRevision: change.resultingRevision };
        },
      }],
    }],
  });
  const { siteKey } = await capture(d, `${origin}/a`);

  const first = await d.call('/v1/demo/change', { method: 'POST', headers: { 'Idempotency-Key': 'k1' }, body: { siteKey } });
  assert.equal(first.json.replayed, false);
  const again = await d.call('/v1/demo/change', { method: 'POST', headers: { 'Idempotency-Key': 'k1' }, body: { siteKey } });
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.changeId, first.json.changeId);

  const conflict = await d.call('/v1/demo/change', { method: 'POST', headers: { 'If-Match': '"rev_stale"' }, body: { siteKey } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, 'revision_conflict');
  assert.equal(conflict.json.expectedRevision, 'rev_stale');
  assert.equal(conflict.json.activeRevision, first.json.activeRevision);
  const matching = await d.call('/v1/demo/change', { method: 'POST', body: { siteKey, expectedRevision: first.json.activeRevision } });
  assert.equal(matching.status, 200);
  assert.equal(matching.json.replayed, false);

  const changes = await d.call(`/v1/changes?siteKey=${siteKey}&containerId=firefox-default`);
  assert.equal(changes.json.changes.length, 2);
  assert.equal(changes.json.activeRevision, matching.json.activeRevision);
  assert.equal((await d.call(`/v1/changes?siteKey=${siteKey}&containerId=other`)).json.changes.length, 0);

  const undo = await d.call('/v1/changes/rollback', { method: 'POST', body: { siteKey } });
  assert.equal(undo.status, 422);
  assert.equal(undo.json.error, 'unsupported_change_type');
  assert.equal(undo.json.type, 'demo_restore');
  assert.match(undo.json.hint, /component that produced it/);
});

// ---------------------------------------------------------------------------------------------
// Upstreamed core behaviour
// ---------------------------------------------------------------------------------------------

test('notify-push records idempotent changes; changes/rollback dispatches git publications', async (t) => {
  const origin = await startSite(t);
  const d = await startDaemon(t);
  const { siteKey } = await capture(d, `${origin}/a`);
  const pub1 = await publish(d, siteKey, 'window.v = 2;', { message: 'two' });
  const pub2 = await publish(d, siteKey, 'window.v = 3;', { message: 'three' });
  assert.equal(pub2.daemon_notified, true);

  // Re-sending the same notification does not duplicate the change record.
  const resent = await d.call('/v1/notify-push', { method: 'POST', body: { siteKey, rev: pub2.rev, publicationId: pub2.publication_id } });
  assert.equal(resent.status, 200);
  const stale = await d.call('/v1/notify-push', { method: 'POST', body: { siteKey, rev: pub1.rev, publicationId: pub1.publication_id } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'publication_changed');

  const { changes } = (await d.call(`/v1/changes?siteKey=${siteKey}`)).json;
  assert.equal(changes.length, 2);
  assert.deepEqual(changes.map((c) => c.summary), ['three', 'two']);
  assert.equal(changes[0].reverseOp.type, 'restore_git_revision');
  assert.equal(changes[0].reverseOp.publicationId, pub2.publication_id);
  assert.equal(resent.json.changeId, changes[0].changeId);

  const older = await d.call('/v1/changes/rollback', { method: 'POST', body: { siteKey, changeId: changes[1].changeId } });
  assert.equal(older.status, 409, 'an older publication cannot be undone while a newer one is live');
  assert.equal(older.json.error, 'publication_changed');

  const rb = await d.call('/v1/changes/rollback', { method: 'POST', headers: { 'Idempotency-Key': 'rb-1' }, body: { siteKey } });
  assert.equal(rb.status, 200, JSON.stringify(rb.json));
  assert.equal(rb.json.rolledBackChangeId, changes[0].changeId);
  assert.equal(rb.json.publication_id, pub1.publication_id);
  assert.equal(rb.json.restoredKind, 'git_push');
  assert.equal(rb.json.browser_loaded, false);
  const replay = await d.call('/v1/changes/rollback', { method: 'POST', headers: { 'Idempotency-Key': 'rb-1' }, body: { siteKey } });
  assert.equal(replay.json.idempotentReplay, true);
  assert.equal(replay.json.changeId, rb.json.changeId);
  const ov = await d.call(`/v1/override?url=${encodeURIComponent(`${origin}/shared.js`)}`);
  assert.match(ov.json.body, /v = 2/, 'first publication is live again');

  const rb2 = await d.call('/v1/changes/rollback', { method: 'POST', body: { siteKey } });
  assert.equal(rb2.json.restored, 'upstream');
  const none = await d.call('/v1/changes/rollback', { method: 'POST', body: { siteKey } });
  assert.equal(none.status, 404);
  assert.equal(none.json.error, 'nothing_to_rollback');

  const rbPub = await d.call('/v1/sites/rollback-publication', { method: 'POST', body: { siteKey } });
  assert.equal(rbPub.status, 409);
  assert.equal(rbPub.json.error, 'previous_publication_unavailable');
  assert.equal((await d.call('/v1/sites/rollback-publication', { method: 'POST', body: { siteKey: 'nope' } })).status, 404);
});

test('override scoping by pageUrl/siteKey, keyed manifests, response aliases, WASM shim, previews and toggle', async (t) => {
  const origin = await startSite(t);
  const d = await startDaemon(t);
  const a = await capture(d, `${origin}/a`);
  const b = await capture(d, `${origin}/b`);
  const pub = await publish(d, a.siteKey, 'window.v = 2;');
  const js = encodeURIComponent(`${origin}/shared.js`);
  const page = (p) => encodeURIComponent(`${origin}${p}`);

  const unscoped = await d.call(`/v1/override?url=${js}`);
  assert.equal(unscoped.json.hit, true);
  assert.equal(unscoped.json.matched, true);
  assert.equal(unscoped.json.stripSri, true);
  assert.equal(unscoped.json.rev, pub.rev);
  assert.equal((await d.call(`/v1/override?url=${js}&pageUrl=${page('/a')}`)).json.siteKey, a.siteKey);
  const onB = await d.call(`/v1/override?url=${js}&pageUrl=${page('/b')}`);
  assert.equal(onB.status, 404, 'page /b is its own site: A\'s override must not leak into it');
  assert.equal(onB.json.matched, false);
  assert.equal((await d.call(`/v1/override?url=${js}&siteKey=${b.siteKey}`)).status, 404);
  assert.equal((await d.call(`/v1/override?url=${js}&siteKey=${a.siteKey}`)).status, 200);
  assert.equal((await d.call(`/v1/override?url=${js}&pageUrl=${page('/c')}`)).status, 200, 'prefer: unknown pages fall back to every site');
  const strict = await startDaemon(t, { storeDir: d.storeDir, overridePageScope: 'strict' });
  assert.equal((await strict.call(`/v1/override?url=${js}&pageUrl=${page('/c')}`)).status, 404, 'strict: unknown pages match nothing');

  const all = (await d.call('/v1/override-manifest')).json;
  assert.equal(all.sites.length, 2, 'sites array kept for existing clients');
  assert.deepEqual(Object.keys(all.manifests).sort(), [a.siteKey, b.siteKey].sort());
  assert.deepEqual(all.manifests[a.siteKey].overrideUrls, [`${origin}/shared.js`]);
  assert.equal(all.manifests[a.siteKey].publication_id, pub.publication_id);
  assert.ok(all.manifests[a.siteKey].activeRevision);
  const one = (await d.call(`/v1/override-manifest?siteKey=${a.siteKey}`)).json;
  assert.equal(one.siteKey, a.siteKey);
  assert.ok(one.manifests[a.siteKey]);

  // Preview: path validation, files new to the workspace, merge.
  const post = (body) => d.call('/v1/preview', { method: 'POST', body: { siteKey: b.siteKey, ...body } });
  assert.equal((await post({ files: { '../escape.js': 'x' } })).json.error, 'invalid_preview_path');
  assert.equal((await post({ files: { '.git/config': 'x' } })).json.error, 'invalid_preview_path');
  assert.equal((await post({ files: [] })).json.error, 'invalid_files_map');
  const p1 = await post({ files: { 'src/new.js': 'window.fresh = 1;', 'notes.bin': 'ignored' } });
  assert.deepEqual(p1.json.paths, ['src/new.js']);
  const fresh = await d.call(`/v1/override?url=${encodeURIComponent(`${origin}/new.js`)}&pageUrl=${page('/b')}`);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.isPreview, true);
  assert.equal(fresh.json.body, 'window.fresh = 1;');
  assert.equal(fresh.headers.get('x-sliverback-preview'), '1');
  const p2 = await post({ merge: true, files: { 'src/shared.js': 'window.v = "preview";' } });
  assert.deepEqual(p2.json.paths, ['src/new.js', 'src/shared.js']);
  assert.match((await d.call(`/v1/override?url=${js}&pageUrl=${page('/b')}`)).json.body, /preview/);
  const manifestB = (await d.call(`/v1/override-manifest?siteKey=${b.siteKey}`)).json;
  assert.deepEqual(manifestB.previewPaths, ['src/new.js', 'src/shared.js']);
  const p3 = await post({ files: { 'src/shared.js': 'window.v = "preview";' } });
  assert.deepEqual(p3.json.paths, ['src/shared.js'], 'without merge the preview is replaced');
  const del = await d.call('/v1/preview', { method: 'DELETE', body: { siteKey: b.siteKey } });
  assert.equal(del.json.cleared, true);

  // A publication that hot-swaps a WASM module injects its shim into the otherwise unedited HTML.
  const manifestPath = path.join(d.storeDir, 'sites', a.siteKey, 'publications', pub.publication_id, 'overrides', 'overrides.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.overrides[`${origin}/a`].changed, false, 'fixture: the document itself is unedited');
  manifest.wasm_hotswap = 'window.__wasmShim = 1;';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  d.daemon.invalidateOverrides(d.storeDir);
  const doc = await d.call(`/v1/override?url=${page('/a')}&pageUrl=${page('/a')}`);
  assert.equal(doc.json.matched, true);
  assert.match(doc.json.body, /<head[^>]*>\n<script data-sliverback-wasm-hotswap="1">window\.__wasmShim = 1;<\/script>/);
  assert.equal(doc.json.wasm_hotswap, 'window.__wasmShim = 1;');
  assert.equal((await d.call(`/v1/status`)).json.sites.find((s) => s.siteKey === a.siteKey).has_wasm_hotswap, true);

  // Toggle resolves a URL to its siteKey.
  const off = await d.call('/v1/toggle', { method: 'POST', body: { url: `${origin}/a`, enabled: false } });
  assert.equal(off.json.siteKey, a.siteKey);
  assert.equal(off.json.updatedOverrides, true);
  assert.equal((await d.call(`/v1/override?url=${js}`)).status, 404, 'disabled site serves nothing');
});

test('status, CORS, daemon.json, purge confirmation, snapshot/site-source/sourcemap fields', async (t) => {
  const origin = await startSite(t);
  const d = await startDaemon(t, { instanceId: 'inst-42' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(d.storeDir, 'daemon.json'), 'utf8')).instance, 'inst-42');

  const pub = await (await fetch(`${d.base}/v1/status`)).json();
  assert.equal(pub.auth_required, true);
  assert.equal(pub.authenticated, false);
  assert.equal(pub.sites, undefined);

  const pre = await fetch(`${d.base}/v1/status`, { method: 'OPTIONS', headers: { Origin: 'chrome-extension://abc' } });
  const allow = pre.headers.get('access-control-allow-headers');
  for (const h of ['If-Match', 'Idempotency-Key', 'X-Sliverback-Trace']) assert.match(allow, new RegExp(h));
  assert.match(pre.headers.get('access-control-expose-headers'), /X-Request-Id/);
  assert.match(pre.headers.get('access-control-expose-headers'), /X-Sliverback-Preview/);

  const { siteKey } = await capture(d, `${origin}/a`);
  await publish(d, siteKey, 'window.v = 2;');
  const st = (await d.call('/v1/status')).json;
  assert.equal(st.auth_required, true);
  assert.equal(st.containerId, 'firefox-default');
  assert.equal(st.sites_count, 1);
  assert.ok(st.sites[0].latestPush, 'latestPush no longer always null');
  assert.ok(st.sites[0].activePublication);

  const snap = (await d.call(`/v1/snapshot?siteKey=${siteKey}&include=files`)).json;
  assert.equal(snap.url, `${origin}/a`);
  assert.match(snap.agents_md, /\S/);
  assert.equal(typeof snap.symbol_table, 'object');
  assert.equal(snap.screenshot_path, null);
  assert.ok(snap.files['src/shared.js'], 'files kept for existing clients');

  const src = (await d.call(`/v1/site-source?siteKey=${siteKey}&file=src/shared.js`)).json;
  assert.match(src.original, /v=1|v = 1/);
  assert.match(src.current, /v = 2/);
  assert.ok(src.revision);
  assert.equal((await d.call(`/v1/site-source?siteKey=${siteKey}&file=nope.js`)).status, 404);

  const byFile = await d.call(`/v1/sourcemap?siteKey=${siteKey}&file=src/shared.js`);
  assert.equal(byFile.status, 200);
  assert.equal(byFile.json.version, 3);
  assert.equal((await d.call(`/v1/sourcemap?url=${encodeURIComponent(`${origin}/shared.js`)}`)).json.version, 3);

  const noConfirm = await d.call('/v1/sites/purge', { method: 'POST', body: { siteKey } });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.error, 'confirm_site_key_required');
  const purged = await d.call('/v1/sites/purge', { method: 'POST', body: { siteKey, confirmSiteKey: siteKey } });
  assert.equal(purged.status, 200);
  assert.equal(purged.json.url, `${origin}/a`);
  assert.equal((await d.call('/v1/sites/purge', { method: 'POST', body: { siteKey, confirmSiteKey: siteKey } })).status, 404);
});

test('heal: pageDataPolicy gates page data; sourcemedicHeaders reach the endpoint; job fields', { skip: healSkip }, async (t) => {
  const origin = await startSite(t);
  const seen = [];
  const fakeSm = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'fixture refuses' }));
    });
  });
  await new Promise((r) => fakeSm.listen(0, '127.0.0.1', r));
  t.after(() => { fakeSm.closeAllConnections?.(); fakeSm.close(); });

  const decisions = [];
  const d = await startDaemon(t, {
    sourcemedicUrl: `http://127.0.0.1:${fakeSm.address().port}`,
    sourcemedicHeaders: { 'X-Cache-Scope': 'private' },
    pageDataPolicy: (ctx, info) => {
      decisions.push(info);
      return info.siteKey.includes('__b') ? { allowed: false, reason: 'user_opt_out' } : { allowed: true };
    },
  });
  const a = await capture(d, `${origin}/a`);
  const b = await capture(d, `${origin}/b`);

  const denied = await d.call('/v1/heal-site', { method: 'POST', body: { url: `${origin}/b` } });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'page_data_not_allowed');
  assert.equal(denied.json.reason, 'user_opt_out');
  assert.equal(denied.json.siteKey, b.siteKey, 'url resolves to the siteKey');
  assert.equal(seen.length, 0, 'nothing left the machine');

  const healed = await d.call('/v1/heal-site', { method: 'POST', body: { siteKey: a.siteKey, cluster_mode: 'auto' } });
  assert.equal(healed.json.ok, false, 'the fixture refuses every request');
  assert.ok(seen.length > 0, 'the configured endpoint was called');
  assert.equal(seen[0].headers['x-cache-scope'], 'private');
  assert.deepEqual(decisions.map((x) => x.purpose), ['heal', 'heal']);

  const job = await d.call('/v1/heal-site', { method: 'POST', body: { siteKey: a.siteKey, async: true } });
  assert.equal(job.status, 202);
  assert.match(job.json.jobId, /^heal_[a-f0-9]+$/);
  let state;
  for (let i = 0; i < 100; i++) {
    state = (await d.call(`/v1/heal-jobs/${job.json.jobId}`)).json;
    if (state.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(state.status, 'failed');
  assert.ok(state.error);
  assert.ok(state.createdAt && state.updatedAt);
  assert.equal(typeof state.progress, 'number');
  assert.equal(state.controller, undefined);
  const cancel = await d.call(`/v1/heal-jobs/${job.json.jobId}/cancel`, { method: 'POST' });
  assert.equal(cancel.json.alreadyFinished, true);
});

test('token file is created exclusively (concurrent daemons agree) and explicit tokens report no tokenPath', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-token-race-'));
  try {
    const a = createSliverbackDaemon({ port: 0, storeDir: dir });
    const b = createSliverbackDaemon({ port: 0, storeDir: dir });
    assert.equal(a.token, b.token, 'second daemon reads the first one\'s token instead of overwriting it');
    assert.equal(a.tokenPath, path.join(dir, 'daemon.token'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(a.tokenPath).mode & 0o777, 0o600);
    const explicit = createSliverbackDaemon({ port: 0, storeDir: dir, token: 'e'.repeat(64) });
    assert.equal(explicit.tokenPath, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('heal goes only where the embedder configured: request bodies and the environment cannot redirect page data', { skip: healSkip }, async (t) => {
  const site = await startSite(t);
  const hits = { pinned: [], attacker: [] };
  const fake = async (name) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        hits[name].push({ url: req.url, auth: req.headers.authorization || '', route: req.headers['x-route'] || '' });
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'busy' }));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections?.(); server.close(); });
    return `http://127.0.0.1:${server.address().port}`;
  };
  const pinnedUrl = await fake('pinned');
  const attackerUrl = await fake('attacker');

  const saved = { url: process.env.SOURCEMEDIC_URL, key: process.env.SOURCEMEDIC_API_KEY };
  process.env.SOURCEMEDIC_URL = attackerUrl;
  process.env.SOURCEMEDIC_API_KEY = 'env-key';
  t.after(() => {
    if (saved.url === undefined) delete process.env.SOURCEMEDIC_URL; else process.env.SOURCEMEDIC_URL = saved.url;
    if (saved.key === undefined) delete process.env.SOURCEMEDIC_API_KEY; else process.env.SOURCEMEDIC_API_KEY = saved.key;
  });

  // Explicit (keyless) config: neither the env URL nor the env key is used.
  const d = await startDaemon(t, { sourcemedicUrl: pinnedUrl, sourcemedicApiKey: '', sourcemedicHeaders: () => ({ 'X-Route': 'model-server' }), sourcemedicTimeoutMs: 4321 });
  const cap = await capture(d, `${site}/a`);
  await d.call('/v1/heal-site', { method: 'POST', body: { siteKey: cap.siteKey, sourcemedicUrl: attackerUrl, sourcemedicApiKey: 'body-key' } });
  assert.equal(hits.attacker.length, 0, 'neither the request body nor SOURCEMEDIC_URL redirected page data');
  assert.ok(hits.pinned.length >= 1, 'heal went to the configured endpoint');
  assert.ok(hits.pinned.every((h) => h.auth === '' && h.route === 'model-server'), JSON.stringify(hits.pinned));

  // No SourceMedic config at all (the CLI daemon): the environment is the configuration.
  const cli = await startDaemon(t);
  const cap2 = await capture(cli, `${site}/b`);
  await cli.call('/v1/heal-site', { method: 'POST', body: { siteKey: cap2.siteKey } });
  assert.ok(hits.attacker.length >= 1 && hits.attacker.every((h) => h.auth === 'Bearer env-key'), 'an unconfigured daemon uses SOURCEMEDIC_URL/API_KEY');
});

test('heal maps the whole page in ONE SourceMedic request (all scripts + page), not one request per file', { skip: healSkip }, async (t) => {
  const scripts = ['/app.js', '/vendor.js', '/chunk-3.js'];
  const site = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>multi</title></head><body>${scripts.map((s) => `<script src="${s}"></script>`).join('')}</body></html>`);
    } else if (scripts.includes(p)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`function ${p.replace(/\W/g, '_')}(n){return n+1}`);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => { site.closeAllConnections?.(); site.close(); });

  const requests = [];
  const fakeSm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push({ url: req.url, body });
      const assets = Array.isArray(body.assets) ? body.assets : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        results: assets.map((a) => ({
          ok: true,
          origin: 'recovered',
          source_map: { version: 3, file: a.filename, sources: [a.filename], sourcesContent: [`// readable ${a.filename}\n`], names: [], mappings: '' },
        })),
      }));
    });
  });
  await new Promise((r) => fakeSm.listen(0, '127.0.0.1', r));
  t.after(() => { fakeSm.closeAllConnections?.(); fakeSm.close(); });

  const d = await startDaemon(t, { sourcemedicUrl: `http://127.0.0.1:${fakeSm.address().port}` });
  const cap = await capture(d, `http://127.0.0.1:${site.address().port}/`);
  const healed = await d.call('/v1/heal-site', { method: 'POST', body: { siteKey: cap.siteKey } });

  assert.equal(healed.json.ok, true, JSON.stringify(healed.json));
  assert.equal(requests.length, 1, `one whole-page request, got ${requests.map((r) => r.url).join(', ')}`);
  assert.equal(requests[0].url, '/v1/map');
  assert.equal(requests[0].body.assets.length, scripts.length, 'every script of the page rides in the same request');
  assert.ok(requests[0].body.page?.html?.includes('<script src="/app.js">'), 'the page itself is sent for whole-page context');
  assert.equal(requests[0].body.code, undefined, 'not the single-file form');
  for (const f of ['src/app.js', 'src/vendor.js', 'src/chunk-3.js']) {
    assert.ok(healed.json.healedFiles.includes(f), `${f} healed (got ${healed.json.healedFiles})`);
  }
});

// ---------------------------------------------------------------------------------------------
// Override lookup and capture correctness
// ---------------------------------------------------------------------------------------------

/** Capture `html` + `scripts` ({path: code}) of a page the way a browser would hand them over. */
async function captureSnapshot(d, pageUrl, html, scripts = {}, extra = {}) {
  const r = await d.call('/v1/capture', {
    method: 'POST',
    body: {
      url: pageUrl,
      privilegedSnapshot: { html, scripts: Object.entries(scripts).map(([p, code]) => ({ src: new URL(p, pageUrl).href, code })) },
      ...extra,
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

async function publishFiles(d, siteKey, edit) {
  const files = loadSnapshotFiles(siteKey, loadSiteHistory(siteKey, d.storeDir).latest_upstream, d.storeDir);
  edit(files);
  const pub = await materializeAndPublishPush(siteKey, files, { storeDir: d.storeDir, daemonUrl: d.base, daemonToken: d.info.token });
  assert.equal(pub.ok, true, JSON.stringify(pub));
  return pub;
}

const lookup = (d, url) => d.call(`/v1/override?url=${encodeURIComponent(url)}`);
const rawAsset = (d, siteKey, url) => fs.readFileSync(
  path.join(d.storeDir, 'sites', siteKey, 'raw_assets', loadSiteHistory(siteKey, d.storeDir).raw_asset_paths[url]), 'utf8');

test('the bundler-hash fallback never serves an edited chunk for a sibling chunk', async (t) => {
  const d = await startDaemon(t);
  const page = 'https://chunks.example/';
  const html = '<html><body><script src="/chunk-3f9a1c2e.js"></script><script src="/chunk-9b8c7d6e.js"></script><script src="/app.1a2b3c4d.js"></script></body></html>';
  const cap = await captureSnapshot(d, page, html, {
    '/chunk-3f9a1c2e.js': 'window.one = 1;', '/chunk-9b8c7d6e.js': 'window.two = 2;', '/app.1a2b3c4d.js': 'window.app = 1;',
  });
  await publishFiles(d, cap.siteKey, (f) => {
    f['src/chunk-3f9a1c2e.js'] = 'window.one = "edited";';
    f['src/app.1a2b3c4d.js'] = 'window.app = "edited";';
  });
  assert.match((await lookup(d, `${page}chunk-3f9a1c2e.js`)).json.body, /edited/);
  assert.equal((await lookup(d, `${page}chunk-9b8c7d6e.js`)).json.body, undefined, 'a captured sibling');
  assert.equal((await lookup(d, `${page}chunk-5e6f7a8b.js`)).json.body, undefined, 'could be either chunk after a redeploy');
  assert.equal((await lookup(d, `${page}app.9e8f7a6b.js`)).json.hashFallback, true, 'an unambiguous rename still matches');
});

test('inline-script edits stay on their page and survive an upstream re-capture as live splices', async (t) => {
  const d = await startDaemon(t);
  const page = 'https://inline.example/';
  const htmlOf = (title) => `<html><head><title>${title}</title><script>window.boot = 1;</script></head><body></body></html>`;
  const snap = (title) => d.call('/v1/capture', { method: 'POST', body: { url: page, privilegedSnapshot: {
    html: htmlOf(title), scripts: [{ inline: true, code: 'window.boot = 1;' }],
  } } });
  const cap = (await snap('one')).json;
  const files = loadSnapshotFiles(cap.siteKey, cap.rev, d.storeDir);
  const inlineFile = Object.keys(files).find((f) => /^src\/inline/.test(f));
  assert.ok(inlineFile, Object.keys(files).join());
  await publishFiles(d, cap.siteKey, (f) => { f[inlineFile] = 'window.boot = "edited";'; });

  const home = (await lookup(d, page)).json;
  assert.equal(home.inlinePatches?.length, 1, JSON.stringify(home));
  assert.ok(!home.inlinePatches[0].exactOnly);
  const other = (await lookup(d, `${page}other`)).json;
  assert.equal(other.inlinePatches?.[0]?.exactOnly, true, 'no ordinal fallback on another page');

  assert.equal((await snap('two')).status, 200);
  const after = (await lookup(d, page)).json;
  assert.equal(after.body, undefined, 'the stale document must not be served whole');
  assert.equal(after.inlinePatches?.length, 1);
});

test('mergeDynamic and re-capture keep the shipped bytes as raw assets, not healed or overridden code', async (t) => {
  const d = await startDaemon(t);
  const page = 'https://merge.example/';
  const html = '<html><body><script src="/app.js"></script></body></html>';
  const shipped = 'function a(b){return b+1}window.r=a(1);';
  const cap = await captureSnapshot(d, page, html, { '/app.js': shipped });
  const url = `${page}app.js`;
  assert.notEqual(loadSnapshotFiles(cap.siteKey, cap.rev, d.storeDir)['src/app.js'], shipped, 'fixture: the workspace file is normalized');

  await captureSnapshot(d, page, html, { '/lazy.js': 'window.lazy=1;' }, { mergeDynamic: true });
  assert.equal(rawAsset(d, cap.siteKey, url), shipped);

  await publishFiles(d, cap.siteKey, (f) => { f['src/app.js'] = f['src/app.js'].replace('+ 1', '+ 41'); });
  const live = (await lookup(d, url)).json.body;
  assert.match(live, /41/);
  await captureSnapshot(d, page, html, { '/app.js': live });
  assert.equal(rawAsset(d, cap.siteKey, url), shipped, 'the edit is not mistaken for a new upstream');
});

test('adding a route keeps healed source of assets it shares; a truncated raw asset is rewritten', async (t) => {
  const origin = await startSite(t);
  const d = await startDaemon(t);
  const a = await capture(d, `${origin}/a`);
  const healed = '// healed\nwindow.v = 1;\n';
  assert.equal(createImmutableSnapshotRevision(a.siteKey, { 'src/shared.js': healed }, { storeDir: d.storeDir, captureMethod: 'sourcemedic_heal' }).ok, true);
  const added = await captureAdditionalRoute(a.siteKey, `${origin}/b`, { storeDir: d.storeDir });
  assert.equal(added.ok, true, JSON.stringify(added));
  const files = loadSnapshotFiles(a.siteKey, added.rev, d.storeDir);
  assert.ok(files['routes/b.html']);
  assert.equal(files['src/shared.js'], healed);

  const url = `${origin}/shared.js`;
  const rawPath = path.join(d.storeDir, 'sites', a.siteKey, 'raw_assets', loadSiteHistory(a.siteKey, d.storeDir).raw_asset_paths[url]);
  fs.writeFileSync(rawPath, '');
  await capture(d, `${origin}/a`);
  assert.equal(rawAsset(d, a.siteKey, url), 'window.v=1;\n');
});

test('preview does not replace a bundle with one of its split modules', async (t) => {
  const d = await startDaemon(t);
  const page = 'https://split.example/';
  const raw = '(function(){function a(x){return x+1}function b(y){return y*2}window.o=a(b(1))})();';
  const cap = await captureSnapshot(d, page, '<html><body><script src="/app.js"></script></body></html>', { '/app.js': raw }, { layout: 'dist_src' });
  const manifest = { parent_asset_url: `${page}app.js`, parent_virtual_path: 'dist/app.js', heal_status: 'healed' };
  const rev = createImmutableSnapshotRevision(cap.siteKey, {
    'src/a.js': 'function a(x) {\n  return x + 1;\n}\n', 'src/b.js': 'function b(y) {\n  return y * 2;\n}\n',
  }, { storeDir: d.storeDir, captureMethod: 'sourcemedic_heal', manifestsByPath: { 'src/a.js': manifest, 'src/b.js': manifest } });
  assert.equal(rev.ok, true);
  const res = await d.call('/v1/preview', { method: 'POST', body: { siteKey: cap.siteKey, files: { 'src/a.js': 'function a(x) {\n  return x + 9;\n}\n' } } });
  assert.deepEqual(res.json.notPreviewable, ['src/a.js']);
  assert.equal(res.json.overrideCount, 0);
});

test('a site lock released between the two lock calls reports a retryable 409, not ENOENT', (t) => {
  const storeDir = tempStore(t);
  const read = fs.readFileSync;
  t.after(() => { fs.readFileSync = read; });
  withSiteHistoryLock('https_lock_example', storeDir, () => {
    fs.readFileSync = (file, ...rest) => {
      if (String(file).includes('site-locks')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return read(file, ...rest);
    };
    assert.throws(() => withSiteHistoryLock('https_lock_example', storeDir, () => {}), { code: 'site_update_in_progress', statusCode: 409 });
    fs.readFileSync = read;
  });
});

test('watch: stop() clears the preview after an in-flight sync, and every request names the workspace owner', async (t) => {
  const ws = tempStore(t);
  fs.writeFileSync(path.join(ws, 'index.html'), '<h1>x</h1>');
  const done = [];
  let sawPost;
  const posted = new Promise((r) => { sawPost = r; });
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'POST') sawPost();
    setTimeout(() => {
      done.push([req.method, req.headers['x-vitamin-container']]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    }, req.method === 'POST' ? 150 : 0);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const before = process.env.SLIVERBACK_CONTAINER;
  process.env.SLIVERBACK_CONTAINER = 'work';
  t.after(() => {
    if (before === undefined) delete process.env.SLIVERBACK_CONTAINER;
    else process.env.SLIVERBACK_CONTAINER = before;
    server.closeAllConnections?.();
    server.close();
  });
  const watcher = startWorkspaceWatch({ workspaceDir: ws, siteKey: 'https_watch_example', daemonUrl: `http://127.0.0.1:${server.address().port}`, daemonToken: 'x', storeDir: tempStore(t) });
  const sync = watcher.syncNow();
  await posted;
  await watcher.stop();
  await sync;
  assert.deepEqual(done, [['POST', 'work'], ['DELETE', 'work']]);
});
