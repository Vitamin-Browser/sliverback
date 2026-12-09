# Sliverback Architecture & API Reference

This document explains how Sliverback's local store, `sliverback://` Git remote helper, re-integration engine, companion daemon, and browser interceptors fit together.

---

## System Overview

```mermaid
flowchart TB
  subgraph CLI["CLI & Git Remote"]
    C1["bin/sliverback.mjs"]
    C2["bin/git-remote-sliverback"]
  end

  subgraph Core["Core Engine (src/)"]
    S1["sliverback_store.mjs\nSnapshots · Publications · History"]
    S2["reverse_splice_engine.mjs\nMode C Gate · Mode A Splice · Mode B ESM"]
    S3["@vitamin-browser/js-ast & ast_three_way_merge.mjs\nBabel Normalize · Scoped Maps · 3-Way AST Merge"]
    S4["sourcemedic_bridge.mjs\n@vitamin-browser/sourcemedic Client"]
  end

  subgraph Daemon["Loopback Daemon (127.0.0.1:47821)"]
    D1["sliverback_daemon.mjs\nHTTP API · SSE Events · Telemetry · Drift"]
  end

  subgraph Delivery["Browser Delivery"]
    B1["cdp_interceptor.mjs\nmanaged_session.mjs · chrome_attach.mjs"]
    B2["firefox_bidi_interceptor.mjs\nmanaged_session.mjs (--engine firefox)"]
    B3["scoped_mitm_proxy.mjs & x509_certs.mjs\nPure-Node CA · Scoped PAC"]
    B4["extensions/firefox & extensions/chrome\nMV3 filterResponseData · debugger · proxy"]
  end

  C1 --> D1
  C1 --> B1
  C1 --> B2
  C1 --> B3
  C2 --> S1
  S1 --> S2
  S2 --> S3
  D1 --> S1
  D1 --> S4
  D1 <-->|HTTP + SSE| B1
  D1 <-->|HTTP + SSE| B2
  D1 <-->|HTTP| B3
  D1 <-->|HTTP + SSE| B4
```

---

## On-Disk Store Layout (`~/.sliverback` / `$SLIVERBACK_HOME`)

All local state is created with private `0700` directory / `0600` file permissions:

```text
~/.sliverback/
├── daemon.json                      # Active daemon { port, host, pid, instance, startedAt }
├── daemon.token                     # Auto-provisioned 256-bit bearer token (0600)
├── daemon.log                       # Background daemon output (`sliverback start -d`)
├── ca/
│   ├── ca.key                       # Pure-Node local Root CA private key (0600)
│   └── ca.crt                       # Local Root CA certificate (0644)
├── profiles/
│   ├── chromium/                    # Persistent profile for `sliverback open`
│   └── firefox/                     # Persistent profile for `sliverback open --engine firefox`
└── sites/<siteKey>/
    ├── history.json                 # Upstream rev, active publication, rollback stack, include_hosts, asset_map
    ├── raw_assets/*.raw             # Byte-exact original upstream assets (for Mode A splicing)
    ├── snapshots/<contentHash>/     # Immutable content-addressed upstream captures
    │   ├── AGENTS.md
    │   ├── index.html
    │   ├── src/...
    │   ├── styles/...
    │   └── .sliverback/{origin.json, asset_map.json, symbol_table.json, inline_scripts.json, sourcemaps/}
    └── publications/<pubId>/        # Atomic staged-and-renamed live override publications
        ├── workspace/
        └── overrides/overrides.json
```

---

## `sliverback://` Git Remote Helper Protocol

`bin/git-remote-sliverback` implements `gitremote-helpers(7)` (`import` and `push` capabilities):

- **URL syntax:** `sliverback://https/example.com/path` or `sliverback://http/127.0.0.1:8080/`
- **Refs exposed:**
  - `refs/heads/upstream` — immutable chain of captured live snapshots
  - `refs/heads/main` — latest published agent workspace (branched from `upstream`)
- **Initial clone vs. `git fetch` / `sliverback pull`:**
  - Initial `git clone` streams the freshly captured snapshot via `git fast-import` and installs `.git/info/exclude` entries for local-only files (`CLAUDE.md`, `*.png`, `/diff/`, `*.sliverback.patch`).
  - Subsequent `git fetch` / `sliverback pull` re-captures public sites (reusing persisted `include_hosts`) so `origin/upstream` tracks new live deploys cleanly.
