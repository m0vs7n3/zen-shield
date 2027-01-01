# Security Policy

## Scope

- `crates/zen-shield-core` — Rust privacy/LAN/URL/heuristic engine
- `crates/zen-shield-wasm` — WebAssembly ABI wrapper over JSON
- `extensions/zen-shield-ext` — MV2 privacy extension (`background.js`, `wasm_bridge.js`, popup)
- `scripts/` — packaging, smoke test, latency benchmark, visual/chart generators

## Design properties

- **Local only:** no telemetry, no remote config, no external HTTP calls. `browser.dns.resolve()` is used only for hostnames the browser itself requests. URL cleaning, entropy scoring, DNS/IP checks and site-data operations run locally.
- **No unsafe code in core:** `#![forbid(unsafe_code)]` in `zen-shield-core`. `zen-shield-wasm` keeps `#![deny(unsafe_code)]` and allows `unsafe` only in its minimal `alloc` / `dealloc` / `shield_call` ABI module; allocations are exact-size boxed slices and the JS bridge bounds-checks offsets/lengths and frees buffers in `finally`.
- **No privileged surfaces:** the extension requests no `nativeMessaging`, no `experiment_apis`, no content scripts, and has no native host or daemon.
- **Minimal permissions:** `webRequest`, `webRequestBlocking`, `dns`, `tabs`, `storage`, `browsingData`, `clipboardWrite`, `contextMenus`, `<all_urls>` (required for WebRequest filtering). No content scripts, no `notifications`.
- **Bounded state:** tracker learner caps at 500 domains (100 first-party records each) with a 30-day TTL from `now_ms`; export trims expired records. Heuristic snapshots are validated leniently: corrupt snapshots are ignored/dropped, never bricking init. Config is schema-validated (schema 3), unknown keys stripped, numbers clamped, booleans strict.
- **Fail-open request path:** if WASM init fails or exceeds 2 s, requests pass through and the popup shows "Protection unavailable — Retry". DNS guard waits at most `dns_timeout_ms` (default 25 ms, configurable 10–250 ms) for an uncached host (single-flight), caches positive answers 5 min / negative 60 s, then fails open. Direct address-bar navigation to private addresses is allowed; main-frame checks apply only when the browser supplies a public initiator.
- **Granular user control:** every module and sub-option can be turned off individually (`url_strip_params`, `url_unwrap_redirects`, per-signal tracker learning, `tracking_threshold`, `strict_block_learned`, `cookie_protection_enabled`, `lan_block_private_ips`, `lan_block_dns_rebinding`, `lan_block_cname_cloaking`, `gpc_enabled`, `referer_trim_enabled`, DNS wait), plus per-site pause, burn-on-close, site-data wipe and per-domain rules.
- **Site data wipe:** uses `browsingData.remove({hostnames:[host]}, {cookies, localStorage, indexedDB, serviceWorkers})` and reports success only if the call resolves.

## Known limitations / security trade-offs

- **Unsigned local add-ons:** Zen/Firefox release builds require `xpinstall.signatures.required=false` and `extensions.autoDisableScopes=0` for sideloaded local XPIs; this weakens add-on signature enforcement for that profile. Prefer `about:debugging` temporary loading or a dedicated profile. No Mozilla-signed build is published here.
- **DNS/LAN guard is best effort:** it cannot block the first request to a hostname with no cached DNS answer (fail-open after the configured wait) and CNAME cloaking detection uses a small static suffix list. It is not a firewall.
- **Heuristics:** tracking-parameter rules and entropy learning can miss trackers or occasionally affect site functionality; per-site Pause restores original behaviour for that host. There is no ad-blocking list engine, canvas noise, UA spoofing or content-script injection.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for unpatched vulnerabilities (for example LAN/DNS-guard bypasses, WASM memory-safety issues, XSS in popup rendering, or config validation escapes).

Report privately via **GitHub Security Advisories**:
1. Open the repository's **Security** tab on GitHub.
2. Click **Report a vulnerability** and include affected component/commit, minimal reproduction (Zen/Firefox version, OS), expected vs actual behaviour and impact.

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.
