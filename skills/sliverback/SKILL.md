---
name: sliverback
description: Edit any live website like a Git repository using Sliverback and SourceMedic. Use when the user asks to modify, customize, inspect, debug, or visually verify a live website via `sliverback://` Git remotes.
---

# Sliverback Agent Workflow

Sliverback turns any live website into a local Git repository (`sliverback://...`) backed by `@vitamin-browser/sourcemedic`. Every `git push origin main` compiles and publishes verified live overrides straight into the user's browser.

## Core Loop

```bash
# 1. Clone a live website (auto-starts local daemon if needed; add --heal when SOURCEMEDIC_URL is set)
sliverback clone https://example.com ./site-workspace [--heal]
cd ./site-workspace

# 2. Read the generated architecture & guardrail map first
cat AGENTS.md

# 3. Edit files under src/, styles/, or index.html (never hand-edit .sliverback/symbol_table.json)

# 4. Verify in headless browser BEFORE pushing (commands auto-detect the workspace from cwd)
sliverback verify
sliverback screenshot --out ./after.png
sliverback diff --out-dir ./diff

# 5. Publish live to the browser (triggers SSE reload + waits for browser ack)
git add -A && git commit -m "Describe the change" && git push origin main
```

## Rules for Safe, Reliable Edits

1. **Read `AGENTS.md` first**: It lists every virtual file, its live asset URL, provenance (`native-sourcemap`, `sourcemedic-athelas-26b`, or `deterministic-prename`), and any wire-protocol property keys that must NOT be renamed.
2. **Keep edits surgical when possible**: Editing existing functions/modules triggers **Mode A (Surgical Reverse-Mapped Splice)**, leaving untouched production code byte-for-byte identical. Creating new files or adding new imports automatically triggers **Mode B (ESM Rebundle + WASM Hot-Swap)**.
3. **Never ignore Mode C pre-push rejections**: `git push origin main` runs strict syntax checking, cross-chunk collision checks, and a static AST security scan (blocking newly introduced `document.cookie` exfiltration, unknown remote `<script>` injection, or `eval`). Read the exact `file:line:col` diagnostic, fix it, amend or commit, and push again.
4. **Verify visually & check console errors**: Always run `sliverback verify` (inspect `consoleErrors` and `pageErrors` in the JSON output) and `sliverback screenshot --out ./after.png` (then inspect the PNG image) before declaring victory.
5. **Reverting is instant**:
   - `sliverback rollback-publication` restores the previous live publication immediately.
   - `sliverback toggle --off` pauses all overrides for the current site without losing commits.
   - `git revert HEAD && git push origin main` reverts via Git history.

## Useful Commands (All Auto-Detect Workspace from `cwd`)

| Command | Purpose |
| --- | --- |
| `sliverback setup [--install-skill]` | Verify PATH, SourceMedic backend, browsers, and install `SKILL.md` for coding agents |
| `sliverback status --json` | Daemon state, mounted sites, asset origins, override counts, drift warnings, current workspace |
| `sliverback heal` | Run `@vitamin-browser/sourcemedic` recovery on the current site (requires `SOURCEMEDIC_URL`) |
| `sliverback open [--engine chromium\|firefox]` | Open live site in a managed persistent browser window with auto-reload |
| `sliverback attach` | Attach to the user's running Chrome 144+ (`chrome://inspect/#remote-debugging`) |
| `sliverback verify [--steps-json '[...]']` | Run headless browser steps & report console/page/network errors as JSON |
| `sliverback screenshot --out ./shot.png` | Render current workspace edits over the live site to PNG |
| `sliverback diff --out-dir ./diff` | Capture before/after PNGs + pixel diff against upstream |
| `sliverback changes --json` | List recorded pushes and rollbacks |
| `sliverback clone <url> [--include-hosts h1,h2]` | Clone a site plus explicit third-party CDN asset hosts (sibling subdomains are auto-included) |
| `sliverback clone --from-browser [dir]` | Clone an already-logged-in, auth-gated, or dynamically loaded tab straight from open Chrome |
| `sliverback capture-live --merge` | Capture lazy SPA route chunks loaded in your open browser and merge them into the current site |
| `sliverback logs [--follow] [--json]` | Inspect live browser console errors, uncaught exceptions, and SSR hydration warnings |
| `sliverback export-patch --out fix.patch` | Export shareable commits as a portable `.sliverback.patch` bundle |
| `sliverback import-patch fix.patch --push` | Apply a shared patch (with 3-way merge) and optionally push live |
| `sliverback rollback-publication` | Instantly restore the previous publication |
