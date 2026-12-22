/**
 * One-Command Shareable Website Patches (`patch_share.mjs`).
 *
 * Exports and imports portable `.sliverback.patch` bundles built on standard
 * `git format-patch` + `git am --3way`, prefixed with a tiny Sliverback metadata header
 * recording the target site URL, siteKey, and base snapshot revision.
 *
 * Supports:
 *   - Local files AND remote `https://` URLs (e.g. GitHub Gists, with size cap & timeout)
 *   - `--dry-run` diff preview (files, insertions, deletions, commit subjects)
 *   - Automatic Mode C security & syntax audit before committing imported edits
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { constants as bufferConstants } from 'node:buffer';
import { scanPatchSecurity } from './ast_three_way_merge.mjs';
import { DEFAULT_MAX_BODY_BYTES } from './daemon_plugins.mjs';
import { runPrePushVerificationGate } from './reverse_splice_engine.mjs';

const HEADER_PREFIX = '# sliverback-patch-v1 ';
// A patch to a site's bundles can be as large as the bundles. A remote patch is read up to the daemon's
// memory guard (it comes from an arbitrary URL), and refused loudly past it.
const MAX_REMOTE_PATCH_BYTES = DEFAULT_MAX_BODY_BYTES;

function isGitWorkTree(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch {
    return false;
  }
}

export function isRemotePatchUrl(target) {
  return /^https?:\/\//i.test(String(target || '').trim());
}

export function summarizeGitPatch(gitPatch) {
  const lines = String(gitPatch || '').split(/\r?\n/);
  const subjects = [];
  const files = new Set();
  let insertions = 0;
  let deletions = 0;
  let curFile = '';
  const addedJsLines = [];

  for (const line of lines) {
    if (line.startsWith('Subject: ')) {
      subjects.push(line.slice(9).replace(/^\[PATCH[^\]]*\]\s*/, '').trim());
    } else if (line.startsWith('+++ b/')) {
      curFile = line.slice(6).trim();
      files.add(curFile);
    } else if (line.startsWith('--- a/') && !curFile) {
      const f = line.slice(6).trim();
      if (f && f !== '/dev/null') files.add(f);
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      insertions++;
      if (/\.(?:m|c)?jsx?$/i.test(curFile)) addedJsLines.push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions++;
    }
  }

  return {
    commits: subjects.length || (String(gitPatch || '').match(/^From [0-9a-f]{40} /gm) || []).length,
    subjects,
    files: [...files].sort(),
    insertions,
    deletions,
    addedJsSnippet: addedJsLines.join('\n'),
  };
}

export async function fetchRemoteSliverbackPatch(urlStr, {
  timeoutMs = 15_000,
  maxBytes = MAX_REMOTE_PATCH_BYTES,
  fetch: customFetch = globalThis.fetch,
} = {}) {
  let parsed;
  try {
    parsed = new URL(String(urlStr || '').trim());
  } catch {
    return { ok: false, error: 'invalid_patch_url', detail: `Invalid URL: ${urlStr}` };
  }
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    return {
      ok: false,
      error: 'insecure_patch_url',
      detail: `Refused non-HTTPS remote patch URL: ${parsed.href} (use https:// for remote patches).`,
    };
  }
  let resp;
  try {
    resp = await customFetch(parsed.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'text/plain, text/x-diff, */*' },
    });
  } catch (err) {
    return { ok: false, error: 'fetch_failed', detail: String(err?.message || err) };
  }
  // A redirect may not downgrade the transport: the final URL must pass the same https rule.
  if (resp?.url) {
    let finalUrl = null;
    try { finalUrl = new URL(resp.url); } catch {}
    const finalLoopback = finalUrl && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(finalUrl.hostname.toLowerCase());
    if (!finalUrl || (finalUrl.protocol !== 'https:' && !(finalUrl.protocol === 'http:' && finalLoopback && isLoopback))) {
      await resp.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        error: 'insecure_patch_url',
        detail: `Refused remote patch: ${parsed.href} redirected to non-HTTPS ${resp.url}.`,
      };
    }
  }
  if (!resp.ok) {
    return { ok: false, error: 'http_error', status: resp.status, detail: `HTTP ${resp.status} fetching ${parsed.href}` };
  }
  const tooLarge = (size, atLeast = false) => ({ ok: false, error: 'patch_too_large', limitBytes: maxBytes,
    ...(atLeast ? { actualBytesAtLeast: size } : { actualBytes: size }),
    detail: `Remote patch of ${atLeast ? `more than ${maxBytes}` : size} bytes exceeds the limit of ${maxBytes} bytes; download it and apply the file instead.` });
  const declared = Number(resp.headers?.get?.('content-length') || 0);
  if (declared > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    return tooLarge(declared);
  }
  // Read with a running count, so an endless or oversized response stops at the limit instead of filling memory.
  const chunks = [];
  let size = 0;
  if (resp.body?.getReader) {
    const reader = resp.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return tooLarge(size, true);
      }
      chunks.push(value);
    }
  }
  const text = resp.body?.getReader ? Buffer.concat(chunks).toString('utf8') : await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return tooLarge(Buffer.byteLength(text, 'utf8'));
  if (!text.includes('diff --git ') && !text.startsWith(HEADER_PREFIX) && !/^From [0-9a-f]{40} /m.test(text)) {
    return { ok: false, error: 'invalid_patch_content', detail: 'Remote URL did not return a valid Git or Sliverback patch.' };
  }
  return { ok: true, url: parsed.href, text };
}

