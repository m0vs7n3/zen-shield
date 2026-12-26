#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
EXT_DIR="$REPO_ROOT/extensions/zen-shield-ext"
DIST_DIR="$EXT_DIR/dist"
OUT_XPI="$DIST_DIR/zen-shield@neonbrowser.org.xpi"
WASM_SRC="$REPO_ROOT/target/wasm32-unknown-unknown/wasm-release/zen_shield_wasm.wasm"
WASM_DEST="$EXT_DIR/zen_shield.wasm"

echo "Building zen-shield-wasm (wasm32-unknown-unknown, wasm-release)..."
cargo build \
  --manifest-path "$REPO_ROOT/Cargo.toml" \
  -p zen-shield-wasm \
  --target wasm32-unknown-unknown \
  --profile wasm-release \
  --offline

cp "$WASM_SRC" "$WASM_DEST"
mkdir -p "$DIST_DIR"
rm -f "$OUT_XPI"

python3 - "$EXT_DIR" "$OUT_XPI" <<'PY'
import os, sys, zipfile

ext_dir, out_xpi = sys.argv[1], sys.argv[2]
files = [
    "manifest.json",
    "icon.svg",
    "wasm_bridge.js",
    "background.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "zen_shield.wasm",
]
with zipfile.ZipFile(out_xpi, "w", compression=zipfile.ZIP_DEFLATED) as z:
    for rel in files:
        full = os.path.join(ext_dir, rel)
        z.write(full, arcname=rel)

wasm_kb = os.path.getsize(os.path.join(ext_dir, "zen_shield.wasm")) / 1024
xpi_kb = os.path.getsize(out_xpi) / 1024
print(f"WASM size: {wasm_kb:.1f} KiB")
print(f"Packaged {out_xpi} ({xpi_kb:.1f} KiB)")
PY