- **`git push origin main` / `sliverback push`:**
  1. Reads the pushed commit tree directly from Git blobs (skipping local-only/binary files).
  2. Runs Mode C syntax check -> optional 3-way AST rebase if `origin/upstream` advanced -> Mode C security & collision gate -> Mode A surgical splice or Mode B ESM rebundle.
  3. Atomically activates `publications/<pubId>/` and notifies `/v1/notify-push` with `{ cssOnly, changedUrls }`.
  4. Waits briefly for `/v1/sites/publication-loaded` acknowledgement from connected browsers and prints any immediate runtime/hydration errors inline.

---

## Companion Daemon HTTP & SSE API (`127.0.0.1:47821`)

All endpoints except unauthenticated liveness (`GET /v1/status` without token returns liveness only) and plugin routes declared `auth: 'public'` require `Authorization: Bearer <token>` or `X-Sliverback-Token: <token>`, enforce a Host-header DNS-rebinding guard (`127.0.0.1` / `localhost` / `[::1]`), and reject untrusted web `Origin` headers with `403`. Every JSON body carries `requestId` (from `X-Request-Id` / `X-Sliverback-Trace`, else generated; also sent as the `X-Request-Id` header). Owner headers (`X-Sliverback-Profile`/`-Container`, or `X-Vitamin-*`) select a per-owner store; owner-scoped SSE events carry `containerId` and `ownerProfile`. Each route has its own body limit (`413 payload_too_large`); bodies must be JSON objects.

| Method & Path | Purpose |
| --- | --- |
| `GET /v1/status` | Daemon metadata (`authRequired`/`auth_required`, `containerId`, `sites_count`), SourceMedic config, SSE count, and mounted sites (`assetOrigins`, `overrideCount`, `drift`, `errorCount`, `latestPush`, `activePublication`, `publication_id`, `latest_live_push`, `activeRevision`, `previous_live_revision`, `browser_loaded_revision`, `changed_count`, `rebundle_ok`, `has_wasm_hotswap`) |
| `GET /v1/events` | Server-Sent Events stream (`connected`, `site_captured`, `site_healed`, `site_toggled`, `site_purged`, `site_drift_detected`, `push_published`, `preview_updated`, `preview_cleared`, `publication_loaded`, `change_rolled_back`, `heal_job_cancelled`, `browser_log`, plus periodic `: ping` heartbeats) |
| `GET /v1/override?url=<url>[&pageUrl=&siteKey=]` | Override lookup (exact -> query-stripped -> new preview file -> bundler-hash-stem fallback), or HTML SRI-strip + nonce-safe `inlinePatches` directive. `pageUrl`/`siteKey` scope the lookup to one captured page (`overridePageScope: 'prefer'` falls back to all sites for unknown pages, `'strict'` does not). Hits carry `hit`/`matched`, `rev`, `stripSri`, `wasm_hotswap`; previews set `X-Sliverback-Preview: 1`. Unedited HTML gets the WASM hot-swap shim when the publication has one |
| `GET /v1/override-manifest[?siteKey=]` | Per-site manifest as both `sites: [...]` and keyed `manifests: { [siteKey]: ... }` (`enabled`, `activeRevision`, `overrideUrls`, `previewPaths`, `drift`, `errorCount`) |
| `GET /v1/sourcemap?url=` or `?siteKey=&file=[&rev=]` | Serves the recovered Source Map v3 (prefers `<file>.shipped.map` for URL lookups; falls back to legacy site-level maps) |
| `GET /v1/snapshot` / `GET /v1/site-source[?file=]` | Snapshot (`url`, `rev`, `agents_md`, `symbol_table`, `meta`, `screenshot_path`, `history`, `files`; `include=files` adds `screenshot_base64`) / file list, or `{ original, healed, current, revision }` for one file |
| `POST /v1/capture` | Captures a live URL or ingests a `privilegedSnapshot` (`mergeDynamic`, `includeHosts`, `exploreLazy`, `heal`; snake_case aliases accepted; defaults from `captureDefaults`) |
| `POST /v1/routes/add` & `GET /v1/routes` | Adds or lists additional same-origin HTML routes (`routes/*.html`) inside an existing site workspace |
| `POST /v1/heal-site` + `/v1/heal-jobs/<id>[/cancel]` | Runs SourceMedic recovery (`sync` or `async: true` job; `siteKey` or `url`) after consulting `pageDataPolicy` (403 `page_data_not_allowed`), and creates a new immutable snapshot revision. Jobs report `progress`, `currentFile`, `warnings`, `error`, `createdAt`/`updatedAt`; `stop()` aborts running jobs |
| `POST /v1/notify-push` | Validates `rev`/`publicationId` against the live publication (409 `publication_changed`), records an idempotent `git_push` change (`reverseOp.type: 'restore_git_revision'`), broadcasts `push_published`, awaits browser ack, returns `browser_loaded` and recent errors |
| `POST /v1/sites/publication-loaded` | Browser reload / CSS HMR acknowledgement (409 for a publication that is no longer live; recorded per owner as `browser_loaded_revision`) |
| `POST /v1/sites/rollback-publication` | Rolls back one step along `publication_stack` (up to upstream), waits for the browser ack (`browser_loaded`); 404/409 on failure |
| `POST /v1/toggle` | Enables or pauses live overrides for a site (`siteKey` or `url`) without losing commits |
| `POST /v1/preview` / `DELETE /v1/preview` | Registers or clears ephemeral live-preview overrides for `sliverback watch` (only files that differ from what is live; validated paths; any number and size of files, bounded only by the request body limit; `merge: true`; files new to the workspace are served by path) |
| `POST /v1/telemetry` & `GET /v1/logs` | Bounded per-site ring buffer (200 entries) for browser exceptions, `console.error`, and SSR hydration mismatch warnings |
| `GET /v1/changes` & `POST /v1/changes/rollback` | Change history (`ownerProfile`/`containerId` filters, `activeRevision`) and rollback. Rollback honours `Idempotency-Key` and `If-Match`/`expectedRevision`, picks the newest change not yet rolled back, and undoes `restore_git_revision` changes; any other `reverseOp.type` gets `422 unsupported_change_type` (the component that recorded it must undo it) |
| `POST /v1/sites/purge` | Deletes a site's local store, previews, drift, and logs; requires `confirmSiteKey` equal to `siteKey`; 404 for an unknown site; emits `site_purged { siteKey, url }` |

