#!/usr/bin/env node
/**
 * Pure-Node length-framed Chromium Native Messaging host for Sliverback (`dev.sliverback.host`).
 *
 * Zero Python dependency. Protocol-compatible with `extensions/chrome/native-host/host.py`:
 *   4-byte little-endian unsigned length prefix + UTF-8 JSON object in both directions.
 *
 * Operations (`{"operation": ...}`):
 *   connect         -> { ok, home, port, token }: discovers the local daemon (`daemon.json` +
 *                      `daemon.token` in $SLIVERBACK_HOME, default ~/.sliverback) and starts one
 *                      when none answers.
 *   developer-tools -> { ok, directory, launchers }: previews, or with `"confirm": true` writes,
 *                      pure-Node launcher scripts in <home>/bin pinned to this store & daemon.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..', '..', '..');
const MAX_FRAME = 64 * 1024 * 1024;
const SCRIPT_SUFFIXES = new Set(['.mjs', '.js', '.cjs']);

let ownedProcess = null;
let lastPort = 0;
let stopping = false;

function loadConfig() {
  const cfgPath = process.env.SLIVERBACK_HOST_CONFIG;
  if (!cfgPath) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {};
  }
}

function resolveHome() {
  return path.resolve(process.env.SLIVERBACK_HOME || path.join(os.homedir(), '.sliverback'));
}

async function probe(home) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
    const token = fs.readFileSync(path.join(home, 'daemon.token'), 'utf8').trim();
    const port = Number(info?.port);
    if (!Number.isInteger(port) || port <= 0 || port >= 65536 || !token) return null;
    const resp = await fetch(`http://127.0.0.1:${port}/v1/status?readiness=1`, {
      headers: { 'X-Sliverback-Token': token },
      signal: AbortSignal.timeout(1000),
    });
    if (resp.status === 200) {
      lastPort = port;
      return { ok: true, home, port, token };
    }
  } catch {}
  return null;
}

function daemonCommand(config) {
  const entry = config.daemon || path.join(PKG_ROOT, 'src', 'sliverback_daemon.mjs');
  if (!fs.existsSync(entry) || !fs.statSync(entry).isFile()) {
    throw new Error(`Sliverback daemon not found: ${entry}`);
  }
  const ext = path.extname(entry).toLowerCase();
  if (SCRIPT_SUFFIXES.has(ext)) {
    return [process.env.NODE_BIN || process.execPath, [entry]];
  }
  return [entry, []];
}

function spawnDaemon(home, config) {
  let port = lastPort;
  if (!port) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
      const parsed = Number(info?.port);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) port = parsed;
    } catch {}
  }
  const env = { ...process.env, SLIVERBACK_HOME: home };
  if (port > 0 && port < 65536) {
    env.SLIVERBACK_PORT = String(port);
  } else if (config.port !== undefined && config.port !== null) {
    env.SLIVERBACK_PORT = String(Number(config.port));
  }
  const [cmd, args] = daemonCommand(config);
  const logFd = fs.openSync(path.join(home, 'daemon.log'), 'a', 0o600);
  const child = spawn(cmd, args, {
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  if (!config.ownDaemon) child.unref();
  return child;
}

function tryAcquireLock(lockPath) {
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > 15_000) {
        fs.rmSync(lockPath, { force: true });
        return tryAcquireLock(lockPath);
      }
    } catch {}
    return false;
  }
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function connect() {
  const config = loadConfig();
  const home = resolveHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });

  const existing = await probe(home);
  if (existing) return existing;

  const lockPath = path.join(home, 'native-host.lock');
  let acquired = false;
  const lockDeadline = Date.now() + 10_000;
  while (Date.now() < lockDeadline) {
    const ready = await probe(home);
    if (ready) return ready;
    if (tryAcquireLock(lockPath)) {
      acquired = true;
      break;
    }
    await sleep(100);
  }

  try {
    const recheck = await probe(home);
    if (recheck) return recheck;
    const child = spawnDaemon(home, config);
    let exitedCode = null;
    child.once('exit', (code, signal) => { exitedCode = code ?? signal ?? 1; });
    if (config.ownDaemon) ownedProcess = child;

    for (let i = 0; i < 100; i++) {
      if (exitedCode !== null) {
        throw new Error(`Sliverback daemon exited; inspect ${path.join(home, 'daemon.log')}`);
      }
      const status = await probe(home);
      if (status) return status;
      await sleep(100);
    }
    throw new Error('Sliverback daemon startup timed out');
  } finally {
    if (acquired) {
      try { fs.rmSync(lockPath, { force: true }); } catch {}
    }
  }
}

function launcherCommands(config) {
  const node = process.env.NODE_BIN || process.execPath;
  return config.launchers || {
    sliverback: [node, path.join(PKG_ROOT, 'bin', 'sliverback.mjs')],
    'git-remote-sliverback': [node, path.join(PKG_ROOT, 'bin', 'git-remote-sliverback')],
  };
}

async function developerTools(confirm = false) {
  const config = loadConfig();
  const conn = await connect();
  const home = conn.home;
  const directory = path.join(home, 'bin');
  const launchers = [];
  for (const [name, command] of Object.entries(launcherCommands(config))) {
    const content = [
      `#!${process.env.NODE_BIN || process.execPath}`,
      "import { spawnSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `const home = ${JSON.stringify(home)};`,
      `const binDir = ${JSON.stringify(directory)};`,
      `const command = ${JSON.stringify(command)};`,
      'const info = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));',
      'const env = {',
      '  ...process.env,',
      '  SLIVERBACK_HOME: home,',
      '  SLIVERBACK_DAEMON_URL: `http://127.0.0.1:${info.port}`,',
      '  PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,',
      '};',
      'const res = spawnSync(command[0], [...command.slice(1), ...process.argv.slice(2)], { stdio: "inherit", env });',
      'process.exit(res.status ?? 1);',
      '',
    ].join('\n');
    const file = path.join(directory, name);
    launchers.push({ file, content });
    if (confirm) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const tmpFile = `${file}.tmp`;
      fs.writeFileSync(tmpFile, content, { mode: 0o700 });
      fs.renameSync(tmpFile, file);
    }
  }
  return { ok: true, directory, launchers };
}

function writeMessage(obj) {
  const data = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length, 0);
  process.stdout.write(Buffer.concat([header, data]));
}

async function handleMessage(raw) {
  try {
    const request = JSON.parse(raw.toString('utf8'));
    if (request?.operation === 'connect') return await connect();
    if (request?.operation === 'developer-tools') return await developerTools(request?.confirm === true);
    return { ok: false, error: 'unsupported_operation' };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function cleanupOwned() {
  stopping = true;
  if (ownedProcess && ownedProcess.exitCode === null && ownedProcess.signalCode === null) {
    try { ownedProcess.kill('SIGTERM'); } catch {}
  }
}

async function main() {
  const config = loadConfig();
  let supervisorTimer = null;
  if (config.ownDaemon) {
    supervisorTimer = setInterval(async () => {
      if (stopping) return;
      if (ownedProcess && (ownedProcess.exitCode !== null || ownedProcess.signalCode !== null)) {
        try { await connect(); } catch (err) {
          process.stderr.write(`Sliverback daemon restart failed: ${err?.message || err}\n`);
        }
      }
    }, 1000);
    supervisorTimer.unref();
  }

  let buf = Buffer.alloc(0);
  let queue = Promise.resolve();
  let aborted = false;

  const processBuffer = () => {
    while (!aborted) {
      if (buf.length < 4) return;
      const size = buf.readUInt32LE(0);
      if (size > MAX_FRAME) {
        aborted = true;
        writeMessage({ ok: false, error: 'frame_too_large', size, limit: MAX_FRAME });
        process.exitCode = 1;
        process.stdin.destroy();
        return;
      }
      if (buf.length < 4 + size) return;
      const payload = buf.subarray(4, 4 + size);
      buf = buf.subarray(4 + size);
      queue = queue.then(async () => {
        const reply = await handleMessage(payload);
        writeMessage(reply);
      });
    }
  };

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });

  await new Promise((resolve) => {
    process.stdin.once('end', () => {
      if (!aborted && buf.length > 0) {
        process.stderr.write('Truncated native frame\n');
        process.exitCode = 1;
      }
      resolve();
    });
    process.stdin.once('close', resolve);
  });

  await queue;
  if (supervisorTimer) clearInterval(supervisorTimer);
  cleanupOwned();
}

process.once('SIGINT', cleanupOwned);
process.once('SIGTERM', cleanupOwned);

main().catch((err) => {
  process.stderr.write(`${err?.message || err}\n`);
  cleanupOwned();
  process.exit(1);
});
