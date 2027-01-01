<div align="center">
  <img src="docs/assets/banner.svg" width="100%" alt="zen-shield — local-first privacy and security for Zen Browser and Firefox" />
</div>

<p align="center">
  <img src="docs/assets/showcase.png" width="100%" alt="Zen Shield popup in light and dark themes: Overview and Settings" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-10b981.svg" alt="Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/version-1.0.0-34d399.svg" alt="version 1.0.0" />
  <img src="https://img.shields.io/badge/Rust-%E2%86%92%20WASM-extension-06b6d4.svg" alt="Rust to WASM extension" />
  <img src="https://img.shields.io/badge/Manifest-V2-34d399.svg" alt="Manifest V2" />
  <img src="https://img.shields.io/badge/telemetry-none-6366f1.svg" alt="No telemetry" />
</p>

**zen-shield** is a small MV2 WebExtension backed by a Rust → WebAssembly privacy engine where **every privacy and security feature has its own switch**. It cleans tracking URLs, learns trackers from cookies/query IDs/ETags/known CNAME cloaks, guards LAN and DNS-rebinding targets, trims cross-origin referrers, sends Global Privacy Control, and gives you real site-data controls — all locally, with no telemetry, no native host and no injected content scripts.

## Features

| Group | Setting / control | Key | Default |
|---|---|---|---|
| Protection | Protection enabled (master) | `enabled` | on |
| URL cleaning | Clean URLs (module) | `url_cleaner_enabled` | on |
| | Strip tracking parameters | `url_strip_params` | on |
| | Unwrap redirect links | `url_unwrap_redirects` | on |
| Tracker blocking | Learn new trackers (module) | `heuristic_enabled` | on |
| | Learn from cookies & Set-Cookie | `heuristic_learn_cookies` | on |
| | Learn from query IDs | `heuristic_learn_query_ids` | on |
| | Learn from ETag re-identification | `heuristic_learn_etags` | on |
| | Learn from detected CNAME cloaking | `heuristic_learn_cname` | on |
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
| Overview | Pause / Resume on this site | `allowlist_hosts` | — |
| | Clear site data (cookies, local storage, IndexedDB, service workers) | — | — |
| | Burn on close (clear when the last matching tab closes) | `burn_on_close_hosts` | off |
| | Domain rules: Auto / Allow / Block cookies / Block | — | Auto |
| | Domain search + filter chips (All / Manual / Blocked) + inline "Why" | — | — |
| | Reset stats (session counters) | — | — |
| | Reset learned (clears learned tracker data, keeps manual rules) | — | — |
| | Clear cache & reload (`F9`, or header button) | — | — |
| | Copy clean URL (link/page context menu) | — | — |
| Settings | Sites lists: paused sites + burn-on-close sites (add/remove, max 256 hosts each) | `allowlist_hosts`, `burn_on_close_hosts` | empty |
| | Export settings (JSON) / Import settings (validated, atomic) | — | — |
| | Copy diagnostics (counts/versions only, never hosts or URLs) | — | — |
| | Reset all settings (settings + sites lists; learned data kept) | — | — |

The popup is 360 px wide with a sticky header and tabs and scrolls inside a 600 px maximum height. It has two tabs:

- **Overview** — current site card (pause, clear site data with inline confirmation, burn on close), session stats (Blocked, Cookie-blocked, URLs cleaned, Learned trackers) with Reset stats / Reset learned, and a searchable domain list with filter chips, manual-rule state, effective state and a short "Why" explanation.
- **Settings** — grouped cards for every config key (sub-options disable with a visible reason when their parent is off), **Sites** (paused and burn-on-close lists), **Backup & diagnostics** (export/import settings, copy diagnostics), and **Reset all settings**.

Settings are stored in `browser.storage.local` with schema validation and migration. All mutations (settings, domain rules, lists, resets, imports) are serialized through a single revisioned queue; the popup sends its base revision so stale writes fail cleanly and refresh instead of overwriting newer state.

**What zen-shield is not:** there is no ad-block list engine, no UA/client-hints spoofing, no canvas noise, no injected content scripts, no remote rule updates, no accounts, no sync.

## Install

### Requirements

- Zen Browser 1.28b (tested) or Firefox 142+ / ESR (tested in CI)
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

