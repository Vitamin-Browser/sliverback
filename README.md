# Sliverback

**Treat any live website as a Git remote.**

Clone a live site with `git clone sliverback://...`, recover readable source code and byte-accurate Source Maps with [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic), edit locally in Claude Code, Codex, Cursor, or your editor, and `git push origin main` to apply verified live overrides directly in your browser.

```bash
# 0. One-time check & agent skill install
sliverback setup --install-skill

# 1. Clone any live website as a Git repo (auto-starts daemon; sibling CDN subdomains auto-included)
sliverback clone https://example.com ./example-site
cd example-site

# 2. Open the live site in a managed Chromium or Firefox window (auto-detects site from cwd)
sliverback open                     # or: sliverback open --engine firefox

# 3. Edit locally (manually or with Claude Code / Codex / Cursor), verify, then push live
sliverback verify
sliverback diff --out-dir ./diff
git add -A && git commit -m "Improve layout and add keyboard shortcuts"
git push origin main                # CSS-only edits hot-swap in-place; JS edits reload & ack!

# 4. Roll back anytime
sliverback rollback-publication
```

> **Using with coding agents?** See [`docs/AGENTS_GUIDE.md`](docs/AGENTS_GUIDE.md) and drop [`skills/sliverback/SKILL.md`](skills/sliverback/SKILL.md) into your agent's skills directory. For detailed trade-offs across Chrome, Firefox, attach, and proxy modes, see [`docs/DELIVERY_MODES.md`](docs/DELIVERY_MODES.md).

---

## Why CLI-First (Instead of MCP)

Sliverback is intentionally **CLI-first** for coding agents rather than bundling a heavy MCP server:
- **Zero token tax:** Cloned repos include a compact `AGENTS.md` (and `CLAUDE.md` via `sliverback handoff`) instead of injecting dozens of JSON tool schemas into every turn.
- **Universal compatibility:** Claude Code, OpenAI Codex, Antigravity, Cursor, Windsurf, and Aider all run `git` and `sliverback ... --json` natively with zero `.mcp.json` setup drift.
- **Same workflow for humans and agents:** Every verification step (`sliverback screenshot`, `sliverback verify`, `sliverback diff`, `sliverback watch`, `sliverback status --json`) is directly reproducible in any shell.

---

## Browser Delivery Modes

Choose the delivery mode that fits your browser and workflow:

| Mode | Command / Extension | Daily Browser? | DevTools Works? | No Debug Banner? | No Local CA? |
| --- | --- | --- | --- | --- | --- |
| **Managed Browser** *(default)* | `sliverback open [--engine chromium\|firefox]` | Persistent `~/.sliverback/profiles/` | Yes | Yes | Yes |
| **Attach to Running Chrome 144+** | `sliverback attach` | Yes (your logged-in Chrome) | Yes | Native consent prompt | Yes |
| **Firefox Extension** | `extensions/firefox` (`filterResponseData`) | Yes | Yes | Yes | Yes |
| **Chrome MV3 (`debugger` mode)** | `extensions/chrome` | Yes | Detaches on conflict | Shows Chrome debug bar | Yes |
| **Scoped HTTPS MITM Proxy** | `sliverback proxy` + PAC / Chrome `proxy` mode | Yes | Yes | Yes | Requires trusting `~/.sliverback/ca/ca.crt` |

### 1. Default: Managed Browser (`sliverback open`)
Launches a persistent Chromium (or Firefox) profile under `~/.sliverback/profiles/`, wires CDP `Fetch` (or Firefox WebDriver BiDi) interception directly to your local daemon across the site origin and any captured CDN asset origins, strips SRI on overridden assets, relaxes CSP strictly on mounted origins, hot-swaps CSS-only pushes without losing SPA state/scroll, and displays a dismissible closed Shadow DOM status pill (with live error count & upstream redeploy drift badge; disable via `--no-pill`).

### 2. Attach to Running Chrome 144+ (`sliverback attach`)
In Chrome 144+, open `chrome://inspect/#remote-debugging` and enable remote debugging. Run:
```bash
sliverback attach
```
Sliverback discovers Chrome's `DevToolsActivePort`, triggers Chrome's native user consent dialog, and streams live overrides into your existing logged-in profile—no profile copying, no cookie decryption, no writeback risk.

### 3. Scoped Local HTTPS MITM Proxy (`sliverback proxy`)
For Chrome users who want ambient daily-driver overrides **and** full DevTools compatibility with zero debugger banner:
```bash
sliverback proxy trust-ca    # generates ~/.sliverback/ca/ca.crt and prints OS/Chrome trust command
sliverback proxy start       # serves PAC at http://127.0.0.1:18777/pac.js
```
Only mounted/allowlisted hostnames are routed through the proxy in `/pac.js` and accepted on `CONNECT` (all other hosts return `DIRECT` in PAC and `403 Forbidden` directly).

### 4. Standalone Browser Extensions
Build, validate, and package both extensions (including icons and store-ready `.xpi` / `.zip` archives) with:
```bash
npm run build:extensions
```
- **Firefox (`extensions/dist/firefox` & `extensions/dist/sliverback-firefox.xpi`)**: Native `webRequest.filterResponseData` rewriting, zero banner, DevTools friendly.
- **Chrome (`extensions/dist/chrome` & `extensions/dist/sliverback-chrome.zip`)**: Supports switching between `chrome.debugger` CDP mode and `chrome.proxy` scoped PAC mode right from the toolbar popup, plus optional Native Messaging auto-connect (`extensions/chrome/native-host/install_native_host.py`).
- **Privacy Policy**: See [`extensions/PRIVACY.md`](extensions/PRIVACY.md).

---

## SourceMedic Integration

Sliverback uses [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic) directly (`createClient`, `mapAssets`, `extractSources`) to recover readable source code and Source Map v3 files across deploys (`prior` reuse keeps names stable).

- **With SourceMedic running** (`SOURCEMEDIC_URL=http://127.0.0.1:47822`): pass `--heal` to `sliverback mount` / `sliverback clone`, or run `sliverback heal <siteKey>`.
- **Without a SourceMedic server**: Sliverback still works out of the box using built-in Babel normalization and deterministic prenaming.

---

## Security Defaults

- Companion daemon binds strictly to `127.0.0.1` with an auto-provisioned 256-bit `0600` bearer token (`~/.sliverback/daemon.token`) and strict CORS rejecting untrusted web origins (`403`/`401`).
- Pre-push Mode C gate blocks syntax errors, cross-chunk collisions, and newly introduced security hazards (exfiltration, dynamic remote `<script>`, `eval`) before any override reaches your browser.
- Scoped MITM proxy fails closed (`403`) on any non-allowlisted hostname and keeps CA private keys `0600`.
