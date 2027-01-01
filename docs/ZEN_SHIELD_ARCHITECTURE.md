# Architecture

`zen-shield` is one MV2 WebExtension plus a Rust → WebAssembly engine. Everything runs locally; there is no server component, native host or content script.

```text
crates/zen-shield-core/   # Pure Rust library, #![forbid(unsafe_code)], no regex crate
  src/etld.rs             # Host/origin parsing, eTLD+1 approximation, curated First-Party Sets
  src/lan_guard.rs        # Private/reserved IPv4+IPv6, IPv4-mapped, NAT64/6to4, inet_aton forms, static CNAME suffixes
  src/url_cleaner.rs      # Tracking-param stripping + redirect unwrapping (exact/subdomain host rules)
  src/heuristic.rs        # Entropy scoring (cookies, Set-Cookie, query IDs), ETag re-ID, bounded learner + TTL
  src/headers.rs          # Sec-GPC, origin-only Referer trim
  src/engine.rs           # ShieldEngine JSON dispatcher (Serde), config gates, stats, snapshot validation
crates/zen-shield-wasm/   # cdylib ABI: alloc(len) -> ptr, dealloc(ptr,len), shield_call(ptr,len) -> u64
extensions/zen-shield-ext/# MV2 extension (background.js, wasm_bridge.js, popup.*, manifest.json)
```

## Request pipeline (blocking `webRequest`, MV2)

```mermaid
flowchart LR
    Req["onBeforeRequest (http/https/ws/wss, method)"] --> Allow{"main-frame target allowlisted?"}
    Allow -->|yes| Pass["no shield actions at all"]
    Allow -->|no| Lit["WASM: main-frame Block check + private literal + tracker guard"]
    Lit -->|private literal / blocked tracker / Block target| Cancel["cancel: true"]
    Lit -->|tracking params / redirect (GET main frame only)| Redir["redirectUrl or cancel unsafe_redirect"]
    Lit -->|non-literal third-party host| DNS{"DNS cache hit?"}
    DNS -->|hit| W2["WASM: resolved IP + CNAME check (ws/wss too)"]
    DNS -->|miss| R["single-flight browser.dns.resolve, dns_timeout_ms (default 25 ms)"]
    R -->|resolved in time| Cache["cache 5 min positive / 60 s negative"] --> W2
    R -->|timeout / error: remove inflight, cache nothing| Allow2["fail open; next request retries"]
    W2 -->|private IP (rebinding) / known CNAME| Cancel
    W2 -->|ok| Send["onBeforeSendHeaders"]
    Send --> SendAllow{"main-frame target allowlisted?"}
    SendAllow -->|yes| Pass
    SendAllow -->|no| W3["WASM: GPC + Referer trim + cookie strip + cookie/query learning"]
    W3 --> Recv["onHeadersReceived"]
    Recv --> RecvAllow{"main-frame target allowlisted?"}
    RecvAllow -->|yes| Pass
    RecvAllow -->|no| W4["WASM: Set-Cookie handling + ETag re-ID + cookieblock strip"]
```

### WASM bridge (`wasm_bridge.js`)

- Fetches the packaged `zen_shield.wasm`, instantiates it, and calls `init` with config + stored snapshot. Ready requires an `ok:true` init response within 2000 ms.
- **Generation-tagged init:** each `initShieldWasm()` gets a monotonically increasing generation. While a new init is pending the current exports are cleared (`wasmExports = null`) and calls fail with `not_ready`. A late or timed-out instantiation from an older generation never overwrites a newer or already-ready bridge; unused WASM output/input buffers are freed.
- **Snapshot recovery:** if `init` returns `invalid_snapshot` or fails while a stored snapshot is present, the bridge clears the stored snapshot and retries once without it. Background performs bounded shape validation before dropping it (plain object with a plain `domains` object, ≤500 domain keys with bounded host-shaped names, ≤100 first parties, boolean signals, valid state values); the core validates the snapshot `version` (v1) plus full record fields and hosts, rejecting invalid snapshots with `invalid_snapshot`. If init still fails, the bridge stays fail-open with an error and the popup offers Retry (a new generation).
- **ABI:** exact-size boxed slices; the bridge validates pointer+length against `memory.buffer.byteLength`, copies in/out, always frees input and output, catches parse errors, never retains views across calls.

### Core engine commands

JSON envelope in/out over `shield_call`:

