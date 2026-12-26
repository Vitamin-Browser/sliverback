# Coding Agent Guide (`AGENTS_GUIDE.md`)

Sliverback is designed **CLI-first** for coding agents (Claude Code, OpenAI Codex, Antigravity, Cursor, Windsurf, Aider). Rather than shipping a heavy MCP server that injects thousands of schema tokens into every prompt, Sliverback gives agents:

1. **Standard Git + concise wrappers:** `sliverback clone`, `sliverback push -m "..."`, `sliverback pull`, or plain `git clone` / `git commit` / `git push origin main` / `git pull --rebase`.
2. **Zero-arg workspace auto-detection:** Inside any cloned workspace, `sliverback` automatically reads `.sliverback/origin.json` (or `.git/config`) to infer the site URL, `siteKey`, and workspace directory.
3. **Structured JSON output & deterministic exit codes:** Pass `--json` on any command. Exit codes are `0` = success, `1` = operational/verification failure, `2` = invalid CLI usage. Run `sliverback <command> --help` for concise per-command usage.

---

## Recommended Agent Loop

```bash
# 1. Inspect workspace & daemon state
sliverback status --json
cat AGENTS.md

# 2. (Optional) Recover readable identifiers with SourceMedic if SOURCEMEDIC_URL is configured
sliverback heal

# 3. Edit files under src/, styles/, or index.html
#    (Never hand-edit .sliverback/symbol_table.json or .sliverback/origin.json)

# 4. Verify in a real headless browser against the live origin BEFORE pushing
sliverback verify --steps-json '[{"action":"wait","ms":250}]'
sliverback screenshot --out ./after.png
sliverback diff --out-dir ./diff

# 5. Publish live to connected browsers
sliverback push -m "Clear description of the change"
# (Or: git add -A && git commit -m "..." && git push origin main)

# 6. Check live browser console & hydration logs if needed
sliverback logs --json
```

> **Local-only files stay clean:** `git-remote-sliverback` automatically adds `CLAUDE.md`, `HANDOFF_TASK.md`, `*.png`, `*.sliverback.patch`, `/diff/`, and `node_modules/` to `.git/info/exclude` so verification screenshots and agent notes never pollute commits.

---

## Understanding Push Modes (A / B / C)

When you run `sliverback push` (or `git push origin main`), `git-remote-sliverback` runs the integration pipeline:

- **Mode C — Pre-Push Verification Gate (always runs first)**
  - Parses every modified JS/TS file strictly with `@babel/parser` (`file:line:col` diagnostics). Syntax validation also runs *before* 3-way AST rebase so broken syntax always reports an exact line/column diagnostic instead of a rebase conflict.
  - Runs static AST security diffing (`scanPatchSecurity`): blocks newly introduced `document.cookie` exfiltration, third-party `sendBeacon`/`WebSocket` beacons, `eval`/`new Function`, or remote `<script>` injection that did not exist in the upstream baseline.
  - Checks cross-chunk root identifier collisions.
  - If Mode C rejects, the push fails cleanly with exit code non-zero and the previous live publication remains untouched.
- **Mode A — Surgical Reverse-Mapped AST Splice (default)**
  - Diffs `base -> edited`, reverse-maps *only* modified declarations back through `.sliverback/symbol_table.json` (`imputedName -> originalMinifiedName`), and splices them into the original production bundle.
  - Untouched modules remain byte-for-byte identical to production.
- **Mode B — Clean ESM Rebundle + WASM Hot-Swap (automatic when needed)**
  - Triggered when you add new files, introduce new module imports, or edit `src/wasm/*.js`.
  - Bundles via `esbuild` preserving exact side-effect execution order.

---

## Handling Upstream Site Deploys & Drift

- **Content-hash-resilient matching:** Overrides match exact URLs first, query-stripped URLs second, and bundler-hash-normalized stems (`app.3f9a1c2e.js` -> `app.*.js`) third so upstream hash rotations don't immediately break live overrides.
- **Drift nudges:** Whenever hash-stem fallback fires, Sliverback records drift metadata (`oldUrl`, `newUrl`, `hint`) and surfaces it in `sliverback status`, `/v1/status`, extension popups, and the corner pill (`redeployed`).
- **3-Way AST Rebase:** Run `sliverback pull` (which re-captures the live site and runs `git rebase origin/upstream`) or push directly. `materializeAndPublishPush` runs structural 3-way AST merge (`threeWayRebaseSiteFiles`), pairing renamed declarations automatically and flagging true conflicts instead of silently clobbering either side. Drift clears automatically once `latest_upstream` advances.

---

## Real-World Workflows for Agents

