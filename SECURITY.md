# Security Policy

## Scope

This policy covers:

- `crates/zen-shield-core` — Rust privacy/LAN/URL/heuristic engine
- `crates/zen-shield-wasm` — WebAssembly ABI wrapper over JSON
- `extensions/zen-shield-ext` — MV2 privacy extension (`background.js`, `wasm_bridge.js`, popup)
- `extensions/zen-slim-ext` — pure-WebExtension background-tab sleeper (baseline)
- `extensions/zen-slim-power-ext` — optional privileged power companion (Experiment API + native messaging)
- `crates/zen-slim` — CLI, profile presets, `/proc` memory reader, native messaging host
- `scripts/` — packaging, installers, smoke test, benchmarks

## Design properties (current code)

- **Local only:** no telemetry, no remote config, no external HTTP calls. `browser.dns.resolve()` is used for hostnames the browser itself requests. URL cleaning, entropy scoring, DNS/IP checks, and memory reading all run locally.
- **No unsafe code in core or CLI:** `#![forbid(unsafe_code)]` in `zen-shield-core` and `zen-slim`. `zen-shield-wasm` keeps `#![deny(unsafe_code)]` and allows `unsafe` only in its minimal `alloc` / `dealloc` / `shield_call` ABI module; allocations are exact-size boxed slices and the JS bridge bounds-checks offsets/lengths and frees buffers in `finally`.
- **Minimal permissions:**
  - zen-shield: `webRequest`, `webRequestBlocking`, `dns`, `tabs`, `storage`, `browsingData`, `clipboardWrite`, `contextMenus`, `<all_urls>` (required for WebRequest filtering). No `notifications`, no content scripts.
  - zen-slim baseline: `tabs`, `alarms`, `storage`.
  - zen-slim power companion: `tabs`, `storage`, `alarms`, `nativeMessaging`, plus the `zenSlimEngine` Experiment API.
- **Bounded state:** tracker learner caps at 500 domains (100 first-party records each) with a 30-day TTL computed from `now_ms`; snapshot export trims expired records. DNS cache and ETag state are bounded in memory. Config is schema-validated and old fields are stripped.
- **Fail-open request path:** if WASM fails or init exceeds 2 s, requests pass through and the popup shows "Protection unavailable — Retry". DNS guard waits at most 25 ms for an uncached host (single-flight), caches positive answers for 5 min (300 s) and negative answers for 60 s, then fails open. Direct address-bar navigation to private addresses is allowed; main-frame checks apply only when the browser supplies a public initiator.
- **Privacy of tab data:** the baseline never reads page content. The power companion receives only protection/workspace/PID metadata from its minimized Experiment API and sends only `{"cmd":"memory"}` / `{"cmd":"ping"}` to the native host. Native host logs do not contain URLs, titles, or page content. The native host manifest restricts `allowed_extensions` to `zen-slim-power@neonbrowser.org`; the power companion's external message handler verifies the sender is the baseline addon.
- **Site data wipe:** uses the supported `browsingData.remove({hostnames:[host]}, {cookies, localStorage, indexedDB, serviceWorkers})` API and reports success only if all removals resolve.

## Known limitations / security trade-offs

- **Unsigned local installs:** Zen and Firefox release builds require `xpinstall.signatures.required=false` in a profile to load these locally built XPIs persistently. This weakens add-on signature enforcement for that profile. `about:debugging` temporary loading avoids the pref but lasts until restart. No signed Mozilla build is published here.
- **Power mode is privileged and opt-in:** the installer `scripts/zen-slim-power.py` writes a marked block in `<profile>/user.js` setting `extensions.experiments.enabled=true`, `xpinstall.signatures.required=false`, and `extensions.autoDisableScopes=0`, plus `~/.mozilla/native-messaging-hosts/zen_slim_host.json` and `~/.local/libexec/zen-slim-host`. Anyone who can run code as your user can replace the host binary or edit these files. `uninstall` removes the manifest, host binary, XPI, and only the marked pref block. The script requires `--profile-dir` and `--yes`.
- **Power companion depends on Gecko internals:** `zenSlimEngine` (`BrowsingContext`/tab attributes, `minimizeMemoryUsage`) is not a stable WebExtension API and may change between Zen versions. If it is unavailable, the companion reports `engine_unavailable` and the UI stays in Basic mode.
- **DNS/LAN guard is best-effort:** it cannot block the first request to a hostname with no cached DNS answer (25 ms fail-open) and CNAME cloaking detection uses a small static suffix list. It is not a firewall.
- **Content blocking is heuristic:** tracking-parameter rules and entropy learning can miss trackers or occasionally affect a site's functionality; per-site Pause restores original behaviour for that host.
- **No canvas/UA spoofing:** those features were removed because they were weak and broke sites. zen-shield does not attempt to defeat fingerprinting beyond setting `Sec-GPC: 1` and the browser's own protections.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for unpatched vulnerabilities (for example LAN/DNS-guard bypasses, WASM memory-safety issues, native messaging privilege issues, or add-on ID spoofing).

Report privately via **GitHub Security Advisories**:
1. Open the repository's **Security** tab on GitHub.
2. Click **Report a vulnerability** and include:
   - affected component and commit/version,
   - minimal reproduction steps (Zen/Firefox version, OS),
   - expected vs actual behaviour and potential impact.

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.
