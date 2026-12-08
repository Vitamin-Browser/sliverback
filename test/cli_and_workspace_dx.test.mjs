import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { detectWorkspaceContext } from '../bin/sliverback.mjs';

// Detached daemons started by this file's CLI runs stop when the test process dies (even if killed).
process.env.SLIVERBACK_EXIT_WITH_PID = String(process.pid);

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'sliverback.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

test('CLI lifecycle: start -d -> clone -> cwd workspace auto-detection -> verify/screenshot/diff -> toggle/changes/handoff -> stop', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-cli-dx-'));
  const storeDir = path.join(tmpRoot, 'store');
  const cloneDir = path.join(tmpRoot, 'my-site');
  const shotPath = path.join(tmpRoot, 'after.png');
  const diffDir = path.join(tmpRoot, 'diff-out');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const site = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body style="background:#fff;color:#000;"><h1 id="h">Upstream Title</h1><script src="/app.js"></script></body></html>');
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('document.getElementById("h").textContent = "Upstream JS";\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;

  const daemonPort = await freePort();
  const env = {
    ...process.env,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_PORT: String(daemonPort),
    GIT_AUTHOR_NAME: 'CLI Test',
    GIT_AUTHOR_EMAIL: 'cli@sliverback.dev',
    GIT_COMMITTER_NAME: 'CLI Test',
    GIT_COMMITTER_EMAIL: 'cli@sliverback.dev',
  };
  const cli = (args, cwd = tmpRoot) => execFileAsync(process.execPath, [CLI_PATH, ...args], { env, cwd });

  // 1. Background daemon start (-d) + clean teardown on test exit
  const startOut = await cli(['start', '-d', '--port', String(daemonPort), '--json']);
  const started = JSON.parse(startOut.stdout);
  assert.equal(started.ok, true);
  assert.equal(started.port, daemonPort);
  t.after(async () => { await cli(['stop']).catch(() => {}); });

  // 2. Clone live site via CLI
  await cli(['clone', siteUrl, cloneDir]);
  assert.ok(fs.existsSync(path.join(cloneDir, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(cloneDir, 'src', 'app.js')));

  // 3. Workspace context auto-detection from nested subdirectory
  const detected = detectWorkspaceContext(path.join(cloneDir, 'src'));
  assert.ok(detected, 'detected cloned workspace from subdirectory');
  assert.equal(detected.root, cloneDir);
  assert.equal(detected.url, siteUrl);

  // 4. Zero-arg CLI commands inside cloned workspace!
  const statusOut = JSON.parse((await cli(['status', '--json'], cloneDir)).stdout);
  assert.equal(statusOut.ok, true);
  assert.equal(statusOut.workspace?.siteKey, detected.siteKey);

  // Edit local file & run zero-arg screenshot + verify + diff
  fs.writeFileSync(path.join(cloneDir, 'src', 'app.js'), 'document.getElementById("h").textContent = "Edited Via CLI"; document.body.style.background = "#111";\n', 'utf8');
  const verifyOut = JSON.parse((await cli(['verify', '--out', shotPath], cloneDir)).stdout);
  assert.equal(verifyOut.ok, true, `verify failed: ${JSON.stringify(verifyOut)}`);
  assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 200, 'zero-arg screenshot PNG written');

  const diffOut = JSON.parse((await cli(['diff', '--out-dir', diffDir], cloneDir)).stdout);
  assert.equal(diffOut.ok, true, `diff failed: ${JSON.stringify(diffOut)}`);
  assert.ok(diffOut.changedPixels > 0, `expected non-zero visual diff, got ${JSON.stringify(diffOut)}`);

  // 5. Zero-arg toggle off/on, handoff --prepare-only (CLI-first CLAUDE.md, no .mcp.json!)
  const togOff = JSON.parse((await cli(['toggle', '--off'], cloneDir)).stdout);
  assert.equal(togOff.enabled, false);
  const togOn = JSON.parse((await cli(['toggle', '--on'], cloneDir)).stdout);
  assert.equal(togOn.enabled, true);

  const handoffOut = JSON.parse((await cli(['handoff', '--prepare-only', '--task', 'Add dark mode'], cloneDir)).stdout);
  assert.equal(handoffOut.ok, true);
  assert.ok(fs.existsSync(path.join(cloneDir, 'CLAUDE.md')), 'CLAUDE.md written');
  assert.ok(fs.existsSync(path.join(cloneDir, 'HANDOFF_TASK.md')), 'HANDOFF_TASK.md written');
  assert.ok(!fs.existsSync(path.join(cloneDir, '.mcp.json')), 'CLI-first handoff does NOT create .mcp.json');

  // 6. Doctor & proxy trust-ca --json
  const docOut = JSON.parse((await cli(['doctor', '--json'])).stdout);
  assert.equal(docOut.ok, true);
  const caOut = JSON.parse((await cli(['proxy', 'trust-ca', '--json'])).stdout);
  assert.equal(caOut.ok, true);
  assert.ok(fs.existsSync(caOut.certPath), 'local Root CA generated');

  // 7. Stop background daemon cleanly
  const stopOut = JSON.parse((await cli(['stop'])).stdout);
  assert.equal(stopOut.ok, true);
  assert.equal(stopOut.stopped, true);
});
