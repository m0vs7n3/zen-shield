#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
EXT_DIR="$REPO_ROOT/extensions/zen-slim-ext"
DIST_DIR="$EXT_DIR/dist"
OUT_XPI="$DIST_DIR/zen-slim@neonbrowser.org.xpi"

REQUIRED_FILES=(
  manifest.json
  icon.svg
  background.js
  popup.html
  popup.css
  popup.js
)

for rel in "${REQUIRED_FILES[@]}"; do
  if [[ ! -f "$EXT_DIR/$rel" ]]; then
    echo "error: missing required zen-slim baseline extension file: $EXT_DIR/$rel" >&2
    exit 1
  fi
done

if grep -q '"experiment_apis"' "$EXT_DIR/manifest.json"; then
  echo "error: baseline zen-slim manifest must not declare experiment_apis: $EXT_DIR/manifest.json" >&2
  echo "       (zen-slim is a pure WebExtension with tabs/alarms/storage permissions)" >&2
  exit 1
fi

mkdir -p "$DIST_DIR"
rm -f "$OUT_XPI"

python3 - "$EXT_DIR" "$OUT_XPI" <<'PY'
import os, sys, zipfile

ext_dir, out_xpi = sys.argv[1], sys.argv[2]
# Baseline (pure WebExtension): no experiment-apis, no nativeMessaging glue.
files = [
    "manifest.json",
    "icon.svg",
    "background.js",
    "popup.html",
    "popup.css",
    "popup.js",
]
for rel in files:
    full = os.path.join(ext_dir, rel)
    if not os.path.isfile(full):
        sys.exit(f"error: missing required file for packaging: {full}")
with zipfile.ZipFile(out_xpi, "w", compression=zipfile.ZIP_DEFLATED) as z:
    for rel in files:
        full = os.path.join(ext_dir, rel)
        z.write(full, arcname=rel)
print(f"Packaged {out_xpi} ({os.path.getsize(out_xpi)} bytes)")
PY
