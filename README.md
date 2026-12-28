# zen-shield & zen-slim

Small, local-first privacy and tab-memory tools for Zen Browser (Gecko / Firefox 115+):

- **zen-shield** — an MV2 WebExtension backed by a small Rust → WebAssembly engine that cleans tracking URLs, learns cookie/ETag/query-ID trackers, guards LAN/DNS-rebinding targets, and adds GPC, Referer trimming, site-data wipe, and burn-on-close.
- **zen-slim** — a pure-WebExtension background-tab sleeper (`tabs.discard`) with an off-by-default idle policy.
- **zen-slim Power Companion** — an **optional, explicit opt-in** privileged addon + native Rust host that adds real Linux memory telemetry and pressure-only tab sleeping.

No telemetry, no remote rule updates, no network calls beyond the browser's own `browser.dns.resolve()` used by the LAN guard.

> **Status:** the extensions are not published on addons.mozilla.org. Zen blocks unsigned add-ons by default, so local install uses either `about:debugging` temporary loading or a local profile with signature enforcement disabled (see [Install](#install)). Power mode additionally enables local experiment APIs for one profile. Read [Security](#security-and-limitations) before enabling it.

## What is actually implemented

### zen-shield (`zen-shield@neonbrowser.org`, MV2, `0.2.0`)

Rust core (`crates/zen-shield-core`) compiled to `wasm32-unknown-unknown`, called synchronously from the MV2 background page:

| Feature | Behaviour |
|---|---|
| **URL cleaner** | Strips known tracking parameters (`utm_*`, `fbclid`, `gclid`, etc.) and unwraps known redirectors. Host rules match only the exact domain or its subdomains; OAuth/SSO/payment/signed-URL paths are preserved. Copy Clean URL is in the link/page context menu. |
| **Tracker learner** | Shannon-entropy (`≥ 12 bits`) on cookie / `Set-Cookie` / query values, cross-site ETag re-identification (≥ 3 first-party sites), and per-domain `Allow` / `Block cookies` / `Block` / `Auto` controls. State is bounded (500 domains, 30-day expiry) and stored locally. Disabling "Learn trackers" stops learning only; existing rules remain enforced. |
| **LAN / DNS guard** | Blocks requests and WebSocket (`ws://`, `wss://`) connections from public pages to private/reserved IPv4/IPv6 targets, including IPv4-mapped, obfuscated `inet_aton` forms (`127.1`, `0x7f000001`, `017700000001`), and resolved DNS answers that point at private ranges. Main-frame navigations are checked when the browser reports a public initiator; direct address-bar navigation is allowed. Same-host local development is allowed. |
| **GPC** | Sends `Sec-GPC: 1`. |
| **Referer** | Trims cross-origin `Referer` to the origin; same-origin requests are untouched. |
| **Cookies** | Removes `Cookie` headers for cookie-blocked domains; tracks and strips `Set-Cookie` from learned tracker domains. |
| **Site data** | "Clear site data" and burn-on-close use `browser.browsingData.remove({hostnames:[host]}, {cookies, localStorage, indexedDB, serviceWorkers})`. Success is reported only when the browser call resolves. |
| **Cache** | `F9` (or header button) clears the HTTP cache and reloads the active HTTP(S) tab. |
| **Per-site pause** | Pause/resume the shield on the current host (subdomain-aware; resuming removes a matching parent rule). |
| **Failure behaviour** | If the WASM engine fails to start, requests pass through unchanged and the popup shows "Protection unavailable — Retry". WASM init is attempted for up to 2 s; requests never wait longer than that. |

**Not included (removed on purpose):** User-Agent / Client-Hints spoofing, canvas noise, and any injected content scripts. They caused site breakage and were weaker than they claimed. There is no ad-blocking list engine.

**LAN/DNS guard limits (read honestly):**
- It is a WebExtension `webRequest` filter, not a network sandbox.
- A DNS answer for a host that is not yet cached cannot block the *first* request: the guard waits at most **25 ms** for `browser.dns.resolve()` (single-flight per host), fails open, and blocks later requests once the answer is cached (positive answers 5 min / 300 s). Negative entries are cached 60 s. A timeout leaves the host unresolved.
- CNAME-cloaking detection uses a small built-in suffix list (best effort, not exhaustive).
- Host cache is in-memory and resets with the background page.

### zen-slim baseline (`zen-slim@neonbrowser.org`, MV2, `0.3.0`)

Pure WebExtension; permissions are only `tabs`, `alarms`, `storage`.

- **Manual:** "Freeze background tabs" discards eligible non-active tabs with `tabs.discard`. Skipped tabs: pinned (when protected), audible (when protected), already discarded, non-HTTP(S), and hosts on the "Always keep awake" allowlist (subdomain-aware).
- **Idle policy (off by default):** when enabled, a 5-minute alarm discards eligible background tabs inactive for N minutes (15–720, default 60). Uses `tabs.discard`, so the browser itself refuses to discard tabs that cannot be restored safely.
- **No memory numbers** in basic mode. It cannot measure system RAM or call Gecko's memory compactor.
- Config schema 2 with validation/clamping; unsaved popup edits are not overwritten by refreshes.

### zen-slim Power Companion (`zen-slim-power@neonbrowser.org`, MV2, `0.1.0`, optional)

A separate privileged addon + native messaging host (`zen-slim` binary run as `zen-slim-host`). Installed only via `scripts/zen-slim-power.py` for one explicit profile.

- Reads total browser process-tree PSS and system available RAM from `/proc` (Linux only) via the native host. **No URLs, titles, tab IDs, or page content are sent to the host or logged.**
- "Memory manager active" shows real values: browser PSS, available RAM, process count.
- **Pressure-only discarding:** a 60-second tick discards eligible tabs only when browser PSS exceeds the ceiling (default 1200 MiB) or available RAM is below the floor (default 2048 MiB), capped at 4 tabs/tick. It never discards on idle timers. Before acting it pulls the baseline's current `enabled`, pinned/audible protections and allowlist; if policy is unavailable or `enabled` is false it does nothing. Tabs marked as split view, Glance, Essentials, PiP, WebRTC, or dirty `beforeunload` are protected.
- "Compact memory" calls Gecko's `minimizeMemoryUsage()` (and drops an idle preloaded new-tab browser if present).
- If the experiment API, host, or binary is missing, the companion reports `connected:false` / `engine_unavailable`; the baseline popup stays in **Basic mode** (no fake numbers).
- Thresholds are stored in `powerConfig` and validated (finite positive numbers, clamped 64–1,048,576 MiB).

> Power mode does **not** work in ordinary signed add-ons: Gecko restricts `experiment_apis` to privileged addons or profiles with experiments enabled. The installer therefore writes two prefs (`extensions.experiments.enabled=true`, `xpinstall.signatures.required=false`) plus `extensions.autoDisableScopes=0` into the target profile's `user.js` inside a marked block, and `uninstall` removes exactly that block and the files it created.

## Install

### Requirements

- Zen Browser 1.28b (tested) or Firefox 115+ (MV2 support; PowerShell not applicable)
- Linux for **Power mode only** (`/proc`, native messaging)
- From a clone: Rust stable + `wasm32-unknown-unknown` target, Node.js ≥ 20.19, Python 3

### Build

```sh
bash scripts/package-shield.sh        # target + extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi
bash scripts/package-slim.sh          # extensions/zen-slim-ext/dist/zen-slim@neonbrowser.org.xpi
node scripts/bench-latency.mjs        # optional reproducible latency check
```

### Load in Zen

**A. Temporary (simplest, lasts until browser restart):**
1. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**
2. Pick `extensions/zen-shield-ext/manifest.json` and `extensions/zen-slim-ext/manifest.json` (built XPIs also load here).

**B. Persistent in a local profile (unsigned):**
1. Copy the XPI(s) into `<profile>/extensions/` (e.g. `zen-shield@neonbrowser.org.xpi`, `zen-slim@neonbrowser.org.xpi`).
2. Add both lines to `<profile>/user.js` and restart Zen:

   ```js
   user_pref("xpinstall.signatures.required", false);
   user_pref("extensions.autoDisableScopes", 0);
   ```

   `autoDisableScopes=0` is required: without it Zen sideloads locally copied XPIs as disabled (`userDisabled=true`). Both prefs weaken add-on signature enforcement for that whole profile — use a dedicated profile if that matters. Release-channel Firefox ignores them; Zen and Firefox ESR/Dev Edition/Nightly honour them.

### Optional: enable Power mode (opt-in, per profile)

```sh
cargo build --release --bin zen-slim
bash scripts/package-slim-power.sh
python3 scripts/zen-slim-power.py install --yes --profile-dir /path/to/zen-profile
# restart Zen; the baseline popup should now show "Memory manager active"
python3 scripts/zen-slim-power.py status --profile-dir /path/to/zen-profile
python3 scripts/zen-slim-power.py uninstall --profile-dir /path/to/zen-profile   # revert everything
```

`install` (requires `--yes`) copies the host binary to `~/.local/libexec/zen-slim-host` (`--libexec-dir`), writes `~/.mozilla/native-messaging-hosts/zen_slim_host.json` (`--host-dir`), copies the power XPI into `<profile>/extensions/`, and appends a marked block to `<profile>/user.js`:

```js
// >>> zen-slim-power managed begin
user_pref("extensions.experiments.enabled", true);
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.autoDisableScopes", 0);
// <<< zen-slim-power managed end
```

The command prints a security warning. `uninstall` removes the manifest, host binary, XPI, and only the marked pref block (unrelated `user.js` lines are preserved). Restart Zen after install or uninstall. Install is idempotent and rolls back on failure; the default profile is never guessed — `--profile-dir` is required.

## UI

Both popups use the same zero-framework 360 px design system: light/dark via `prefers-color-scheme`, WCAG AA tokens, visible focus rings, ≥ 32 px targets, `aria-live` status footer, inline error/retry states, and no polling that steals focus. Shield has header status pill, site card (Pause/Resume, Clear site data with inline confirmation), real stat tiles, protections, and per-domain rules. Slim has mode pill, real tab counts, freeze/compact buttons (compact only when Power is connected), settings with explicit Save, and real memory tiles + gauge only in Power mode.

## Verify

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace                 # 60 Rust tests (core + wasm + zen-slim)
npm ci && npm run lint && npm test     # ESLint + 132 Node tests (node --test)
bash scripts/package-shield.sh && bash scripts/package-slim.sh && bash scripts/package-slim-power.sh
bash scripts/check-sizes.sh            # WASM ≤ 230 KiB, zen-slim release ≤ 3 MiB
python3 scripts/smoke-zen.py --power   # headless Zen: loads all 3 XPIs, checks active + no JS errors
node scripts/bench-latency.mjs         # reproducible WASM roundtrip latency (p50/p95)
```

`scripts/smoke-zen.py` uses a temporary HOME/profile, writes the unsigned/experiment prefs, launches headless `zen-browser` (or `--browser firefox`, ESR/Dev/Nightly), then asserts in `extensions.json` that each addon is `active:true` with no disabled/manifest error and scans the browser log for extension JS errors. CI runs it with Firefox ESR.

### Measured sizes

- `zen_shield.wasm`: **210.2 KiB** raw (215,214 bytes); `zen-shield` XPI: **~104 KiB** (106,903 bytes)
- `zen-slim` XPI: **~13 KiB** (12,808 bytes); `zen-slim-power` XPI: **~9 KiB** (9,330 bytes)
- `zen-slim` release binary (also native host): **~0.80 MiB** (838,872 bytes)

### Latency (example local run, machine-dependent)

`node scripts/bench-latency.mjs --n 500` on the dev machine:

| payload | avg | p50 | p95 |
|---|---:|---:|---:|
| `on_before_request` | 24.8 µs | 22.3 µs | 29.9 µs |
| `on_before_send_headers` | 21.0 µs | 19.1 µs | 27.8 µs |

These cover the JSON encode → copy into WASM → `shield_call` → decode path, not network time. The old README figure "11.89 µs/req" had no harness and has been removed. Run the script on your machine for your numbers.

### Memory benchmark

`python3 scripts/benchmark-zen.py` is an optional, long-running local A/B script: stock Zen 1.28b vs a profile with the `balanced` preset, shield, and slim, on identical synthetic scenarios (`idle`, `churn`, `mixed`, `privacy`). It uses isolated temp profiles and temp `HOME`/`--host-manifest-dir`, so it does not touch your real profile. Results are local observations for a whole configured profile, not a causal measurement of either extension; the earlier README table was removed because its setup was confounded (preset + extensions vs stock, single run, mismatched windows). If you publish numbers, report the script output, machine, sample count, and windows.

## Repository layout

```text
crates/zen-shield-core/   Rust core engine (#![forbid(unsafe_code)], no regex crate) + unit tests
crates/zen-shield-wasm/   Minimal alloc/dealloc/shield_call WASM ABI over JSON
crates/zen-slim/          CLI, profile presets, /proc PSS reader, native messaging host
extensions/zen-shield-ext/        MV2 shield extension (background.js, wasm_bridge.js, popup.*)
extensions/zen-slim-ext/          MV2 baseline slim extension (no experiment APIs)
extensions/zen-slim-power-ext/    MV2 power companion (experiment API + nativeMessaging)
scripts/                  Packaging, size check, smoke test, power installer, benchmarks
tests/js/                 Node --test suite + VM harness + QA_MATRIX.md
docs/                     Architecture and security notes
```

More detail: [docs/ZEN_SHIELD_ARCHITECTURE.md](docs/ZEN_SHIELD_ARCHITECTURE.md) · security posture: [SECURITY.md](SECURITY.md) · development: [CONTRIBUTING.md](CONTRIBUTING.md).

## Security and limitations

- All filtering runs locally; the only network helper is `browser.dns.resolve()` for hostnames the browser requests. No analytics, no remote config.
- Shield permissions: `webRequest`, `webRequestBlocking`, `dns`, `tabs`, `storage`, `browsingData`, `clipboardWrite` (Copy Clean URL), `contextMenus`, `<all_urls>` (required for WebRequest). It does not register content scripts.
- Heuristic state stores domains/timestamps locally (≤ 500 domains, 30-day expiry); no page URLs or history are stored. Config is stored in `browser.storage.local`.
- The LAN/DNS guard fails open on unresolved hosts and timeouts as described above; do not treat it as a firewall.
- Zen-slim Power mode weakens add-on signature enforcement for that profile and enables local experiment APIs. The native host runs with your user privileges, reads `/proc` for process-tree PSS/available RAM only, and accepts messages only from the power addon ID. Only install it from this repository's script and review the script first.
- The URL/tracker rules are heuristics. Some tracking parameters may be missed and a few sites may need pausing (per-site Pause restores original behaviour for that host).
- Unsigned local XPIs cannot be installed persistently in release Firefox without disabling signatures; no signed build is provided here.

Report vulnerabilities privately per [SECURITY.md](SECURITY.md). License: [Apache-2.0](LICENSE).
