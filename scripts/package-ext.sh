#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
EXT_DIR="$REPO_ROOT/extensions/zen-slim-ext"
DIST_DIR="$EXT_DIR/dist"
OUT_XPI="$DIST_DIR/zen-slim@neonbrowser.org.xpi"

mkdir -p "$DIST_DIR"
rm -f "$OUT_XPI"

python3 - "$EXT_DIR" "$OUT_XPI" <<'PY'
import os, sys, zipfile

ext_dir, out_xpi = sys.argv[1], sys.argv[2]
files = [
    "manifest.json",
    "icon.svg",
    "background.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "experiment-apis/zenSlimEngine.json",
    "experiment-apis/zenSlimEngine.js",
]
with zipfile.ZipFile(out_xpi, "w", compression=zipfile.ZIP_DEFLATED) as z:
    for rel in files:
        full = os.path.join(ext_dir, rel)
        z.write(full, arcname=rel)
print(f"Packaged {out_xpi} ({os.path.getsize(out_xpi)} bytes)")
PY
