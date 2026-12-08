# Coding Agent Guide (`AGENTS_GUIDE.md`)

Sliverback is designed **CLI-first** for coding agents (Claude Code, OpenAI Codex, Antigravity, Cursor, Windsurf, Aider). Rather than shipping a 16-tool MCP server that injects thousands of schema tokens into every prompt, Sliverback gives agents:

1. **Standard Git**: `git clone`, `git diff`, `git commit`, `git push origin main`, `git revert`.
2. **Zero-arg workspace CLI commands**: Inside any cloned workspace, `sliverback` automatically reads `.sliverback/origin.json` (or `.git/config`) to infer the site URL, `siteKey`, and workspace directory.
3. **Structured JSON output & deterministic exit codes**: `0` = success, `1` = operational/verification failure, `2` = invalid CLI usage.

## Recommended Agent Loop

```bash
# 1. Inspect workspace & daemon state
sliverback status --json
cat AGENTS.md

# 2. (Optional) Recover readable identifiers with SourceMedic if SOURCEMEDIC_URL is configured
sliverback heal

# 3. Make edits under src/, styles/, or index.html

# 4. Verify in a real headless browser against the live origin
sliverback verify --steps-json '[{"action":"wait","ms":250}]'
sliverback screenshot --out ./after.png
sliverback diff --out-dir ./diff

# 5. Publish live to connected browsers
git add -A && git commit -m "Clear description" && git push origin main
```

## Understanding Push Modes (A / B / C)

When you run `git push origin main`, `git-remote-sliverback` invokes the integration engine:

- **Mode C (Pre-Push Verification Gate — always runs first)**
  - Parses every modified JS/TS file strictly with `@babel/parser` (`file:line:col` diagnostics).
  - Runs static AST security diffing (`scanPatchSecurity`): blocks newly introduced `document.cookie` exfiltration, third-party `sendBeacon`/`WebSocket` beacons, `eval`/`new Function`, or remote `<script>` injection that did not exist in the upstream baseline.
  - Checks cross-chunk root identifier collisions.
  - If Mode C rejects, the push fails cleanly and the previous live publication remains untouched.
- **Mode A (Surgical Reverse-Mapped AST Splice — default)**
  - Diffs `base -> edited`, reverse-maps *only* the modified declarations back through `.sliverback/symbol_table.json` (`imputedName -> originalMinifiedName`), and splices them into the original production bundle.
  - Untouched modules remain byte-for-byte identical to production.
- **Mode B (ESM Rebundle + WASM Hot-Swap — automatic when needed)**
  - Triggered when you add new files, introduce new module imports, or edit `src/wasm/*.js`.
  - Bundles via `esbuild` preserving side-effect execution order.

## Handling Upstream Site Deploys (3-Way AST Rebase)

If the upstream website deploys `v2` while your workspace is still based on `v1`, `git push origin main` automatically runs **3-way AST rebase** (`threeWayRebaseSiteFiles`) pairing renamed declarations structurally. If both you and upstream edited the exact same statement, the push reports the conflict instead of silently clobbering either side.

## Auth-Gated Apps, Lazy SPA Routes & Live Console Feedback

- **Auth-gated or WAF-protected sites**: Have the user open the site in Chrome (with `chrome://inspect/#remote-debugging` or `sliverback open`), then run `sliverback clone --from-browser ./site`. Sliverback snapshots the already-logged-in DOM, stylesheets, static scripts, and **all dynamically loaded chunks** via CDP `Debugger.scriptParsed` — zero bot challenges or login hurdles.
- **Lazy SPA routes**: After navigating to a sub-route in the open browser, run `sliverback capture-live --merge` followed by `git pull` to merge newly loaded lazy chunks into your workspace.
- **Cross-origin asset CDNs**: Sibling subdomains (`cdn.example.com`, `static.example.com`) are captured and intercepted automatically alongside the main app origin (excluding third-party analytics trackers). For separate CDN domains (`*.cloudfront.net`, `assets.cdn.net`), pass `--include-hosts assets.cdn.net` to `mount`, `clone`, or `capture-live` — Sliverback automatically widens `Fetch.enable`, `/pac.js`, MITM allowlists, and HTML SRI stripping to cover those origins.
- **CSS-only HMR-lite hot swap**: Pushing edits that only touch `.css` files swaps `<link rel="stylesheet">` tags in place with zero FOUC and zero full-page reload, preserving SPA memory state, scroll position, and open modals/forms.
- **Content-hashed bundles & redeploy drift nudges**: Overrides match exact URLs first, then fall back to bundler-hash-normalized stems (`app.3f9a1c2e.js` -> `app.*.js`) so upstream hash rotations keep working. Whenever hash-stem fallback triggers, Sliverback surfaces a drift notice in `sliverback status`, `/v1/status`, and the corner pill (`redeployed`) nudging you to run `git fetch origin && git rebase origin/upstream` (or `git pull --rebase`).
- **SSR hydration & CSP nonces**: When you edit `src/inline_*.js` without modifying `index.html`, Sliverback surgically splices ONLY the inline script body into the **fresh live server HTML**, preserving fresh per-request `nonce="..."` attributes, CSRF meta tags, and `__NEXT_DATA__` payloads.
- **Live browser error logs**: Run `sliverback logs --json` (or `sliverback logs --follow`) after `git push` to inspect uncaught exceptions, `console.error`, and SSR hydration mismatch hints directly in your terminal. `git push` also prints any immediate reload errors inline.
- **Sharing edits**: Run `sliverback export-patch --out my-fix.sliverback.patch` to share a patch file; another developer applies it via `sliverback import-patch my-fix.sliverback.patch --push`.

## Installing the Agent Skill

Run `sliverback setup --install-skill` to verify your environment (`git-remote-sliverback` on `PATH`, optional `SOURCEMEDIC_URL` health, browsers) and automatically install `skills/sliverback/SKILL.md` into your detected coding agent skill directories (`~/.claude/skills/`, `~/.codex/skills/`, `~/.agents/skills/`, `~/.cursor/skills/`).
