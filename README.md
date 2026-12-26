<div align="center">
  <img src="extensions/zen-shield-ext/icon.svg" width="64" height="64" alt="zen-shield icon" />
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="extensions/zen-slim-ext/icon.svg" width="64" height="64" alt="zen-slim icon" />

  <h1>zen-shield &amp; zen-slim</h1>
  <p>
    <strong>Ultra-light Rust-WASM privacy &amp; security engine + zero-sacrifice Gecko RAM optimizer suite for Zen Browser.</strong>
  </p>

  <p>
    <a href="https://github.com/m0vs7n3/zen-shield/actions/workflows/ci.yml"><img src="https://github.com/m0vs7n3/zen-shield/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-10b981.svg" alt="Apache-2.0 License" /></a>
    <img src="https://img.shields.io/badge/unsafe-forbid%20in%20core-38bdf8.svg" alt="Rust forbid(unsafe_code)" />
    <img src="https://img.shields.io/badge/WASM-207%20KiB-06b6d4.svg" alt="WASM 207 KiB" />
    <img src="https://img.shields.io/badge/latency-~12%20%C2%B5s%2Freq-10b981.svg" alt="~12 us/req" />
    <img src="https://img.shields.io/badge/Zen%20Browser-1.28b%2B-6366f1.svg" alt="Zen Browser" />
  </p>
</div>

<p align="center">
  Keep <strong>100% of real Zen Browser</strong> — vertical tabs, Workspaces, Glance, Split View, Sync, Extensions, and Widevine DRM — while replacing bloated legacy privacy extensions with a single <strong>Rust → WebAssembly</strong> pipeline and reclaiming hundreds of MiB of real Linux PSS without losing your tabs.
</p>

<div align="center">
  <img src="docs/assets/zen-shield-popup.png" width="300" alt="zen-shield popup UI" />
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/assets/zen-slim-popup.png" width="290" alt="zen-slim popup UI" />
</div>

---

## What's Inside

### 1. `zen-shield` — Rust-WASM Privacy & Security Engine (`92.9 KiB` `.xpi`)

A single-pipeline `wasm32-unknown-unknown` engine (`207.3 KiB` raw `.wasm`, **`11.89 µs/req`** average full JS↔WASM roundtrip) that genuinely upgrades six legacy privacy extensions — plus native Gecko C++ hardening — while leaving must-have tools (ad blocker, password manager, VPN, email aliases) untouched:

- **Adaptive Heuristic Tracker Learner** *(upgraded Privacy Badger)* — zero multi-MB static JSON lists; Shannon-entropy (`>= 12 bits`) scoring on `Cookie`, `Set-Cookie`, and query IDs; cross-site `ETag` / `If-None-Match` re-identification across `>= 3` distinct eTLD+1 sites; curated First-Party Sets (`youtube.com`/`ytimg.com`, `github.com`/`githubusercontent.com`, etc.); 3-state `A | C | B` domain controls; bounded LRU storage.
- **LAN, IPv6, WebSocket & DNS-Rebinding Guard** *(upgraded Port Authority)* — blocks public-to-private requests targeting IPv4, IPv6, IPv4-mapped (`::ffff:127.*`), obfuscated integer/hex/octal literals, and `ws://`/`wss://`; checks resolved IPs and CNAMEs (ThreatMetrix & hidden analytics cloaking) via a shared 60 s TTL LRU `browser.dns.resolve()` cache; allows local dev (`127.0.0.1` → `127.0.0.1`).
- **Smart URL & Redirect Sanitizer** *(upgraded ClearURLs)* — zero-regex Rust parser stripping universal and site-specific tracking parameters (`utm_*`, `fbclid`, `gclid`, `si`, `mc_cid`, Amazon `/ref=`, etc.) and unwrapping redirectors (`google.com/url`, etc.) with strict **OAuth / SSO / payment / signed-URL bypass guards** plus a background-context **Copy Clean URL** menu action.
- **Header, Referer & User-Agent Shield** *(upgraded UA Switcher)* — 7 modern UA profiles with aligned `Sec-CH-UA*` headers, subresource UA inheritance, dynamic `document_start` `navigator.userAgent` consistency (0 content scripts registered by default), `Sec-GPC: 1`, and origin-only cross-origin `Referer` trimming.
- **Site Data & Cache Surgeon** *(upgraded Clear Cache)* — `F9` cache clear & reload, per-origin deep wipe (`cookies`, `localStorage`, `indexedDB`, `serviceWorkers`), and burn-on-tab-close domains.
- **Native-First Anti-Fingerprinting** *(upgraded CanvasBlocker)* — configures Zen's zero-overhead C++ `privacy.fingerprintingProtection` (`+CanvasRandomization,-CSSPrefersColorScheme,-JSDateTimeUTC`, keeping dark mode, real timezone, and WebGL intact) plus optional per-site session-seeded canvas noise (off by default).

