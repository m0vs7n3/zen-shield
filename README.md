<div align="center">
  <img src="docs/assets/banner.svg" width="100%" alt="zen-shield — local-first privacy and security for Zen Browser and Firefox" />
</div>

<p align="center">
  <img src="docs/assets/showcase.png" width="100%" alt="Zen Shield popup in light and dark themes: Overview and Settings" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-10b981.svg" alt="Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Rust-%E2%86%92%20WASM-extension-06b6d4.svg" alt="Rust to WASM extension" />
  <img src="https://img.shields.io/badge/Manifest-V2-34d399.svg" alt="Manifest V2" />
  <img src="https://img.shields.io/badge/telemetry-none-6366f1.svg" alt="No telemetry" />
</p>

**zen-shield** is a small MV2 WebExtension backed by a Rust → WebAssembly privacy engine where **every privacy and security feature has its own switch**. It cleans tracking URLs, learns trackers from cookies/query IDs/ETags/CNAME, guards LAN and DNS-rebinding targets, trims cross-origin referrers, sends Global Privacy Control, and gives you real site-data controls — all locally, with no telemetry, no native host and no injected content scripts.

---

## Features

| Group | Setting | Key | Default |
|---|---|---|---|
| Protection | Protection enabled (master) | `enabled` | on |
| URL cleaning | Clean URLs (module) | `url_cleaner_enabled` | on |
| | Strip tracking parameters | `url_strip_params` | on |
| | Unwrap redirect links | `url_unwrap_redirects` | on |
| Tracker blocking | Learn new trackers (module) | `heuristic_enabled` | on |
| | Learn from cookies & Set-Cookie | `heuristic_learn_cookies` | on |
| | Learn from query IDs | `heuristic_learn_query_ids` | on |
| | Learn from ETag re-identification | `heuristic_learn_etags` | on |
| | Learn from CNAME cloaking | `heuristic_learn_cname` | on |
| | Promote after N sites (2–5) | `tracking_threshold` | 3 |
| | Strictly block learned trackers | `strict_block_learned` | off |
| | Block cookies for cookie-blocked domains | `cookie_protection_enabled` | on |
| LAN & DNS guard | LAN & DNS guard (module) | `lan_guard_enabled` | on |
| | Block private IP addresses | `lan_block_private_ips` | on |
| | Block DNS rebinding | `lan_block_dns_rebinding` | on |
| | Block CNAME cloaking | `lan_block_cname_cloaking` | on |
| | DNS lookup wait (10–250 ms) | `dns_timeout_ms` | 25 |
| Headers | Send Global Privacy Control (`Sec-GPC: 1`) | `gpc_enabled` | on |
| | Trim cross-origin Referer to origin | `referer_trim_enabled` | on |
| Overview | Pause/Resume on this site | `allowlist_hosts` | — |
| | Clear site data (cookies, localStorage, IndexedDB, serviceWorkers) | — | — |
| | Burn on close (clear when last tab closes) | `burn_on_close_hosts` | off |
| | Domain rules: Auto / Allow / Block cookies / Block | — | Auto |
| | Clear cache & reload (`F9`, or header button) | — | — |
| | Copy clean URL (link/page context menu) | — | — |
| Settings | Reset all settings to defaults | — | — |

The popup has two tabs: **Overview** (current site, real stats, domain rules) and **Settings** (every module is independently configurable; sub-options disable with a visible reason when their parent is off). Settings are stored in `browser.storage.local` with schema validation and migration.

**What zen-shield is not:** there is no ad-block list engine, no UA/client-hints spoofing, no canvas noise, no injected content scripts, no remote rule updates, no accounts, no sync.

## Install

### Requirements

- Zen Browser 1.28b (tested) or Firefox 115+
- From a clone: Rust stable with the `wasm32-unknown-unknown` target, Node.js ≥ 20.19, Python 3, Chromium for visual regeneration

### Build

```sh
bash scripts/package-shield.sh
# -> extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi
```

### Load in Zen / Firefox

**A. Temporary (simplest, lasts until restart):**
1. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**
2. Pick `extensions/zen-shield-ext/manifest.json` or the built XPI.

**B. Persistent in a local profile (unsigned):**
1. Copy `zen-shield@neonbrowser.org.xpi` into `<profile>/extensions/`.
2. Add both lines to `<profile>/user.js` and restart:

```js
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.autoDisableScopes", 0);
```

`autoDisableScopes=0` is required: without it Zen/Firefox sideloads locally copied XPIs as disabled. Both prefs weaken add-on signature enforcement for that whole profile — use a dedicated profile if that matters. Release-channel Firefox ignores them; Zen and Firefox ESR/Dev/Nightly honour them. No Mozilla-signed build is published here yet.

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" width="100%" alt="Architecture: zen-shield MV2 extension, request pipeline, Rust/WASM core and popup" />
</p>

