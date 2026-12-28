# Architecture

This repository ships one Rust/WASM privacy engine and a dual-mode tab sleeper. Everything runs locally; there is no server component.

## Crates

```text
crates/zen-shield-core/   # Pure Rust library, #![forbid(unsafe_code)], no regex crate
  src/etld.rs             # Host/origin parsing, eTLD+1 approximation, curated First-Party Sets
  src/lan_guard.rs        # Private/reserved IPv4+IPv6 ranges, IPv4-mapped, inet_aton forms, static CNAME suffixes
  src/url_cleaner.rs      # Tracking-parameter stripping + known redirect unwrapping (exact/subdomain host rules)
  src/heuristic.rs        # Entropy scoring (cookies, Set-Cookie, query IDs), ETag re-ID, bounded learner + TTL
  src/headers.rs          # Sec-GPC, origin-only Referer trim, cookie header filtering
  src/engine.rs           # ShieldEngine JSON command dispatcher (Serde), stats
crates/zen-shield-wasm/   # cdylib ABI: alloc(len) -> ptr, dealloc(ptr,len), shield_call(ptr,len) -> u64
crates/zen-slim/          # CLI, user.js presets, /proc smaps_rollup PSS reader, native-messaging host
```

## zen-shield request pipeline

`background.js` registers blocking `webRequest` listeners synchronously in MV2. Firefox suspends a matched request while a listener returns a Promise; zen-shield still keeps the warm path synchronous.

```mermaid
flowchart LR
    Req["onBeforeRequest (http/https/ws/wss)"] --> W1["WASM: LAN literal/private IP + URL cleaner + tracker block"]
    W1 -->|private literal / blocked tracker| Cancel["cancel: true"]
    W1 -->|tracking params / redirect| Redir["redirectUrl"]
    W1 -->|non-literal third-party host| DNS{"DNS cache hit?"}
    DNS -->|hit| W2["WASM: resolved IP + CNAME check"]
    DNS -->|miss| R["single-flight browser.dns.resolve, 25 ms cap"]
    R -->|resolved in time| Cache["cache 5 min positive (60 s negative)"] --> W2
    R -->|timeout / error| Allow["fail open, not cached as blocked"]
    W2 -->|private IP / known CNAME| Cancel
    W2 -->|ok| Send["onBeforeSendHeaders"]
    Send --> W3["WASM: Sec-GPC + Referer trim + cookie strip + Cookie entropy"]
    W3 --> Recv["onHeadersReceived"]
    Recv --> W4["WASM: Set-Cookie handling + ETag re-ID + cookieblock strip"]
```

Key behaviours:

- **WASM init:** `wasm_bridge.js` fetches the packaged `zen_shield.wasm`, instantiates it, and calls `{"cmd":"init",...}`. Ready requires a response with `ok:true` within 2000 ms. A malformed stored heuristic snapshot is dropped/ignored; if init still fails the engine stays fail-open and the popup offers Retry. No request waits longer than the 2 s init bound.
- **WASM ABI:** `alloc`/`dealloc` use exact-size boxed slices. The JS bridge validates pointer+length against `memory.buffer.byteLength`, copies to/from linear memory, always frees input and output buffers in `finally`, and catches JSON parse errors. Views are never held across calls because WASM memory can grow.
- **DNS guard:** private/reserved IP literals are checked synchronously in WASM for every http(s)/ws/wss request, including main-frame navigations when `details.originUrl`/`documentUrl` is a public initiator (an address-bar navigation has no initiator and is allowed). Non-literal hosts use an in-memory cache (5 min / 300 s positive, `60 s` negative, 2048 entries max). On a miss, one shared `browser.dns.resolve(host, ["canonical_name"])` promise per host is raced against a 25 ms timer (timer cleared on completion). On timeout/error the request is allowed; once the answer arrives it is cached and subsequent requests are evaluated (resolved IPs + CNAME suffix list). A cache hit calls the core directly without resolving.
- **Main-frame initiator:** `onBeforeRequest` passes `initiator_url`; core enforces the LAN/DNS guard when the initiator is a public http(s) URL. Direct navigation is allowed.
- **Heuristic learner:** `heuristic_enabled=false` stops learning/promotion only; existing overrides, cookie-block/block state, strict blocking, and `Set-Cookie` stripping remain. Promotions are reported with `"promoted": true` and persisted by the background page (debounced) to `storage.local`; snapshots carry a 30-day TTL (using `now_ms`) and a 500-domain cap.
- **Stats:** counters increment only when a real mutation happens (cookie removed, URL changed, Referer trimmed).
- **Site data:** `browsingData.remove({hostnames:[host]}, {cookies, localStorage, indexedDB, serviceWorkers})`; the popup reports success only when the call resolves. Burn-on-close uses the same helper. `F9` clears the HTTP cache and reloads the active HTTP(S) tab.
- **UI messaging:** popup ↔ background uses one envelope: `{ok:true, data}` or `{ok:false, error:{code, message}}`. `getState`, `updateConfig`, `site {pause|resume|wipe|clearCache}`, `setDomainOverride`, `retry`. Refresh is event-driven (`storage.onChanged`, `tabs.onActivated/onUpdated`, focus/visibility), not interval polling.

