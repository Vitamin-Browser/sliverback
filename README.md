# Sliverback

**A modern, agentic Greasemonkey: make the web your own.**

Greasemonkey let you rewrite the web with userscripts. Sliverback does it with your coding agent. Ask Claude Code, Codex or Cursor to add the feature a site is missing, remove what annoys you, or fix what's broken, and the change goes live in your own browser and stays there, on real sites, with their real code.

It works by treating any live website as a Git remote. Clone any live website with `sliverback clone` (or `git clone sliverback://...`), recover readable source code and byte-accurate Source Maps via [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic), edit locally in Claude Code, Codex, Cursor, or your editor, verify visually in a real browser, and `git push` live overrides straight into Chrome or Firefox—with CSS hot-swap, security gating, 3-way AST rebasing, and instant rollback.

<p align="center">
  <img src="docs/assets/demo.gif" alt="Sliverback live workflow: clone a live website, edit locally, git push live overrides, and hot-swap CSS without losing SPA state" width="960" />
</p>

---

## Why Sliverback?

Userscripts were the original way to make a site your own, but they bolt code onto the outside of minified bundles they can't read, and they break whenever the site changes. DevTools overrides vanish with the tab. And coding agents have no clean way to read, edit and verify a live website. **Sliverback turns the live web into a normal Git repository**: your agent edits the site's actual (recovered, readable) source, checks the result in a real browser, and pushes it live, so you and your agent can work with tools you already know:

- **Prototype fixes on live production apps** without waiting for local stacks, Docker compose, or staging deploys—then share your exact commits as a `.sliverback.patch` file.
- **Customize tools you use every day**: add keyboard shortcuts, declutter noisy banners, ship dark mode, or patch broken third-party UIs—surviving reloads, SRI hashes, CSP headers, and even upstream asset-hash redeploys.
- **Give coding agents superpowers on live sites**: Claude Code, OpenAI Codex, Antigravity, Cursor, and Aider get a clean Git repo with a generated `AGENTS.md` map, headless `verify` / `screenshot` / `diff` commands, live browser error logs, and pre-push syntax & security verification.
- **Keep untouched production code intact**: Mode A surgical splicing reverse-maps *only* your edited functions back through the bidirectional symbol table, leaving the rest of the site's production bundle byte-for-byte identical.

<p align="center">
  <img src="docs/assets/before-after.png" alt="Before and after live browser comparison showing Sliverback overrides and the closed Shadow DOM corner pill" width="960" />
</p>

---

## Installation & 60-Second Quickstart

**Requirements:** Node.js 22+, Git, and Google Chrome/Chromium or Firefox 145+.

```bash
# Install globally (puts `sliverback` and `git-remote-sliverback` on your PATH)
npm install -g @vitamin-browser/sliverback
# Or run on demand: npx @vitamin-browser/sliverback --help
```

```bash
# 0. One-time check & optional coding-agent SKILL.md install
sliverback setup --install-skill

# 1. Clone any live website as a Git repository (auto-starts local daemon)
sliverback clone https://example.com ./example-site
cd example-site

# 2. Open the live site in a managed Chromium or Firefox window (auto-detects site from cwd)
sliverback open                      # or: sliverback open --engine firefox

# 3. Edit files under src/, styles/, or index.html — manually or with your coding agent
#    Verify headless before pushing:
sliverback verify
sliverback diff --out-dir ./diff

# 4. Publish live into your open browser
sliverback push -m "Add dark mode and keyboard shortcuts"
#    (or standard Git: git add -A && git commit -m "..." && git push origin main)
#    • CSS-only edits hot-swap <link> stylesheets in place — zero reload, SPA state preserved!
#    • JS/HTML edits reload matching tabs and wait for real browser acknowledgement.

# 5. Add extra routes, sync upstream redeploys, or roll back anytime
sliverback route add /settings       # capture additional SSR routes into routes/*.html
sliverback pull                      # re-captures live site & rebases your edits
sliverback rollback-publication      # instant multi-step rollback (no Git history lost)
```

> **Working on an auth-gated or WAF-protected app?** Sign in normally in Chrome (with `chrome://inspect/#remote-debugging` enabled) or inside `sliverback open`'s persistent profile, then run:
> ```bash
> sliverback clone --from-browser ./my-app
> ```
> Sliverback snapshots the already-logged-in DOM, stylesheets, static scripts, and **all dynamically loaded lazy chunks** directly from your open tab.

