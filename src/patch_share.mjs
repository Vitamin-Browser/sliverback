/**
 * One-Command Shareable Website Patches (`patch_share.mjs`).
 *
 * Exports and imports portable `.sliverback.patch` bundles built on standard
 * `git format-patch` + `git am --3way`, prefixed with a tiny Sliverback metadata header
 * recording the target site URL, siteKey, and base snapshot revision.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEADER_PREFIX = '# sliverback-patch-v1 ';

export function exportSliverbackPatch({ workspaceDir = process.cwd(), outPath = '', range = '' } = {}) {
  const root = path.resolve(workspaceDir);
  const originFile = path.join(root, '.sliverback', 'origin.json');
  let originMeta = {};
  try {
    if (fs.existsSync(originFile)) originMeta = JSON.parse(fs.readFileSync(originFile, 'utf8'));
  } catch {}

  let patchRange = range;
  if (!patchRange) {
    // Prefer diffing from origin/upstream (or root commit) to HEAD
    const candidates = ['origin/upstream..HEAD', 'origin/main..HEAD'];
    for (const cand of candidates) {
      try {
        const count = Number(execFileSync('git', ['-C', root, 'rev-list', '--count', cand], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
        if (count > 0) { patchRange = cand; break; }
      } catch {}
    }
    if (!patchRange) {
      const rootCommit = execFileSync('git', ['-C', root, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
      const headCommit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      if (!rootCommit || rootCommit === headCommit) {
        return { ok: false, error: 'no_commits_to_export', detail: 'Commit your changes first before exporting a patch.' };
      }
      patchRange = `${rootCommit}..HEAD`;
    }
  }

  const rawPatch = execFileSync('git', ['-C', root, 'format-patch', '--stdout', patchRange], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!rawPatch.trim()) {
    return { ok: false, error: 'empty_patch', detail: `No commits found in range ${patchRange}` };
  }

  const commitCount = (rawPatch.match(/^From [0-9a-f]{40} /gm) || []).length;
  const meta = {
    schema: 'sliverback.patch.v1',
    siteKey: originMeta.siteKey || '',
    url: originMeta.url || '',
    baseRev: originMeta.rev || '',
    commits: commitCount,
    exportedAt: new Date().toISOString(),
  };
  const bundle = `${HEADER_PREFIX}${JSON.stringify(meta)}\n${rawPatch}`;

  let resolvedOut = '';
  if (outPath) {
    resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, bundle, 'utf8');
  }

  return {
    ok: true,
    meta,
    commits: commitCount,
    outPath: resolvedOut || null,
    patch: bundle,
  };
}

export function parseSliverbackPatch(rawText) {
  const text = String(rawText || '');
  let meta = null;
  let gitPatch = text;
  if (text.startsWith(HEADER_PREFIX)) {
    const nl = text.indexOf('\n');
    const headerLine = nl >= 0 ? text.slice(HEADER_PREFIX.length, nl) : text.slice(HEADER_PREFIX.length);
    try { meta = JSON.parse(headerLine); } catch {}
    gitPatch = nl >= 0 ? text.slice(nl + 1) : '';
  }
  return { meta, gitPatch };
}

export function importSliverbackPatch({ patchPath, workspaceDir = process.cwd(), push = false, env = process.env } = {}) {
  const root = path.resolve(workspaceDir);
  const absPatch = path.resolve(patchPath);
  if (!fs.existsSync(absPatch)) {
    return { ok: false, error: 'patch_not_found', patchPath: absPatch };
  }
  const { meta, gitPatch } = parseSliverbackPatch(fs.readFileSync(absPatch, 'utf8'));
  if (!gitPatch.trim()) {
    return { ok: false, error: 'empty_patch', patchPath: absPatch };
  }

  const tmpFile = path.join(os.tmpdir(), `sliverback-import-${process.pid}-${Date.now()}.patch`);
  fs.writeFileSync(tmpFile, gitPatch, 'utf8');
  try {
    try {
      execFileSync('git', ['-C', root, 'am', '--3way', tmpFile], { env, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      // Clean up failed am state so the user's repo isn't left broken
      try { execFileSync('git', ['-C', root, 'am', '--abort'], { env, stdio: 'ignore' }); } catch {}
      return {
        ok: false,
        error: 'patch_apply_conflict',
        detail: String(err?.stderr || err?.message || err).slice(0, 600),
        meta,
      };
    }

    let pushed = false;
    if (push) {
      execFileSync('git', ['-C', root, 'push', 'origin', 'main'], { env, encoding: 'utf8', stdio: 'pipe' });
      pushed = true;
    }

    return {
      ok: true,
      applied: true,
      pushed,
      meta,
      workspaceDir: root,
    };
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}