### Shield config (storage key `config`, `schema: 2`)

`enabled`, `heuristic_enabled`, `lan_guard_enabled`, `url_cleaner_enabled`, `referer_trim_enabled`, `gpc_enabled`, `strict_block_learned`, `allowlist_hosts`, `burn_on_close_hosts`. Legacy keys (`ua_global`, `ua_per_domain`, `canvas_noise_hosts`) are stripped on load; wrong types are repaired to defaults.

## zen-slim dual mode

### Baseline `zen-slim-ext` (pure WebExtension)

- Permissions: `tabs`, `alarms`, `storage`. No experiment APIs, no native messaging, no host.
- Config (`storage.local` key `config`, `schema: 2`): `enabled`, `autoDiscardHidden` (default **false**), `idleHiddenMinutes` (15–720, default 60), `protectPinned`, `protectAudible`, `allowlistHosts`.
- Manual `action: "freezeHidden"` (alias `"freezeOther"`) discards eligible background (`!active`) tabs via `tabs.discard`. Eligibility skips discarded, pinned (if protected), audible (if protected), non-http(s), and allowlisted hosts (exact or subdomain).
- The idle alarm (5-minute period) discards tabs only when `enabled && autoDiscardHidden` and the tab has not been accessed for `idleHiddenMinutes`. `tabs.discard` itself refuses active tabs and tabs with blocking `beforeunload` handlers.
- `getState` returns real tab counts plus a `power` block. If the power companion is absent/unavailable, `mode:"basic"`, `memory:null`; the popup shows no memory gauges.
- Responds to the power companion's `powerPolicyRequest` with the current config, and pushes `powerPolicy` on startup/config save (best effort).

### Power companion `zen-slim-power-ext` (opt-in)

