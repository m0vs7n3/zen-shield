# Contributing

Thank you for improving **zen-shield**!

## Development setup

Requirements:
- Rust stable with `rustfmt`, `clippy` and the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- Node.js ≥ 20.19 (JS tests, ESLint, visual/chart generators)
- Python 3 (packaging and headless smoke test)
- Chromium or Chrome for `npm run visuals` (`CHROMIUM_PATH` overrides `/usr/bin/chromium`)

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

# JS
npm run lint
npm run lint:ext        # web-ext lint on the extension source
npm test

# Build and check
bash scripts/package-shield.sh
bash scripts/check-sizes.sh
node scripts/bench-latency.mjs --n 500 --json
python3 scripts/smoke-zen.py            # headless Zen (or --browser firefox ESR)
python3 scripts/smoke-zen.py --browser firefox

# Docs/visual assets
npm run charts
npm run visuals
```

`scripts/smoke-zen.py` sideloads the packaged XPI into a throwaway HOME/profile with `xpinstall.signatures.required=false` + `extensions.autoDisableScopes=0`, launches headless Zen/Firefox, checks `extensions.json` (active, not disabled) and scans the log for extension JS errors. Release-channel Firefox ignores the signature pref; use ESR/Developer Edition/Nightly or Zen.

## Local install

- **Temporary:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → `extensions/zen-shield-ext/manifest.json` or the built XPI.
- **Persistent local profile:** copy `extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi` to `<profile>/extensions/` and add to `<profile>/user.js`:
  ```js
  user_pref("xpinstall.signatures.required", false);
  user_pref("extensions.autoDisableScopes", 0);
  ```
  Restart the browser. This weakens signature enforcement for that profile; use a dedicated profile if needed. No signed build is published in this repo.

## Benchmarks

- `node scripts/bench-latency.mjs` measures the synchronous `shieldCallSync` WASM roundtrip over six cases (`on_before_request` clean URL, plain allow, before-send-headers, headers-received, `clean_url`, DNS rebinding block), reporting avg/p50/p95 in µs. `--json` emits `{meta:{n,wasm_bytes,node},cases:[...]}`. It fails on malformed WASM responses and uses a generous 5 ms p95 sanity threshold.
- `npm run charts` turns `docs/benchmarks/latency.json` plus built artifact sizes into the SVG charts in `docs/assets/`.
- `npm run visuals` screenshots the real popup with a mocked `browser` API and composes `docs/assets/showcase.png`.

## Guidelines

1. **Keep `zen-shield-core` pure and lean:** avoid heavy dependencies (especially `regex`); keep browser glue in `extensions/zen-shield-ext/`.
2. **Safety invariants:** `zen-shield-core` enforces `#![forbid(unsafe_code)]`; `zen-shield-wasm` restricts `unsafe` strictly to its 3-function linear-memory ABI module with `// SAFETY:` comments.
3. **Honest privacy claims:** no telemetry, no remote config, no content scripts, no spoofing features. If you add a setting, wire it through core/background/popup and test both states.
4. **Regression tests for every rule change:** URL cleaning, First-Party Sets, CNAME suffixes, LAN guard rules and config migrations should include tests proving both protection and non-breakage (OAuth/SSO/payment/local dev).
5. **Never break the popup design system:** zero-framework HTML/CSS/JS + SVG, unified light/dark tokens, WCAG AA contrast, focus-visible, no polling.
6. **Reproducible benchmarks only:** run `node scripts/bench-latency.mjs --n 500 --json` and report machine + methodology with any latency claim.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