---

## How It Works

```mermaid
flowchart LR
  Site["Live Website + CDN Assets"] -->|capture + SourceMedic| Store["Local Store (~/.sliverback)\nSnapshots · Symbol Table · Raw Assets"]
  Store <-->|git clone / pull / push\nsliverback://| Repo["Local Git Workspace\nsrc/ · styles/ · AGENTS.md"]
  Repo <-->|edit + verify + diff| Agent["Human / Coding Agent\n(Claude Code, Codex, Cursor)"]
  Store -->|Mode C Gate -> Mode A Splice\nor Mode B ESM Rebundle| Daemon["Loopback Daemon\n127.0.0.1:47821 (Bearer + SSE)"]
  Daemon -->|Live Overrides + CSS HMR\n+ SRI/CSP/Nonce Handling| Browser["Browser Delivery\nopen · attach · Extensions · MITM Proxy"]
  Browser -->|Reload Ack + Console/Hydration Logs| Daemon
```

1. **Capture & Recover**: Fetches the live HTML, stylesheets, inline scripts, and external JS (including sibling CDN subdomains automatically and any explicit `--include-hosts`), normalizes & pre-names identifiers, and optionally enriches them with [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic) (`--heal`) to produce readable source, Source Maps, and an `AGENTS.md` architecture briefing.
2. **Verify Before Publishing (Mode C Gate)**: Every push runs strict `@babel/parser` syntax checks (`file:line:col`), cross-chunk collision checks, and a static AST security diff scan that blocks newly introduced `document.cookie` exfiltration, unknown remote `<script>` injection, or `eval`/`new Function`.
3. **Compile & Splice (Mode A / Mode B)**:
   - **Mode A (Surgical Reverse-Mapped Splice — default):** Diffs `base -> edited`, reverse-maps *only* modified declarations back to original minified names via `.sliverback/symbol_table.json`, and splices into the exact production bytes.
   - **Mode B (ESM Rebundle + WASM Hot-Swap — automatic):** Triggered when you add new files, new imports, or WASM edits; rebundles via `esbuild` preserving side-effect order.
4. **Deliver Live**: Streams overrides into your browser with automatic SRI stripping, scoped CSP relaxation, cache/Service Worker bypass, nonce-safe inline `<script>` splicing for SSR apps, and CSS-only HMR-lite hot swapping.

---

## Built for Coding Agents (CLI-First, Not MCP)

Sliverback is intentionally **CLI-first** rather than shipping a bulky MCP server:

- **Zero schema token tax:** Every cloned repo includes a compact `AGENTS.md` (and `CLAUDE.md` via `sliverback handoff`) instead of injecting dozens of tool schemas into every turn.
- **Works in every agent out of the box:** Claude Code, OpenAI Codex, Antigravity, Cursor, Windsurf, and Aider already run `git` and `sliverback ... --json` natively.
- **Zero-arg workspace auto-detection:** Inside any cloned workspace, commands like `sliverback verify`, `sliverback screenshot`, `sliverback diff`, `sliverback logs`, `sliverback push`, and `sliverback pull` infer the site, URL, and workspace directory automatically.
- **Visual verification loop:** Agents can run `sliverback diff --out-dir ./diff` to inspect `before.png`, `after.png`, and pixel-highlighted `diff.png` before pushing live:

<p align="center">
  <img src="docs/assets/visual-diff.png" alt="sliverback diff output showing before.png, after.png, and pixel-level diff.png side by side" width="960" />
</p>

Install the bundled agent skill in one command:
```bash
sliverback setup --install-skill
```
See [`docs/AGENTS_GUIDE.md`](docs/AGENTS_GUIDE.md) and [`skills/sliverback/SKILL.md`](skills/sliverback/SKILL.md) for the complete agent playbook.

---

## Real-World Engineering Highlights

