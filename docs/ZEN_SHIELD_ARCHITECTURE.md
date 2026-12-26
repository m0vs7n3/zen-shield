# `zen-shield` Architecture

`zen-shield` is a modular, open-source (Apache-2.0) privacy and security engine
written in Rust, compiled to WebAssembly (`wasm32-unknown-unknown`), and shipped
as a tiny MV2 WebExtension paired with native Gecko/Zen C++ hardening.

It replaces six bloated or outdated extensions (**Privacy Badger**, **Port
Authority**, **ClearURLs**, **User-Agent Switcher**, **Clear Cache**, and
**CanvasBlocker**) plus redundant single-purpose utilities with one
single-pipeline Rust-WASM engine while leaving must-have tools (such as your ad
blocker, password manager, VPN, and email-alias extensions) untouched.

## Crate Layout

```text
crates/zen-shield-core/   # Pure Rust library (#![forbid(unsafe_code)], zero regex crate)
  src/
    etld.rs               # Host/origin parsing, compact eTLD+1, curated First-Party Sets
    lan_guard.rs          # IPv4/IPv6/IPv4-mapped/obfuscated + WS + DNS-rebinding + CNAME guard
    url_cleaner.rs        # Tracking param stripping, redirect unwrapping, OAuth/SSO bypass
    heuristic.rs          # Shannon-entropy Cookie/Set-Cookie/query/ETag 3-site learner (bounded LRU)
    headers.rs            # Curated modern UA profiles, Sec-CH-UA*, Sec-GPC: 1, Referer trim
    engine.rs             # Unified ShieldEngine request pipeline & stats
crates/zen-shield-wasm/   # Minimal cdylib ABI (alloc, dealloc, shield_call)
extensions/zen-shield-ext/
  manifest.json           # MV2 with 'wasm-unsafe-eval', zero static <all_urls> content scripts
  icon.svg                # Bespoke vector toolbar emblem
  wasm_bridge.js          # Synchronous JS <-> WASM JSON bridge
  background.js           # Consolidated webRequest pipeline + TTL LRU DNS cache + dynamic CS
  popup.{html,css,js}     # Zero-framework matte dark popup with 3-state A/C/B domain controls
```

## Request Pipeline

```mermaid
flowchart LR
    Req["webRequest.onBeforeRequest (http/https/ws/wss)"] --> W1["WASM: lan_guard + heuristic block + url_cleaner"]
    W1 -->|literal private / WS / heuristic block| Cancel["cancel: true"]
    W1 -->|main_frame tracking params / redirect| Redir["redirectUrl"]
    W1 -->|public hostname subresource| DNS["TTL LRU browser.dns.resolve() (60s)"]
    DNS --> W2["WASM: DNS rebinding + CNAME cloaking"]
    W2 -->|private IP / cloaked CNAME| Cancel
    W2 -->|ok| Send["webRequest.onBeforeSendHeaders"]
    Send --> W3["WASM: Sec-GPC + UA/Sec-CH-UA + Referer trim + Cookie entropy + ETag"]
    W3 --> Recv["webRequest.onHeadersReceived"]
    Recv --> W4["WASM: Set-Cookie entropy + ETag re-ID + cookieblock strip"]
```

## Why This Beats Bundling Existing Extensions

| Predecessor | Weakness Addressed | `zen-shield` Upgrade |
|---|---|---|
| Privacy Badger | Multi-MB static JSON lists (`cname_domains.json`, `seed.json`) in JS heap; sync/async listener race | Zero static JSON bloat; live TTL-cached CNAME uncloaking; cross-site `ETag` + `If-None-Match` + query-ID + cookie entropy learner in Rust with bounded LRU |
| Port Authority | Regex-only IPv4 check (misses IPv6, WebSockets & DNS rebinding); uncached storage/DNS lookup per request | IPv4, IPv6, IPv4-mapped, obfuscated integer/hex/octal IPs, `ws://`/`wss://` protection, same-origin & cross-origin DNS-rebinding inspection, and shared in-memory TTL LRU DNS cache |
| ClearURLs | Heavy bundled UI libraries (FontAwesome, jQuery, Bootstrap, DataTables) | Zero-regex Rust parser (`~11.9 µs/req` full JS↔WASM roundtrip) with explicit OAuth/SSO/payment/signed-URL bypass guards |
| User-Agent Switcher | Hundreds of legacy JSON files; mismatched client hints | 7 curated modern profiles with `Sec-CH-UA*` alignment, subresource UA inheritance, and dynamic `browser.contentScripts.register()` `document_start` consistency (0 scripts registered by default) |
| CanvasBlocker | Always-on JS prototype tampering breaks WebGL/captchas and stands out | Native Zen C++ `privacy.fingerprintingProtection` (`+CanvasRandomization,-CSSPrefersColorScheme,-JSDateTimeUTC`) + opt-in per-site session-seeded canvas noise (off by default) |
| Clear Cache | Global cache clear only | `F9` cache clear, per-origin deep wipe (`cookies`, `localStorage`, `indexedDB`, `serviceWorkers`), and burn-on-tab-close list |

## Threat Model & Safety Guarantees

- **Zero remote telemetry:** all heuristics, DNS checks, and URL rules run locally in-process inside the WASM sandbox.
- **No unsafe code in core:** `zen-shield-core` and `zen-slim` use `#![forbid(unsafe_code)]`; `zen-shield-wasm` uses `#![deny(unsafe_code)]` with only the 3-function linear-memory ABI inside `mod ffi`.
- **Cold-boot safe:** `webRequest` listeners are registered synchronously at startup and queue early requests on `bootstrapPromise` until WASM finishes initializing; once warm, the hot path is synchronous with zero Promise overhead.
- **Fail-safe bypasses:** OAuth/SSO/payment/webhook paths and signed URLs are never rewritten; same-origin and private-origin local dev traffic is never blocked by the LAN guard; First-Party Sets prevent breaking CDNs (`youtube.com`/`ytimg.com`, `github.com`/`githubusercontent.com`, etc.).
- **Bounded memory:** `HeuristicLearner` caps domain records at 4,096 and ETag entries at 2,048; the DNS cache caps at 2,048 entries with a 60-second TTL.
- **Compact artifacts:** `zen_shield.wasm` compiles to **`207.3 KiB`** raw; `zen-shield@neonbrowser.org.xpi` packages to **`92.9 KiB`**.

## Build & Verify

```sh
./scripts/package-shield.sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md). Keep `zen-shield-core` free of heavy
dependencies (especially `regex`) and browser APIs. Every new URL rule,
First-Party Set, or CNAME suffix should include a unit test and a regression
check ensuring OAuth and local dev workflows stay intact.
