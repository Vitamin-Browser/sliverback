# Browser Delivery Modes & Real-World Hardening

Every browser exposes different network-interception capabilities. Sliverback supports four delivery modes so you can choose the exact trade-off between zero setup, daily-driver browsing, DevTools compatibility, and local CA trust.

---

## Mode Comparison

| Mode | Command / Artifact | Daily Browser? | DevTools Works? | Zero Debug Banner? | Zero Local CA? | Cache / SW Bypass |
| --- | --- | --- | --- | --- | --- | --- |
| **Managed Chromium** *(default)* | `sliverback open` | Persistent `~/.sliverback/profiles/chromium` | Yes | Yes | Yes | Built-in (`Network.setCacheDisabled` + `setBypassServiceWorker`) |
| **Managed Firefox** | `sliverback open --engine firefox` | Persistent `~/.sliverback/profiles/firefox` | Yes | Yes | Yes | Built-in (`user.js` cache/SW prefs + BiDi intercept) |
| **Attach to Chrome 144+** | `sliverback attach` | Yes (your logged-in Chrome) | Yes | Native consent prompt | Yes | Built-in, strictly on mounted tabs (`armOnlyMounted: true`) |
| **Firefox MV3 Extension** | `extensions/dist/sliverback-firefox.xpi` | Yes | Yes | Yes | Yes | `webRequest.filterResponseData` + `bypassCache` reload |
| **Chrome MV3 (`debugger`)** | `extensions/dist/sliverback-chrome.zip` | Yes | Detaches on conflict | Shows Chrome bar | Yes | `chrome.debugger` CDP `Fetch` on mounted origins |
| **Scoped HTTPS MITM Proxy** | `sliverback proxy` + Chrome `proxy` mode / PAC | Yes | Yes | Yes | Trust `~/.sliverback/ca/ca.crt` | Strips `If-None-Match`/`If-Modified-Since`, streams SSE/media |

---

## Choosing & Configuring Each Mode

### 1. Managed Persistent Browser (`sliverback open`) — Default
Zero extensions, zero certificates, persistent logins under `~/.sliverback/profiles/<engine>`:

```bash
sliverback open                      # auto-selects Chromium or Firefox
sliverback open --with-extension     # managed Chromium with the bundled MV3 extension preloaded
sliverback open --engine firefox     # Firefox 145+ WebDriver BiDi
sliverback open --no-pill            # disable the closed Shadow DOM corner pill
```

Both Chromium CDP and Firefox BiDi support:
- Live response overrides across the site origin and captured CDN `assetOrigins`
- CSS-only HMR-lite hot swap (swaps `<link rel="stylesheet">` without reloading SPA state)
- Closed Shadow DOM corner pill with live error count, `redeployed` drift badge, and dismiss button
- Real `/v1/sites/publication-loaded` acknowledgement + live console/exception/hydration telemetry

### 2. Attach to Running Chrome 144+ (`sliverback attach`)
Keep your existing logged-in Chrome profile with zero profile copying or cookie decryption:
1. Open `chrome://inspect/#remote-debugging` in Chrome 144+ and enable remote debugging.
2. Run `sliverback attach` (or `sliverback attach list` to inspect discovered `DevToolsActivePort` sockets).
3. Approve Chrome's native consent dialog.

`sliverback attach` defaults to `armOnlyMounted: true`—it only attaches `Runtime`/`Debugger`/`Network` and `Fetch.enable` on tabs whose origin is mounted and enabled, leaving banking, mail, and unmounted tabs completely untouched.

### 3. Scoped Local HTTPS MITM Proxy (`sliverback proxy`)
Best option for Chrome daily-driver users who want **both** full DevTools compatibility **and** zero debugger banner:

```bash
sliverback proxy trust-ca    # generates 0600 ~/.sliverback/ca/ca.crt via pure Node crypto
sliverback proxy start       # starts proxy on 127.0.0.1:18777 + serves /pac.js
```

- **Zero `openssl` binary required:** `src/x509_certs.mjs` signs the local Root CA and per-host SAN leaf certificates directly with Node.js `node:crypto` on Linux, macOS, and Windows.
- **Fail-closed host allowlist:** `/pac.js` routes *only* mounted origins (including captured CDN `assetOrigins`) and explicit `--allow` hosts to `127.0.0.1:18777` (`DIRECT` for everything else). Direct `CONNECT` requests for non-allowlisted hosts are refused with `403 Forbidden`.
- **Zero-buffering passthrough:** Non-HTML responses stream directly (`pipe`) so `text/event-stream` (SSE) and large media never hang.

