import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ATHELAS_CHECKPOINT,
  DEFAULT_ATHELAS_HF_REPO,
  DEFAULT_SMEAGOL_CHECKPOINT,
  DEFAULT_SMEAGOL_HF_REPO,
} from '../src/brain_config.mjs';
import { POSIX_NATIVE_HOST_ROOTS } from '../src/extensions_installer.mjs';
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

  // 4. --browser firefox returns Firefox instructions only.
  const ffRes = await runCli(['extensions', 'install', '--browser', 'firefox', '--json'], { env });
  assert.equal(ffRes.code, 0, ffRes.stderr);
  const ffData = JSON.parse(ffRes.stdout);
  assert.equal(ffData.chrome, null);
  assert.ok(ffData.firefox.manifestPath.endsWith('manifest.json'));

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

test('sliverback brain configure/status/test --json: 0600 brain.json, defaults, env-only keys & OpenAI /v1/models check', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-brain-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { storeDir, env } = isolatedEnv(tmp);

  // 1. Default status before configuration
  const statusBefore = JSON.parse((await runCli(['brain', 'status', '--json'], { env })).stdout);
  assert.equal(statusBefore.ok, true);
  assert.equal(statusBefore.configured, false);
  assert.equal(statusBefore.config.smeagol_checkpoint, DEFAULT_SMEAGOL_CHECKPOINT);
  assert.equal(statusBefore.config.athelas_checkpoint, DEFAULT_ATHELAS_CHECKPOINT);
  assert.equal(statusBefore.config.smeagol_hf_repo, DEFAULT_SMEAGOL_HF_REPO);
  assert.equal(statusBefore.config.athelas_hf_repo, DEFAULT_ATHELAS_HF_REPO);

  // 2. Configure Tinker provider -> writes 0600 ~/.sliverback/brain.json
  const cfgTinkerRes = await runCli(['brain', 'configure', '--provider', 'tinker', '--json'], { env });
  assert.equal(cfgTinkerRes.code, 0, cfgTinkerRes.stderr);
  const cfgTinker = JSON.parse(cfgTinkerRes.stdout);
  assert.equal(cfgTinker.ok, true);
  assert.equal(cfgTinker.config.provider, 'tinker');
  assert.equal(cfgTinker.config.api_key_env, 'TINKER_API_KEY');
  assert.equal(cfgTinker.configPath, path.join(storeDir, 'brain.json'));
  assert.ok(fs.existsSync(cfgTinker.configPath));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cfgTinker.configPath).mode & 0o777, 0o600, 'brain.json must be 0600');
  }

  // 3. Brain test for Tinker fails cleanly when TINKER_API_KEY is unset and passes when set
  const tinkerFail = await runCli(['brain', 'test', '--json'], { env });
  assert.equal(tinkerFail.code, 1);
  const tinkerFailJson = JSON.parse(tinkerFail.stdout);
  assert.equal(tinkerFailJson.ok, false);
  assert.equal(tinkerFailJson.apiKeySet, false);
  assert.match(tinkerFailJson.startCommand, /TINKER_API_KEY/);

  const tinkerPass = await runCli(['brain', 'test', '--json'], { env: { ...env, TINKER_API_KEY: 'tk_dummy_for_test' } });
  assert.equal(tinkerPass.code, 0, tinkerPass.stderr);
  const tinkerPassJson = JSON.parse(tinkerPass.stdout);
  assert.equal(tinkerPassJson.ok, true);
  assert.equal(tinkerPassJson.apiKeySet, true);

  // 4. Configure OpenAI-compatible server & test /v1/models reachability (env key passed via header, never saved to disk)
  let seenAuth = '';
  const mockModelServer = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      seenAuth = req.headers.authorization || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'smeagol-26b' }, { id: 'athelas-26b' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockModelServer.listen(0, '127.0.0.1', r));
  t.after(() => { mockModelServer.closeAllConnections?.(); mockModelServer.close(); });
  const baseUrl = `http://127.0.0.1:${mockModelServer.address().port}/v1`;

  const cfgOpenAi = JSON.parse((await runCli([
    'brain', 'configure',
    '--provider', 'openai',
    '--url', baseUrl,
    '--model', 'smeagol-26b',
    '--json',
  ], { env })).stdout);
  assert.equal(cfgOpenAi.ok, true);
  assert.equal(cfgOpenAi.config.provider, 'openai_compat');
  assert.equal(cfgOpenAi.config.base_url, baseUrl);
  assert.equal(cfgOpenAi.config.api_key_env, 'OPENAI_API_KEY');

  const secretVal = 'sk-never-write-me-to-brain-json';
  const openAiTestRes = await runCli(['brain', 'test', '--json'], { env: { ...env, OPENAI_API_KEY: secretVal } });
  assert.equal(openAiTestRes.code, 0, openAiTestRes.stderr);
  const openAiTest = JSON.parse(openAiTestRes.stdout);
  assert.equal(openAiTest.ok, true);
  assert.deepEqual(openAiTest.models, ['smeagol-26b', 'athelas-26b']);
  assert.equal(seenAuth, `Bearer ${secretVal}`);
  assert.ok(!fs.readFileSync(cfgOpenAi.configPath, 'utf8').includes(secretVal), 'raw API key is never written to brain.json');

  // 5. Reject raw secret accidentally passed to --api-key-env
  const badEnvRes = await runCli(['brain', 'configure', '--api-key-env', 'sk-raw-secret', '--json'], { env });
  assert.equal(badEnvRes.code, 2);
  assert.match(badEnvRes.stderr, /never a raw API key/);
});

test('sliverback setup --json with --tinker and --model-url configures brain.json and reports extensions + health', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-setup-dx-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { storeDir, env } = isolatedEnv(tmp);

  const setupTinkerRes = await runCli(['setup', '--tinker', '--json'], { env: { ...env, TINKER_API_KEY: 'tk_setup_ok' } });
  assert.equal(setupTinkerRes.code, 0, setupTinkerRes.stderr);
  const setupTinker = JSON.parse(setupTinkerRes.stdout);
  assert.equal(setupTinker.brain.configured, true);
  assert.equal(setupTinker.brain.configuredNow, true);
  assert.equal(setupTinker.brain.provider, 'tinker');
  assert.equal(setupTinker.brain.healthy, true);
  assert.equal(setupTinker.brain.configPath, path.join(storeDir, 'brain.json'));
  assert.ok(fs.existsSync(setupTinker.brain.configPath));
  assert.ok(setupTinker.extensions.chrome.endsWith(path.join('extensions', 'dist', 'chrome')));
  assert.ok(setupTinker.extensions.firefoxManifest.endsWith(path.join('extensions', 'dist', 'firefox', 'manifest.json')));
  assert.ok(Array.isArray(setupTinker.agents));
  assert.ok(typeof setupTinker.health?.summary === 'string' && setupTinker.health.summary.length > 0);

  // Setup with --model-url probes /v1/models
  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'smeagol-26b' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  t.after(() => { mockSrv.closeAllConnections?.(); mockSrv.close(); });
  const modelUrl = `http://127.0.0.1:${mockSrv.address().port}/v1`;

  const setupUrlRes = await runCli(['setup', '--model-url', modelUrl, '--json'], { env });
  assert.equal(setupUrlRes.code, 0, setupUrlRes.stderr);
  const setupUrl = JSON.parse(setupUrlRes.stdout);
  assert.equal(setupUrl.brain.provider, 'openai_compat');
  assert.equal(setupUrl.brain.baseUrl, modelUrl);
  assert.equal(setupUrl.brain.healthy, true);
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