> **Unsigned caveat:** this repository ships an unsigned local build. For a normal release install without weakening signature enforcement, sign it unlisted through AMO (see [AMO readiness](#amo-readiness)).
>
> **`file://` URLs:** local files are not filtered unless you explicitly opt in by granting zen-shield access to file URLs in the extension's Add-ons Manager permissions (Firefox 153+ / Zen exposes this per-extension toggle). `http://` and `https://` traffic is covered by `<all_urls>` without extra steps.

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" width="100%" alt="Architecture: zen-shield MV2 extension, request pipeline, Rust/WASM core and popup" />
</p>

More detail: [docs/ZEN_SHIELD_ARCHITECTURE.md](docs/ZEN_SHIELD_ARCHITECTURE.md).

## Honest limits

- **CNAME cloaking uses a curated static suffix list.** Detection matches known cloaking suffixes; it does not guess arbitrary CNAMEs or perform live DNS CNAME-chain analysis. When a known cloak is detected and "Learn from detected CNAME cloaking" is on, zen-shield learns the tracker's canonical eTLD+1 (not the first-party victim site); with learning off it still blocks the detected cloak. Unknown cloaking setups can be missed.
- **DNS/LAN guard is a WebExtension filter, not a firewall.** A first-seen hostname with no cached answer cannot be blocked: the guard waits up to `dns_timeout_ms` (25 ms default, single-flight), fails open, and blocks later requests once the answer is cached (positive 5 min, negative 60 s). Timed-out or failed lookups are not negatively cached, so the next request retries. Direct address-bar navigation to private addresses is allowed; main-frame checks apply to requests with a public initiator; LAN blocking covers private/reserved IPv4 and IPv6 forms including NAT64 and 6to4.
- **Site data wipe is best effort.** "Clear site data" removes cookies, localStorage and IndexedDB, service workers via `browsingData.remove` for the host and matching open-tab subdomains, then attempts script-based cleanup of localStorage, sessionStorage, Cache API and IndexedDB on currently open matching tabs. Cache API/OPFS entries on closed tabs and non-scriptable pages are not guaranteed to be cleared. "Clear cookies & storage" is not a promise to erase every browser cache.
- **Clean URL targets are validated.** Parameters and redirectors are only rewritten for main-frame `GET` navigation, and the resulting target must be `http`/`https` with an unambiguous, public host. Ambiguous hosts (percent-encoded, userinfo-bearing or backslash forms) and private/reserved targets — including redirectors pointing at loopback/link-local/CIDR addresses — are cancelled with `unsafe_redirect` instead of redirecting.
- **Pause fully disables protection on that site**, including Global Privacy Control, Referer trimming, cookie stripping and URL cleaning; it is not a block-only pause. Paused and burn-on-close lists are capped at 256 hosts each (subdomains match).
- **No ad-block lists, no fingerprint spoofing, no content scripts.** URL cleaning and tracker learning are heuristics — use **Pause on this site** (or the Sites list) if a site breaks.
- **Main-frame Block cancels navigation.** A domain with effective state Block cancels main-frame navigations to that host; allowlisted main-frame targets skip all shield actions.
- **WASM init is bounded at 2 s**; if it fails, requests pass through unchanged and the popup shows "Protection unavailable — Retry". A corrupt or oversized stored snapshot is dropped and init retries without it.
- **Unsigned local install.** Persistent local loading requires weakening signature enforcement for that profile; use temporary loading or AMO signing for everyday use.

## AMO readiness

- **Manifest v1.0.0** includes `browser_specific_settings.gecko.data_collection_permissions.required: ["none"]` and a strict CSP (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`).
- **Lint:** `npm run lint:ext` (`web-ext lint --source-dir extensions/zen-shield-ext --ignore-files dist/** zen_shield.wasm`) reports zero errors and zero warnings.
- **Unlisted signing** (needs your own AMO API credentials; no keys or secrets are stored in this repo):

  ```sh
  npx web-ext sign \
    --source-dir extensions/zen-shield-ext \
    --artifacts-dir web-ext-artifacts \
    --ignore-files 'dist/**' \
    --channel=unlisted \
    --api-key "$AMO_JWT_ISSUER" \
    --api-secret "$AMO_JWT_SECRET"
  ```

  Sign after `bash scripts/package-shield.sh` has produced `zen_shield.wasm` in the extension directory. `--ignore-files 'dist/**'` keeps the local build directory out of the submitted package.
- **Source submission:** `web-ext lint` and the signed source archive can be produced from a clean checkout; see [Reproducible build](#reproducible-build) for the WASM toolchain and commands.

### Reproducible build

```sh
cargo build -p zen-shield-wasm --target wasm32-unknown-unknown --profile wasm-release
cp target/wasm32-unknown-unknown/wasm-release/zen_shield_wasm.wasm extensions/zen-shield-ext/zen_shield.wasm
bash scripts/package-shield.sh
```

`scripts/package-shield.sh` performs the same build and copies the WASM before zipping `manifest.json`, `icon.svg`, `wasm_bridge.js`, `background.js`, `popup.html`, `popup.css`, `popup.js` and `zen_shield.wasm` into `zen-shield@neonbrowser.org.xpi`. The WASM is built with the pinned workspace `Cargo.lock` and no network beyond crates.io; `zen-shield-core` has `#![forbid(unsafe_code)]`, no regex crate, and the WASM budget is ≤ 230 KiB.

## Benchmarks

Raw data lives in `docs/benchmarks/latency.json`; charts are generated by `npm run charts`.

### WASM round-trip latency

<p align="center">
  <img src="docs/assets/bench-latency.svg" width="100%" alt="Bar chart: WASM round-trip latency per request case (p50/p95)" />
</p>

`node scripts/bench-latency.mjs --n 1000 --json` on the dev machine (Node v26.15.1). Sync bridge path: JSON encode → copy into WASM → engine call → decode; machine-dependent, run it yourself:

| Case | avg | p50 | p95 |
|---|---:|---:|---:|
| Request · clean tracking URL | 27.80 µs | 23.48 µs | 32.52 µs |
| Request · plain allow (fast path) | 10.33 µs | 11.46 µs | 12.21 µs |
| Before send headers | 18.36 µs | 13.93 µs | 26.06 µs |
| Headers received | 17.01 µs | 21.56 µs | 22.33 µs |
| Clean-URL command | 6.46 µs | 6.46 µs | 7.25 µs |
| DNS resolved · rebinding block | 7.61 µs | 5.83 µs | 12.77 µs |

### Shipping footprint

<p align="center">
  <img src="docs/assets/bench-sizes.svg" width="100%" alt="Artifact footprint: WASM engine and Zen Shield XPI sizes" />
</p>

| Artifact | Size | Notes |
|---|---:|---|
| `zen_shield.wasm` | 229.3 KiB (234,817 B) | budget ≤ 230 KiB |
| `zen-shield@neonbrowser.org.xpi` | 129.2 KiB (132,264 B) | extension + WASM + popup |
| native host / telemetry | **0 B** | none |

## Security & privacy

- Everything runs locally. The only network helper is `browser.dns.resolve()` for hostnames the browser itself requests. Zero telemetry, zero remote config.
- **Permissions:** `webRequest`, `webRequestBlocking`, `dns`, `tabs`, `storage`, `browsingData`, `clipboardWrite`, `contextMenus`, `<all_urls>` (required for WebRequest filtering). `tabs` is used for the current tab's URL/host, open-tab lookup for site wipes/burn-on-close and reload; `clipboardWrite` is used by "Copy diagnostics" (and "Copy clean URL" copies from the context menu). No content scripts, no `notifications`, no `nativeMessaging`, no `experiment_apis`. See [SECURITY.md](SECURITY.md).
- Heuristic state stores domains/timestamps locally (bounded: 500 domains, 100 first parties each, 30-day TTL, LRU-bounded ETag index 2048); no page URLs or browsing history are stored. Config lives in `browser.storage.local`. Exported settings contain config only (no learner/snapshot). Diagnostics contain counts, versions, engine status and last error only — never domains, hosts or URLs.
- Report vulnerabilities privately per [SECURITY.md](SECURITY.md). License: [Apache-2.0](LICENSE).

## Verify

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm ci && npm run lint && npm run lint:ext && npm test
bash scripts/package-shield.sh
bash scripts/check-sizes.sh
python3 -m py_compile scripts/*.py
bash -n scripts/*.sh
node --check scripts/render-visuals.mjs && node --check scripts/render-charts.mjs
node scripts/bench-latency.mjs --n 1000 --json > docs/benchmarks/latency.json
npm run charts
npm run visuals                         # needs Chromium (CHROMIUM_PATH overrides /usr/bin/chromium)
python3 scripts/smoke-zen.py            # headless Zen, or --browser firefox (ESR)
python3 scripts/e2e-zen.py --browser zen-browser
python3 scripts/e2e-zen.py --browser firefox
```

`scripts/smoke-zen.py` creates a throwaway HOME + profile, sideloads the packaged XPI with the two prefs above, launches headless Zen/Firefox, verifies `extensions.json` (`active=true`, not disabled) and scans the browser log for extension JS errors. CI runs it with Firefox ESR.

`scripts/e2e-zen.py` drives the real extension over Marionette in a throwaway profile with a local HTTP server: URL cleaning and POST/OAuth safety, GPC and Referer toggles, cookie blocking, pause/allowlist, main-frame Block, LAN redirect blocking, learning and persistence, clear learned/reset stats/reset settings, settings export/import, site wipe and burn-on-close, WASM failure fail-open, and diagnostics privacy. Use `--only <name>` to run a subset and `--keep` to keep the temp profile.

## Repository layout

```text
crates/zen-shield-core/       Rust privacy engine (#![forbid(unsafe_code)], no regex crate)
crates/zen-shield-wasm/       alloc/dealloc/shield_call WASM ABI over JSON
extensions/zen-shield-ext/    MV2 extension: manifest, background.js, wasm_bridge.js, popup.*, icon.svg
scripts/                      packaging, size check, smoke/E2E tests, latency bench, visuals/charts
tests/js/                     Node --test suite + VM harness + QA_MATRIX.md
docs/                         architecture, benchmark data, SVG/PNG assets
.github/                      CI workflow and issue templates
```

## License

[Apache-2.0](LICENSE)