- Added via `scripts/zen-slim-power.py install --yes --profile-dir <profile>`. The script copies the `zen-slim` binary to `<libexec>/zen-slim-host` (entered in host mode because `argv[0]` ends with `zen-slim-host`), writes a native messaging manifest whose `allowed_extensions` is `["zen-slim-power@neonbrowser.org"]`, copies the XPI into the profile, and appends a marked `user.js` block enabling `extensions.experiments.enabled`, `xpinstall.signatures.required=false`, `extensions.autoDisableScopes=0`. `uninstall` reverses exactly those changes and preserves unrelated `user.js` lines.
- Permissions: `tabs`, `storage`, `alarms`, `nativeMessaging`, plus `zenSlimEngine` (`getTabDetails`: minimal protection flags/PIDs/workspace, never URLs or titles; `minimizeMemory`).
- Native host protocol (4-byte length-prefixed JSON over stdio): `{"cmd":"ping"}` → `{"ok":true,"pong":true}`; `{"cmd":"memory"}` → `{ok, browser_pss_mib, avail_mib, total_mib, pressure_some_avg10, processes}` read from `/proc` (Linux only, Zen/Firefox process trees). No page data is sent or logged.
- `powerConfig` (`storage.local`, schema 1): `enabled` (default true), `pssCeilingMib` (default 1200, clamp 64–1,048,576), `minAvailRamMib` (default 2048). Values are accepted only if finite numbers / strict booleans.
- Pressure tick (60 s alarm): pulls baseline policy (`powerPolicyRequest`, 400 ms timeout). If policy is unavailable or `enabled !== true`, it does nothing. It asks the host for `memory` and discards eligible tabs (max 4/tick) only if `browserPssMib > pssCeilingMib` (when ceiling > 0) or `availMib < minAvailRamMib`. Eligibility honours pinned/audible/allowlist/workspace/split-view (`zen-split` on tab, linked browser, or `.browserSidebarContainer`)/Glance/Essentials/PiP/WebRTC/beforeunload. It never discards on an idle timer.
- External messages (sender verified as `zen-slim@neonbrowser.org`): `powerState` (requires both a working experiment API and host; otherwise `{connected:false,error:"engine_unavailable"|...,memory:null}`), `powerCompact` (`minimizeMemoryUsage`, up to 15 s from baseline), `powerPressureDiscard(config)`, `powerPolicy`.
- On host disconnect or error, `memory` is cleared and `connected:false`; stale readings are never shown.

### Slim messaging envelope

`getState`, `updateConfig`, `action {freezeHidden|freezeOther|compact}`, `retry`; same `{ok, data|error}` envelope as shield. Baseline `compact` returns error `power_unavailable` unless the power companion is connected. `updateConfig` reports `storage_failed` if persistence fails.

## UI system

Both popups use the same tokens (360 px width; light/dark via `prefers-color-scheme`; `color-scheme: light dark`): background `#f6f7f9`/`#0e1015`, surface `#ffffff`/`#161922`, surface-2 `#eceff4`/`#1f2430`, border `#d3d8e2`/`rgba(255,255,255,.12)`, text `#14161c`/`#f0f2f7`, muted `#4b5262`/`#a3aabb`, accent `#047857`/`#34d399`, on-accent `#ffffff`/`#052e22`, success `#047857`/`#34d399`, warn `#b45309`/`#fbbf24`, danger `#b91c1c`/`#f87171`, focus `#1d4ed8`/`#7dd3fc`; radii 6/10/999 px; type 11/12/13/15 px; spacing 4/8/12/16 px. Focus-visible is a 2 px outline; minimum target ~32 px (rows 36 px, buttons 34 px). No inline scripts, no external assets, no frameworks.

## Verification and benchmarks

- Rust: `cargo test --workspace` (core unit/regression tests, WASM ABI tests, zen-slim policy/proc/preset/profile/host tests).
- JS: `npm test` runs `node --test tests/js/*.test.mjs` in a VM harness with fake `browser` APIs (background pipelines, popup rendering, ABI bridge, slim baseline/power, packaging/installer hygiene). `tests/QA_MATRIX.md` maps findings to tests/commands.
- Browser smoke: `scripts/smoke-zen.py [--power]` sideloads packaged XPIs into a temp profile, launches headless Zen/Firefox-ESR, verifies active addons and absence of extension JS errors in logs.
- Latency: `scripts/bench-latency.mjs` loads the built WASM and measures the synchronous JSON roundtrip path (N/avg/p50/p95), failing on any error or extreme p95.
- Memory: `scripts/benchmark-zen.py` runs isolated whole-profile A/B scenarios (stock vs balanced preset + extensions). It is a local observation tool, not a product guarantee; it never writes to the real `$HOME`.

## Known limitations

- DNS/CNAME guard is best effort (first-seen hostname DNS miss fails open after 25 ms; static CNAME suffix list; in-memory cache).
- URL cleaning/tracker learning are heuristics; per-site pause is the escape hatch.
- The power companion relies on a Zen-specific Experiment API and Linux `/proc`; elsewhere only Basic mode works.
- Local unsigned installs require profile prefs as described in the README; Power mode additionally lowers add-on signature/experiment protections for that profile.
