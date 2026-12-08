# Browser Store Submission Guide (AMO & Chrome Web Store)

Everything required to submit Sliverback's MV3 extensions to **Mozilla Add-ons (AMO)** and the **Chrome Web Store**.

## Build & Verify Store Packages

```bash
npm run build:extensions
# Produces:
#   extensions/dist/sliverback-firefox.xpi
#   extensions/dist/sliverback-chrome.zip
```

Both archives are generated deterministically with bundled `16/32/48/128px` PNG icons and syntax-checked JS.

---

## Listing Copy

### Extension Name
`Sliverback — Websites as Git Remotes`

### Short Description (<= 132 chars)
`Mount any live website as a local Git repo, edit locally in your editor or coding agent, and apply live overrides in your browser.`

### Single-Purpose Statement (Chrome Web Store)
`Sliverback connects exclusively to the user's local loopback Sliverback developer daemon (127.0.0.1) to apply local JavaScript, CSS, and HTML overrides to websites the user has explicitly mounted in their local Git workspace.`

### Full Description
Sliverback turns any live website you choose into a standard local Git repository (`sliverback://...`) so you can prototype fixes, customize web apps, or iterate with coding agents (Claude Code, Codex, Cursor, Aider) and push verified live overrides straight into your browser.

**How it works:**
1. Run the local Sliverback daemon (`sliverback start -d`) and mount/clone a site (`sliverback clone https://example.com`).
2. Edit files locally under `src/`, `styles/`, or `index.html`.
3. Push live (`sliverback push` or `git push origin main`): CSS-only edits hot-swap in place without reloading SPA state; JS/HTML edits reload matching tabs automatically.

**Strict local-only privacy:**
- Communicates exclusively with `127.0.0.1` / `localhost` / `::1` (non-loopback daemon URLs are rejected).
- Never touches unmounted origins.
- Zero remote analytics, tracking, or telemetry.

---

## Permission Justifications (Reviewer Notes)

| Permission | Store | Justification |
| --- | --- | --- |
| `host_permissions: <all_urls>` | Both | Developers may mount any website they work on (local dev servers, staging domains, or production apps). Interception is gated strictly to origins explicitly mounted and enabled in the user's local Sliverback daemon; unmounted origins are untouched. |
| `webRequest`, `webRequestBlocking`, `webRequestFilterResponse` | Firefox | Applies synchronous local JS/CSS/HTML overrides via `browser.webRequest.filterResponseData` and strips SRI/CSP strictly on mounted origins. |
| `debugger` | Chrome | In default `debugger` mode, attaches CDP `Fetch.enable` strictly to tabs on mounted origins to fulfill local overrides and capture authenticated tab DOM when the user clicks Mount. |
| `proxy` | Chrome | In optional `proxy` mode, installs a scoped PAC script routing *only* mounted hostnames to the user's local `127.0.0.1` Sliverback proxy while keeping all other traffic `DIRECT`. |
| `scripting` | Both | Hot-swaps modified `<link rel="stylesheet">` tags in place on CSS-only pushes without losing page state. |
| `alarms` | Both | Periodic 30–60s wake-up to keep the loopback `127.0.0.1` SSE event stream connected when MV3 background workers sleep. |
| `nativeMessaging` | Chrome | Optional local bridge (`dev.sliverback.host`) to read the user's local `~/.sliverback/daemon.token` without manual copy-paste; disconnects immediately after answering. |
| `storage`, `tabs`, `activeTab`, `webNavigation` | Both | Persists local daemon settings, mounts the active tab when clicked, attaches to mounted navigations, and reloads/hot-swaps matching tabs on `git push`. |

---

## Reviewer Verification & Screencast Checklist

For Chrome Web Store review (`debugger` + `proxy` permissions), record a ~60-second screencast showing:
1. Starting the local daemon (`sliverback start -d`) and viewing `sliverback token`.
2. Opening `https://example.com`, clicking the Sliverback toolbar icon, pasting the local token (or connecting via native host), and clicking **Mount**.
3. Cloning & pushing a visible CSS/JS edit (`sliverback push -m "Demo override"`) and showing the live page updating while another unmounted tab remains untouched.
4. Toggling **Pause** / **Kill Switch** in the popup and showing the site immediately return to unmodified upstream.

### Privacy Policy URL
Link to `extensions/PRIVACY.md` in the public repository (`https://github.com/Vitamin-Browser/sliverback/blob/main/extensions/PRIVACY.md`).
