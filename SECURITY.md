# Security Policy

## Scope

- `crates/zen-shield-core` — Rust privacy/LAN/URL/heuristic engine
- `crates/zen-shield-wasm` — WebAssembly ABI wrapper over JSON
- `extensions/zen-shield-ext` — MV2 privacy extension (`background.js`, `wasm_bridge.js`, popup)
- `scripts/` — packaging, smoke/E2E tests, latency benchmark, visual/chart generators

## Threat model

zen-shield assumes the browser, the operating system and the extension's own storage are trusted. It defends against **web-page attackers** and **tracking/redirect infrastructure**:

- First/third-party sites trying to track users via tracking query parameters, redirectors, cookies, query IDs, ETags or curated CNAME-cloaking suffixes.
- Pages attempting to reach loopback, link-local, private/reserved IPv4/IPv6 (including IPv4-mapped, NAT64 and 6to4 forms) or DNS-rebinding targets through subresources, WebSockets or redirector URLs.
- Cross-origin Referer leakage and failure to send Global Privacy Control.
- Lingering site data after the user asks to clear a site or closes a burn-on-close tab.

It does **not** defend against a compromised browser, a malicious local extension/OS user, network-level attackers, or fingerprinting that does not use the tracked signals. It is not an ad blocker, firewall or anonymity tool.

## Design properties

- **Local only:** no telemetry, no remote config, no external HTTP calls. `browser.dns.resolve()` is used only for hostnames the browser itself requests. URL cleaning, entropy scoring, DNS/IP checks and site-data operations run locally.
- **No unsafe code in core:** `#![forbid(unsafe_code)]` in `zen-shield-core`. `zen-shield-wasm` keeps `#![deny(unsafe_code)]` and allows `unsafe` only in its minimal `alloc` / `dealloc` / `shield_call` ABI module; allocations are exact-size boxed slices and the JS bridge bounds-checks offsets/lengths, generation-tags init, and frees buffers.
- **No privileged surfaces:** the extension requests no `nativeMessaging`, no `experiment_apis`, no content scripts, and has no native host or daemon.
- **CSP:** the extension pages run with `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`. `'wasm-unsafe-eval'` is required to instantiate the bundled Rust engine; neither popup nor background loads remote or inline script/style.
- **Permissions (least needed for MV2 filtering):**
  - `webRequest`, `webRequestBlocking`, `<all_urls>` — required to observe and modify/cancel HTTP(S), WS(S) requests in MV2.
  - `dns` — needed for the DNS-rebinding/CNAME guard (`browser.dns.resolve`).
  - `tabs` — needed to read the active tab's URL/host for the popup, list open-tab hosts when wiping site data / handling burn-on-close, and reload the active tab after clear-cache.
  - `storage` — config, learner snapshot and stats persistence in `browser.storage.local`.
  - `browsingData` — host-scoped site-data wipe (`cookies`, `localStorage`, `indexedDB`, `serviceWorkers`).
  - `clipboardWrite` — used by "Copy diagnostics" (and Copy Clean URL from the context menu).
  - `contextMenus` — Copy Clean URL link/page actions.
  - No `notifications`, `nativeMessaging`, `experiment_apis` or content scripts. The manifest declares `gecko.data_collection_permissions.required: ["none"]`.
