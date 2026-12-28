# Architecture

Two small products, one shared design system, no server or daemon:

- **zen-shield**: MV2 WebExtension + Rust → WebAssembly privacy engine. Every privacy/security module and sub-option is configurable.
- **zen-slim**: 10 KiB pure-WebExtension tab sleeper + a Rust CLI (`zen-slim embed`) that installs it and a conservative memory preset into a Zen profile's `user.js` and `extensions/`.

```text
crates/zen-shield-core/   # Pure Rust library, #![forbid(unsafe_code)], no regex crate
  src/etld.rs             # Host/origin parsing, eTLD+1 approximation, curated First-Party Sets
  src/lan_guard.rs        # Private/reserved IPv4+IPv6, IPv4-mapped, inet_aton forms, static CNAME suffixes
  src/url_cleaner.rs      # Tracking-param stripping + redirect unwrapping (exact/subdomain host rules)
  src/heuristic.rs        # Entropy scoring (cookies, Set-Cookie, query IDs), ETag re-ID, bounded learner + TTL
  src/headers.rs          # Sec-GPC, origin-only Referer trim
  src/engine.rs           # ShieldEngine JSON dispatcher (Serde), config gates, stats
crates/zen-shield-wasm/   # cdylib ABI: alloc(len) -> ptr, dealloc(ptr,len), shield_call(ptr,len) -> u64
crates/zen-slim/          # CLI: embed / revert / audit + user.js presets (no host, no /proc code)
extensions/zen-shield-ext/  # MV2 shield extension (background.js, wasm_bridge.js, popup.*)
extensions/zen-slim-ext/    # MV2 tab sleeper (background.js, popup.*; tabs/alarms/storage only)
```

## zen-shield

### Request pipeline (blocking `webRequest`, MV2)

```mermaid
flowchart LR
    Req["onBeforeRequest (http/https/ws/wss)"] --> W1["WASM: private literal + URL cleaner + tracker guard"]
    W1 -->|private literal / blocked tracker| Cancel["cancel: true"]
    W1 -->|tracking params / redirect| Redir["redirectUrl"]
    W1 -->|non-literal third-party host| DNS{"DNS cache hit?"}
    DNS -->|hit| W2["WASM: resolved IP + CNAME check"]
    DNS -->|miss| R["single-flight browser.dns.resolve, configurable timeout (default 25 ms)"]
    R -->|resolved in time| Cache["cache 5 min positive / 60 s negative"] --> W2
    R -->|timeout / error| Allow["fail open, nothing cached as blocked"]
    W2 -->|private IP (rebinding) / known CNAME| Cancel
    W2 -->|ok| Send["onBeforeSendHeaders"]
    Send --> W3["WASM: GPC + Referer trim + cookie strip + cookie/query learning"]
    W3 --> Recv["onHeadersReceived"]
    Recv --> W4["WASM: Set-Cookie handling + ETag re-ID + cookieblock strip"]
```

- **WASM bridge:** `wasm_bridge.js` fetches the packaged `zen_shield.wasm`, instantiates it, calls `init` with config + stored snapshot. Ready requires `ok:true` within 2000 ms; failures stay fail-open and the popup offers Retry. Corrupt stored snapshots are ignored/dropped and init retries without them.
- **ABI:** exact-size boxed slices; the bridge validates pointer+length against `memory.buffer.byteLength`, copies in/out, always frees input and output in `finally`, catches parse errors, never retains views across calls.
- **Granular config (schema 3):** every setting is validated in `background.js` (`BOOLEAN_CONFIG_KEYS`, `NUMBER_CONFIG_KEYS`, `LIST_CONFIG_KEYS`), clamped (`tracking_threshold` 2–5, `dns_timeout_ms` 10–250), migrated from older schemas, and passed to the core on init/update. `resetConfig` restores defaults.
- **Core enforcement:**
  - URL cleaner: `url_cleaner_enabled` master; `url_strip_params` and `url_unwrap_redirects` independently control parameter stripping vs redirector unwrapping. OAuth/SSO/payment/signed URLs and same-host local dev stay safe.
  - Tracker learning: `heuristic_enabled` master; `heuristic_learn_cookies` / `_query_ids` / `_etags` / `_cname` gate each signal; `tracking_threshold` controls how many distinct first parties are needed before promotion; `strict_block_learned` promotes to Block instead of Cookieblock. Learning off never disables enforcement of existing rules.
  - Cookie protection: `cookie_protection_enabled=false` skips Cookie/Referer and Set-Cookie stripping for cookie-blocked domains (normal Referer trimming still applies); Block-state request cancellation is unaffected.
  - LAN/DNS guard: `lan_guard_enabled` master; `lan_block_private_ips`, `lan_block_dns_rebinding`, `lan_block_cname_cloaking` gate each check independently. Private literals are checked sync; resolved-IP/CNAME checks use the cached DNS answer with a single-flight, configurable timeout race (fail-open). Main-frame navigations are checked when the browser supplies a public initiator; direct address-bar navigation is allowed.
  - Headers: `gpc_enabled` adds `Sec-GPC: 1`; `referer_trim_enabled` trims cross-origin Referer to origin.
  - Stats increment only when a real mutation happened.