export function exportSliverbackPatch({ workspaceDir = process.cwd(), outPath = '', range = '' } = {}) {
  const root = path.resolve(workspaceDir);
  if (!isGitWorkTree(root)) {
    return { ok: false, error: 'not_a_workspace', detail: `${root} is not a Git workspace. Run this inside a sliverback clone.` };
  }
  const originFile = path.join(root, '.sliverback', 'origin.json');
  let originMeta = {};
  try {
    if (fs.existsSync(originFile)) originMeta = JSON.parse(fs.readFileSync(originFile, 'utf8'));
  } catch {}

  let patchRange = range;
  if (!patchRange) {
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

  let rawPatch;
  try {
    rawPatch = execFileSync('git', ['-C', root, 'format-patch', '--stdout', patchRange], {
      encoding: 'utf8',
      maxBuffer: bufferConstants.MAX_STRING_LENGTH, // the most a string can hold: any real patch fits
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return { ok: false, error: 'export_failed', detail: String(err?.stderr || err?.message || err).trim().slice(0, 600) };
  }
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

function applySliverbackPatchText({
  rawText,
  sourceLabel = '',
  workspaceDir = process.cwd(),
  push = false,
  dryRun = false,
  allowUnsafe = false,
  env = process.env,
  expectedSiteKey = '',
} = {}) {
  const root = path.resolve(workspaceDir);
  if (!isGitWorkTree(root)) {
    return { ok: false, error: 'not_a_workspace', detail: `${root} is not a Git workspace. Clone the site first (sliverback clone <url>) and run this inside it.` };
  }
  const { meta, gitPatch } = parseSliverbackPatch(rawText);
  if (!gitPatch.trim()) {
    return { ok: false, error: 'empty_patch', source: sourceLabel };
  }
  const warnings = [];
  if (meta?.siteKey && expectedSiteKey && meta.siteKey !== expectedSiteKey) {
    warnings.push(`patch was exported from ${meta.url || meta.siteKey}, but this workspace is ${expectedSiteKey}`);
  }

  const summary = summarizeGitPatch(gitPatch);
  const { addedJsSnippet, ...preview } = summary;

  // Quick pre-apply security preview (for --dry-run)
  if (dryRun) {
    let secGate = { blocked: false, violations: [] };
    if (addedJsSnippet.trim()) {
      try { secGate = scanPatchSecurity('', addedJsSnippet); } catch {}
    }
    return {
      ok: !secGate.blocked || allowUnsafe,
      dryRun: true,
      applied: false,
      source: sourceLabel,
      meta,
      preview,
      warnings,
      securityBlocked: Boolean(secGate.blocked),
      securityViolations: secGate.violations || [],
      workspaceDir: root,
    };
  }

  let preHead = '';
  try {
    preHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}

  // Private temp dir: a predictable name in the shared temp dir could be pre-created by another user.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-import-'));
  const tmpFile = path.join(tmpDir, 'import.patch');
  fs.writeFileSync(tmpFile, gitPatch, { encoding: 'utf8', mode: 0o600 });
  try {
    try {
      execFileSync('git', ['-C', root, 'am', '--3way', tmpFile], { env, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      try { execFileSync('git', ['-C', root, 'am', '--abort'], { env, stdio: 'ignore' }); } catch {}
      return {
        ok: false,
        error: 'patch_apply_conflict',
        detail: String(err?.stderr || err?.message || err).slice(0, 600),
        meta,
        preview,
      };
    }

    // Mode C security & syntax audit on the exact before/after modified files!
    if (preHead) {
      // `-z`: without it Git quotes non-ASCII paths (`"src/\\303\\251.js"`), which would skip the audit of those files.
      const gitOutput = { env, encoding: 'utf8', maxBuffer: bufferConstants.MAX_STRING_LENGTH, stdio: ['ignore', 'pipe', 'ignore'] };
      const changedFiles = execFileSync('git', ['-C', root, 'diff', '--name-only', '-z', `${preHead}..HEAD`], gitOutput)
        .split('\0').filter(Boolean);
      const baseFiles = {};
      const editedFiles = {};
      for (const rel of changedFiles) {
        try {
          baseFiles[rel] = execFileSync('git', ['-C', root, 'show', `${preHead}:${rel}`], gitOutput);
        } catch {}
        const abs = path.join(root, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          editedFiles[rel] = fs.readFileSync(abs, 'utf8');
        }
      }
      const gate = runPrePushVerificationGate({ baseFiles, editedFiles, allowUnsafe });
      if (!gate.ok) {
        // `--keep` (not `--hard`): `git am` accepts a tree with unstaged edits to files the patch doesn't
        // touch, and those edits must survive the revert.
        let reverted = true;
        try { execFileSync('git', ['-C', root, 'reset', '--keep', preHead], { env, stdio: 'ignore' }); } catch { reverted = false; }
        return {
          ok: false,
          applied: !reverted,
          error: (gate.securityViolations || []).length ? 'security_gate_blocked' : 'mode_c_rejected',
          detail: reverted
            ? 'Imported patch failed Mode C security/syntax verification and was reverted cleanly. Pass --allow-unsafe only if you audited the patch.'
            : `Imported patch failed Mode C security/syntax verification, and reverting it would overwrite local changes, so its commit is still checked out. Inspect it, then run \`git reset --keep ${preHead}\` (or \`git reset --hard ${preHead}\` to also discard local changes).`,
          diagnostics: gate.diagnostics || [],
          securityViolations: gate.securityViolations || [],
          meta,
          preview,
          warnings,
          workspaceDir: root,
        };
      }
    }

    let pushed = false;
    let pushLog = '';
    if (push) {
      try {
        pushLog = execFileSync('git', ['-C', root, 'push', 'origin', 'main'], { env, encoding: 'utf8', stdio: 'pipe' });
        pushed = true;
      } catch (err) {
        return {
          ok: false,
          error: 'push_failed',
          applied: true,
          detail: String(err?.stderr || err?.message || err).trim().slice(0, 1200),
          meta,
          preview,
          warnings,
          workspaceDir: root,
        };
      }
    }

    return {
      ok: true,
      applied: true,
      pushed,
      source: sourceLabel,
      meta,
      preview,
      warnings,
      workspaceDir: root,
      ...(pushLog ? { pushLog } : {}),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function importSliverbackPatch({
  patchPath,
  workspaceDir = process.cwd(),
  push = false,
  dryRun = false,
  allowUnsafe = false,
  env = process.env,
  expectedSiteKey = '',
} = {}) {
  const absPatch = path.resolve(patchPath);
  if (!fs.existsSync(absPatch)) {
    return { ok: false, error: 'patch_not_found', patchPath: absPatch, detail: `No such file: ${absPatch}` };
  }
  return applySliverbackPatchText({
    rawText: fs.readFileSync(absPatch, 'utf8'),
    sourceLabel: absPatch,
    workspaceDir,
    push,
    dryRun,
    allowUnsafe,
    env,
    expectedSiteKey,
  });
}

export async function importSliverbackPatchFromUrl({
  url,
  workspaceDir = process.cwd(),
  push = false,
  dryRun = false,
  allowUnsafe = false,
  env = process.env,
  expectedSiteKey = '',
  fetch: customFetch,
} = {}) {
  const fetched = await fetchRemoteSliverbackPatch(url, { ...(customFetch ? { fetch: customFetch } : {}) });
  if (!fetched.ok) return fetched;
  return applySliverbackPatchText({
    rawText: fetched.text,
    sourceLabel: fetched.url,
    workspaceDir,
    push,
    dryRun,
    allowUnsafe,
    env,
    expectedSiteKey,
  });
}