| Capability | What Sliverback Handles Automatically |
| --- | --- |
| **CSS-Only HMR-Lite** | Pushing edits that only touch `.css` swaps `<link rel="stylesheet">` tags in place (zero FOUC, zero reload, preserves SPA state, scroll position, and form inputs) in Chromium, Firefox BiDi, and both extensions. |
| **Cross-Origin CDN Subdomains** | Automatically captures and intercepts sibling CDN subdomains (`cdn.example.com`, `static.example.co.uk`) while skipping analytics trackers. Pass `--include-hosts *.cloudfront.net` for separate CDN domains—persisted automatically across `git fetch` / `sliverback pull`. |
| **Upstream Redeploys & Drift Nudges** | Content-hash-resilient stem matching (`app.3f9a1c2e.js` -> `app.*.js`) keeps overrides working across deploys, surfaces a `redeployed` drift badge in `sliverback status` / corner pill / extension popups, and runs **3-way AST rebase** on `sliverback pull` or push. |
| **SSR Hydration & CSP Nonces** | Editing extracted `src/inline_*.js` files splices *only* the script body into fresh live server HTML—preserving per-request `nonce="..."` attributes, CSRF tokens, and `__NEXT_DATA__` payloads. |
| **Closed Shadow DOM Corner Pill** | Enabled by default in `sliverback open` (`--no-pill` to disable) on both Chromium and Firefox BiDi: shows active revision, override count, live crimson error count (click to copy `sliverback logs`), amber `redeployed` badge, Pause/Resume, and an expandable `⋯` drawer (`Alt+Shift+S`) with **Capture chunks** & **Rollback**—zero tokens exposed to page JS. |
| **Multi-Route Workspaces** | Run `sliverback route add /settings` (followed by `sliverback pull`) to fold additional same-origin HTML routes and their assets into `routes/*.html` inside the same Git repo. |
| **Live Browser Error Streaming** | `sliverback logs --follow` streams uncaught exceptions, `console.error`, and SSR hydration mismatch hints directly to your terminal (and `git push` prints immediate reload errors inline). |
| **Auditable Patch Sharing** | `sliverback export-patch --out fix.sliverback.patch` exports portable commits; teammates preview & apply local files or `https://` Gist URLs via `sliverback import-patch <file-or-url> --dry-run` / `--push` with automatic Mode C security scanning. |
| **Pure-Node Local HTTPS CA** | `sliverback proxy` generates its `0600` X.509 v3 Root CA and per-host SAN leaf certificates using Node's built-in `node:crypto`—zero `openssl` binary needed on Linux, macOS, or Windows. |

---

## Browser Delivery Modes

Choose the mode that matches how you browse. See [`docs/DELIVERY_MODES.md`](docs/DELIVERY_MODES.md) for full details and trade-offs.

| Mode | Command / Target | Your Daily Browser? | DevTools Works? | Zero Debug Banner? | Zero Local CA? |
| --- | --- | --- | --- | --- | --- |
| **Managed Chromium / Firefox** *(default)* | `sliverback open [--engine chromium\|firefox]` | Persistent `~/.sliverback/profiles/` | Yes | Yes | Yes |
| **Attach to Running Chrome 144+** | `sliverback attach` | Yes (your logged-in Chrome) | Yes | Native consent dialog | Yes |
| **Firefox MV3 Extension** | `extensions/dist/sliverback-firefox.xpi` | Yes | Yes | Yes | Yes |
| **Chrome MV3 (`debugger` mode)** | `extensions/dist/sliverback-chrome.zip` | Yes | Detaches on conflict | Shows Chrome bar | Yes |
| **Scoped HTTPS MITM Proxy** | `sliverback proxy` + PAC / Chrome `proxy` mode | Yes | Yes | Yes | Trust `~/.sliverback/ca/ca.crt` |

### Quick Commands by Mode

- **Managed persistent browser (default):**
  ```bash
  sliverback open                    # Chromium CDP (or --engine firefox for WebDriver BiDi)
  sliverback open --with-extension   # managed Chromium with the bundled MV3 extension preloaded
  ```
- **Attach to your running Chrome 144+ (`chrome://inspect/#remote-debugging`):**
  ```bash
  sliverback attach                  # discovers DevToolsActivePort; arms mounted origins only
  ```
- **Scoped local HTTPS MITM proxy (Chrome daily driver + full DevTools, zero banner):**
  ```bash
  sliverback proxy trust-ca          # generates ~/.sliverback/ca/ca.crt + prints trust command
  sliverback proxy start             # serves scoped PAC at http://127.0.0.1:18777/pac.js
  ```
