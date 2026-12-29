<div align="center">
  <img src="docs/assets/banner.svg" width="100%" alt="zen-shield & zen-slim — local-first privacy and lightweight tab sleeping for Zen Browser" />
</div>

<p align="center">
  <img src="docs/assets/showcase.png" width="100%" alt="Zen Shield overview/settings and Zen Slim popups in light and dark themes" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-10b981.svg" alt="Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Rust-%E2%86%92%20WASM-216.8%20KiB-06b6d4.svg" alt="WASM 216.8 KiB" />
  <img src="https://img.shields.io/badge/zen--slim-10.1%20KiB%20XPI-34d399.svg" alt="zen-slim 10.1 KiB" />
  <img src="https://img.shields.io/badge/native%20host-none-6366f1.svg" alt="No native host" />
</p>

**zen-shield** is a small MV2 WebExtension backed by a Rust → WebAssembly privacy engine where **every privacy/security feature has its own switch**. **zen-slim** is a 10 KiB pure-WebExtension background-tab sleeper that **embeds itself and its Zen prefs straight into your Zen profile** with one CLI command.

No telemetry. No native host. No privileged experiment APIs. No fake memory gauges.

---

## Components

### 1. zen-shield (`zen-shield@neonbrowser.org`, v0.3.0)

MV2 WebExtension (`webRequest` blocking) + `zen_shield.wasm` (216.8 KiB, `#![forbid(unsafe_code)]` Rust core). The popup has two tabs: **Overview** (current site, real stats, domain rules) and **Settings** (every module and sub-option is configurable).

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

Sub-options are disabled (with a visible reason) while their parent module/master is off; values are kept. Every change is validated, persisted, and reverted in the UI if saving fails. Settings are stored in `browser.storage.local` (schema 3; older configs migrate).

**Honest limits**
- The LAN/DNS guard is a WebExtension filter, not a firewall. A first-seen hostname with no cached DNS answer can't be blocked: the guard waits up to `dns_timeout_ms` (25 ms default, single-flight), fails open, and blocks later requests once the answer is cached (positive 5 min, negative 60 s). Direct address-bar navigation to private addresses is allowed; main-frame checks apply when the browser reports a public initiator.
- CNAME-cloaking detection uses a short built-in suffix list (best effort). Tracker learning/URL cleaning are heuristics — use **Pause on this site** if a site breaks.
- **Not included (removed on purpose):** UA/Client-Hints spoofing, canvas noise, injected content scripts, and any ad-block list engine.
- WASM init is bounded at 2 s; if it fails, requests pass through unchanged and the popup shows "Protection unavailable — Retry".

### 2. zen-slim (`zen-slim@neonbrowser.org`, v0.4.0)

A single 10.1 KiB pure-WebExtension with only `tabs`, `alarms`, and `storage` permissions:

- **Idle sleep ON by default:** background tabs not accessed for **60 minutes** are discarded with `tabs.discard` (configurable 15–720 min, or turn it off). Discarded tabs restore when clicked; Gecko refuses to discard tabs that cannot be restored (e.g. active tabs / blocking `beforeunload`).
- **Manual:** "Freeze background tabs" discards eligible non-active tabs.
- **Protections:** pinned tabs, audible tabs, current active tabs, already-discarded tabs, non-HTTP(S) tabs, and an exact/subdomain-aware **Always keep awake** allowlist.
- **No memory numbers, no privileged APIs, no companion daemon.** It only reports real tab counts (Total / Sleeping / Eligible).

### Embedded into Zen with one command

`zen-slim` (Rust CLI, 553.5 KiB) embeds the sleeper and safe Zen prefs into a profile:

```sh
cargo build --release --bin zen-slim
bash scripts/package-slim.sh

# Auto-detects the Zen profile, writes managed user.js prefs + copies the XPI
bash scripts/embed-zen-slim.sh                     # or: ./target/release/zen-slim embed
bash scripts/embed-zen-slim.sh --with-shield       # also sideload zen-shield + native privacy prefs
./target/release/zen-slim audit                    # show what is embedded
./target/release/zen-slim revert                   # remove managed block + copied XPI(s)
```

`embed` writes a marked block to `<profile>/user.js`: a conservative memory preset by default (`balanced`, or `--preset aggressive`), plus `xpinstall.signatures.required=false` and `extensions.autoDisableScopes=0` so locally copied XPIs are not sideloaded as disabled. It copies the XPI(s) into `<profile>/extensions/`. **Restart Zen afterwards.** `revert` strips only the managed block (preserving unrelated edits), removes copied XPIs, and cleans up legacy zen-slim artifacts if present. `zen-slim` never guesses a profile for revert/audit unless `--profile`/`ZEN_PROFILE_DIR` or `profiles.ini` provides one.