- **Cross-origin CDN bundles:** Sibling subdomains (`cdn.example.com`, `static.example.co.uk`) are captured and intercepted automatically, including a site's own hosts even when that registrable domain also appears on a tracker list. Third-party analytics/ad trackers stay out. For separate third-party CDN domains, pass `--include-hosts *.cloudfront.net` to `mount`, `clone`, or `capture-live`. Included hosts are persisted in `history.json` so subsequent `sliverback pull` / `git fetch` runs keep them automatically.
- **Live-page UX edits:** Look at the settled tab first. Keep mixed first-party modules, hide overlays without matching `article`/`main`, restore scrolling after a hide, keep boot-critical SDKs, and verify those behaviors after reload. A client edit cannot restore HTML the server omitted.
- **CSS-only HMR-lite hot swap:** Editing only `.css` files swaps `<link rel="stylesheet">` tags in place with zero FOUC and zero full-page reload, preserving SPA memory state, scroll position, and open forms. `git push` confirms: `Browser loaded the revision (hot-swapped CSS in place; SPA state preserved).`
- **Auth-gated or WAF-protected apps:** Have the user sign in inside Chrome (`chrome://inspect/#remote-debugging`) or `sliverback open`, then run `sliverback clone --from-browser ./site`. Sliverback snapshots the live authenticated DOM, stylesheets, static scripts, and **all dynamically loaded lazy chunks** via CDP `Debugger.scriptParsed`.
- **Lazy SPA routes:** After navigating to a new sub-route in the open browser, run `sliverback capture-live --merge` followed by `sliverback pull` to fold newly loaded chunks into your workspace.
- **SSR hydration & CSP nonces:** When you edit extracted `src/inline_*.js` files without editing `index.html`, Sliverback surgically splices *only* the script body into the **fresh live server HTML**, preserving fresh per-request `nonce="..."` attributes, CSRF tokens, and `__NEXT_DATA__` payloads.
- **Live console & hydration feedback:** Run `sliverback logs --json` (or `sliverback logs --follow`) after pushing to inspect uncaught exceptions, `console.error`, and SSR hydration warnings. `sliverback push` also prints immediate reload errors inline and resets the active error counter on each clean push.
- **Instant multi-step rollback:** Run `sliverback rollback-publication` to walk back through the publication stack (up to 20 revisions, back to upstream), or `sliverback toggle --off` to pause all overrides on the current site.
- **Shareable patches:** Export commits via `sliverback export-patch --out fix.sliverback.patch`; another developer applies and publishes them via `sliverback import-patch fix.sliverback.patch --push`.

---

## Connecting Coding Agents & Live Tab Bridge

Install the `sliverback` skill (including Claude Code lifecycle hooks) and `~/.local/bin/{sliverback,git-remote-sliverback}` launchers in one command (or click **Connect Agents** in the Chrome/Firefox extension popup):

```bash
sliverback connect               # installs ~/.claude/skills/sliverback/SKILL.md, ~/.agents/skills/sliverback/SKILL.md, and launchers
sliverback connect --status      # check connection status
sliverback connect --remove      # remove only what Sliverback installed
sliverback prompts               # list ready-made starter tasks
```

With the standalone Chrome or Firefox extension connected to the daemon:

```bash
sliverback tabs                          # list the user's open tabs (private/incognito excluded)
sliverback edit                          # capture, clone & open the active tab's workspace
sliverback tab snapshot|screenshot|console|network|overlays|summary
sliverback tab inspect|wait|click|type|eval|goto|open|reload|focus
sliverback browser tabs.query '{}'       # call safe browser extension APIs
sliverback preview [--clear]             # live-preview uncommitted edits in open tabs
sliverback next                          # wait for the user's next browser request
sliverback lens list|preview|install|sign
sliverback workflow inspect|compile <file.json>
```

Users can also press `Alt+Shift+S` (or right-click **Send to my coding agent…**, or click **Point & Send** in the extension popup) to pick one or more elements on any web page and send them — with a screenshot, computed styles, likely source files, and console/network errors — straight to the coding agent already working on that site, or launch one in their preferred terminal. Active sessions, live status, **Publish**, **Show original**, **Undo**, **Resume**, and **Stop** controls are available right in the extension popup, and one **Allow coding agents to inspect & use open tabs** toggle turns live tab access off.

To install the static `SKILL.md` into a custom directory instead:

```bash
sliverback setup --install-skill --skill-dir ./my-skills
```

---

## Handing a Workspace to an Agent (and Embedding the Handoff)

`sliverback handoff [siteKey-or-url] --agent claude|codex|agy|cursor|windsurf|aider` writes `CLAUDE.md` (plus `HANDOFF_TASK.md` when there is a task) into the workspace and starts the agent with a plain argv (no shell). Terminal agents run in your terminal; with `--json` or no TTY you get the exact command to run instead. `sliverback doctor` lists pass/warn/fail checks. An unsupported Node version is only a warning.

Tools that embed Sliverback extend these through `sliverback/handoff` and `sliverback/setup` instead of forking them:

- `prepareAgentHandoffWorkspace({ workspaceDir | targetDir, url | siteUrl, siteKey, cloneUrl, task, ... })` takes these extra options:
  - `autoClone` clones first, and `gitHelperDir` is prepended to `PATH` for that clone.
  - `stagingDir: true | '<name>'` writes the files to `<name>/<uuid>/` (default `.sliverback-handoff/`, git-excluded).
  - `screenshotPath` and `extraSections` go into `HANDOFF_TASK.md`; `claudeMdSections` go into `CLAUDE.md`.
  - `extraFiles: { 'rel/path': content | ({ existing }) => content | null }` writes files atomically, for example an embedder's own agent config.
- `launchAgentHandoff({ agent | agentId, staged, extraArgs, prompt, env, dryRun, interactive })` reuses a prepared result through `staged`.
- `runSliverbackDoctor({ engines, daemonUrl, startCommand, extraChecks: [async (ctx) => ({ id, ok, status, detail, hint })] })`.
