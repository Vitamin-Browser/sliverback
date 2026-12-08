# Browser Delivery Modes & Real-World Hardening

Every browser handles live response rewriting differently. Sliverback supports four delivery modes so you can pick the right trade-off for your workflow.

## Comparison

| Mode | Command / Target | Daily Browser? | DevTools Works? | Zero Banner? | Zero Local CA? | Cache / SW Bypass |
| --- | --- | --- | --- | --- | --- | --- |
| **Managed Chromium** *(default)* | `sliverback open` | Persistent `~/.sliverback/profiles/chromium` | Yes | Yes | Yes | Built-in (`Network.setCacheDisabled` + `setBypassServiceWorker`) |
| **Managed Firefox** | `sliverback open --engine firefox` | Persistent `~/.sliverback/profiles/firefox` | Yes | Yes | Yes | Built-in (`user.js` cache/SW prefs + BiDi intercept) |
| **Attach to Chrome 144+** | `sliverback attach` | Yes (your logged-in Chrome) | Yes | Native consent prompt | Yes | Built-in, scoped strictly to mounted origins |
| **Firefox Extension** | `extensions/dist/firefox` | Yes | Yes | Yes | Yes | `webRequest.filterResponseData` + `bypassCache` reload |
| **Chrome MV3 (`debugger`)** | `extensions/dist/chrome` | Yes | Detaches on conflict | Shows Chrome debug bar | Yes | `chrome.debugger` CDP `Fetch` on mounted origins |
| **Scoped HTTPS MITM Proxy** | `sliverback proxy` + Chrome `proxy` mode / PAC | Yes | Yes | Yes | Local CA (`~/.sliverback/ca/ca.crt`) | Strips `If-None-Match`/`If-Modified-Since`, streams SSE/media |

## Real-World Edge Cases Handled Automatically

1. **Subresource Integrity (`integrity="sha384-..."`)**: Overriding a production `<script>` or `<link>` normally triggers an SRI hash mismatch and blocks execution. Every Sliverback delivery mode strips `integrity="..."` *exclusively* on tags matching overridden assets on mounted origins.
2. **Content-Security-Policy (HTTP headers & `<meta http-equiv="Content-Security-Policy">`)**: Both HTTP CSP headers and inline `<meta>` CSP tags are stripped strictly on mounted origins with active overrides so modified bundles and inline scripts execute cleanly.
3. **Immutable caches (`Cache-Control: max-age=31536000, immutable`) & `304 Not Modified`**:
   - CDP sessions disable HTTP cache and bypass Service Workers on armed tabs.
   - The MITM proxy strips `If-None-Match` and `If-Modified-Since` on mounted hosts and returns `Cache-Control: no-store, max-age=0` on overrides and rewritten HTML.
4. **Scoped interception for privacy & performance**:
   - `sliverback attach` scopes `Fetch.enable` patterns strictly to mounted, enabled origins (dynamically updated over SSE). Unmounted tabs (banking, mail, media) never pause a single request.
   - `sliverback proxy` routes only mounted/allowlisted hostnames through `127.0.0.1:<port>` in `/pac.js` (`DIRECT` for everything else) and refuses non-allowlisted `CONNECT` tunnels with `403 Forbidden`.
   - Non-HTML passthrough responses in the MITM proxy are streamed directly (`pipe`) so `text/event-stream` (SSE) and large downloads never buffer or hang.
5. **Real browser acknowledgement & live error streaming on `git push`**: Connected CDP sessions, Firefox BiDi sessions, and extensions POST `/v1/sites/publication-loaded` after reloading matching tabs so `git push origin main` reports whether the browser actually loaded the new revision — and surfaces any immediate runtime or SSR hydration errors inline (also available via `sliverback logs --follow`).
6. **Pure-Node X.509 certificates (zero `openssl` dependency)**: `sliverback proxy` generates its `0600` local Root CA and per-host SAN leaf certificates using Node.js built-in `node:crypto` (`src/x509_certs.mjs`), working identically across Linux, macOS, and Windows without bundling platform `openssl` binaries.
7. **Nonce-preserving, SSR-hydration-safe inline `<script>` splicing**: Editing extracted inline scripts (`src/inline_*.js`) splices directly into fresh live server HTML, keeping fresh per-request `nonce="..."` attributes and `__NEXT_DATA__` / CSRF payloads intact instead of freezing stale HTML.
8. **Content-hash-resilient override matching & live dynamic chunk capture**: Overrides automatically fall back to content-hash-stripped URL stems (`app.<hash>.js` -> `app.*.js`) across upstream deploys, and `sliverback clone --from-browser` / `sliverback capture-live --merge` capture already-logged-in pages and dynamically loaded lazy SPA chunks directly from open tabs.
9. **Subtle dismissible Shadow DOM corner pill**: Enabled by default in `sliverback open` (`--no-pill` to disable), mounted in a closed Shadow DOM host so it never collides with page CSS or React/Vue hydration, with a one-click Pause/Resume button backed securely by CDP `Runtime.addBinding` (zero tokens exposed to page JS).

## Remaining Real-World Limitations to Know

- **Certificate-pinned or HSTS-locked corporate setups**: On managed laptops where user root CAs are blocked, prefer `sliverback open`, `sliverback attach` (Chrome 144+), or the Firefox extension over `sliverback proxy`.
- **Anti-bot / WAF sites**: Automated headless capture (`--chrome`) can trigger bot challenges on strict WAFs. For auth-gated or WAF-protected sites, capture from your logged-in tab via the Chrome/Firefox extension or sign in once inside `sliverback open`'s persistent profile.
- **Chrome MV3 `debugger` mode vs. DevTools**: Stock Chrome only allows one debugger per tab, so opening DevTools detaches the extension in `debugger` mode. Switch the Chrome extension popup to **Scoped MITM Proxy** mode (or use `sliverback attach` / `sliverback open` / Firefox) when inspecting with DevTools.