### 4. Standalone MV3 Browser Extensions (`extensions/`)
Pre-built extensions ship both in the npm package (`extensions/dist/{chrome,firefox}`) and on [GitHub Releases](https://github.com/Vitamin-Browser/sliverback/releases/latest) (`sliverback-chrome.zip`, `sliverback-firefox.xpi`, plus AMO-signed `.xpi` packages when published):

```bash
sliverback extensions paths          # print bundled unpacked Chrome & Firefox extension paths
sliverback extensions install        # pure-Node native host setup + Chrome/Firefox load instructions (no Python needed)
sliverback extensions install --extension-id <32-char-id>   # register zero-copy-paste auto-connect
```

- **Daemon auth token (pure Node native host or manual paste):** `sliverback extensions install --extension-id <32-char-id>` registers a pure-Node Native Messaging host (`~/.sliverback/native-host/dev.sliverback.host.{sh,bat}` -> `extensions/chrome/native-host/host.mjs`) across Chrome, Chromium, Brave, and Edge on Linux, macOS, and Windows with zero Python requirement. Or run `sliverback token` and paste it into the extension popup.
  - From a git checkout, you can rebuild the bundles anytime with `sliverback extensions build` (`npm run build:extensions`).
  - Apps that embed Sliverback can also register the shared Python host under their own identity via `extensions/chrome/native-host/install_native_host.py --help` (`--host-name`, `--description`, `--home`, `--daemon`, `--port`, `--own-daemon`, `--launcher`).
- **CSS HMR-lite in both extensions:** Both Firefox (`browser.scripting.executeScript`) and Chrome (`chrome.scripting.executeScript`) hot-swap edited `<link rel="stylesheet">` tags (including bundler-hash-stem matches) without reloading the tab.
- **Extension popup badges:** Both popups display per-site override counts, `redeployed` amber drift badges, and crimson `<N> err` error counts from `/v1/status`.
- **Privacy policy:** See [`extensions/PRIVACY.md`](../extensions/PRIVACY.md).

---

## Real-World Web Hazards Handled Automatically

1. **Subresource Integrity (`integrity="sha384-..."`)**: Every delivery mode strips `integrity="..."` *exclusively* on `<script>` and `<link>` tags matching overridden URLs (including cross-origin CDN scripts referenced from the main HTML document).
2. **Content-Security-Policy (HTTP headers & `<meta CSP>`)**: Both HTTP CSP headers and `<meta http-equiv="Content-Security-Policy">` tags are stripped strictly on mounted origins with active overrides.
3. **Immutable caches & `304 Not Modified`**: CDP disables HTTP cache & bypasses Service Workers on armed tabs; Firefox sets cache/SW prefs in the managed profile; the MITM proxy strips `If-None-Match`/`If-Modified-Since` and sets `Cache-Control: no-store, max-age=0`.
4. **Nonce-preserving, SSR-hydration-safe inline `<script>` splicing**: Editing `src/inline_*.js` without editing `index.html` splices *only* the inline script body into fresh live server HTML, keeping fresh per-request `nonce="..."` attributes and `__NEXT_DATA__` / CSRF payloads intact.
5. **Cross-origin CDN subdomains**: Sibling subdomains (`cdn.example.com`) and explicit `--include-hosts` origins automatically widen `Fetch.enable`, `/pac.js`, MITM allowlists, and extension origin filters.
6. **HTML charset fidelity**: Non-UTF-8 pages (e.g., `windows-1252` or BOM-marked HTML) are decoded honoring WHATWG precedence (BOM -> `Content-Type` charset -> `<meta charset>` prescan) and re-encoded consistently as UTF-8.
7. **Content-hash rotations across redeploys**: Tier-3 stem fallback (`app.<hash>.js` -> `app.*.js`) keeps overrides active and triggers drift nudges until you run `sliverback pull`.

---

## Known Limitations

- **Certificate-pinned or enterprise-locked OS trust stores:** Where installing a local user CA is restricted, use `sliverback open`, `sliverback attach` (Chrome 144+), or the Firefox extension instead of `sliverback proxy`.
- **Strict WAF / bot challenges during static capture:** Capture directly from your logged-in tab via `sliverback clone --from-browser` (or sign in once inside `sliverback open`'s persistent profile).
- **Chrome MV3 `debugger` mode vs. DevTools:** Chrome permits only one debugger attachment per tab, so opening DevTools detaches `debugger` mode. Switch the Chrome extension popup to **Scoped MITM Proxy** mode (or use `sliverback open`, `sliverback attach`, or Firefox) when inspecting with DevTools.