### Daemon plugins

`createSliverbackDaemon({ plugins })` lets an embedding application add its own namespaced routes and observe daemon events without forking core handlers. The surface is deliberately small; core routes cannot be replaced.

```js
createSliverbackDaemon({
  // core options …
  maxBodyBytes,                 // default body limit (256 MiB, a memory guard only); core routes use smaller per-route limits
  instanceId,                   // written to daemon.json as `instance` (default $SLIVERBACK_INSTANCE_ID)
  captureDefaults,              // { useChrome, exploreLazy } for /v1/capture
  overridePageScope,            // 'prefer' (default) | 'strict'
  sourcemedicUrl, sourcemedicApiKey, // passed (even empty) = pinned: no SOURCEMEDIC_* env, requests cannot redirect heal
  sourcemedicHeaders,           // extra headers (object or () => object) on every heal request
  sourcemedicTimeoutMs,         // per-daemon heal request timeout (default: SOURCEMEDIC_TIMEOUT_MS)
  pageDataPolicy,               // (ctx, { siteKey, url, purpose: 'heal' }) => { allowed, reason }
  allowAnyOrigin,               // with strictCors: false, answer `Access-Control-Allow-Origin: *`
  plugins: [{
    name: 'acme',
    routes: [{ method: 'GET' | 'POST' | [...] | '*', path: '/v1/acme/x' /* or prefix: '/v1/acme/' */,
               auth: 'token' /* default */ | 'public', maxBodyBytes, handler: async (ctx) => {} }],
    eventAliases: { push_published: 'acme_updated' /* | ['a', 'b'] | (data) => ({ event, data }) */ },
    pageDataPolicy,             // optional; every policy must allow
    onStart: async (api) => {}, // after the server is listening (a throw stops the daemon)
    onStop: async (api) => {},  // reverse order, before the server closes
  }],
  extraRoutes, onStart, onStop, // legacy sugar for one anonymous plugin
});
```

