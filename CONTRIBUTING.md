# Contributing

Thank you for your interest in improving **zen-shield** and **zen-slim**!

## Development Setup

Requirements:
- Rust (stable) with `rustfmt`, `clippy`, and the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- Python 3 (used by the `.xpi` packaging scripts and live benchmark harness)
- Node.js (optional, for JS syntax checks and direct WASM ABI testing)

## Common Commands

```sh
# Format, lint, and run all unit tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Package both extensions
./scripts/package-shield.sh
./scripts/package-ext.sh

# Build zen-slim CLI + native messaging host
cargo build --release --bin zen-slim

# Syntax-check extension JS and scripts
node --check extensions/zen-shield-ext/*.js extensions/zen-slim-ext/*.js
bash -n scripts/package-shield.sh scripts/package-ext.sh
python3 -m py_compile scripts/benchmark-zen.py
```

## Guidelines

1. **Keep `zen-shield-core` pure and lean:** avoid heavy dependencies (especially `regex`) and keep all browser-specific glue inside `extensions/zen-shield-ext/`.
2. **Preserve safety invariants:** `zen-shield-core` and `zen-slim` enforce `#![forbid(unsafe_code)]`; `zen-shield-wasm` restricts `unsafe` strictly to the 3-function linear-memory FFI module with `// SAFETY:` comments.
3. **Add regression tests for every rule change:** new URL cleaners, First-Party Sets, CNAME suffixes, or LAN guard rules should include tests verifying both the new protection and that OAuth/SSO/local dev workflows never break.
4. **Never break the popup design system:** keep both popups zero-framework (plain HTML/CSS/JS + SVG) so memory overhead stays negligible.
5. **Reproducible benchmarks only:** when submitting memory or latency improvements, run `python3 scripts/benchmark-zen.py` and include both `PSS` and `SwapPss` numbers.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
