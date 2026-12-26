/**
 * Pure-Node Browser Extension Resolver & Native Messaging Host Installer
 * (`sliverback extensions install`).
 *
 * Zero Python dependency: writes a self-contained wrapper script in
 * `~/.sliverback/native-host/` that invokes `extensions/chrome/native-host/host.mjs`
 * with the absolute Node.js binary path, and registers Chrome/Chromium/Brave/Edge
 * Native Messaging manifests on Linux, macOS, and Windows.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

export const NATIVE_HOST_NAME = 'dev.sliverback.host';
export const NATIVE_HOST_DESCRIPTION = 'Sliverback local companion daemon bridge';
export const FIREFOX_EXTENSION_ID = 'sliverback@sliverback.dev';
export const GITHUB_RELEASES_URL = 'https://github.com/Vitamin-Browser/sliverback/releases/latest';

export const FIREFOX_NATIVE_HOST_ROOTS = Object.freeze({
  linux: '.mozilla/native-messaging-hosts',
  darwin: 'Library/Application Support/Mozilla/NativeMessagingHosts',
  win32: 'Software\\Mozilla\\NativeMessagingHosts',
});

export const EXT_ID_RE = /^[a-p]{32}$/;
const HOST_NAME_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

export const CHROMIUM_BROWSERS = ['chrome', 'chrome-beta', 'chrome-dev', 'chromium', 'brave', 'edge'];

export const POSIX_NATIVE_HOST_ROOTS = Object.freeze({
  linux: Object.freeze({
    chrome: '.config/google-chrome',
    'chrome-beta': '.config/google-chrome-beta',
    'chrome-dev': '.config/google-chrome-unstable',
    chromium: '.config/chromium',
    brave: '.config/BraveSoftware/Brave-Browser',
    edge: '.config/microsoft-edge',
  }),
  darwin: Object.freeze({
    chrome: 'Library/Application Support/Google/Chrome',
    'chrome-beta': 'Library/Application Support/Google/Chrome Beta',
    'chrome-dev': 'Library/Application Support/Google/Chrome Dev',
    chromium: 'Library/Application Support/Chromium',
    brave: 'Library/Application Support/BraveSoftware/Brave-Browser',
    edge: 'Library/Application Support/Microsoft Edge',
  }),
});

export const WINDOWS_NATIVE_HOST_BROWSERS = Object.freeze({
  chrome: ['Software\\Google\\Chrome\\NativeMessagingHosts', 'Google\\Chrome\\User Data'],
  'chrome-beta': ['Software\\Google\\Chrome\\NativeMessagingHosts', 'Google\\Chrome Beta\\User Data'],
  'chrome-dev': ['Software\\Google\\Chrome\\NativeMessagingHosts', 'Google\\Chrome Dev\\User Data'],
  chromium: ['Software\\Chromium\\NativeMessagingHosts', 'Chromium\\User Data'],
  brave: ['Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts', 'BraveSoftware\\Brave-Browser\\User Data'],
  edge: ['Software\\Microsoft\\Edge\\NativeMessagingHosts', 'Microsoft\\Edge\\User Data'],
});

function platformKey(platform = process.platform) {
  if (platform === 'win32') return 'win32';
  if (platform === 'darwin') return 'darwin';
  return 'linux';
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function batchEscape(value) {
  return String(value).replace(/%/g, '%%');
}

export function resolveExtensionPaths({ buildIfMissing = false } = {}) {
  const dist = path.join(PKG_ROOT, 'extensions', 'dist');
  const chrome = path.join(dist, 'chrome');
  const firefox = path.join(dist, 'firefox');
  const chromeManifest = path.join(chrome, 'manifest.json');
  const firefoxManifest = path.join(firefox, 'manifest.json');
  const buildScript = path.join(PKG_ROOT, 'extensions', 'build.mjs');

  let built = fs.existsSync(chromeManifest) && fs.existsSync(firefoxManifest);
  let builtNow = false;
  if (!built && buildIfMissing && fs.existsSync(buildScript)) {
    execFileSync(process.execPath, [buildScript], { stdio: 'pipe', cwd: PKG_ROOT });
    built = fs.existsSync(chromeManifest) && fs.existsSync(firefoxManifest);
    builtNow = built;
  }

  return {
    built,
    builtNow,
    chrome,
    chromeManifest,
    firefox,
    firefoxManifest,
    chromeZip: path.join(dist, 'sliverback-chrome.zip'),
    firefoxXpi: path.join(dist, 'sliverback-firefox.xpi'),
    privacyPolicy: path.join(PKG_ROOT, 'extensions', 'PRIVACY.md'),
    nativeHostScript: path.join(PKG_ROOT, 'extensions', 'chrome', 'native-host', 'host.mjs'),
    chromeNativeHostInstaller: path.join(PKG_ROOT, 'extensions', 'chrome', 'native-host', 'install_native_host.py'),
    releasesUrl: GITHUB_RELEASES_URL,
  };
}

export function detectInstalledChromiumBrowsers({ homeDir = '', platform = process.platform, env = process.env } = {}) {
  const key = platformKey(platform);
  const resolvedHome = homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const found = [];
  if (key === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(resolvedHome, 'AppData', 'Local');
    for (const name of CHROMIUM_BROWSERS) {
      if (fs.existsSync(path.join(localAppData, WINDOWS_NATIVE_HOST_BROWSERS[name][1]))) {
        found.push(name);
      }
    }
    return found;
  }
  const roots = POSIX_NATIVE_HOST_ROOTS[key];
  for (const name of CHROMIUM_BROWSERS) {
    if (fs.existsSync(path.join(resolvedHome, roots[name]))) {
      found.push(name);
    }
  }
  return found;
}

export function writePureNodeNativeHostWrapper({
  storeDir,
  hostName = NATIVE_HOST_NAME,
  nodePath = process.execPath,
  hostScript = path.join(PKG_ROOT, 'extensions', 'chrome', 'native-host', 'host.mjs'),
  homeOverride = '',
  config = null,
  platform = process.platform,
}) {
  const outDir = path.join(storeDir, 'native-host');
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

  let configPath = '';
  if (config && Object.keys(config).length > 0) {
    configPath = path.join(outDir, `${hostName}.config.json`);
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }

  const key = platformKey(platform);
  const absNode = path.resolve(nodePath);
  const absHost = path.resolve(hostScript);

  if (key === 'win32') {
    const wrapperPath = path.join(outDir, `${hostName}.bat`);
    const lines = [
      '@echo off',
      `set "NODE_BIN=${batchEscape(absNode)}"`,
      `set "PATH=${batchEscape(path.dirname(absNode))};%PATH%"`,
    ];
    if (homeOverride) lines.push(`set "SLIVERBACK_HOME=${batchEscape(homeOverride)}"`);
    if (configPath) lines.push(`set "SLIVERBACK_HOST_CONFIG=${batchEscape(configPath)}"`);
    lines.push(`"${batchEscape(absNode)}" "${batchEscape(absHost)}" %*`);
    fs.writeFileSync(wrapperPath, `${lines.join('\r\n')}\r\n`, 'utf8');
    return { wrapperPath, configPath: configPath || null };
  }

  const wrapperPath = path.join(outDir, `${hostName}.sh`);
  const lines = [
    '#!/bin/sh',
    '# Generated by `sliverback extensions install` (pure Node.js).',
    `NODE_BIN=${shellQuote(absNode)}`,
    `PATH=${shellQuote(path.dirname(absNode))}:"$PATH"`,
    'export NODE_BIN PATH',
  ];
  if (homeOverride) {
    lines.push(`SLIVERBACK_HOME=${shellQuote(homeOverride)}`);
    lines.push('export SLIVERBACK_HOME');
  }
  if (configPath) {
    lines.push(`SLIVERBACK_HOST_CONFIG=${shellQuote(configPath)}`);
    lines.push('export SLIVERBACK_HOST_CONFIG');
  }
  lines.push(`exec ${shellQuote(absNode)} ${shellQuote(absHost)} "$@"`);
  fs.writeFileSync(wrapperPath, `${lines.join('\n')}\n`, { mode: 0o755 });
  try { fs.chmodSync(wrapperPath, 0o755); } catch {}
  return { wrapperPath, configPath: configPath || null };
}

export function buildNativeHostManifest({
  hostName = NATIVE_HOST_NAME,
  description = NATIVE_HOST_DESCRIPTION,
  wrapperPath,
  extensionIds = [],
}) {
  return {
    name: hostName,
    description,
    path: String(wrapperPath),
    type: 'stdio',
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
}

export function buildFirefoxNativeHostManifest({
  hostName = NATIVE_HOST_NAME,
  description = NATIVE_HOST_DESCRIPTION,
  wrapperPath,
  allowedExtensions = [FIREFOX_EXTENSION_ID],
}) {
  return {
    name: hostName,
    description,
    path: String(wrapperPath),
    type: 'stdio',
    allowed_extensions: [...allowedExtensions],
  };
}

function writeManifestFile(targetDir, manifest) {
  fs.mkdirSync(targetDir, { recursive: true });
  const target = path.join(targetDir, `${manifest.name}.json`);
  fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return target;
}

export function installExtensions({
  browser = 'all',
  extensionId = '',
  extensionIds = [],
  manifestDir = '',
  hostName = NATIVE_HOST_NAME,
  description = NATIVE_HOST_DESCRIPTION,
  nodePath = process.execPath,
  buildIfMissing = true,
  homeDir = '',
  storeDir = null,
  platform = process.platform,
  env = process.env,
} = {}) {
  const normalizedBrowser = String(browser || 'all').trim().toLowerCase();
  const validBrowsers = new Set(['all', 'auto', 'firefox', ...CHROMIUM_BROWSERS]);
  if (!validBrowsers.has(normalizedBrowser)) {
    throw new Error(`Unsupported --browser value "${browser}". Use chrome, firefox, all, chromium, brave, or edge.`);
  }
  if (!HOST_NAME_RE.test(hostName) || hostName.length > 255) {
    throw new Error(`Invalid native messaging host name "${hostName}".`);
  }

  const rawIds = [
    ...(extensionId ? String(extensionId).split(',') : []),
    ...(Array.isArray(extensionIds) ? extensionIds : []),
  ].map((s) => String(s).trim()).filter(Boolean);
  const uniqueIds = [...new Set(rawIds)];
  for (const id of uniqueIds) {
    if (!EXT_ID_RE.test(id)) {
      throw new Error(
        `Invalid Chrome extension ID "${id}": expected 32 lowercase characters in a-p (copy it from chrome://extensions with Developer mode enabled).`,
      );
    }
  }

  const paths = resolveExtensionPaths({ buildIfMissing });
  const resolvedHomeDir = path.resolve(homeDir || env.HOME || env.USERPROFILE || os.homedir());
  const homeOverride = storeDir
    ? path.resolve(storeDir)
    : (env.SLIVERBACK_HOME ? path.resolve(env.SLIVERBACK_HOME) : '');
  const resolvedStoreDir = homeOverride || path.join(resolvedHomeDir, '.sliverback');

  const includeChrome = normalizedBrowser !== 'firefox';
  const includeFirefox = normalizedBrowser === 'all' || normalizedBrowser === 'auto' || normalizedBrowser === 'firefox';
  const key = platformKey(platform);

  const result = {
    ok: true,
    browser: normalizedBrowser,
    runtime: 'node',
    paths,
    storeDir: resolvedStoreDir,
    chrome: null,
    firefox: null,
  };

  let sharedWrapper = null;
  const ensureWrapper = () => {
    if (!sharedWrapper) {
      sharedWrapper = writePureNodeNativeHostWrapper({
        storeDir: resolvedStoreDir,
        hostName,
        nodePath,
        hostScript: paths.nativeHostScript,
        homeOverride: homeOverride || '',
        platform,
      });
    }
    return sharedWrapper;
  };

  if (includeChrome) {
    const { wrapperPath, configPath } = ensureWrapper();

    const detectedBrowsers = detectInstalledChromiumBrowsers({ homeDir: resolvedHomeDir, platform, env });
    const installedManifests = [];
    const errors = [];

    if (uniqueIds.length > 0) {
      const manifest = buildNativeHostManifest({
        hostName,
        description,
        wrapperPath,
        extensionIds: uniqueIds,
      });

      if (manifestDir) {
        const target = writeManifestFile(path.resolve(manifestDir), manifest);
        installedManifests.push({ browser: 'custom', manifestPath: target });
      } else {
        const targetBrowsers = (normalizedBrowser === 'all' || normalizedBrowser === 'auto')
          ? (detectedBrowsers.length ? detectedBrowsers : ['chrome'])
          : [normalizedBrowser];

        for (const targetBrowser of targetBrowsers) {
          try {
            if (key === 'win32') {
              const [regKey] = WINDOWS_NATIVE_HOST_BROWSERS[targetBrowser];
              const manifestPath = writeManifestFile(path.join(resolvedStoreDir, 'native-host'), manifest);
              const fullKey = `HKCU\\${regKey}\\${hostName}`;
              execFileSync('reg', ['add', fullKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'ignore' });
              installedManifests.push({ browser: targetBrowser, manifestPath, registryKey: fullKey });
            } else {
              const targetDir = path.join(resolvedHomeDir, POSIX_NATIVE_HOST_ROOTS[key][targetBrowser], 'NativeMessagingHosts');
              const manifestPath = writeManifestFile(targetDir, manifest);
              installedManifests.push({ browser: targetBrowser, manifestPath });
            }
          } catch (err) {
            errors.push({ browser: targetBrowser, error: String(err?.message || err) });
          }
        }
      }
    }

    result.chrome = {
      unpackedDir: paths.chrome,
      zipPath: paths.chromeZip,
      hostName,
      wrapperPath,
      configPath,
      hostScript: paths.nativeHostScript,
      nodePath: path.resolve(nodePath),
      extensionIds: uniqueIds,
      detectedBrowsers,
      manifestRegistered: installedManifests.length > 0,
      installedManifests,
      errors,
      registerCommand: 'sliverback extensions install --extension-id <32-char-id>',
      steps: uniqueIds.length > 0
        ? [
          `Native host registered for ${installedManifests.map((m) => m.browser).join(', ')} (${hostName}, pure Node.js).`,
          'Reload the Sliverback extension in chrome://extensions (or restart the browser) to auto-connect with zero copy-paste.',
        ]
        : [
          `1. Open chrome://extensions, toggle Developer mode ON, click "Load unpacked", and select: ${paths.chrome}`,
          '2. Copy the 32-character Extension ID shown by Chrome and run: sliverback extensions install --extension-id <32-char-id>',
        ],
    };
  }

  if (includeFirefox) {
    const { wrapperPath, configPath } = ensureWrapper();
    const ffManifest = buildFirefoxNativeHostManifest({
      hostName,
      description,
      wrapperPath,
      allowedExtensions: [FIREFOX_EXTENSION_ID],
    });
    const installedManifests = [];
    const errors = [];
    try {
      if (manifestDir) {
        const manifestPath = writeManifestFile(path.resolve(manifestDir), ffManifest);
        installedManifests.push({ browser: 'firefox', manifestPath });
      } else if (key === 'win32') {
        const manifestPath = writeManifestFile(path.join(resolvedStoreDir, 'native-host', 'firefox'), ffManifest);
        const fullKey = `HKCU\\${FIREFOX_NATIVE_HOST_ROOTS.win32}\\${hostName}`;
        execFileSync('reg', ['add', fullKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'ignore' });
        installedManifests.push({ browser: 'firefox', manifestPath, registryKey: fullKey });
      } else {
        const targetDir = path.join(resolvedHomeDir, FIREFOX_NATIVE_HOST_ROOTS[key]);
        const manifestPath = writeManifestFile(targetDir, ffManifest);
        installedManifests.push({ browser: 'firefox', manifestPath });
      }
    } catch (err) {
      errors.push({ browser: 'firefox', error: String(err?.message || err) });
    }
    result.firefox = {
      unpackedDir: paths.firefox,
      manifestPath: paths.firefoxManifest,
      xpiPath: paths.firefoxXpi,
      hostName,
      wrapperPath,
      configPath,
      extensionId: FIREFOX_EXTENSION_ID,
      manifestRegistered: installedManifests.length > 0,
      installedManifests,
      errors,
      releasesUrl: GITHUB_RELEASES_URL,
      steps: [
        ...(installedManifests.length ? [`Native host registered for Firefox (${hostName}, zero-copy-paste token pairing enabled).`] : []),
        '1. Open about:debugging#/runtime/this-firefox in Firefox.',
        `2. Click "Load Temporary Add-on..." and select: ${paths.firefoxManifest}`,
        `3. Or download the AMO-signed .xpi from GitHub Releases when published: ${GITHUB_RELEASES_URL}`,
      ],
    };
  }

  return result;
}
