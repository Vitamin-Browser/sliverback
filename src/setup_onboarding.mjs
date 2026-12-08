/**
 * First-Run Onboarding & Agent Skill Installer (`sliverback setup`).
 *
 * Verifies:
 *   1. `git-remote-sliverback` availability on `PATH` (with exact fix command if missing).
 *   2. `@vitamin-browser/sourcemedic` backend reachability (if `SOURCEMEDIC_URL` is configured).
 *   3. Installed browsers (Chromium/Chrome + Firefox) and coding agents.
 *   4. Optional installation of Sliverback's `SKILL.md` into coding-agent skill directories.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@vitamin-browser/sourcemedic';
import { detectInstalledAgents } from './agent_handoff.mjs';
import { discoverBrowserBinaries } from './browser_driver.mjs';
import { getSliverbackHome } from './sliverback_store.mjs';
import { resolveSourceMedicConfig } from './sourcemedic_bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');
const SKILL_SRC = path.join(PKG_ROOT, 'skills', 'sliverback', 'SKILL.md');

function findOnPath(cmdName, envPath = process.env.PATH || '') {
  const dirs = String(envPath || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, cmdName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return '';
}

function defaultSkillTargetsForAgents(detectedIds = [], homeDir = os.homedir()) {
  const map = {
    'claude-code': path.join(homeDir, '.claude', 'skills', 'sliverback', 'SKILL.md'),
    codex: path.join(homeDir, '.codex', 'skills', 'sliverback', 'SKILL.md'),
    antigravity: path.join(homeDir, '.agents', 'skills', 'sliverback', 'SKILL.md'),
    cursor: path.join(homeDir, '.cursor', 'skills', 'sliverback', 'SKILL.md'),
  };
  const targets = [];
  for (const id of detectedIds) {
    if (map[id]) targets.push({ agent: id, path: map[id] });
  }
  if (!targets.length) {
    targets.push({ agent: 'agents', path: path.join(homeDir, '.agents', 'skills', 'sliverback', 'SKILL.md') });
  }
  return targets;
}

export async function runSliverbackSetup({
  installSkill = false,
  skillDir = '',
  sourcemedicUrl = '',
  sourcemedicApiKey = '',
  env = process.env,
  homeDir = os.homedir(),
  storeDir = null,
} = {}) {
  const gitHelperPath = findOnPath('git-remote-sliverback', env.PATH || '');
  const gitHelperOk = Boolean(gitHelperPath);

  const smCfg = resolveSourceMedicConfig({
    baseUrl: sourcemedicUrl || env.SOURCEMEDIC_URL || '',
    apiKey: sourcemedicApiKey || env.SOURCEMEDIC_API_KEY || '',
  });
  const sourcemedic = {
    configured: Boolean(smCfg.baseUrl),
    baseUrl: smCfg.baseUrl || null,
    healthy: false,
    detail: smCfg.baseUrl ? '' : 'Not configured (using built-in AST normalizer). Set SOURCEMEDIC_URL to enable AI deobfuscation.',
  };
  if (smCfg.baseUrl) {
    try {
      const client = createClient({
        baseUrl: smCfg.baseUrl,
        apiKey: smCfg.apiKey || undefined,
        timeoutMs: 5000,
      });
      const health = await client.health();
      sourcemedic.healthy = Boolean(health && (health.ok !== false));
      sourcemedic.health = health;
      sourcemedic.detail = 'Reachable';
    } catch (err) {
      sourcemedic.healthy = false;
      sourcemedic.detail = `Configured at ${smCfg.baseUrl} but unreachable: ${String(err?.message || err)}`;
    }
  }

  const { chromium: chromeBin, firefox: firefoxBin } = discoverBrowserBinaries();
  const agents = detectInstalledAgents();
  const detectedIds = (agents.installed || []).map((a) => a.id);

  const installedSkills = [];
  if (installSkill || skillDir) {
    if (!fs.existsSync(SKILL_SRC)) {
      throw new Error(`Bundled SKILL.md not found at ${SKILL_SRC}`);
    }
    const content = fs.readFileSync(SKILL_SRC, 'utf8');
    const targets = skillDir
      ? [{ agent: 'custom', path: path.join(path.resolve(skillDir), 'sliverback', 'SKILL.md') }]
      : defaultSkillTargetsForAgents(detectedIds, homeDir);
    for (const t of targets) {
      fs.mkdirSync(path.dirname(t.path), { recursive: true });
      fs.writeFileSync(t.path, content, 'utf8');
      installedSkills.push(t);
    }
  }

  const home = getSliverbackHome(storeDir);
  const caCertPath = path.join(home, 'ca', 'ca.crt');
  const recommendations = [];
  if (!gitHelperOk) {
    recommendations.push(`Add git-remote-sliverback to PATH: export PATH="${BIN_DIR}:$PATH" (or run \`npm link\` in ${PKG_ROOT})`);
  }
  if (!sourcemedic.configured) {
    recommendations.push('Optional: set SOURCEMEDIC_URL=https://... to enable SourceMedic AI identifier recovery.');
  } else if (!sourcemedic.healthy) {
    recommendations.push(`Check your SourceMedic backend at ${sourcemedic.baseUrl}: ${sourcemedic.detail}`);
  }
  if (!chromeBin && !firefoxBin) {
    recommendations.push('Install Google Chrome/Chromium or Firefox 145+ to use `sliverback open`.');
  }
  if (!installSkill && !skillDir) {
    recommendations.push('Run `sliverback setup --install-skill` to install Sliverback instructions into your coding agent skills folder.');
  }

  return {
    ok: gitHelperOk || Boolean(chromeBin || firefoxBin),
    gitHelper: {
      ok: gitHelperOk,
      path: gitHelperPath || null,
      bundledBinDir: BIN_DIR,
    },
    sourcemedic,
    browsers: {
      chromium: chromeBin || null,
      firefox: firefoxBin || null,
    },
    agents: agents.installed || [],
    installedSkills,
    storeDir: home,
    localCaExists: fs.existsSync(caCertPath),
    recommendations,
  };
}