More detail: [docs/ZEN_SHIELD_ARCHITECTURE.md](docs/ZEN_SHIELD_ARCHITECTURE.md).

## Honest limits

- The LAN/DNS guard is a WebExtension filter, not a firewall. A first-seen hostname with no cached DNS answer cannot be blocked: the guard waits up to `dns_timeout_ms` (25 ms default, single-flight), fails open, and blocks later requests once the answer is cached (positive 5 min, negative 60 s). Direct address-bar navigation to private addresses is allowed; main-frame checks apply when the browser reports a public initiator.
- CNAME-cloaking detection uses a short built-in suffix list (best effort). URL cleaning and tracker learning are heuristics — use **Pause on this site** if a site breaks.
- WASM init is bounded at 2 s; if it fails, requests pass through unchanged and the popup shows "Protection unavailable — Retry".

## Benchmarks

Raw data lives in `docs/benchmarks/latency.json`; charts are generated by `npm run charts`.

### WASM round-trip latency

<p align="center">
  <img src="docs/assets/bench-latency.svg" width="100%" alt="Bar chart: WASM round-trip latency per request case (p50/p95)" />
</p>

`node scripts/bench-latency.mjs --n 1000 --json` on the dev machine (Node v26.15.1). Sync bridge path: JSON encode → copy into WASM → engine call → decode; machine-dependent, run it yourself:

| Case | avg | p50 | p95 |
|---|---:|---:|---:|
| Request · clean tracking URL | 10.73 µs | 11.29 µs | 15.79 µs |
| Request · plain allow (fast path) | 3.83 µs | 3.71 µs | 4.42 µs |
| Before send headers | 10.04 µs | 9.42 µs | 11.38 µs |
| Headers received | 8.40 µs | 8.25 µs | 9.38 µs |
| Clean-URL command | 5.34 µs | 5.12 µs | 6.46 µs |
| DNS resolved · rebinding block | 4.57 µs | 4.25 µs | 6.67 µs |

### Shipping footprint

<p align="center">
  <img src="docs/assets/bench-sizes.svg" width="100%" alt="Artifact footprint: WASM engine and Zen Shield XPI sizes" />
</p>

| Artifact | Size | Notes |
|---|---:|---|
| `zen_shield.wasm` | see `bash scripts/check-sizes.sh` | budget ≤ 230 KiB |
| `zen-shield@neonbrowser.org.xpi` | see `bash scripts/check-sizes.sh` | extension + WASM + popup |
| native host / telemetry | **0 B** | none |

## Verify

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm ci && npm run lint && npm test
bash scripts/package-shield.sh
bash scripts/check-sizes.sh
python3 -m py_compile scripts/*.py
bash -n scripts/*.sh
node scripts/bench-latency.mjs --n 500 --json
python3 scripts/smoke-zen.py           # headless Zen or --browser firefox (ESR/Dev/Nightly)
npm run charts
npm run visuals                         # needs Chromium (CHROMIUM_PATH overrides /usr/bin/chromium)
```

`scripts/smoke-zen.py` creates a throwaway HOME + profile, sideloads the packaged XPI with the two prefs above, launches headless Zen/Firefox, verifies `extensions.json` (`active=true`, not disabled) and scans the browser log for extension JS errors. CI runs it with Firefox ESR.

## Repository layout

```text
crates/zen-shield-core/       Rust privacy engine (#![forbid(unsafe_code)], no regex crate)
crates/zen-shield-wasm/       alloc/dealloc/shield_call WASM ABI over JSON
extensions/zen-shield-ext/    MV2 extension: background.js, wasm_bridge.js, popup.*, icon.svg
scripts/                      packaging, size check, smoke test, latency bench, visuals/charts
tests/js/                     Node --test suite + VM harness + QA_MATRIX.md
docs/                         architecture, benchmark data, SVG/PNG assets
```

## Security & privacy

- Everything runs locally. The only network helper is `browser.dns.resolve()` for hostnames the browser itself requests. Zero telemetry, zero remote config.
- Permissions: `webRequest`, `webRequestBlocking`, `dns`, `tabs`, `storage`, `browsingData`, `clipboardWrite` (Copy clean URL), `contextMenus`, `<all_urls>` (required for WebRequest filtering). No content scripts, no `notifications`, no `nativeMessaging`, no `experiment_apis`.
- Heuristic state stores domains/timestamps locally (bounded, 30-day expiry); no page URLs or browsing history are stored. Config lives in `browser.storage.local`.
- Report vulnerabilities privately per [SECURITY.md](SECURITY.md). License: [Apache-2.0](LICENSE).
