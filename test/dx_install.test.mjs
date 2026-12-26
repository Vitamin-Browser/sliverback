import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { FIREFOX_EXTENSION_ID, FIREFOX_NATIVE_HOST_ROOTS, POSIX_NATIVE_HOST_ROOTS } from '../src/extensions_installer.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';
import { discoverBrowserBinaries } from '../src/browser_driver.mjs';
import { removeWithRetry } from './teardown_helpers.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'sliverback.mjs');

async function runCli(args, { env, cwd = ROOT } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env,
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

function isolatedEnv(tmp, extra = {}) {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SLIVERBACK_HOME: path.join(home, '.sliverback'),
    ...extra,
  };
  delete env.TINKER_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.SOURCEMEDIC_URL;
  return { home, storeDir: env.SLIVERBACK_HOME, env };
}

function nativeHostFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function askNativeHost(wrapperPath, requests, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(wrapperPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdoutBuf = Buffer.alloc(0);
    let stderr = '';
    const replies = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Native host timed out. stderr=${stderr}`));
    }, 10_000);

    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdout.on('data', (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      while (stdoutBuf.length >= 4) {
        const len = stdoutBuf.readUInt32LE(0);
        if (stdoutBuf.length < 4 + len) break;
        const body = stdoutBuf.subarray(4, 4 + len).toString('utf8');
        stdoutBuf = stdoutBuf.subarray(4 + len);
        replies.push(JSON.parse(body));
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, replies, stderr });
    });

    for (const req of requests) {
      child.stdin.write(Buffer.isBuffer(req) ? req : nativeHostFrame(req));
    }
    child.stdin.end();
  });
}

test('sliverback extensions install --json (isolated HOME): pure-Node native host wrapper, browser auto-detect & wire handshake', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ext-install-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { home, storeDir, env } = isolatedEnv(tmp);

  // 1. Without --extension-id: creates pure-Node wrapper and prints Chrome 2-step + Firefox instructions.
  const noIdRes = await runCli(['extensions', 'install', '--json'], { env });
  assert.equal(noIdRes.code, 0, noIdRes.stderr);
  const noId = JSON.parse(noIdRes.stdout);
  assert.equal(noId.ok, true);
  assert.equal(noId.runtime, 'node');
  assert.equal(noId.paths.built, true);
  assert.equal(noId.chrome.manifestRegistered, false);
  assert.ok(fs.existsSync(noId.chrome.wrapperPath), 'native host wrapper created in ~/.sliverback/native-host/');
  assert.ok(noId.chrome.wrapperPath.startsWith(path.join(storeDir, 'native-host')));
  const wrapperBody = fs.readFileSync(noId.chrome.wrapperPath, 'utf8');
  assert.ok(wrapperBody.includes(process.execPath), 'wrapper embeds absolute node binary path');
  assert.match(wrapperBody, /host\.mjs/, 'wrapper invokes pure-Node host.mjs');
  assert.doesNotMatch(wrapperBody, /python3/, 'wrapper has zero python3 requirement');
  assert.ok(noId.chrome.steps.some((s) => s.includes(noId.paths.chrome)), 'Chrome instructions include unpacked path');
  assert.ok(noId.chrome.steps.some((s) => s.includes('sliverback extensions install --extension-id')), 'Chrome instructions include one-liner');
  assert.ok(noId.firefox.manifestPath.endsWith(path.join('extensions', 'dist', 'firefox', 'manifest.json')));
  assert.ok(noId.firefox.steps.some((s) => s.includes('about:debugging')));

  // 2. With --extension-id: registers manifest in auto-detected Chromium-family profiles under isolated HOME.
  const extId = 'abcdefghijklmnopabcdefghijklmnop';
  const platKey = process.platform === 'darwin' ? 'darwin' : 'linux';
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.join(home, POSIX_NATIVE_HOST_ROOTS[platKey].chromium), { recursive: true });
    fs.mkdirSync(path.join(home, POSIX_NATIVE_HOST_ROOTS[platKey].brave), { recursive: true });
  }
  const withIdRes = await runCli(['extensions', 'install', '--browser', 'all', '--extension-id', extId, '--json'], { env });
  assert.equal(withIdRes.code, 0, withIdRes.stderr);
  const withId = JSON.parse(withIdRes.stdout);
  assert.equal(withId.ok, true);
  assert.equal(withId.chrome.manifestRegistered, true);
  assert.deepEqual(withId.chrome.extensionIds, [extId]);

  if (process.platform !== 'win32') {
    const chromiumManifestPath = path.join(home, POSIX_NATIVE_HOST_ROOTS[platKey].chromium, 'NativeMessagingHosts', 'dev.sliverback.host.json');
    const braveManifestPath = path.join(home, POSIX_NATIVE_HOST_ROOTS[platKey].brave, 'NativeMessagingHosts', 'dev.sliverback.host.json');
    assert.ok(fs.existsSync(chromiumManifestPath), 'registered chromium native host manifest');
    assert.ok(fs.existsSync(braveManifestPath), 'registered brave native host manifest');
    const manifest = JSON.parse(fs.readFileSync(chromiumManifestPath, 'utf8'));
    assert.equal(manifest.name, 'dev.sliverback.host');
    assert.equal(manifest.type, 'stdio');
    assert.equal(manifest.path, withId.chrome.wrapperPath);
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extId}/`]);
  }

  // 3. Invalid extension ID fails with exit code 2.
  const badIdRes = await runCli(['extensions', 'install', '--extension-id', 'not-valid', '--json'], { env });
  assert.equal(badIdRes.code, 2);
  assert.match(badIdRes.stderr, /Invalid Chrome extension ID/);

  // 4. --browser firefox registers Firefox native messaging host manifest with allowed_extensions.
  const ffRes = await runCli(['extensions', 'install', '--browser', 'firefox', '--json'], { env });
  assert.equal(ffRes.code, 0, ffRes.stderr);
  const ffData = JSON.parse(ffRes.stdout);
  assert.equal(ffData.chrome, null);
  assert.ok(ffData.firefox.manifestPath.endsWith('manifest.json'));
  assert.equal(ffData.firefox.extensionId, FIREFOX_EXTENSION_ID);
  assert.ok(fs.existsSync(ffData.firefox.wrapperPath), 'Firefox native host wrapper created');
  if (process.platform !== 'win32') {
    assert.equal(ffData.firefox.manifestRegistered, true);
    const ffNativeManifestPath = path.join(home, FIREFOX_NATIVE_HOST_ROOTS[platKey], 'dev.sliverback.host.json');
    assert.ok(fs.existsSync(ffNativeManifestPath), 'registered Firefox native host manifest');
    const ffManifest = JSON.parse(fs.readFileSync(ffNativeManifestPath, 'utf8'));
    assert.equal(ffManifest.name, 'dev.sliverback.host');
    assert.equal(ffManifest.type, 'stdio');
    assert.equal(ffManifest.path, ffData.firefox.wrapperPath);
    assert.deepEqual(ffManifest.allowed_extensions, [FIREFOX_EXTENSION_ID]);
  }

  // 5. Execute the generated pure-Node native host wrapper and verify length-prefixed JSON handshake.
  const fakeToken = 'sb_test_pure_node_native_host_token_12345';
  const mockDaemon = http.createServer((req, res) => {
    if (req.url === '/v1/status?readiness=1' && req.headers['x-sliverback-token'] === fakeToken) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'sliverback-daemon' }));
      return;
    }
    res.writeHead(401);
    res.end();
  });
  await new Promise((r) => mockDaemon.listen(0, '127.0.0.1', r));
  t.after(() => { mockDaemon.closeAllConnections?.(); mockDaemon.close(); });
  const mockPort = mockDaemon.address().port;

  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(path.join(storeDir, 'daemon.json'), JSON.stringify({ port: mockPort, host: '127.0.0.1', pid: process.pid }));
  fs.writeFileSync(path.join(storeDir, 'daemon.token'), `${fakeToken}\n`, { mode: 0o600 });

  const hostOut = await askNativeHost(
    withId.chrome.wrapperPath,
    [{ operation: 'connect' }, { operation: 'unknown_op' }],
    env,
  );
  assert.equal(hostOut.code, 0, hostOut.stderr);
  assert.equal(hostOut.replies.length, 2);
  assert.deepEqual(hostOut.replies[0], {
    ok: true,
    home: storeDir,
    port: mockPort,
    token: fakeToken,
  });
  assert.deepEqual(hostOut.replies[1], { ok: false, error: 'unsupported_operation' });
});

