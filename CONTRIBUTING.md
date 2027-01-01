# Contributing

Thank you for improving **zen-shield**!

## Development setup

Requirements:
- Rust stable with `rustfmt`, `clippy` and the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- Node.js ≥ 20.19 (JS tests, ESLint, web-ext lint, visual/chart generators)
- Python 3 (packaging, headless smoke and E2E tests)
- Chromium or Chrome for `npm run visuals` (`CHROMIUM_PATH` overrides `/usr/bin/chromium`)
- Zen Browser and/or Firefox ESR for smoke/E2E tests

```sh
npm ci
```

`node_modules/` is gitignored; commit `package-lock.json` when changing dev dependencies.

## Common commands

```sh
# Rust
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# JS / extension
npm run lint            # ESLint: extensions, tests/js, scripts/*.mjs
npm run lint:ext        # web-ext lint on extensions/zen-shield-ext (ignores dist/ and wasm)
npm test                # Node --test VM harness suite

# Build and check
bash scripts/package-shield.sh
bash scripts/check-sizes.sh
python3 -m py_compile scripts/*.py
bash -n scripts/*.sh
node scripts/bench-latency.mjs --n 1000 --json > docs/benchmarks/latency.json

# Real-browser checks
python3 scripts/smoke-zen.py                     # headless Zen (or --browser firefox ESR)
python3 scripts/smoke-zen.py --browser firefox
python3 scripts/e2e-zen.py --browser zen-browser
python3 scripts/e2e-zen.py --browser firefox
python3 scripts/e2e-zen.py --browser firefox --only url-cleaning   # subset filter

# Docs/visual assets
npm run charts
npm run visuals
```

`scripts/smoke-zen.py` sideloads the packaged XPI into a throwaway HOME/profile with `xpinstall.signatures.required=false` + `extensions.autoDisableScopes=0`, launches headless Zen/Firefox, checks `extensions.json` (active, not disabled) and scans the log for extension JS errors. Release-channel Firefox ignores the signature pref; use ESR/Developer Edition/Nightly or Zen.

`scripts/e2e-zen.py` drives the real extension over Marionette in a throwaway profile with a local HTTP server (URL cleaning, headers, pause/allowlist, main-frame Block, LAN redirects, learning/persistence, resets, settings export/import, site wipe/burn, WASM failure fail-open, diagnostics privacy). It exits non-zero on any failure and always cleans up processes/ports; pass `--keep` to inspect the temp profile.

## Local install

- **Temporary:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → `extensions/zen-shield-ext/manifest.json` or the built XPI.
- **Persistent local profile:** copy `extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi` to `<profile>/extensions/` and add to `<profile>/user.js`:
  ```js
  user_pref("xpinstall.signatures.required", false);
  user_pref("extensions.autoDisableScopes", 0);
  ```
  Restart the browser. This weakens signature enforcement for that profile; use a dedicated profile if needed. No signed build is published in this repo.

## AMO notes

- Keep `browser_specific_settings.gecko.data_collection_permissions.required` at `["none"]` and the strict CSP in `manifest.json`.
- `npm run lint:ext` must report zero errors and zero warnings. It runs `web-ext lint --source-dir extensions/zen-shield-ext --ignore-files dist/** zen_shield.wasm`; build the WASM with `scripts/package-shield.sh` before linting a full source tree if needed.
- Unlisted signing uses your own AMO API credentials (never commit keys):
  ```sh
  npx web-ext sign --source-dir extensions/zen-shield-ext --artifacts-dir web-ext-artifacts \
    --ignore-files 'dist/**' --channel=unlisted --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"
  ```
- WASM builds are reproducible from the pinned `Cargo.lock` via `scripts/package-shield.sh`; include `Cargo.toml`, `Cargo.lock` and `crates/` in any source submission.

## Benchmarks

- `node scripts/bench-latency.mjs` measures the synchronous `shieldCallSync` WASM roundtrip over six cases (`on_before_request` clean tracking URL with `is_main_frame:true`/GET, plain allow, before-send-headers, headers-received, `clean_url`, DNS rebinding block), reporting avg/p50/p95 in µs. `--json` emits `{meta:{n,wasm_bytes,node},cases:[...]}`. It fails on malformed WASM responses and uses a generous 5 ms p95 sanity threshold.
- `npm run charts` turns `docs/benchmarks/latency.json` plus built artifact sizes into the SVG charts in `docs/assets/`.
- `npm run visuals` screenshots the real popup with a mocked `browser` API and composes `docs/assets/showcase.png`. Re-run after popup changes.

## Guidelines

1. **Keep `zen-shield-core` pure and lean:** avoid heavy dependencies (especially `regex`); keep browser glue in `extensions/zen-shield-ext/`.
2. **Safety invariants:** `zen-shield-core` enforces `#![forbid(unsafe_code)]`; `zen-shield-wasm` restricts `unsafe` strictly to its 3-function linear-memory ABI module with `// SAFETY:` comments. WASM stays ≤ 230 KiB.
3. **Honest privacy claims:** no telemetry, no remote config, no content scripts, no spoofing features, no unproven detection claims. If you add a setting, wire it through core/background/popup and test both states.
4. **Regression tests for every rule change:** URL cleaning, First-Party Sets, CNAME suffixes, LAN guard rules, snapshot validation/TTL and config migrations should include tests proving both protection and non-breakage (OAuth/SSO/payment/local dev).
5. **Never break the popup design system:** zero-framework HTML/CSS/JS + SVG, unified light/dark tokens, WCAG AA contrast, focus-visible, no polling, 360 px layout with sticky header/tabs in a 600 px max-height popup.
6. **Keep CI single-product:** all jobs target `zen-shield` only; artifacts are the WASM engine and shield XPI.
7. **Reproducible benchmarks only:** run `node scripts/bench-latency.mjs --n 1000 --json` and report machine + methodology with any latency claim.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