Profile discovery: `--profile PATH` → `ZEN_PROFILE_DIR` → `~/.config/zen/profiles.ini` → `~/.var/app/app.zen_browser.zen/.config/zen/profiles.ini` → `~/snap/zen-browser/current/.config/zen/profiles.ini` (prefers `Default=1` or first profile with `prefs.js`). Use `--dry-run` to preview.

> **Security note:** embedding unsigned local add-ons disables add-on signature enforcement for that Zen profile (`xpinstall.signatures.required=false`). Use a dedicated profile if that matters. The `balanced` preset also disables some background ML/telemetry features and caps caches — inspect the generated block with `--dry-run` first. `revert` removes all of it.

### 3. Manual / temporary loading (no embed)

Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** and pick `extensions/zen-shield-ext/manifest.json` or `extensions/zen-slim-ext/manifest.json` (or the built XPIs in each `dist/`). Lasts until Zen restarts. No prefs needed.

---

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" width="100%" alt="Architecture: zen-shield MV2 pipeline + WASM core, zen-slim popup/tabs.discard, and Zen profile embed" />
</p>

More detail: [docs/ZEN_SHIELD_ARCHITECTURE.md](docs/ZEN_SHIELD_ARCHITECTURE.md).

---

## Benchmarks

All benchmarks are reproducible from this repo; raw data lives in `docs/benchmarks/`.

### WASM round-trip latency

<p align="center">
  <img src="docs/assets/bench-latency.svg" width="100%" alt="Bar chart: WASM round-trip latency per request case (p50/p95)" />
</p>

`node scripts/bench-latency.mjs --n 1000 --json` on the dev machine (Node v26.15.1, 221,562-byte WASM). Sync bridge path: JSON encode → copy into WASM → engine call → decode; machine-dependent, run it yourself:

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
  <img src="docs/assets/bench-sizes.svg" width="100%" alt="Artifact footprint: WASM 216.8 KiB, shield XPI 111.9 KiB, slim XPI 10.1 KiB, CLI 544.4 KiB" />
</p>

| Artifact | Size | Notes |
|---|---:|---|
| `zen_shield.wasm` | **216.8 KiB** (221,973 B) | budget ≤ 230 KiB |
| `zen-shield@neonbrowser.org.xpi` | **111.9 KiB** (114,543 B) | extension + WASM |
| `zen-slim@neonbrowser.org.xpi` | **10.1 KiB** (10,385 B) | pure WebExtension |
| `zen-slim` release binary | **544.4 KiB** (557,464 B) | profile embedder; not a daemon |
| native host / power companion | **0 B** | removed |

### Memory benchmark (real Zen 1.28b, synthetic local tabs)

<p align="center">
  <img src="docs/assets/bench-memory.svg" width="100%" alt="Memory chart: stock Zen vs slim-embedded Zen across idle, churn, mixed, and proxy-lab scenarios" />
</p>

`python3 scripts/benchmark-zen.py --json-out docs/benchmarks/memory.json` — stock Zen 1.28b vs the same Zen with `zen-slim embed --preset balanced` (managed `user.js` preset + 10 KiB extension), isolated temp HOME/profile, identical settle/CPU windows. Raw data: `docs/benchmarks/memory.json`.

| Scenario | Stock total (PSS+Swap) | Slim-embedded total | Delta | Stock CPU / Slim CPU |
|---|---:|---:|---:|---:|
| Idle · 1 blank tab | 668.4 MiB | **534.7 MiB** | **−133.7 MiB (−20.0%)** | 0.5% / 0.7% |
| Churn · 10 tabs allocate/free | 1221.4 MiB | **974.5 MiB** | **−246.9 MiB (−20.2%)** | 19.4% / 2.5% |
| Mixed · 2 × 220 MiB + 8 × 15 MiB | 1414.5 MiB | **1259.2 MiB** | **−155.3 MiB (−11.0%)** | 58.0% / 2.7% |
| Proxy lab · memory load | 787.7 MiB | **680.1 MiB** | **−107.7 MiB (−13.7%)** | 0.0% / 0.0% |