- **Site data:** wipe and burn-on-close use `browser.browsingData.remove({hostnames:[host]}, {cookies, localStorage, indexedDB, serviceWorkers})`; success is reported only after the call resolves. `F9` clears cache and reloads the active HTTP(S) tab. Copy Clean URL is a context-menu action.
- **UI messaging:** `{ok:true,data}` / `{ok:false,error:{code,message}}`; `getState`, `updateConfig`, `resetConfig`, `site {pause|resume|wipe|clearCache}`, `setDomainOverride`, `retry`. Refresh is event-driven (storage/tabs/focus); no polling.

### Shield popup

360 px, zero framework, unified light/dark tokens (see README/previous design tokens), `color-scheme: light dark`, WCAG AA contrast, focus-visible outlines, ≥32 px targets, `aria-live` status footer. Tabs: **Overview** (site card, stats, domain rules) and **Settings** (grouped cards for every config key, parent/child disabling with reasons, reset confirmation). The popup never uses inline scripts or external assets.

## zen-slim

### Extension (`zen-slim-ext`, pure WebExtension)

- Permissions: `tabs`, `alarms`, `storage`. No experiment APIs, no native messaging, no external messaging.
- Config (`storage.local` key `config`, schema 3): `enabled` (true), `autoDiscardHidden` (true), `idleHiddenMinutes` (60, clamp 15–720), `protectPinned` (true), `protectAudible` (true), `allowlistHosts` ([]). Older schema values are preserved; missing fields take defaults.
- A 5-minute alarm discards eligible background tabs (`!active`, `!discarded`, HTTP(S) only, not pinned/audible if protected, host not allowlisted exact-or-subdomain, `lastAccessed` older than `idleHiddenMinutes`) using `browser.tabs.discard` only when `enabled && autoDiscardHidden`.
- Manual `action: freezeHidden` (alias `freezeOther`) uses the same eligibility. `getState` returns real tab counts (`total`, `sleeping`, `eligible`) and `lastAction`; `updateConfig` reports `storage_failed` if persistence fails.
- Popup: header status pill ("Sleeping tabs" / "Paused"), real Total/Sleeping/Eligible tiles, "Freeze background tabs", settings (enable, idle sleep toggle + minutes, protect pinned/audible, allowlist), explicit Save with dirty tracking, `aria-live` footer. No memory gauges or telemetry.

### Zen profile embedding (`zen-slim` Rust CLI)

- `zen-slim embed [--profile PATH] [--preset balanced|aggressive] [--with-shield] [--xpi PATH] [--shield-xpi PATH] [--dry-run]` (`apply` alias).
- Profile resolution: `--profile` → `ZEN_PROFILE_DIR` → `profiles.ini` in `~/.config/zen`, `~/.var/app/app.zen_browser.zen/.config/zen`, `~/snap/zen-browser/current/.config/zen` (prefers `Default=1` or first with `prefs.js`).
- Writes/updates a marked managed block in `<profile>/user.js`: preset prefs (`balanced` default; `aggressive` also trims Zen animations), optional native privacy prefs with `--with-shield`, plus local-install prefs (`xpinstall.signatures.required=false`, `extensions.autoDisableScopes=0`). No `extensions.experiments.enabled`.
- Copies `zen-slim@neonbrowser.org.xpi` (and `zen-shield@neonbrowser.org.xpi` with `--with-shield`) into `<profile>/extensions/`.
- `revert` strips only the managed block from the current `user.js` (unrelated edits preserved; malformed unterminated block is left intact), removes copied XPIs, and best-effort cleans legacy power-companion artifacts (`~/.mozilla/native-messaging-hosts/zen_slim_host.json`, `~/.local/libexec/zen-slim-host`).
- `audit` prints profile path, managed-block presence, and installed extensions.

There is **no native host, no `/proc` reader, no experiment API, and no power companion** in the current tree.

## Verification and benchmarks

- Rust: `cargo test --workspace` (core config/toggles/URL/LAN/heuristic tests, WASM ABI tests, CLI embed/revert/profile tests).
- JS: `npm test` runs `node --test tests/js/*.test.mjs` in a VM harness with fake `browser` APIs and DOM; covers background pipelines, popup controls/gating, ABI bridge, slim baseline, repo/packaging hygiene. `tests/QA_MATRIX.md` maps findings to checks.
- Browser smoke: `scripts/smoke-zen.py` sideloads packaged XPIs into a throwaway HOME/profile, launches headless Zen or Firefox ESR, verifies addons active and no extension JS errors.
- Latency: `scripts/bench-latency.mjs` (6 cases, `--json`) → `docs/benchmarks/latency.json` → `scripts/render-charts.mjs` → `docs/assets/bench-latency.svg`.
- Memory: `scripts/benchmark-zen.py` runs stock vs slim-embedded profile inside an isolated temp HOME/profile (no real profile touched), with `--json-out`; results are local synthetic observations.
- Visuals: `scripts/render-visuals.mjs` screenshots the real popups with mocked state (Chromium + playwright-core) and composes `docs/assets/showcase.png`.

## Known limitations

- DNS/CNAME guard is best effort (first-seen hostname fails open after the configured wait; static CNAME suffix list; in-memory cache).
- URL cleaning/tracker learning are heuristics; **Pause on this site** is the escape hatch.
- Embedding unsigned local add-ons requires `xpinstall.signatures.required=false` + `extensions.autoDisableScopes=0` for that profile; this weakens add-on signature enforcement for the whole profile.
- The `balanced`/`aggressive` user.js presets change real Zen/Firefox memory/telemetry prefs; review them with `--dry-run` and revert with `zen-slim revert`.