### 2. `zen-slim` — Zero-Sacrifice RAM Optimizer (`12.1 KiB` `.xpi` + Rust CLI)

A privileged Gecko Experiment API (`zenSlimEngine`) paired with a tiny Rust Native Messaging host (`~1.1 MiB` PSS) that reads true Linux `/proc/<pid>/smaps_rollup` PSS per tab via `BrowsingContext.currentWindowGlobal.osPid`:

- **Stage 1 — Zero-Loss Compaction:** invokes Gecko's `minimizeMemoryUsage()` (`~130–150 ms`) and drops preloaded hidden new-tab browsers with **zero tabs discarded**.
- **Stage 2 — Surgical Heaviest-First Discard:** when over the hard PSS ceiling or under memory pressure, discards idle background tabs starting with hidden workspaces and the single heaviest PIDs first — strictly protecting split views, Glance, Essentials, pinned tabs, PiP, WebRTC calls, audible tabs, and dirty `beforeunload` forms.
- **Reversible `user.js` Presets:** `balanced` and `aggressive` profiles with automatic backup (`user.js.zen-slim.bak`) and 1-command `zen-slim revert`.
- **Zero-Framework Dark Popup:** live RAM headroom gauge bar, proportional per-tab PSS bars, `Auto` toggle, and collapsible **Thresholds & Idle Policy** drawer.

---

## Why `zen-shield` Beats Bundling Legacy Extensions

| Predecessor | Weakness Addressed | `zen-shield` Upgrade |
|---|---|---|
| Privacy Badger | Multi-MB static JSON lists in JS heap; async listener races | Zero static JSON; live TTL-cached CNAME uncloaking; `ETag` + query-ID + cookie entropy learner with bounded LRU |
| Port Authority | Regex-only IPv4 check; uncached per-request storage/DNS lookup | IPv4, IPv6, IPv4-mapped, obfuscated IPs, `ws://`/`wss://`, same-origin & cross-origin DNS-rebinding guard, shared 60 s LRU cache |
| ClearURLs | Heavy bundled UI libs (FontAwesome, jQuery, Bootstrap, DataTables) | Zero-regex Rust parser (`~11.9 µs/req` roundtrip) with strict OAuth/SSO/payment bypass guards |
| User-Agent Switcher | Hundreds of legacy JSON files; mismatched client hints | 7 curated modern profiles, `Sec-CH-UA*` alignment, dynamic `document_start` injection only when overridden |
| CanvasBlocker | Always-on JS prototype patching breaks WebGL & stands out | Native C++ `privacy.fingerprintingProtection` + opt-in per-site session-seeded canvas noise |
| Clear Cache | Global clear only | `F9` cache clear, per-origin deep wipe, and burn-on-tab-close list |

---

## Architecture

```mermaid
flowchart LR
    Req["webRequest.onBeforeRequest (http/https/ws/wss)"] --> W1["WASM: lan_guard + heuristic block + url_cleaner"]
    W1 -->|private / WS / tracker block| Cancel["cancel: true"]
    W1 -->|tracking params / redirect| Redir["redirectUrl"]
    W1 -->|public hostname subresource| DNS["60s TTL LRU browser.dns.resolve()"]
    DNS --> W2["WASM: DNS rebinding + CNAME cloaking"]
    W2 -->|private IP / cloaked CNAME| Cancel
    W2 -->|ok| Send["webRequest.onBeforeSendHeaders"]
    Send --> W3["WASM: Sec-GPC + UA/Sec-CH-UA + Referer trim + Cookie/ETag"]
    W3 --> Recv["webRequest.onHeadersReceived"]
    Recv --> W4["WASM: Set-Cookie + ETag + cookieblock strip"]
```

Deep dive: [docs/ZEN_SHIELD_ARCHITECTURE.md](docs/ZEN_SHIELD_ARCHITECTURE.md).

---

## Live Benchmarks (Zen `1.28b`, Linux, `SwapPss = 0.0` across all runs)

Reproduce anytime with `python3 scripts/benchmark-zen.py` (uses isolated temp profiles and sequential runs):