**Read this honestly:** this is a whole-profile comparison on the dev machine (10 logical CPUs, 14 GiB RAM, Zen 1.28b), one synthetic run per arm. The slim arm combines the `balanced` `user.js` preset (process count, session restore, cache caps, ML/telemetry off) **and** the zen-slim extension — the delta is not attributable to the extension alone. Counts are `/proc/<pid>/smaps_rollup` PSS + SwapPss for the browser process tree (in the `mixed` slim run, ~408.8 MiB was swapped while stock had 0 swap, which is why total PSS+Swap is the headline metric and PSS alone fell further). The `privacy` row is just a proxy-lab memory workload; zen-shield is not installed in either arm. Results vary by machine, profile, and tabs; run the script yourself and report your own machine if you publish numbers.

---

## Verify

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace                 # 70 Rust tests (47 core, 3 wasm ABI, 20 zen-slim CLI)
npm ci && npm run lint && npm test     # ESLint + 138 Node tests (25 suites)
bash scripts/package-shield.sh && bash scripts/package-ext.sh
bash scripts/check-sizes.sh            # WASM ≤ 230 KiB, binary ≤ 3 MiB, prints XPI sizes
python3 scripts/smoke-zen.py           # headless Zen: shield + slim active, no extension JS errors
node scripts/bench-latency.mjs --n 500 --json
bash scripts/embed-zen-slim.sh --profile /tmp/profile --dry-run
npm run visuals                         # re-render popup screenshots + showcase (needs Chromium)
npm run charts                          # re-render benchmark SVGs from docs/benchmarks/*.json
```

`scripts/smoke-zen.py` creates a throwaway HOME + profile, sideloads the packaged XPIs with the required prefs, launches headless Zen (or `--browser firefox` ESR/Dev/Nightly), and checks `extensions.json` (`active=true`, not disabled) plus the browser log for extension JS errors. CI runs it with Firefox ESR.

`scripts/render-visuals.mjs` uses `playwright-core` + a local Chromium (`CHROMIUM_PATH` overrides `/usr/bin/chromium`) to screenshot the real popup HTML/CSS/JS with a mocked `browser` API. `scripts/render-charts.mjs` turns `docs/benchmarks/*.json` and built artifact sizes into the SVG charts above.

---

## Repository layout

```text
crates/zen-shield-core/    Rust privacy engine (#![forbid(unsafe_code)], no regex crate)
crates/zen-shield-wasm/    alloc/dealloc/shield_call WASM ABI over JSON
crates/zen-slim/           portable embed/revert/audit CLI + user.js presets
extensions/zen-shield-ext/       MV2 shield extension (background, wasm bridge, popup)
extensions/zen-slim-ext/         MV2 tab sleeper (pure WebExtension, 10 KiB)
scripts/                   packaging, embed wrapper, smoke test, benchmarks, visuals
tests/js/                  Node --test suite + VM harness + QA_MATRIX.md
docs/                      architecture, benchmark data, assets (SVG/PNG)
```

## Documentation

- [docs/ZEN_SHIELD_ARCHITECTURE.md](docs/ZEN_SHIELD_ARCHITECTURE.md) — Rust core, WASM ABI, and extension architecture
- [tests/QA_MATRIX.md](tests/QA_MATRIX.md) — QA coverage matrix and verification commands
- [CONTRIBUTING.md](CONTRIBUTING.md) — development workflow and local checks
- [SECURITY.md](SECURITY.md) — security model and vulnerability reporting

## Security & limitations

- Everything runs locally. The only network helper is `browser.dns.resolve()` for hostnames the browser itself requests. Zero telemetry, zero remote config.
- zen-shield permissions: `webRequest`, `webRequestBlocking`, `dns`, `tabs`, `storage`, `browsingData`, `clipboardWrite` (Copy clean URL), `contextMenus`, `<all_urls>` (required for WebRequest). No content scripts. zen-slim permissions: `tabs`, `alarms`, `storage`.
- Heuristic state stores domains/timestamps locally (≤ 500 domains, 30-day expiry); no page URLs or browsing history are stored. Config lives in `browser.storage.local`.
- The former zen-slim Power Companion (Experiment API + native messaging host + `/proc` memory telemetry) has been **removed**. `zen-slim revert` still best-effort cleans up legacy artifacts from older installs (`~/.mozilla/native-messaging-hosts/zen_slim_host.json`, `~/.local/libexec/zen-slim-host`); `zen-slim audit` reports the profile, managed-block presence and installed extensions. No extension requests `nativeMessaging` or `experiment_apis` anymore.
- Local unsigned installs require weakening add-on signature enforcement for that profile (see the Security note above). No Mozilla-signed build is published here.
- Report vulnerabilities privately per [SECURITY.md](SECURITY.md). License: [Apache-2.0](LICENSE).
