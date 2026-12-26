# Security Policy

## Scope

This policy covers:
- `zen-shield-core` (Rust privacy/security engine)
- `zen-shield-wasm` (WebAssembly ABI wrapper)
- `extensions/zen-shield-ext` (WebExtension pipeline & dynamic content scripts)
- `zen-slim` (Rust CLI, native messaging host, and `zenSlimEngine` Experiment API)

## Design Guarantees

- **100% local execution:** zero telemetry, zero remote rule updates, zero external API calls.
- **No unsafe code in core or supervisor:** `#![forbid(unsafe_code)]` in `zen-shield-core` and `zen-slim`; `#![deny(unsafe_code)]` in `zen-shield-wasm` outside its minimal 3-function memory ABI.
- **Bounded memory:** LRU caps on heuristic tracker records, ETag entries, and the DNS cache prevent unbounded growth.
- **Least-privilege content scripts:** zero static `<all_urls>` content scripts are injected under default settings.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for unpatched security vulnerabilities (such as LAN/DNS-rebinding bypasses, Xray sandbox escapes, native messaging privilege issues, or WASM memory corruption).

Instead, report privately via **GitHub Security Advisories**:
1. Open the repository's **Security** tab on GitHub.
2. Click **Report a vulnerability** and include:
   - Affected component and version/commit
   - Minimal reproduction steps (and Zen Browser / Firefox version if applicable)
   - Expected vs. actual behavior and potential impact

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.
