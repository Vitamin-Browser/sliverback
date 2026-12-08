import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { threeWayRebaseSiteFiles } from '../src/sliverback_store.mjs';

// Detached daemons started by this file's CLI runs stop when the test process dies (even if killed).
process.env.SLIVERBACK_EXIT_WITH_PID = String(process.pid);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.resolve(__dirname, '..', 'bin');

test('git clone sliverback:// -> edit -> git push -> live override & rollback', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-git-test-'));
  const storeDir = path.join(tmpRoot, 'store');
  const cloneDir = path.join(tmpRoot, 'workspace');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const site = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body><h1 id="title">Original</h1><script src="/app.js"></script></body></html>');
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('function greet(n){return "Hello "+n;}document.getElementById("title").textContent=greet("World");\n');
    } else if (req.url === '/style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('h1 { color: black; }\n');
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const sitePort = site.address().port;
  const siteUrl = `http://127.0.0.1:${sitePort}/`;

  const daemon = createSliverbackDaemon({ port: 0, storeDir, requireToken: true });
  const daemonInfo = await daemon.start();
  t.after(() => daemon.stop());

  const gitEnv = {
    ...process.env,
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_DAEMON_URL: `http://127.0.0.1:${daemonInfo.port}`,
    SLIVERBACK_AUTH_TOKEN: daemonInfo.token,
    GIT_AUTHOR_NAME: 'Test Agent',
    GIT_AUTHOR_EMAIL: 'agent@sliverback.dev',
    GIT_COMMITTER_NAME: 'Test Agent',
    GIT_COMMITTER_EMAIL: 'agent@sliverback.dev',
  };

  await execFileAsync('git', ['clone', `sliverback://http/127.0.0.1:${sitePort}/`, cloneDir], { env: gitEnv });
  assert.ok(fs.existsSync(path.join(cloneDir, 'AGENTS.md')), 'AGENTS.md generated');
  assert.ok(fs.existsSync(path.join(cloneDir, 'index.html')), 'index.html cloned');

  // Ensure AGENTS.md does not leak unrelated browser names
  const agentsMd = fs.readFileSync(path.join(cloneDir, 'AGENTS.md'), 'utf8');
  assert.ok(!/vitamin/i.test(agentsMd), 'AGENTS.md must stay standalone');

  // Edit the cloned JS file and push live
  const appPath = path.join(cloneDir, 'src', 'app.js');
  assert.ok(fs.existsSync(appPath), 'src/app.js cloned');
  const origJs = fs.readFileSync(appPath, 'utf8');
  fs.writeFileSync(appPath, origJs.replace('Hello ', 'Sliverback '), 'utf8');

  await execFileAsync('git', ['-C', cloneDir, 'add', '-A'], { env: gitEnv });
  await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'Update greeting'], { env: gitEnv });
  await execFileAsync('git', ['-C', cloneDir, 'push', 'origin', 'main'], { env: gitEnv });

  // Daemon should immediately serve the live override
  const ovResp = await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/override?url=${encodeURIComponent(`${siteUrl}app.js`)}`, {
    headers: { 'X-Sliverback-Token': daemonInfo.token },
  });
  assert.equal(ovResp.status, 200);
  const ov = await ovResp.json();
  assert.equal(ov.hit, true);
  assert.ok(ov.body.includes('Sliverback '), 'daemon serves modified JS body');

  // HTML request on the same origin gets SRI strip metadata
  const htmlOvResp = await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/override?url=${encodeURIComponent(siteUrl)}`, {
    headers: { 'X-Sliverback-Token': daemonInfo.token },
  });
  assert.equal(htmlOvResp.status, 200);
  const htmlOv = await htmlOvResp.json();
  assert.equal(htmlOv.hit, false);
  assert.ok(htmlOv.stripSriUrls.some((u) => u.endsWith('/app.js')));

  // Rollback publication restores clean state
  const statusRes = await (await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/status`, {
    headers: { 'X-Sliverback-Token': daemonInfo.token },
  })).json();
  const siteKey = statusRes.sites[0].siteKey;
  const rbResp = await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/sites/rollback-publication`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': daemonInfo.token },
    body: JSON.stringify({ siteKey }),
  });
  assert.equal(rbResp.status, 200);

  // 3-way AST rebase merges non-overlapping agent & upstream edits cleanly
  const rebase = threeWayRebaseSiteFiles(
    { 'src/app.js': 'function a() { return 1; }\nfunction b() { return 2; }\n' },
    { 'src/app.js': 'function a() { return 10; }\nfunction b() { return 2; }\n' },
    { 'src/app.js': 'function a() { return 1; }\nfunction b() { return 20; }\n' },
  );
  assert.equal(rebase.ok, true);
  assert.ok(rebase.mergedFiles['src/app.js'].includes('10'));
  assert.ok(rebase.mergedFiles['src/app.js'].includes('20'));
});
