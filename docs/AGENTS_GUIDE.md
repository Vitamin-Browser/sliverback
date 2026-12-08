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

## Installing the Agent Skill

Copy or symlink `skills/sliverback/SKILL.md` into your agent's skills directory (for example `~/.claude/skills/sliverback/SKILL.md` or `.agents/skills/sliverback/SKILL.md`) so the agent knows the Sliverback loop immediately in any project.