| Scenario | Build | Total (PSS+Swap) | USS | RSS | Procs | CPU % | Delta vs Stock |
|---|---|---:|---:|---:|---:|---:|---:|
| `idle` (1 blank tab, `t=20s`) | Stock Zen `1.28b` | 652.3 MiB | 542.6 MiB | 1,325.6 MiB | 13 | 43.4%* | baseline |
| `idle` | **Our Build** | **601.7 MiB** | **497.8 MiB** | **1,079.6 MiB** | **11** | **61.2%*** | **−50.6 MiB (−7.8%)** |
| `churn` (10 × 60 MiB transient + 20 MiB retained) | Stock Zen `1.28b` | 1,093.5 MiB | 971.5 MiB | 2,121.3 MiB | 14 | 9.2% | baseline |
| `churn` (**`0` tabs discarded**) | **Our Build** | **898.4 MiB** | **787.8 MiB** | **1,465.8 MiB** | **9** | **4.2%** | **−195.1 MiB (−17.8%)** |
| `mixed` (2 × 220 MiB heavy + 8 × 15 MiB light) | Stock Zen `1.28b` | 1,408.1 MiB | 1,286.5 MiB | 2,431.8 MiB | 14 | 9.1% | baseline |
| `mixed` (`1` surgical discard + minimize) | **Our Build** | **1,220.1 MiB** | **1,109.7 MiB** | **1,786.7 MiB** | **9** | **6.7%** | **−188.0 MiB (−13.4%)** |
| `privacy` (dirty URL, redirect, LAN/WS scan, 4-site tracker) | Stock Zen `1.28b` | 735.6 MiB | 610.9 MiB | 2,020.5 MiB | 20 | 0.0% | baseline |
| `privacy` | **Our Build** | **653.9 MiB** | **532.5 MiB** | **1,647.1 MiB** | **17** | **0.3%** | **−81.6 MiB (−11.1%)** |

*\*`idle` was sampled at `t=20s` while first-run startup tasks were still settling.*

**Privacy Enforcement (`privacy` scenario):**

| Check | Stock Zen `1.28b` | Our Build (`zen-shield`) |
|---|---|---|
| Tracking params stripped (`utm_source`/`fbclid`) | FAIL | **PASS** |
| Redirector unwrapped (`google.com/url`) | FAIL | **PASS** |
| LAN/WebSocket port-scan hits reaching `127.0.0.1` | 2 (leaked) | **0 (blocked)** |
| `Sec-GPC: 1` requests sent *(native in Zen `1.28b`)* | 21 | **24** |
| Site-4 tracker `Referer` header | `http://site4.test/` | **`""` (cookieblocked)** |

Real-world profile consolidation replaced **12** redundant/overlapping extensions (**29 → 17**, **92.1 → 56.7 MiB** on disk, **−23.6+ MiB `WebExtensions` PSS** against pre-`zen-shield` baseline while keeping all essential tools active).

---

## Quick Start

### Build from Source

Prerequisites: Rust (stable) with `wasm32-unknown-unknown` (`rustup target add wasm32-unknown-unknown`) and Python 3.

```sh
# 1. Build zen-shield (.wasm + .xpi)
./scripts/package-shield.sh

# 2. Build zen-slim (.xpi + release binary)
./scripts/package-ext.sh
cargo build --release --bin zen-slim
install -Dm755 target/release/zen-slim ~/.local/bin/zen-slim
```

### Apply, Monitor & Revert

```sh
# Read-only audit of your Zen profile preferences and extension footprint
zen-slim audit

# Preview exact user.js changes (no files touched)
zen-slim apply --preset balanced --with-extension --with-shield --dry-run

# Apply preset + install both extensions + register native host
zen-slim apply --preset balanced --with-extension --with-shield

# Restart Zen twice on first sideload so Gecko activates both XPIs, then monitor live PSS
zen-slim top --watch 2

# Fully revert user.js and remove both extensions anytime
zen-slim revert
```

*(Prebuilt `.xpi` files are also attached to [GitHub Releases](https://github.com/m0vs7n3/zen-shield/releases).)*

---

## Reuse `zen-shield-core` in Your Own Rust Project

`crates/zen-shield-core` has zero browser dependencies, zero `regex` crate, and `#![forbid(unsafe_code)]`:

```rust
use zen_shield_core::url_cleaner::clean_url;
use zen_shield_core::lan_guard::check_literal_request;

let cleaned = clean_url("https://example.com/post?utm_source=x&fbclid=y&page=2");
assert_eq!(cleaned.cleaned_url, "https://example.com/post?page=2");

assert!(check_literal_request("https://evil.example/", "ws://127.0.0.1:9222/").is_some());
```

---

## Contributing & Security

- Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
- Report security issues privately — see [SECURITY.md](SECURITY.md).
- Licensed under the [Apache License 2.0](LICENSE).