- `Init { config, snapshot?, now_ms? }` — validates config (schema 3). A snapshot is optional: absent leaves the existing learner untouched; present and invalid/malformed/oversized returns `{ok:false,error:"invalid_snapshot"}` and leaves the engine unchanged; valid prunes records older than 30 days (when `now_ms > 0`) and imports.
- `GetState { page_url, third_party_domains, now_ms }` — prunes expired (TTL) records and returns stats, per-domain status (user override + learned effective state), and domain list data.
- `OnBeforeRequest { url, method?, is_main_frame, ... }` — supports `GET`-only URL cleaning/unwrapping on main frames; private-literal/LAN checks; main-frame Block cancellation; allowlisted main-frame bypass; `cancel:true, reason:"unsafe_redirect"` when a cleaned/unwrapped target is private/loopback/reserved (no `redirect_url`).
- `OnBeforeSendHeaders`, `OnHeadersReceived` — GPC, Referer trim, Cookie/Set-Cookie handling, learning signals, ETag re-ID, per-response `stripped_cookies`.
- `CleanUrl`, `OnDnsResolved` — explicit URL clean and resolved-IP/CNAME check.
- `UpdateConfig`, `ImportState { snapshot, now_ms }`, `ExportState { now_ms }` — `ExportState` emits `{version:1, domains:{...}}` pruned and capped (500 domains, 100 first parties each).
- `ClearLearned` — clears learned records, ETag index and CNAME candidates; preserves explicit `user_override` records (kept as Allow with default signals) and keeps config + stats.
- `ResetStats` — zeroes all counters; `Init`, `UpdateConfig` and retries never reset stats.

### Core enforcement details

- **Config (schema 3):** validated in `background.js` (`BOOLEAN_CONFIG_KEYS`, `NUMBER_CONFIG_KEYS`, `LIST_CONFIG_KEYS`), clamped (`tracking_threshold` 2–5, `dns_timeout_ms` 10–250), lists normalized and capped at 256 hosts each, migrated from older schemas, passed to core on init/update.
- **URL cleaner:** `url_cleaner_enabled` master; `url_strip_params` and `url_unwrap_redirects` gate parameter stripping vs redirector unwrapping. Cleaning/unwrapping runs only for main-frame `GET` navigations (`method` defaults to GET); POST/PUT/etc. are never altered. After cleaning, the target scheme must be `http`/`https` and its host must be unambiguous (no percent-encoded, userinfo-bearing or backslash hosts), non-private and non-reserved; otherwise the request is cancelled with `unsafe_redirect` and no `redirect_url`. OAuth/SSO/payment/signed URLs and same-host local dev stay safe.
- **Tracker learning:** `heuristic_enabled` master; `heuristic_learn_cookies` / `_query_ids` / `_etags` / `_cname` gate each signal; `tracking_threshold` controls distinct first parties before promotion; `strict_block_learned` promotes to Block instead of Cookieblock. Learning off never disables enforcement of existing rules.
- **CNAME learning (honest):** only curated known-cloak suffixes are detected. When a cloak is detected and `heuristic_learn_cname` is on, a tracking signal is recorded for the canonical tracker eTLD+1 (not the first-party victim). With learning off the detected cloak is still blocked. Live detection of arbitrary/novel CNAMEs is not attempted.
- **Cookie protection:** `cookie_protection_enabled=false` skips Cookie/Referer and Set-Cookie stripping for cookie-blocked domains (normal Referer trimming still applies); Block-state request cancellation is unaffected.
- **LAN/DNS guard:** `lan_guard_enabled` master; `lan_block_private_ips`, `lan_block_dns_rebinding`, `lan_block_cname_cloaking` gate checks. Private/reserved IPv4 and IPv6 including IPv4-mapped, `inet_aton` forms, NAT64 `64:ff9b::/96` and 6to4 `2002::/16` are covered. Main-frame Block cancels navigation unless the target is allowlisted. Direct address-bar navigation to private addresses is allowed; resolved-IP/CNAME checks need a public initiator.
- **Allowlist:** pausing a site fully disables zen-shield there — paused sites skip **all** shield actions on main-frame navigations (including `Sec-GPC`, Referer trimming, cookies, URL cleaning and blocking) and on subresources of the allowlisted origin, checked in all three listeners (including empty `origin_url` direct navigation). Pause adds the exact host; resume removes the host and matching ancestor entries. `allowlist_hosts` and `burn_on_close_hosts` are normalized, deduplicated host lists capped at 256 entries each.
- **Stats:** only real mutations increment counters. `cookieblocked` counts actual Cookie/Set-Cookie removals (Set-Cookie stripping increments once per response with `stripped_cookies:true`); `urls_cleaned`/`params_stripped`/`referers_trimmed` only actual changes; `learned_trackers` is computed live as active learner domains whose effective state is not Allow (excluding Allow overrides and expired records).

