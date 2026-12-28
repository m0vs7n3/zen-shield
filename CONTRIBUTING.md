# Contributing

Thank you for your interest in improving **zen-shield** and **zen-slim**!

## Development Setup

Requirements:
- Rust (stable) with `rustfmt`, `clippy`, and the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- Python 3 (used by the `.xpi` packaging scripts, installer, smoke test, and benchmark harness)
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
bash scripts/package-slim.sh          # baseline slim (no experiment-apis)
bash scripts/package-ext.sh           # backwards-compatible alias for package-slim.sh
bash scripts/package-slim-power.sh    # power companion (with experiment-apis)

# Size sanity budgets (WASM <= 230 KiB, zen-slim release binary <= 3 MiB)
bash scripts/check-sizes.sh

# Script syntax checks
bash -n scripts/*.sh
python3 -m py_compile scripts/*.py

# Reproducible WASM roundtrip latency (p50/p95; fails on call errors or p95 >= 5 ms)
node scripts/bench-latency.mjs

# Headless smoke test with packaged shield + slim (+ power with --power)
python3 scripts/smoke-zen.py                 # auto-detects zen-browser, then firefox
python3 scripts/smoke-zen.py --browser firefox   # needs ESR/Dev Edition/Nightly for unsigned sideloads
python3 scripts/smoke-zen.py --power
```

Release-channel Firefox ignores `xpinstall.signatures.required=false` and will not
activate unsigned sideloaded XPIs; Zen and Firefox ESR/Developer Edition/Nightly do.
CI uses Mozilla's Firefox ESR tarball for the `--browser firefox` smoke job.

## Local Extension Install (Baseline vs Power)

Zen (like Firefox release builds) blocks unsigned local add-ons unless the profile
sets `user_pref("xpinstall.signatures.required", false);` (and for profile
`sideloads`, `user_pref("extensions.autoDisableScopes", 0);`) and the browser is
restarted. `about:debugging` temporary loading also works for ad-hoc testing.

- **Baseline slim** (`zen-slim@neonbrowser.org`) is a pure WebExtension with only
  `tabs`, `alarms`, `storage`. It works without experiment APIs.
- **Shield** (`zen-shield@neonbrowser.org`) is also a pure WebExtension.
- **Power companion** (`zen-slim-power@neonbrowser.org`) needs experiment APIs plus
  `nativeMessaging`. Install it only as an explicit per-profile opt-in:

```sh
cargo build --release --bin zen-slim
bash scripts/package-slim-power.sh

# Dry refusal unless --yes is passed; prints the security warning first.
python3 scripts/zen-slim-power.py install --yes --profile-dir /path/to/profile

# Inspect what is installed for that profile/prefs
python3 scripts/zen-slim-power.py status --profile-dir /path/to/profile

# Remove everything install added (only its marked user.js block is removed)
python3 scripts/zen-slim-power.py uninstall --profile-dir /path/to/profile
```

Power-mode install is idempotent and touches only:
1. `<libexec-dir>/zen-slim-host` (copied from `--binary`, default
   `target/release/zen-slim`, `chmod 755`; `--libexec-dir` defaults to
   `~/.local/libexec`)
2. `<host-dir>/zen_slim_host.json` (absolute host path, `type: "stdio"`,
   `allowed_extensions: ["zen-slim-power@neonbrowser.org"]`; `--host-dir` defaults
   to `~/.mozilla/native-messaging-hosts`)
3. `<profile>/extensions/zen-slim-power@neonbrowser.org.xpi`
4. A marked block appended to `<profile>/user.js` only if not already present
   (existing managed blocks are upgraded in place; failed installs roll back):

   ```js
   // >>> zen-slim-power managed begin
   user_pref("extensions.experiments.enabled", true);
   user_pref("xpinstall.signatures.required", false);
   user_pref("extensions.autoDisableScopes", 0);
   // <<< zen-slim-power managed end
   ```

`--profile-dir` is always required (no auto-detection, so the default profile is
never edited silently). `--xpi`, `--binary`, `--host-dir`, `--libexec-dir`, and
`--home` (test override for default dirs) are available. The installer prints a
security warning: these prefs weaken add-on signature enforcement and enable
profile sideloads for the whole profile, and the host exposes memory
statistics/pressure signals only (never URLs, titles, or page content). Restart
the browser after install **or** uninstall.

## Benchmarks

- `node scripts/bench-latency.mjs` measures the sync `shieldCallSync` WASM roundtrip
  for `on_before_request` and `on_before_send_headers` JSON payloads (N, avg, p50,
  p95 in µs). It fails on any non-ok/malformed WASM response and uses a generous
  5 ms p95 sanity threshold so CI does not depend on machine-specific µs numbers.
- `python3 scripts/benchmark-zen.py` runs local stock-vs-configured Zen scenarios
  (long-running; uses local HTTP/proxy labs, never port 8080). The `opt` profile is
  prepared with a temp `HOME` and temp `--host-manifest-dir`, so it never mutates
  your real `$HOME` or native-messaging host dir. Both arms use identical settle and
  CPU measurement windows; results are synthetic local observations, not a general
  performance guarantee.

## Guidelines

1. **Keep `zen-shield-core` pure and lean:** avoid heavy dependencies (especially `regex`) and keep all browser-specific glue inside `extensions/zen-shield-ext/`.
2. **Preserve safety invariants:** `zen-shield-core` and `zen-slim` enforce `#![forbid(unsafe_code)]`; `zen-shield-wasm` restricts `unsafe` strictly to the 3-function linear-memory FFI module with `// SAFETY:` comments.
3. **Add regression tests for every rule change:** new URL cleaners, First-Party Sets, CNAME suffixes, or LAN guard rules should include tests verifying both the new protection and that OAuth/SSO/local dev workflows never break.
4. **Never break the popup design system:** keep both popups zero-framework (plain HTML/CSS/JS + SVG) so memory overhead stays negligible.
5. **Reproducible benchmarks only:** when submitting memory or latency improvements, run `node scripts/bench-latency.mjs` and `python3 scripts/benchmark-zen.py` and report PSS, SwapPss, and the measured windows.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
