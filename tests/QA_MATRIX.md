# QA Matrix

Run everything with `PATH=/usr/bin:$PATH` (the local linker wrapper issue).

## Commands

- `cargo fmt --all -- --check`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo test --workspace` — core + WASM ABI tests
- `npm ci && npm run lint && npm test` — Node VM harness tests
- `bash scripts/package-shield.sh` — builds WASM and writes the shield XPI
- `bash scripts/check-sizes.sh` — WASM ≤ 230 KiB, reports XPI size
- `python3 scripts/smoke-zen.py` — headless Zen smoke (or `--browser firefox` ESR)
- `node scripts/bench-latency.mjs --n 500 --json` — reproducible latency numbers
- `npm run charts && npm run visuals` — regenerate chart and popup assets

## Coverage map (shield)

| Requirement | Automated coverage | Notes / manual check |
|---|---|---|
| URL param stripping + redirect unwrap + OAuth/SSO/payment bypass | Rust `url_cleaner` tests + JS background tests | `cargo test -p zen-shield-core` |
| Granular toggles (URL/learning/LAN/GPC/referer/cookie protection) honored in core + UI | Rust config tests + JS `shield-background`/`shield-popup` | Toggle sub-options disable when parent off |
| Tracker learning persistence, thresholds 2–5, strict block | Rust heuristic tests + JS background snapshot/promotion tests | Corrupt snapshots recovered |
| LAN/private IP/DNS rebinding/CNAME guards, main-frame initiator, ws | Rust `lan_guard` tests + JS DNS single-flight/fail-open tests | First-seen DNS miss fails open at `dns_timeout_ms` |
| DNS sub-guard skip when both rebinding and CNAME off | JS `shield-background` test | No `dns.resolve`/timer work |
| GPC + origin-only Referer trim + cookieblock | Rust header/engine tests + JS pipeline tests | Stats only on real mutations |
| Allowlist suffix matching + pause/resume ancestor removal | Rust engine tests + JS background tests | |
| Site wipe only target host, errors reported honestly | JS background tests + Zen probe | Valid `browsingData.remove({hostnames})` API |
| Burn-on-close, clear cache, copy clean URL | JS background tests + real-browser check | |
| Config schema 3 validation, migration, clamp, resetConfig, hostile types | JS `shield-background` tests | |
| Popup: Overview/Settings tabs, every control wired, disabled reasons, reset confirm, a11y/no inline scripts/no polling | JS `shield-popup` tests + static checks | Regenerate screenshots with `npm run visuals` |
| WASM ABI bounds/free/parse failures | Rust wasm tests + JS `shield-wasm-bridge` tests | |
| Manifest permissions/CSP/no content scripts/no slim refs | JS `repo-hygiene` tests | |
| Packaging, sizes, latency JSON, charts, smoke | JS `repo-hygiene` + scripts | CI runs all |
| Real-browser E2E | `scripts/smoke-zen.py` (+ future E2E script) | Zen 1.28b / Firefox ESR |
