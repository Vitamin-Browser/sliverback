---
name: sliverback
description: Edit any live website like a Git repository using Sliverback and SourceMedic. Use when the user asks to modify, customize, inspect, debug, or visually verify a live website via `sliverback://` Git remotes.
---

# Sliverback Agent Workflow

Sliverback turns any live website into a local Git repository (`sliverback://...`) backed by `@vitamin-browser/sourcemedic`. Every `sliverback push` (or `git push origin main`) verifies, compiles, and publishes live overrides straight into the user's browser.

## Core Loop

```bash
# 1. Clone a live website (auto-starts local daemon; add --heal when SOURCEMEDIC_URL is set)
sliverback clone https://example.com ./site-workspace [--heal] [--include-hosts cdn.example.net]
cd ./site-workspace

# 2. Read the generated architecture & guardrail map first
cat AGENTS.md

# 3. Edit files under src/, styles/, or index.html (never hand-edit .sliverback/symbol_table.json)

# 4. Verify in headless browser BEFORE pushing (all commands auto-detect workspace from cwd)
sliverback verify
sliverback screenshot --out ./after.png
sliverback diff --out-dir ./diff

# 5. Publish live to the browser (CSS-only edits hot-swap in place; JS edits reload & ack)
sliverback push -m "Describe the change"
# (Or plain Git: git add -A && git commit -m "Describe the change" && git push origin main)
```

## Rules for Safe, Reliable Edits

1. **Read `AGENTS.md` first**: It lists every virtual file, its live asset URL, provenance (`native-sourcemap`, `sourcemedic-athelas-26b`, or `deterministic-prename`), and any wire-protocol property keys that must NOT be renamed.
2. **Keep edits surgical when possible**: Editing existing functions/modules triggers **Mode A (Surgical Reverse-Mapped Splice)**, leaving untouched production code byte-for-byte identical. Creating new files or adding imports triggers **Mode B (ESM Rebundle + WASM Hot-Swap)**.
3. **Prefer CSS or `src/inline_*.js` edits on SSR apps**: CSS-only pushes hot-swap `<link rel="stylesheet">` tags in place with zero reload (preserving SPA state). Editing `src/inline_*.js` without modifying `index.html` splices into fresh live server HTML, keeping fresh per-request CSP nonces and `__NEXT_DATA__` intact.
4. **Never ignore Mode C pre-push rejections**: Every push runs strict `@babel/parser` syntax checks, cross-chunk collision checks, and a static AST security scan (blocking newly introduced `document.cookie` exfiltration, unknown remote `<script>` injection, or `eval`). Read the exact `file:line:col` diagnostic, fix it, and push again.
5. **Verify visually & check console logs**: Run `sliverback verify` (inspect `consoleErrors` / `pageErrors`), `sliverback diff --out-dir ./diff` (inspect `before.png`, `after.png`, `diff.png`), and `sliverback logs --json` after pushing. Confirm the content root stays visible and the page can still scroll.
6. **Look at the live page, then edit**: Ground selectors in the settled DOM and screenshot. Keep mixed first-party modules; hide overlays, stub missing vendor APIs, and undo scroll lock. Spare `article`/`main`. Keep boot-critical SDKs. A rewrite cannot restore HTML the server omitted.
7. **Sync upstream deploys when drift appears**: If `sliverback status` reports `REDEPLOYED` drift, run `sliverback pull` to fetch the latest live deploy and 3-way AST rebase your commits.
8. **Reverting is instant**:
   - `sliverback rollback-publication` steps back through the publication stack (up to upstream).
   - `sliverback toggle --off` pauses all overrides for the current site without losing commits.
   - `git revert HEAD && git push origin main` reverts cleanly via Git history.

## Command Reference (All Auto-Detect Workspace from `cwd`)

| Command | Purpose |
| --- | --- |
| `sliverback setup [--install-skill]` | Verify PATH, SourceMedic backend, browsers, and install `SKILL.md` for coding agents |
| `sliverback status --json` | Daemon state, mounted sites, asset origins, override counts, drift warnings, error counts, current workspace |
| `sliverback clone <url> [dir] [--include-hosts h1,h2]` | Clone a site plus explicit CDN hosts (sibling subdomains are auto-included and persisted) |
| `sliverback clone --from-browser [dir]` | Clone an already-logged-in, auth-gated, or dynamically loaded tab straight from open Chrome |
| `sliverback capture-live --merge` | Capture lazy SPA route chunks loaded in your open browser and merge them into the current site |
| `sliverback route add <url-or-path>` | Capture an additional same-origin HTML route into `routes/*.html` (then run `sliverback pull`) |
| `sliverback route list [siteKey]` | List all HTML routes mapped in the current site workspace |
| `sliverback heal` | Run `@vitamin-browser/sourcemedic` recovery on the current site (requires `SOURCEMEDIC_URL`) |
| `sliverback push [-m "message"]` | Commit workspace edits and publish live overrides (CSS-only hot-swaps in place) |
| `sliverback pull` | Fetch the latest live upstream deploy and rebase your edits onto it |
| `sliverback open [--engine chromium\|firefox] [--no-pill]` | Open live site in a managed persistent browser window with closed Shadow DOM status pill |
| `sliverback attach` | Attach to the user's running Chrome 144+ (`chrome://inspect/#remote-debugging`), arming mounted origins only |
| `sliverback proxy [start\|trust-ca\|pac]` | Run scoped local HTTPS MITM proxy with pure-Node X.509 CA |
| `sliverback verify [--steps-json '[...]']` | Run headless browser steps & report console/page/network errors as JSON |
| `sliverback screenshot --out ./shot.png` | Render current workspace edits over the live site to PNG |
| `sliverback diff --out-dir ./diff` | Capture `before.png`, `after.png`, and pixel-highlighted `diff.png` against upstream |
| `sliverback logs [--follow] [--json]` | Inspect live browser console errors, uncaught exceptions, and SSR hydration warnings |
| `sliverback export-patch --out fix.sliverback.patch` | Export shareable commits as a portable `.sliverback.patch` bundle |
| `sliverback import-patch <file-or-https-url> [--dry-run] [--push]` | Preview/audit (Mode C) and apply a local or remote HTTPS `.sliverback.patch` bundle |
| `sliverback changes --json` | List recorded pushes and rollbacks |
| `sliverback rollback-publication` | Instantly walk back to the previous live publication |
| `sliverback token` | Print the local daemon bearer token for configuring browser extensions |
| `sliverback <command> --help` | Print concise usage and flags for any single subcommand |