- **Routes.** A plugin route that overlaps a core route (same method and path, or a prefix covering one) or another plugin's route makes `start()` throw before anything binds. Plugin routes are matched before core routes (exact paths, then longest prefix). A handler either responds through `ctx` or returns an object, which is sent as `200` JSON. A `ctx.error()` / thrown `{ statusCode, code }` becomes `{ ok: false, error, detail }`.
- **`ctx`** (per request): `req`, `res`, `url` (`URL`), `method`, `requestId`, `origin`, `authenticated`, `owner` (`{ profileId, containerId, storeDir, isDefault }`, defaults `'default'` / `'firefox-default'`), `ownerDir`, `api`, `readJsonBody({ maxBytes })` (route limit by default), `json(status, payload, headers)`, `send(status, body, headers)`, `error(status, code, detail, extra)` (throws), `concurrency(siteKey, body)` → `{ ok, idempotencyKey, expectedRevision, baseRevision, replay?, conflict? }` (`Idempotency-Key` header or `body.idempotencyKey`; `If-Match` or `body.expectedRevision` against the change history's `activeRevision`; `conflict` is a ready 409 body), and `broadcast(event, data)` (owner-stamped).
- **`api`** (daemon-wide, also `daemon.api`): `baseStoreDir`, `host`, `port`, `url`, `token`, `tokenPath`, `server`, `instanceId`, `broadcast(event, data, { owner })` (applies aliases; stamps `containerId`/`ownerProfile` when `owner` is given), `on(event | '*', (data, { event, owner }) => {})` → unsubscribe, `sseClientCount()`, `resolveOwner(req, { create })`, `ownerFromIds({ profileId, containerId })`, `listSites(ownerDir)`, `getSite(siteKey, ownerDir)`, `findOverrideForUrl(url, ownerDir, { pageUrl, siteKey })`, `invalidateOverrides(ownerDir?)`, `notifyPublication(siteKey, ownerDir, data, { owner, timeoutMs })` → `{ publicationId, rev, browser_loaded, clients }` (broadcasts `push_published` for the live publication and waits for `/v1/sites/publication-loaded`), `getPreview(ownerDir, siteKey)`, `checkConcurrency({ ownerDir, siteKey, req, body, requestId })`, `readJsonBody(req, { maxBytes })`, `httpError(status, code, detail)`.
- **Events, not hooks.** Plugins react to core work through `api.on`: e.g. `site_purged { siteKey, url }` (with `meta.owner`) to drop their per-site state, `push_published`, `change_rolled_back`, `site_captured`, `site_healed`.
- **Change history.** Plugins record their own changes with `@vitamin-browser/sliverback/changes` `recordChange()` and a custom `reverseOp.type`; they undo them on their own routes. Core `/v1/changes/rollback` answers `422 unsupported_change_type` for types it does not know.

---

### Running the daemon process

`node src/sliverback_daemon.mjs` (what `sliverback start` spawns) reads `SLIVERBACK_HOME`,
`SLIVERBACK_PORT`, `SOURCEMEDIC_URL`/`SOURCEMEDIC_API_KEY` (only when no SourceMedic settings are passed
programmatically) and `SLIVERBACK_EXIT_WITH_PID=<pid>`: the daemon stops once that process is gone, so a
test runner, supervisor or native host that starts a detached daemon cannot leave it orphaned if it is
killed first.

## Programmatic Exports (`package.json`)

Sliverback can also be imported directly in Node.js 22+ ESM projects:

- `@vitamin-browser/sliverback` — main re-export barrel
- `@vitamin-browser/sliverback/store`, `@vitamin-browser/sliverback/splice`, `@vitamin-browser/sliverback/ast`, `@vitamin-browser/sliverback/merge`, `@vitamin-browser/sliverback/html`
- `@vitamin-browser/sliverback/daemon`, `@vitamin-browser/sliverback/daemon-client`, `@vitamin-browser/sliverback/daemon-plugins`, `@vitamin-browser/sliverback/sourcemedic`, `@vitamin-browser/sliverback/changes`
- `@vitamin-browser/sliverback/session`, `@vitamin-browser/sliverback/attach`, `@vitamin-browser/sliverback/firefox-bidi`, `@vitamin-browser/sliverback/proxy`, `@vitamin-browser/sliverback/certs`
- `@vitamin-browser/sliverback/browser`, `@vitamin-browser/sliverback/watcher`, `@vitamin-browser/sliverback/patch`, `@vitamin-browser/sliverback/setup`, `@vitamin-browser/sliverback/handoff`

The AST engine is its own package, [`@vitamin-browser/js-ast`](https://github.com/Vitamin-Browser/sourcemedic/tree/main/js-ast), shared by SourceMedic, Sliverback and Vitamin so none of them keeps a copy (`@vitamin-browser/sliverback/ast` re-exports it): `normalizeJs`, `applyJsManifest` (scope-safe span edits that keep exported names and leave `eval`/`with` scopes alone), the scope primitives (`indexScopes`, `findEvalScopes`, `collectFreeGlobalsByScope`) and `buildShippedMap`. Analyses that do not belong in this package plug in through `hazards(ast)` (bindings that must keep their names, e.g. SourceMedic's `protectedRenameBindings`) and `extend(ctx)` (extra edits on the same pass, e.g. closure-shape property renames).
