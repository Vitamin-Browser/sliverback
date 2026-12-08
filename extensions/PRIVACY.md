# Sliverback Browser Extension Privacy Policy

Sliverback is a local-first developer tool that lets you mount websites you explicitly choose into a local Git workspace (`sliverback://`) and test local source edits in your browser.

## What Data the Extension Accesses

- **Explicitly mounted sites only:** The extension queries your local Sliverback daemon (`http://127.0.0.1:47821` by default) to check whether a requested URL belongs to a site you explicitly mounted and enabled.
- **Unmounted sites are never modified:** Requests for origins not mounted in your local Sliverback daemon are untouched.
- **Local storage:** The extension stores only your local daemon URL (`127.0.0.1` / `localhost`), bearer authentication token, delivery mode preference (`debugger` or `proxy`), local proxy port, and kill-switch state in `browser.storage.local` / `chrome.storage.local`.
- **Mounted-origin snapshot:** To keep working across browser/service-worker restarts, the extension also caches the list of mounted site origins and their overridden URLs reported by your local daemon (`chrome.storage.session` in Chrome, `browser.storage.local` in Firefox). It contains only sites you explicitly mounted and never any browsing history.

## Network & Telemetry

- **100% loopback-only:** The extension communicates exclusively with your local loopback Sliverback daemon (`127.0.0.1`, `localhost`, or `::1`) and refuses non-loopback daemon URLs.
- **Zero remote telemetry or analytics:** Sliverback does not collect, sell, log, or transmit browsing history, cookies, authentication credentials, page contents, or usage analytics to any third-party server.
- **Optional SourceMedic backend:** If you separately configure `SOURCEMEDIC_URL` on your local CLI/daemon and explicitly run `sliverback heal` or `--heal`, only the source bundles of the site you chose to heal are sent to the SourceMedic endpoint you configured.

## Permissions Rationale

- **`webRequest`, `webRequestBlocking`, `webRequestFilterResponse` (Firefox):** Required to synchronously apply local JavaScript, CSS, and HTML overrides via Firefox's `filterResponseData` API strictly on mounted origins.
- **`debugger` (Chrome, `debugger` mode):** Required to attach CDP `Fetch.enable` strictly to tabs on mounted origins for live response overriding and optional active-tab DOM capture.
- **`proxy` (Chrome, `proxy` mode):** Required to apply a scoped PAC script routing only mounted hostnames to the local `127.0.0.1` proxy while keeping all other traffic `DIRECT`.
- **`scripting` (Chrome and Firefox):** Used to hot-swap edited `<link rel="stylesheet">` tags without reloading the tab on CSS-only pushes.
- **`alarms` (Chrome and Firefox):** A periodic wake-up (every 30-60 seconds) that re-establishes the loopback event stream from your local daemon if the browser suspended the extension's background worker. It performs no network access beyond `127.0.0.1`.
- **`nativeMessaging` (Chrome):** Optional local bridge to read your local `~/.sliverback/daemon.token` without manual copy-paste (install with `extensions/chrome/native-host/install_native_host.py`). The extension disconnects from the host as soon as it has answered.
- **`storage`, `tabs`, `activeTab`, `webNavigation`:** Required to save local configuration, mount the active tab when you click Mount, and reload or CSS hot-swap tabs when you run `git push`.

## Contact & Source

Sliverback is open-source software licensed under the MIT License. Inspect the complete source code and report issues in the project repository.