### DNS guard and lifecycle

- DNS lookups for uncached hosts use a single-flight `browser.dns.resolve()` keyed by host, raced against a timer of `dns_timeout_ms`.
- Inflight entries are removed in `finally` for **all** outcomes (success, timeout, rejection), and timers are cleared so nothing leaks.
- Only successful answers are cached: positive 5 min; an `ok` response with empty addresses is cached negative 60 s. Timeouts and errors are **not** negatively cached, so the next request retries. When both rebinding and CNAME sub-toggles are off, the guard skips DNS resolution and core calls entirely.
- Subresource requests use `originUrl`/`documentUrl` or the tracked tab URL map (`tabs.query` plus update/activation events), so startup-restored tabs still have an initiator after a restart. Main-frame navigations use only browser-reported `originUrl`/`documentUrl` (never the tab's previous URL), so a typed address-bar navigation to a private host stays allowed.

### Background state, revision queue & messaging

- **State shape:** `{ready, error, revision, host, isHttp, paused, burnOnClose, config, stats, domains, diagnostics}`. Each domain entry exposes `state` (`"auto"|"allow"|"cookieblock"|"block"` user override), `effectiveState` (core-decided `"allow"|"cookieblock"|"block"`), `seenSites` and `signals` (`cookie_entropy`, `set_cookie_entropy`, `etag_reid`, `query_id_entropy`, `cname_cloaked`). `paused` is derived from the allowlist; `burnOnClose` from the burn list.
- **Serialized mutation queue:** every mutation — `updateConfig`, `resetConfig`, `clearLearned`, `resetStats`, `importSettings`, `setDomainOverride`, and site/list operations — runs through one promise queue. No interleaving. Each persisted mutation increments `revision`; storage is written **before** the new config and core update are published. On write failure, rollback happens only if the current revision is unchanged, so stale config is never resurrected.
- **Messages** (`{ok:true,data}` / `{ok:false,error:{code,message}}`):
  - `getState` — envelope above.
  - `updateConfig {patch, baseRevision?}` — validated patch; `stale_revision` if `baseRevision` differs; `config_failed` if storage fails; returns `{config, revision, stats?}`.
  - `resetConfig {scope?:"settings"}` — resets config including lists to defaults, keeps learner + stats.
  - `clearLearned` — core `ClearLearned`, updates/clears stored snapshot, persists.
  - `resetStats` — core `ResetStats`.
  - `exportSettings` — `{schema:1, config, exportedAt, json}` (config only, no learner).
  - `importSettings {backup|json}` — strict atomic validation via config builder; invalid returns `invalid_backup` with no change; commits through the queue.
  - `setDomainOverride {domain, state}` — `auto` maps to no override; persists snapshot.
  - `site {action, host}` — `wipe`, `clearCache` (clears cache and reloads the active HTTP(S) tab), plus pause/resume/list edits through the queue.
  - `retry` — starts a new WASM init generation.

### Site data, wipe and burn-on-close

- `site {action:"wipe", host}` normalizes the host, gathers that host plus matching subdomain hosts from currently open tabs (`tabs.query`), and calls `browsingData.remove({hostnames}, {cookies, localStorage, indexedDB, serviceWorkers})`. In addition it best-effort runs `executeScript` on open matching tabs to clear `localStorage`, `sessionStorage`, and Cache API/IndexedDB entries where supported, wrapped in try/catch and ignoring non-scriptable tabs. Success is reported only if `browsingData.remove` resolves; other hosts are never touched.
- **Burn-on-close:** when a tab closes, the closed host is matched suffix-aware against `burn_on_close_hosts`. The wipe runs only when no remaining tab matches the same list entry, so closing `sub.example.com` while an `example.com` tab is open does not wipe early.
- **Clear cache & reload:** `F9` command or header button clears cache and reloads the active HTTP(S) tab; errors surface as `clear_failed`.
- **Copy Clean URL:** context-menu action on links/pages.

### Diagnostics privacy

`getState.diagnostics` contains only counts, versions/status and error strings: engine identifier/version, `wasmReady`, config `schema`, `learnedDomains`, `statsSince: "session"`, `lastError`. "Copy diagnostics" builds its JSON from those fields plus ready/error and stats counters; it never includes domains, hosts, URLs or page content.

## Manifest, CSP and permissions

- Manifest v1.0.0, MV2, Gecko id `zen-shield@neonbrowser.org`, `strict_min_version` 142.0, background scripts `wasm_bridge.js` + `background.js`.
- CSP: `"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"`. The popup has no inline scripts/styles or remote assets.
- `browser_specific_settings.gecko.data_collection_permissions.required = ["none"]`.
- Permissions: `webRequest`, `webRequestBlocking`, `dns`, `tabs` (current tab URL/host, open-tab lookup for wipe/burn, reload), `storage`, `browsingData`, `clipboardWrite` (Copy diagnostics and context-menu copy), `contextMenus`, `<all_urls>` (WebRequest filtering). No `notifications`, `nativeMessaging`, `experiment_apis`, or content scripts.

## Popup

360 px wide (`max-width:100vw`), `max-height:600px`, `overflow-y:auto` with sticky header and sticky tabs. Zero framework, unified light/dark tokens (`#0b0f16`/`#34d399` dark; light pair with accessible off-switch track), `color-scheme: light dark`, WCAG AA contrast, focus-visible outlines, ≥32 px targets, `aria-live` status footer, reduced-motion support, keyboard tabs with arrows/Home/End, tabpanels focusable.

Tabs: **Overview** (site card with Pause/Resume, inline-confirm Clear sites data, burn-on-close; 2×2 session stats with Reset stats / Reset learned confirmations; domain search, filter chips All/Manual/Blocked, four-state rules incl. reachable Auto, "Seen on N sites" and a "Why" line) and **Settings** (all 17 booleans, threshold select, DNS wait, new **Sites** card for paused/burn lists, **Backup & diagnostics** card for export/import/copy diagnostics, and Reset all settings). When protection is not ready, all config controls are disabled with an explanatory note while Retry remains available; in-flight actions are disabled with `aria-busy` to prevent double submission; errors refresh state instead of restoring stale values. Refresh is event-driven (storage/tabs/focus); no polling.

## Verification and benchmarks

- Rust: `cargo test --workspace` (core config/toggles/URL/LAN/heuristic/TTL/snapshot tests, WASM ABI tests).
- JS: `npm test` runs `node --test tests/js/*.test.mjs` in a VM harness with fake `browser` APIs and DOM; covers background pipeline, revision queue, popup controls/gating, ABI bridge and repo hygiene. `tests/QA_MATRIX.md` maps requirements to checks.
- Extension lint: `npm run lint:ext` (web-ext lint, zero errors/warnings expected).
- Browser smoke: `scripts/smoke-zen.py` sideloads the packaged XPI into a throwaway HOME/profile, launches headless Zen or Firefox ESR, verifies the addon is active and no extension JS errors appear.
- E2E: `scripts/e2e-zen.py --browser zen-browser|firefox` drives the real extension over Marionette against a local HTTP server in a throwaway profile (URL cleaning, headers, pause/allowlist, main-frame Block, LAN redirects, learning/persistence, resets, export/import, wipe/burn, WASM failure fail-open, diagnostics privacy).
- Latency: `scripts/bench-latency.mjs` (6 cases, `--json`) → `docs/benchmarks/latency.json` → `scripts/render-charts.mjs` → `docs/assets/bench-latency.svg` and `bench-sizes.svg`.
- Visuals: `scripts/render-visuals.mjs` screenshots the real popup with mocked state (Chromium + playwright-core) and composes `docs/assets/showcase.png`.

## Known limitations

- DNS/CNAME guard is best effort (first-seen hostname fails open after the configured wait; static CNAME suffix list; in-memory cache). It is not a firewall.
- URL cleaning/tracker learning are heuristics; **Pause on this site** is the escape hatch.
- Site wipe cannot guarantee removal of Cache API/OPFS data on closed or non-scriptable pages; open-tab script cleanup is best effort.
- Unsigned local installs require `xpinstall.signatures.required=false` + `extensions.autoDisableScopes=0` for that profile.
