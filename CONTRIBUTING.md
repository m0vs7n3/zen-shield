# Contributing

Thank you for your interest in improving **zen-shield** and **zen-slim**!

## Development Setup

Requirements:
- Rust (stable) with `rustfmt`, `clippy`, and the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- Python 3 (used by the `.xpi` packaging scripts, smoke test, and benchmark harness)
- Node.js >= 20.19 with npm (JS tests, ESLint, and the WASM latency benchmark)

```sh
npm ci
cargo build --release --bin zen-slim
```

`node_modules/` is gitignored; commit `package-lock.json` whenever you add/update
a dev dependency.

## Common Commands

```sh
# Format, lint, and run all Rust tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# JS lint and Node tests (node --test)
npm run lint
npm test

# Optional: lint extension manifests/sources with web-ext
npm run lint:ext

# Package extensions
bash scripts/package-shield.sh        # builds WASM, copies it, writes shield XPI
bash scripts/package-slim.sh          # pure WebExtension zen-slim XPI
bash scripts/package-ext.sh           # backwards-compatible alias for package-slim.sh

# Embed zen-slim (+ optional shield) into a Zen profile
bash scripts/embed-zen-slim.sh --profile /path/to/profile

# Size sanity budgets (WASM <= 230 KiB, zen-slim release binary <= 3 MiB; prints XPI sizes)
bash scripts/check-sizes.sh

# Script syntax checks
bash -n scripts/*.sh
python3 -m py_compile scripts/*.py
node --check scripts/*.mjs

# Reproducible WASM roundtrip latency (p50/p95; fails on call errors or p95 >= 5 ms)
node scripts/bench-latency.mjs
node scripts/bench-latency.mjs --n 500 --json

# Regenerate README visuals/charts (visuals need playwright-core + Chromium; CHROMIUM_PATH overrides)
npm run charts
npm run visuals

# Headless smoke test with packaged shield + slim XPIs
python3 scripts/smoke-zen.py                 # auto-detects zen-browser, then firefox
python3 scripts/smoke-zen.py --browser firefox   # needs ESR/Dev Edition/Nightly for unsigned sideloads
```

Release-channel Firefox ignores `xpinstall.signatures.required=false` and will not
activate unsigned sideloaded XPIs; Zen and Firefox ESR/Developer Edition/Nightly do.
CI uses Mozilla's Firefox ESR tarball for the `--browser firefox` smoke job.

## Local Extension Install & Profile Embedding

Zen (like Firefox release builds) blocks unsigned local add-ons unless the profile
sets `user_pref("xpinstall.signatures.required", false);` and (for profile
sideloads) `user_pref("extensions.autoDisableScopes", 0);`, then the browser is
restarted. `about:debugging` temporary loading also works for ad-hoc testing.

- **Shield** (`zen-shield@neonbrowser.org`) is a pure WebExtension (Rust/WASM engine).
- **Slim** (`zen-slim@neonbrowser.org`) is a pure WebExtension with only
  `tabs`, `alarms`, and `storage` permissions.

### Embedding zen-slim into a Zen profile

```sh
cargo build --release --bin zen-slim
bash scripts/package-slim.sh

# Shortcut wrapper: builds the release CLI / slim XPI if missing, then forwards args.
bash scripts/embed-zen-slim.sh [--profile PATH] [--preset balanced|aggressive] \
  [--with-shield] [--xpi PATH] [--shield-xpi PATH] [--dry-run]

# Equivalent direct invocation:
./target/release/zen-slim embed [--profile PATH] [--preset balanced|aggressive] \
  [--with-shield] [--xpi PATH] [--shield-xpi PATH] [--dry-run]

# Remove the managed block and copied XPI(s) later
./target/release/zen-slim revert [--profile PATH]
```

`embed` writes/updates a marked managed block in the profile's `user.js` (memory
preset prefs plus `xpinstall.signatures.required=false` and
`extensions.autoDisableScopes=0` when an extension is embedded), copies the
zen-slim XPI into `<profile>/extensions/`, and with `--with-shield` also copies
the zen-shield XPI and applies native privacy prefs. Restart Zen after embedding
or reverting. `revert` removes only the managed block (preserving unrelated user
edits) and the copied XPI(s).

Profile discovery order: `--profile PATH`; else `ZEN_PROFILE_DIR`; else the first
existing `profiles.ini` among `~/.config/zen/profiles.ini`,
`~/.var/app/app.zen_browser.zen/.config/zen/profiles.ini`, and
`~/snap/zen-browser/current/.config/zen/profiles.ini` (prefers the `Default=1`
profile or first with `prefs.js`). Use `--dry-run` to inspect planned changes.

## Benchmarks

- `node scripts/bench-latency.mjs` measures the sync `shieldCallSync` WASM roundtrip
  over six cases: `on_before_request` (tracking URL clean), `on_before_request`
  (plain allow), `on_before_send_headers`, `on_headers_received`, `clean_url`, and
  `on_dns_resolved` (rebinding block), reporting N, avg, p50, p95 in µs. `--json`
  prints `{meta:{n,wasm_bytes,node},cases:[{name,avg_us,p50_us,p95_us}]}` to stdout.
  It fails on any non-ok/malformed WASM response and uses a generous 5 ms p95
  sanity threshold so CI does not depend on machine-specific µs numbers.
- `python3 scripts/benchmark-zen.py` runs local stock-vs-slim-embedded Zen scenarios
  (long-running; local HTTP/proxy labs, never port 8080). The slim arm uses
  `zen-slim embed --profile <temp> --preset balanced --xpi <slim xpi>` on a
  temporary profile with an isolated temp `HOME`, so it never mutates your real
  `$HOME` or profile. Both arms use identical settle/CPU measurement windows; pass
  `--json-out PATH` for structured results
  `{meta, scenarios:{name:{stock:{...},slim:{...}}}}`. Results are synthetic local
  observations, not a general performance guarantee. The `privacy` scenario is a
  proxy-lab memory workload only; zen-shield is not installed in either arm.
- `npm run charts` turns `docs/benchmarks/latency.json` / `memory.json` plus built
  artifact sizes into the README SVG charts. `npm run visuals` screenshots the real
  popups with a mocked `browser` API (needs a local Chromium binary or
  `CHROMIUM_PATH`).

## Guidelines

1. **Keep `zen-shield-core` pure and lean:** avoid heavy dependencies (especially `regex`) and keep all browser-specific glue inside `extensions/zen-shield-ext/`.
2. **Preserve safety invariants:** `zen-shield-core` and `zen-slim` enforce `#![forbid(unsafe_code)]`; `zen-shield-wasm` restricts `unsafe` strictly to the 3-function linear-memory FFI module with `// SAFETY:` comments.
3. **Add regression tests for every rule change:** new URL cleaners, First-Party Sets, CNAME suffixes, or LAN guard rules should include tests verifying both the new protection and that OAuth/SSO/local dev workflows never break.
4. **Never break the popup design system:** keep both popups zero-framework (plain HTML/CSS/JS + SVG) so memory overhead stays negligible.
5. **Reproducible benchmarks only:** when submitting memory or latency improvements, run `node scripts/bench-latency.mjs` and `python3 scripts/benchmark-zen.py` and report PSS, SwapPss, and the measured windows.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
