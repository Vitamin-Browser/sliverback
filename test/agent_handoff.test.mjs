/**
 * Agent handoff + doctor API (dry runs and staging only: no real agent is ever launched).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_STAGING_DIR_NAME,
  buildHandoffTaskMd,
  buildSafeLaunchSpec,
  detectInstalledAgents,
  detectTerminals,
  findBinaryInPath,
  getAgentSpecs,
  isExecutableFile,
  launchAgentHandoff,
  normalizeAgentId,
  prepareAgentHandoffWorkspace,
} from '../src/agent_handoff.mjs';
import { runSliverbackDoctor, satisfiesNodeRange } from '../src/setup_onboarding.mjs';
import { createTempDirTracker } from './teardown_helpers.mjs';

const tmp = createTempDirTracker();

function mockBins(names) {
  const dir = tmp('sb-handoff-bin-');
  for (const name of names) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return dir;
}

test('helpers: normalizeAgentId, specs, PATH lookup', () => {
  assert.equal(normalizeAgentId('Claude'), 'claude-code');
  assert.equal(normalizeAgentId('agy'), 'antigravity');
  assert.equal(normalizeAgentId(''), 'auto');
  const specs = getAgentSpecs({ homeDir: '/h', env: {}, platform: 'linux' });
  const claude = specs.find((s) => s.id === 'claude-code');
  assert.deepEqual(claude.configDirs, ['/h/.claude']);
  assert.equal(claude.defaultCommand, 'claude');
  assert.ok(specs.find((s) => s.id === 'cursor').cliNames.includes('cursor-agent'));
  assert.ok(specs.find((s) => s.id === 'codex').desktopPaths.includes('/h/.local/share/applications/codex.desktop'));
  const bin = mockBins(['claude']);
  assert.equal(findBinaryInPath(['claude'], { env: { PATH: bin }, platform: 'linux' }), path.join(bin, 'claude'));
  assert.equal(findBinaryInPath(['nope'], { env: { PATH: bin }, platform: 'linux' }), null);
  assert.equal(isExecutableFile(path.join(bin, 'claude')), true);
  assert.equal(isExecutableFile(bin), false);
});

test('detectInstalledAgents keeps { agents, installed, recommended } and adds vitamin-era fields', () => {
  const bin = mockBins(['claude', 'agy', 'codex']);
  const home = tmp('sb-handoff-home-');
  fs.mkdirSync(path.join(home, '.codex'));
  const d = detectInstalledAgents({ env: { PATH: bin }, homeDir: home, platform: 'linux' });
  assert.equal(d.ok, true);
  assert.deepEqual(d.installed.slice(0, 3).map((a) => a.id), ['claude-code', 'codex', 'antigravity']);
  assert.equal(d.recommended, 'claude-code');
  const codex = d.agents.find((a) => a.id === 'codex');
  assert.equal(codex.cliPath, path.join(bin, 'codex'));
  assert.equal(codex.configPath, path.join(home, '.codex'));
  assert.equal(codex.kind, 'cli');
  assert.equal(codex.recommendedCommand, 'codex');
  assert.equal(codex.launchSupported, true);
  const aider = d.agents.find((a) => a.id === 'aider');
  assert.equal(aider.installed, false);
  assert.equal(aider.recommendedCommand, 'aider');
});

test('buildSafeLaunchSpec builds plain argv for CLI and desktop agents', () => {
  const ws = tmp('sb-handoff-ws-');
  const cli = (id, bin = id) => buildSafeLaunchSpec({ agent: { id, cliPath: `/bin/${bin}` }, workspaceDir: ws, prompt: 'do it; rm -rf /', extraArgs: ['--x'] });
  assert.deepEqual(cli('claude-code').args, ['--x', 'do it; rm -rf /'], 'no --add-dir: it would swallow the prompt');
  assert.deepEqual(cli('codex').args, ['--cd', ws, '--x', 'do it; rm -rf /']);
  assert.deepEqual(cli('antigravity', 'agy').args, ['--add-dir', ws, '--x', '--prompt-interactive', 'do it; rm -rf /']);
  assert.deepEqual(cli('aider').args, ['--x', '--message', 'do it; rm -rf /']);
  assert.deepEqual(cli('cursor').args, [ws, '--x']);
  const mac = buildSafeLaunchSpec({ agent: { id: 'claude-code', desktopPath: '/Applications/Claude.app' }, workspaceDir: ws, platform: 'darwin' });
  assert.deepEqual([mac.command, ...mac.args, mac.launchMode],
    ['open', '-a', '/Applications/Claude.app', `claude://code/new?folder=${encodeURIComponent(ws)}`, 'desktop']);
  const codexApp = buildSafeLaunchSpec({ agent: { id: 'codex', desktopPath: '/usr/bin/codex-desktop' }, workspaceDir: ws, platform: 'linux', prompt: 'a & b' });
  assert.deepEqual([codexApp.command, ...codexApp.args], ['xdg-open', `codex://threads/new?prompt=a%20%26%20b&path=${encodeURIComponent(ws)}`]);
  const other = buildSafeLaunchSpec({ agent: { id: 'antigravity', desktopPath: '/Applications/Antigravity.app' }, workspaceDir: ws, platform: 'darwin', prompt: 'x' });
  assert.deepEqual([other.args, other.deepLink], [['-a', '/Applications/Antigravity.app', ws], undefined], 'no documented link: open the folder');
  const entry = path.join(ws, 'x.desktop');
  fs.writeFileSync(entry, '[Desktop Entry]\nExec="/opt/X App/x" --flag %U\n');
  const linux = buildSafeLaunchSpec({ agent: { id: 'cursor', desktopPath: entry }, workspaceDir: ws, platform: 'linux' });
  assert.deepEqual([linux.command, ...linux.args], ['/opt/X App/x', '--flag', ws]);
});

test('buildHandoffTaskMd: screenshot + extraSections', () => {
  const md = buildHandoffTaskMd({
    siteKey: 'ex',
    url: 'https://ex.test/',
    task: 'Fix the header',
    screenshotPath: '/tmp/shot.png',
    extraSections: [{ title: 'Active Rules', body: ['- rule_1'] }, '## Raw\n\ntext'],
  });
  assert.match(md, /Fix the header/);
  assert.match(md, /Reference screenshot\*\*: `\/tmp\/shot\.png`/);
  assert.match(md, /## Active Rules\n\n- rule_1/);
  assert.match(md, /## Raw\n\ntext/);
});

test('prepareAgentHandoffWorkspace: root mode keeps the legacy shape; targetDir/siteUrl aliases work', () => {
  const dir = path.join(tmp('sb-handoff-'), 'ws');
  const res = prepareAgentHandoffWorkspace({ targetDir: dir, siteKey: 'ex', siteUrl: 'https://ex.test/', task: 'T' });
  assert.equal(res.ok, true);
  assert.equal(res.workspaceDir, dir);
  assert.deepEqual(res.plannedFiles, ['CLAUDE.md', 'HANDOFF_TASK.md']);
  assert.deepEqual(res.filesWritten, ['CLAUDE.md', 'HANDOFF_TASK.md']);
  assert.equal(res.claudeMdPath, path.join(dir, 'CLAUDE.md'));
  assert.equal(res.taskPath, res.handoffTaskPath);
  assert.match(fs.readFileSync(res.claudeMdPath, 'utf8'), /https:\/\/ex\.test\//);

  const noTask = prepareAgentHandoffWorkspace({ workspaceDir: path.join(dir, 'b'), siteKey: 'ex', dryRun: true });
  assert.deepEqual(noTask.plannedFiles, ['CLAUDE.md']);
  assert.equal(noTask.taskPath, null);
  assert.equal(fs.existsSync(path.join(dir, 'b')), false);

  assert.equal(prepareAgentHandoffWorkspace({ targetDir: dir, siteKey: 'ex' }).handoffDir, null, 'generated notes are replaced in place');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Mine\n');
  const own = prepareAgentHandoffWorkspace({ targetDir: dir, siteKey: 'ex', task: 'T' });
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '# Mine\n', 'a person’s own CLAUDE.md is kept');
  assert.ok(own.claudeMdPath.includes('.sliverback-handoff') && fs.existsSync(own.claudeMdPath));

  assert.equal(prepareAgentHandoffWorkspace({}).error, 'missing_workspace_dir');
  const root = tmp('sb-handoff-root-');
  assert.equal(prepareAgentHandoffWorkspace({ siteKey: 'a/b', workspaceRoot: root, dryRun: true }).workspaceDir, path.join(root, 'a_b'));
});

test('prepareAgentHandoffWorkspace: staging dir, extraFiles and claudeMdSections', () => {
  const dir = tmp('sb-handoff-stage-');
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'cfg.json'), '{"a":1}\n');
  const extraFiles = {
    'cfg.json': ({ existing }) => JSON.stringify({ ...JSON.parse(existing), b: 2 }),
    'sub/new.txt': 'hello',
    'skip.txt': () => null,
  };
  const dry = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', stagingDir: true, extraFiles, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.plannedFiles.length, 4);
  assert.deepEqual(dry.filesWritten, []);
  assert.equal(fs.existsSync(path.join(dir, 'sub')), false);

  const res = prepareAgentHandoffWorkspace({
    workspaceDir: dir,
    siteKey: 'ex',
    stagingDir: true,
    extraFiles,
    claudeMdSections: [{ title: 'Embedder Notes', body: 'Use the embedder tools.' }],
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(path.dirname(res.handoffDir), path.join(dir, DEFAULT_STAGING_DIR_NAME));
  assert.equal(path.dirname(res.claudeMdPath), res.handoffDir);
  assert.ok(fs.existsSync(res.handoffTaskPath), 'staged mode always writes HANDOFF_TASK.md');
  assert.match(fs.readFileSync(res.claudeMdPath, 'utf8'), /## Embedder Notes\n\nUse the embedder tools\./);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cfg.json'), 'utf8')), { a: 1, b: 2 });
  assert.equal(fs.readFileSync(path.join(dir, 'sub', 'new.txt'), 'utf8'), 'hello');
  assert.equal(fs.existsSync(path.join(dir, 'skip.txt')), false);
  assert.deepEqual(Object.keys(res.extraFiles).sort(), ['cfg.json', 'sub/new.txt']);
  assert.match(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\/\.sliverback-handoff\/$/m);
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).includes('.sliverback-handoff'), false);

  const custom = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', stagingDir: '.embedder-handoff', dryRun: true });
  assert.ok(custom.plannedFiles[0].startsWith(`.embedder-handoff${path.sep}`));
});

test('prepareAgentHandoffWorkspace: extraFiles errors and path escapes', () => {
  const dir = tmp('sb-handoff-err-');
  const bad = prepareAgentHandoffWorkspace({
    workspaceDir: dir,
    siteKey: 'ex',
    extraFiles: { 'x.json': () => { throw Object.assign(new Error('bad config'), { code: 'invalid_existing_config' }); } },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_existing_config');
  assert.equal(fs.existsSync(path.join(dir, 'CLAUDE.md')), false, 'nothing is written when an extra file fails');
  for (const p of ['../escape.txt', '/abs.txt', '.git/config']) {
    const res = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', extraFiles: { [p]: 'x' }, dryRun: true });
    assert.equal(res.error, 'invalid_extra_file_path', p);
  }
});

test('prepareAgentHandoffWorkspace: autoClone guards (dry run plan + non-empty destination)', () => {
  const dir = path.join(tmp('sb-handoff-clone-'), 'ws');
  const dry = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', cloneUrl: 'sliverback://https/ex.test/', autoClone: true, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.wouldClone, true);
  assert.equal(dry.cloned, false);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'junk'), 'x');
  const blocked = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', cloneUrl: 'sliverback://https/ex.test/', autoClone: true });
  assert.equal(blocked.error, 'clone_destination_not_empty');
});

test('launchAgentHandoff dry runs: agentId alias, staged reuse, extraArgs, prompt from staged files', async () => {
  const bin = mockBins(['claude', 'codex']);
  const env = { PATH: bin, HOME: tmp('sb-handoff-home-') };
  const dir = tmp('sb-handoff-launch-');
  const staged = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', url: 'https://ex.test/', task: 'Fix it', stagingDir: true });
  const before = fs.readdirSync(path.join(dir, DEFAULT_STAGING_DIR_NAME));

  const res = await launchAgentHandoff({ agentId: 'codex', staged, task: 'Fix it', url: 'https://ex.test/', dryRun: true, env, platform: 'linux', extraArgs: { codex: ['--full-auto'] } });
  assert.equal(res.ok, true);
  assert.equal(res.launched, false);
  assert.equal(res.dryRun, true);
  assert.equal(res.agent, 'codex');
  assert.equal(res.agentId, 'codex');
  assert.equal(res.executable, path.join(bin, 'codex'));
  assert.deepEqual(res.command, [res.executable, ...res.args]);
  assert.deepEqual(res.args.slice(0, 3), ['--cd', dir, '--full-auto']);
  assert.match(res.args.at(-1), /\.sliverback-handoff.*HANDOFF_TASK\.md.*CLAUDE\.md.*AGENTS\.md.*Fix it/);
  assert.match(res.shellCommand, /^cd /);
  assert.deepEqual(fs.readdirSync(path.join(dir, DEFAULT_STAGING_DIR_NAME)), before, 'staged result is reused, not re-prepared');

  // Without `staged`, the legacy one-call form still prepares (dry run: nothing written).
  const one = await launchAgentHandoff({ agent: 'auto', workspaceDir: path.join(dir, 'fresh'), siteKey: 'ex', dryRun: true, env, platform: 'linux' });
  assert.equal(one.agent, 'claude-code');
  assert.deepEqual(one.staged.plannedFiles, ['CLAUDE.md']);
  assert.equal(fs.existsSync(path.join(dir, 'fresh')), false);
  assert.match(one.args.at(-1), /^Read CLAUDE\.md and AGENTS\.md\./);

  // Terminal agents are never spawned detached: without `interactive` they return the command.
  const term = await launchAgentHandoff({ agent: 'claude', staged, env, platform: 'linux' });
  assert.equal(term.launched, false);
  assert.match(term.hint, /runs in your terminal/);

  const missing = await launchAgentHandoff({ agent: 'aider', staged, env, platform: 'linux' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'agent_not_installed:aider');
});

test('opening a terminal runs the script on macOS and Linux, and reports a failure', async () => {
  const bin = mockBins(['claude']);
  const fake = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const log = path.join(bin, 'log');
  const record = `printf '%s\\n' "$(basename "$0")" "$@" >> '${log}'`;
  const calls = () => { const out = fs.readFileSync(log, 'utf8').trim().split('\n'); fs.rmSync(log); return out; };
  const env = { PATH: bin + ':/bin:/usr/bin', HOME: tmp('sb-handoff-home-'), DISPLAY: ':9' };
  const dir = tmp("sb-handoff-it's-");
  const staged = prepareAgentHandoffWorkspace({ workspaceDir: dir, siteKey: 'ex', url: 'https://ex.test/', task: 'Fix it', stagingDir: true });
  const launch = (platform, extra) => launchAgentHandoff({ agent: 'claude', prefer: 'cli', staged, task: 'Fix it', env: { ...env, ...extra }, platform, openTerminal: true });

  fake('xattr', record);
  fake('open', record);
  const mac = await launch('darwin');
  assert.equal(mac.terminalLaunched, true, JSON.stringify(mac));
  assert.equal(mac.terminalApp, 'Terminal');
  assert.deepEqual(calls(), ['xattr', '-d', 'com.apple.quarantine', mac.scriptPath, 'open', '-a', 'Terminal', mac.scriptPath]);
  assert.match(fs.readFileSync(mac.scriptPath, 'utf8'), /exec .*claude/);
  // Custom macOS terminal (Ghostty) launches via `open -na Ghostty --args -e /bin/sh <script>`.
  fs.mkdirSync(path.join(env.HOME, 'Applications', 'Ghostty.app'), { recursive: true });
  const terms = detectTerminals({ env, platform: 'darwin' });
  assert.ok(terms.some((t) => t.id === 'ghostty'), 'detects installed Ghostty.app');
  const ghostty = await launchAgentHandoff({ agent: 'claude', prefer: 'cli', staged, task: 'Fix it', env, platform: 'darwin', openTerminal: true, terminal: 'ghostty' });
  assert.equal(ghostty.terminalLaunched, true);
  assert.equal(ghostty.terminalApp, 'Ghostty');
  assert.deepEqual(calls(), ['xattr', '-d', 'com.apple.quarantine', ghostty.scriptPath, 'open', '-na', 'Ghostty', '--args', '-e', '/bin/sh', ghostty.scriptPath]);
  fake('open', 'exit 1');
  const failed = await launch('darwin');
  assert.equal(failed.launched, false);
  assert.match(failed.hint, /Start it with/);
  calls();

  fake('myterm', record);
  const linux = await launch('linux', { TERMINAL: 'myterm' });
  assert.equal(linux.terminalLaunched, true, JSON.stringify(linux));
  assert.deepEqual(calls(), ['myterm', '-e', '/bin/sh', linux.scriptPath], "the person's own terminal comes first");
  fake('xdg-terminal-exec', record);
  assert.equal((await launch('linux')).terminalLaunched, true);
  assert.deepEqual(calls(), ['xdg-terminal-exec', '/bin/sh', linux.scriptPath]);
  assert.equal(detectInstalledAgents({ env, platform: 'linux' }).agents[0].supportsTerminalLaunch, true);
  const headless = await launch('linux', { DISPLAY: '' });
  assert.equal(headless.launched, false, 'no desktop, no terminal window');
});

test('satisfiesNodeRange handles engines-style ranges', () => {
  const vitaminRange = '^22.22.2 || ^24.15.0 || >=26.0.0';
  assert.equal(satisfiesNodeRange('22.22.1', vitaminRange), false);
  assert.equal(satisfiesNodeRange('22.22.2', vitaminRange), true);
  assert.equal(satisfiesNodeRange('24.15.3', vitaminRange), true);
  assert.equal(satisfiesNodeRange('25.0.0', vitaminRange), false);
  assert.equal(satisfiesNodeRange('27.1.0', vitaminRange), true);
  assert.equal(satisfiesNodeRange('22.0.0', '>=22'), true);
  assert.equal(satisfiesNodeRange('0.3.9', '^0.3.1'), true);
  assert.equal(satisfiesNodeRange('0.4.0', '^0.3.1'), false);
  assert.equal(satisfiesNodeRange('22.9.0', '22.x'), true);
  assert.equal(satisfiesNodeRange('1.0.0', ''), true);
});

test('runSliverbackDoctor: checks list, engines warning, daemon probe and extraChecks', async () => {
  const seen = [];
  const report = await runSliverbackDoctor({
    engines: '>=999',
    daemonUrl: 'http://127.0.0.1:1',
    startCommand: 'embedder start',
    extraChecks: [
      async (ctx) => { seen.push(ctx); return { id: 'embedder_ok', ok: true, detail: 'fine' }; },
      async () => [{ id: 'embedder_warn', ok: false, status: 'warn', detail: 'meh', hint: 'fix it' }],
      async function embedderBoom() { throw new Error('boom'); },
    ],
  });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  for (const id of ['node_version', 'git', 'git_remote_sliverback', 'firefox_bidi', 'chromium_cdp', 'sliverback_daemon']) assert.ok(byId[id], id);
  // Legacy summary fields are still there for `sliverback doctor`.
  assert.equal(report.node, process.version);
  assert.ok('gitRemoteHelper' in report && 'browsers' in report && Array.isArray(report.agents));
  assert.equal(byId.node_version.status, 'warn', 'engines mismatch is a warning');
  assert.match(byId.node_version.hint, /supported range ">=999"/);
  assert.equal(byId.sliverback_daemon.status, 'warn');
  assert.match(byId.sliverback_daemon.hint, /embedder start/);
  assert.equal(byId.embedder_ok.status, 'pass');
  assert.equal(byId.embedder_ok.ok, true);
  assert.equal(byId.embedder_warn.status, 'warn');
  assert.equal(byId.embedderBoom.status, 'fail');
  assert.equal(report.ok, false, 'a failing extra check fails the doctor');
  assert.ok(seen[0].browsers && seen[0].agents.agents && Array.isArray(seen[0].checks));
  assert.equal(report.counts.total, report.checks.length);
  assert.match(report.summary, /\d+ pass, \d+ warn, \d+ fail/);

  const warnOnly = await runSliverbackDoctor({ engines: '>=999' });
  const hasBrowserAndGit = Boolean(warnOnly.git && (warnOnly.browsers.chromium || warnOnly.browsers.firefox));
  assert.equal(warnOnly.ok, hasBrowserAndGit, 'warnings alone never fail the doctor');
});