test('sliverback setup --json reports extensions, agents and health; it keeps no model config', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-setup-dx-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { storeDir, env } = isolatedEnv(tmp);

  const res = await runCli(['setup', '--json'], { env });
  assert.equal(res.code, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.brain, undefined, 'models are configured where they are used (the embedding browser), not in ~/.sliverback');
  assert.ok(!fs.existsSync(path.join(storeDir, 'brain.json')));
  assert.ok(report.extensions.chrome.endsWith(path.join('extensions', 'dist', 'chrome')));
  assert.ok(report.extensions.firefoxManifest.endsWith(path.join('extensions', 'dist', 'firefox', 'manifest.json')));
  assert.ok(Array.isArray(report.agents));
  assert.ok(typeof report.health?.summary === 'string' && report.health.summary.length > 0);

  const removed = await runCli(['brain', 'status', '--json'], { env });
  assert.notEqual(removed.code, 0, 'the brain subcommand is gone');
});

test('openManagedBrowser({ withExtension: true }) loads bundled extensions/dist/chrome in Chromium', async (t) => {
  const bins = discoverBrowserBinaries();
  if (!bins.chromium) {
    t.skip('No Chromium/Chrome binary installed');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-open-ext-'));
  let session = null;
  t.after(async () => {
    try { await session?.close(); } finally { await removeWithRetry(tmp); }
  });

  session = await openManagedBrowser({
    url: 'about:blank',
    engine: 'chromium',
    headless: true,
    withExtension: true,
    storeDir: path.join(tmp, 'store'),
    autoReload: false,
  });

  assert.equal(session.ok, true);
  assert.ok(session.extensionPath && session.extensionPath.endsWith(path.join('extensions', 'dist', 'chrome')));
  assert.ok(session.child.spawnargs.some((a) => a === `--load-extension=${session.extensionPath}`), 'Chromium spawned with --load-extension');
});