- **Standalone Firefox & Chrome MV3 extensions (zero git clone, zero Python required):**
  - **Direct download from GitHub Releases:** grab [`sliverback-chrome.zip`](https://github.com/Vitamin-Browser/sliverback/releases/download/v0.1.0-alpha.5/sliverback-chrome.zip) or [`sliverback-firefox.xpi`](https://github.com/Vitamin-Browser/sliverback/releases/download/v0.1.0-alpha.5/sliverback-firefox.xpi) from the [latest release](https://github.com/Vitamin-Browser/sliverback/releases/latest) (including AMO-signed `.xpi` packages when published).
  - **From the npm package (pure Node.js pairing):**
    ```bash
    sliverback extensions paths        # prints bundled unpacked Chrome & Firefox extension paths
    sliverback extensions install      # creates pure-Node native host + prints 2-step Chrome & Firefox instructions
    sliverback extensions install --extension-id <32-char-id>   # registers zero-copy-paste auto-connect for Chrome/Chromium/Brave/Edge
    sliverback open --with-extension   # or launch managed Chromium with the bundled extension already loaded
    ```
    Manual token fallback anytime: `sliverback token` (paste into the extension popup).

---

## SourceMedic & Purpose-Built Models (Smeagol-594B + Smeagol-26B + Athelas-26B)

Sliverback works with any coding agent (Claude Code, Codex, Antigravity, Cursor, Aider) — and also ships with purpose-built open-weight multimodal MoE LoRA models trained specifically for the Sliverback harness on Thinking Machines Lab's Apache 2.0 Inkling-2 family:

- **[Smeagol-594B](https://huggingface.co/vitamin-browser/smeagol-594b)** (*flagship 594B total / 17B active on [`thinkingmachines/Inkling-2-Small`](https://huggingface.co/thinkingmachines/Inkling-2-Small)*) — *"It'll jump in a lake of fire so you don't have to ~ thinks you're precious...."*
  Our heaviest frontend-dev, web-assistant & browser computer-use (CUA) specialist: **`96.6%` (`28/29`, `mean=0.9948`, `sec=100%`)** on `OSS Held-Out v28` (6 unseen OSS apps + live Athelas SourceMedic), **`90.0%` (`9/10`, `0.876`)** on `Unified Native + Live Athelas-26B Val`, **`87.5%` (`7/8`, `sec=100%`)** on `Unified Hard v2`, **`94.0%`** on `ScreenSpot-v2`, **`43.5%`** (`100%` JSON; `47.5%` on `fw-v3`) on 1920px `ScreenSpot-Pro-200`, **`0.3559`** (`sec=100%`) on live-render `DesignBench`, and **`0.1277`** (`0.1350` disjoint, `98%` sec) on `SWE-bench_Multimodal`. Continually updated as new champions land.
- **[Smeagol-26B](https://huggingface.co/vitamin-browser/smeagol-26b)** (*fast 26.4B total / 3.4B active on [`thinkingmachines/Inkling-2-Mini`](https://huggingface.co/thinkingmachines/Inkling-2-Mini)*) — Dual-mode (`effort=0.0` fast path & `effort=0.4` thinking) daily-driver sibling for live CSS/DOM redesigns, Shadow DOM & WCAG accessibility repair, SourceMedic bundle patching (`source_hooks`), standing orders, and high-res GUI grounding (**`40.5%`** `ScreenSpot-Pro-200` beating Base `Inkling-2-Mini 38.0%` & `UI-TARS-72B 38.1%`, **`94.34%`** full `ScreenSpot-v2` `n=1,272` @ `100%` JSON, **`95.0%` (`57/60`, `sec=100%`)** dual-engine `OSS Held-Out v28`, **`100.0%` (`8/8`)** `Unified Hard v2`, **`70.0%` (`0.769`)** `Unified Native Val`, **`0.9928`** `Flagship Unseen`, **`0.9387`** `Eval v3 Clean`, **`0.3626`** live-render `DesignBench`, **`100%`** `v17 Val` / `Frontend Coding` / `A11yBridge` / `WebChain DOM CUA`).
- **[Athelas-26B](https://huggingface.co/Vitamin-Browser/athelas-26b)** — Powers [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic) (`createClient`, `mapAssets`, `extractSources`) to recover readable variable/function/property names and byte-exact Source Map v3 files from minified and obfuscated production JS across deploys (`100%` valid maps across 42 Wide Bench profiles).

### Benchmark Highlights

| Benchmark | Base `Inkling-2-Mini` | `Smeagol-26B` (`rl-v36-dual`) | `Smeagol-594B` (`fw-v4`) | Reference / Notes |
| --- | :---: | :---: | :---: | --- |
| **OSS Held-Out v28 (6 Unseen OSS Apps)** | 93.3% | **95.0%** (`57/60`, `0.9758`, `sec=100%`, 2-eng) | **96.6% (`0.9948`, `sec=100%`)** | Live Athelas SourceMedic + Playwright |
| **Unified Native + Live Athelas Val (`n=10`)** | 50.0% | **70.0%** (`0.769`, `sec=100%`) | **90.0% (`9/10`, `0.876`)** | Live SourceMedic + Chromium |
| **Unified Native v2 Hard Held-Out (`n=8`)** | 87.5% | **100.0% (`8/8`, `sec=100%`)** | 87.5% (`0.904`, `sec=100%`) | Shadow DOM / SPA / Dual-Plane |
| **ScreenSpot-v2 (`web/desktop/mobile`)** | 94.65% | **94.34%** (`n=1,272`, `100%` JSON) | **94.0%** (`n=300`, `99.7%` JSON) | Both beat `UI-TARS-72B` (`90.3%`) |
| **ScreenSpot-Pro-200 (`1920px`, `n=200`)** | 38.0% | **40.5%** (`scientific 72.7%`, `icon 29.6%`) | **43.5%** (`100%` JSON; `fw-v3` `47.5%`) | Both beat `UI-TARS-72B` (`38.1%`) |
| **SWE-bench_Multimodal:test (`n=50`)** | 0.0297 | 0.0733 (`0.0779` disj, `sec=100%`) | **0.1277** (`0.1350` disj, `sec=98%`) | 594B `4.3×` Base Mini (`+33%` Mini vs `v35`) |
| **DesignBench Edit (Live Render, `n=20`)** | — | **0.3626** (`live_render=85%`, `sec=100%`) | 0.3559 (`sec=100%`) | Live Playwright Chromium render |
| **Flagship Unseen / Eval v3 Clean** | — | **0.9928 / 0.9387** | — | `+118%` Flagship Unseen vs `rl-v35-dual` |
| **A11yBridge / WebChain / v17 Val / FE Mode A** | 58.3% / 76.0% | **100% / 100% / 100% / 100%** | — | Perfect `100%` across 4 suites (`sec=100%`) |

See [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) for the full 25-suite evaluation matrix, `ScreenSpot-v2` (`n=1,272`), `fw-v1 → fw-v3` wave progression, and external SOTA comparisons.

### How to Get the Models

| Model | Role in Sliverback | Option 1: HuggingFace (PEFT LoRA, local / vLLM / transformers) | Option 2: Hosted Public Checkpoint (zero local GPU) |
| --- | --- | --- | --- |
| **Smeagol-594B** | Flagship frontend dev, web assistant & CUA (594B/17B) | [`vitamin-browser/smeagol-594b`](https://huggingface.co/vitamin-browser/smeagol-594b) | Fireworks public model: `accounts/werg/models/smeagol-594b-fw-v4` |
| **Smeagol-26B** | Fast frontend dev, web assistant & browser CUA (26B/3.4B) | [`vitamin-browser/smeagol-26b`](https://huggingface.co/vitamin-browser/smeagol-26b) | Tinker: `tinker://7f3c6fd7-3cab-5764-a304-c0de811a11ef:train:0/sampler_weights/smeagol-26b-rl-v36-dual-sampler` |
| **Athelas-26B** | SourceMedic JS deobfuscation & Source Maps (26B/3.4B) | [`Vitamin-Browser/athelas-26b`](https://huggingface.co/Vitamin-Browser/athelas-26b) | Tinker: `tinker://b3af1bbb-aac4-5b02-b114-e14ba0123d5d:train:0/sampler_weights/athelas-26b` |

- **With SourceMedic configured** (`export SOURCEMEDIC_URL=http://127.0.0.1:47822`): pass `--heal` to `sliverback clone` / `sliverback mount`, or run `sliverback heal` inside any workspace.
- **Without a SourceMedic server**: Sliverback works out of the box using built-in Babel AST normalization and deterministic pre-naming.

### Quick-Start: Configure Your Model Brain (`~/.sliverback/brain.json`)

Connect Smeagol-26B and Athelas-26B in one command (saved to `0600` `~/.sliverback/brain.json` with env-var references only — never raw API keys):

```bash
# Option A: Public Tinker checkpoints (zero local GPU)
sliverback setup --tinker
export TINKER_API_KEY=<your-tinker-key>
sliverback brain test

# Option B: Local / vLLM / any OpenAI-compatible endpoint serving HuggingFace LoRAs
sliverback setup --model-url http://127.0.0.1:8000/v1
sliverback brain test

# Inspect or customize checkpoints/provider anytime
sliverback brain status
sliverback brain configure --provider tinker --smeagol-checkpoint <uri> --athelas-checkpoint <uri>
```

---

## Security Defaults

- **Loopback-only daemon (`127.0.0.1:47821`)** protected by an auto-provisioned 256-bit `0600` bearer token (`~/.sliverback/daemon.token`), Host-header DNS-rebinding guard, and strict CORS rejecting untrusted web origins (`403`/`401`).
- **Pre-push Mode C gate** blocks syntax errors, cross-chunk collisions, and newly introduced security hazards before any override can publish.
- **Scoped interception everywhere**: `sliverback attach` only arms tabs on mounted origins; `sliverback proxy` routes only allowlisted hosts in `/pac.js` and rejects non-allowlisted `CONNECT` tunnels with `403 Forbidden`; the corner pill runs in a closed Shadow DOM with zero tokens in page JS.
- **Extension privacy:** 100% loopback-only, zero telemetry — see [`extensions/PRIVACY.md`](extensions/PRIVACY.md).

---

## Documentation

- [`docs/AGENTS_GUIDE.md`](docs/AGENTS_GUIDE.md) — Coding-agent workflow, Mode A/B/C internals, visual verification, and `SKILL.md` installation.
- [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) — Full verified benchmark tables for Smeagol-594B, Smeagol-26B, and Athelas-26B across native Sliverback, frontend dev, CUA, SWE-bench Multimodal, and ScreenSpot.
- [`docs/DELIVERY_MODES.md`](docs/DELIVERY_MODES.md) — Deep comparison of Managed Browser, Chrome 144+ Attach, Firefox/Chrome MV3 extensions, and Scoped HTTPS MITM Proxy.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — System architecture, `sliverback://` Git remote protocol, store layout, and daemon HTTP/SSE API reference.
- [`skills/sliverback/SKILL.md`](skills/sliverback/SKILL.md) — Drop-in skill file for Claude Code, Codex, Antigravity, and Cursor.
- [`extensions/PRIVACY.md`](extensions/PRIVACY.md) — Privacy policy and permission rationale for the browser extensions.
- [`extensions/STORE_LISTING.md`](extensions/STORE_LISTING.md) — Ready-to-submit AMO & Chrome Web Store listing copy and reviewer checklist.

---

## Development & Tests

```bash
npm ci
npm run check            # syntax, every package export imports, bins start (seconds, no browsers)
npm test                 # full unit + live headless Chromium/Firefox BiDi E2E suite
npm run test:fast        # AST, extension and proxy suites only
npm run check:pack       # npm pack -> install the tarball in a scratch project -> import + run bins
npm run build:extensions # validates and packages Firefox (.xpi) & Chrome (.zip) MV3 extensions
```

### Developing against a sibling SourceMedic checkout

`package.json` pins normal registry versions, so what you test is what gets published. To develop
against a local sibling checkout instead, link it (paths come from `"devLinks"` in `package.json`):

```bash
npm run dev:link         # node_modules/@vitamin-browser/sourcemedic -> ../sourcemedic
npm run dev:status       # what each dependency resolves to, and the checkout's version
npm run dev:unlink       # restore the registry copy
```

`npm install` / `npm ci` replace links with registry copies again; `npm run check` warns when that
happened. Point at a checkout elsewhere with `node scripts/dev-link.mjs link --path @vitamin-browser/sourcemedic=/path`.

### CI and releases

- `.github/workflows/ci.yml`: Node 22 and 24 test matrix (real Chrome and Firefox), a pack-and-install
  smoke test, and an integration job against SourceMedic's `main` (dev-linked, heal tests required).
- `.github/workflows/release.yml`: push tag `v<version>` on `main` → full verification → `npm publish`
  via npm Trusted Publishing (prereleases go to the `next` dist-tag) → GitHub release with the
  extension packages attached.

## License

MIT