- **Bounded state:** tracker learner caps at 500 domains (100 first-party records each) with 30-day TTL evaluated against `now_ms`; expired records are treated as absent, pruned on init/import/export/lookup/GetState and removed from the ETag index. The ETag index is capped at 2048 entries with oldest-entry LRU eviction (never unbounded or all-cleared). Settings host lists (`allowlist_hosts`, `burn_on_close_hosts`) are normalized, deduplicated and capped at 256 entries each. Exports are versioned (`version: 1`), bounded and validated: background applies bounded shape checks before dropping a bad stored snapshot, and the core validates version, record fields and hosts; invalid hosts, records, version or oversized snapshots are rejected as `invalid_snapshot` with the engine unchanged.
- **Config & backup validation:** config is schema 3, unknown keys stripped, numbers clamped, booleans strict. Settings export contains config only (no learner/snapshot, no browsing data). Import is validated atomically before committing through the serialized revision queue; invalid backups leave state unchanged. Every mutation writes storage before publishing new config/core state and rolls back only when the current revision is unchanged.
- **Fail-open request path:** if WASM init fails or exceeds 2 s, requests pass through and the popup shows "Protection unavailable — Retry". A corrupt/oversized stored snapshot is cleared and init retries once without it; init generations prevent a late instantiation from replacing the active bridge. DNS guard waits at most `dns_timeout_ms` (default 25 ms, configurable 10–250 ms) for an uncached host (single-flight, inflight entry always removed on success/timeout/error), caches positive answers 5 min / successful-empty negative 60 s, does not cache failures, then fails open. Direct address-bar navigation to private addresses is allowed; main-frame checks apply when the browser supplies a public initiator, and main-frame Block cancels navigation unless allowlisted.
- **Unsafe redirect guard:** URL cleaning/unwrapping applies only to main-frame `GET` navigations. If the resulting target is not `http`/`https`, has an ambiguous host (percent-encoded, userinfo-bearing or backslash form) or points at a private/loopback/reserved host (including redirectors to loopback/link-local/metadata/CIDR addresses), the request is cancelled with `unsafe_redirect` instead of redirecting.
- **Granular user control:** every module and sub-option can be turned off individually, plus per-site pause (fully disables the shield on that site, including GPC, Referer trimming, cookies, URL cleaning and blocking), Sites lists (paused and burn-on-close, max 256 hosts each), per-domain rules (Auto/Allow/Block cookies/Block), stats reset, learned-data reset (manual rules kept), settings export/import, and site-data wipe.
- **Site data wipe:** `browsingData.remove({hostnames}, {cookies, localStorage, indexedDB, serviceWorkers})` for the target host plus matching open-tab subdomains, followed by best-effort open-tab script cleanup of localStorage/sessionStorage/Cache API/IndexedDB. Success is reported only if `browsingData.remove` resolves; other hosts are never touched.
- **Diagnostics privacy:** "Copy diagnostics" exports only counts, versions/status and error strings (engine id, wasm ready, schema, learned-domain count, stats-since marker, last error, stats counters). It never includes domains, hosts, URLs or page content.

## Known limitations / security trade-offs

- **Unsigned local add-ons:** Zen/Firefox release builds require `xpinstall.signatures.required=false` and `extensions.autoDisableScopes=0` for sideloaded local XPIs; this weakens add-on signature enforcement for that profile. Prefer `about:debugging` temporary loading, a dedicated profile, or an AMO unlisted signature. No Mozilla-signed build is published here.
- **DNS/LAN guard is best effort:** it cannot block the first request to a hostname with no cached DNS answer (fail-open after the configured wait), and CNAME cloaking detection uses a small curated static suffix list — arbitrary/novel CNAMEs are not detected or learned. It is not a firewall.
- **Heuristics:** tracking-parameter rules and entropy learning can miss trackers or occasionally affect site functionality; per-site Pause restores original behaviour for that host. There is no ad-blocking list engine, canvas noise, UA spoofing or content-script injection.
- **Site wipe is not total erasure:** Cache API/OPFS data on closed tabs or non-scriptable pages may remain; open-tab cleanup is best effort. "Clear site data" is not a guarantee to clear browser-wide caches or every storage partition.
- **`file://` coverage:** local files are filtered only if the user explicitly grants the extension file-URL access in the browser's add-on permissions UI (Firefox 153+/Zen).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for unpatched vulnerabilities (for example LAN/DNS-guard bypasses, WASM memory-safety issues, unsafe-redirect bypasses, XSS in popup rendering, or config/backup validation escapes).

Report privately via **GitHub Security Advisories**:
1. Open the repository's **Security** tab on GitHub.
2. Click **Report a vulnerability** and include affected component/commit, minimal reproduction (Zen/Firefox version, OS), expected vs actual behaviour and impact.

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.
