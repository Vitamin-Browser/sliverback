import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DAEMON_PORT = 47821;

export function sliverbackOwnerHeaders(env = process.env) {
  const headers = {};
  if (env.SLIVERBACK_CONTAINER) headers['X-Vitamin-Container'] = env.SLIVERBACK_CONTAINER;
  if (env.SLIVERBACK_PROFILE) headers['X-Vitamin-Profile'] = env.SLIVERBACK_PROFILE;
  return headers;
}

function sliverbackHome(env = process.env) {
  return path.resolve(env.SLIVERBACK_HOME || path.join(os.homedir(), '.sliverback'));
}

/**
 * Read `<SLIVERBACK_HOME>/daemon.json` (written by a running daemon), or null.
 */
export function readDaemonInfo(env = process.env) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(sliverbackHome(env), 'daemon.json'), 'utf8'));
    return info && typeof info === 'object' && Number(info.port) > 0 ? info : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the daemon base URL every Sliverback entry point (CLI, `git-remote-sliverback`,
 * watcher, proxy) should talk to, in priority order:
 *   1. `SLIVERBACK_DAEMON_URL`
 *   2. `<SLIVERBACK_HOME>/daemon.json` (the port the running daemon actually bound)
 *   3. `SLIVERBACK_PORT`
 *   4. `http://127.0.0.1:47821`
 */
export function resolveDaemonUrl(env = process.env) {
  const explicit = String(env.SLIVERBACK_DAEMON_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const info = readDaemonInfo(env);
  if (info) return `http://${info.host || '127.0.0.1'}:${info.port}`;
  return `http://127.0.0.1:${Number(env.SLIVERBACK_PORT) || DEFAULT_DAEMON_PORT}`;
}
