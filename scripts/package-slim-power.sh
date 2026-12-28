#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
EXT_DIR="$REPO_ROOT/extensions/zen-slim-power-ext"
DIST_DIR="$EXT_DIR/dist"
OUT_XPI="$DIST_DIR/zen-slim-power@neonbrowser.org.xpi"

REQUIRED_FILES=(
  manifest.json
  icon.svg
  background.js
)

for rel in "${REQUIRED_FILES[@]}"; do
  if [[ ! -f "$EXT_DIR/$rel" ]]; then
    echo "error: missing required zen-slim power extension file: $EXT_DIR/$rel" >&2
    exit 1
  fi
done

if [[ ! -d "$EXT_DIR/experiment-apis" ]]; then
  echo "error: missing required directory: $EXT_DIR/experiment-apis" >&2
  exit 1
fi
if ! find "$EXT_DIR/experiment-apis" -maxdepth 1 -type f | grep -q .; then
  echo "error: no files found in $EXT_DIR/experiment-apis" >&2
  exit 1
fi

if ! grep -q 'zen-slim-power@neonbrowser.org' "$EXT_DIR/manifest.json"; then
  echo "error: power manifest does not declare extension id zen-slim-power@neonbrowser.org: $EXT_DIR/manifest.json" >&2
  exit 1
fi

mkdir -p "$DIST_DIR"
rm -f "$OUT_XPI"

python3 - "$EXT_DIR" "$OUT_XPI" <<'PY'
import os, sys, zipfile

ext_dir, out_xpi = sys.argv[1], sys.argv[2]
files = [
    "manifest.json",
    "icon.svg",
    "background.js",
]
# Popup assets are optional if the power companion has no UI.
for rel in ("popup.html", "popup.css", "popup.js"):
    if os.path.isfile(os.path.join(ext_dir, rel)):
        files.append(rel)

exp_dir = os.path.join(ext_dir, "experiment-apis")
exp_files = sorted(
    os.path.join("experiment-apis", name)
    for name in os.listdir(exp_dir)
    if os.path.isfile(os.path.join(exp_dir, name))
)
if not exp_files:
    sys.exit(f"error: no files found in {exp_dir}")
files.extend(exp_files)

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
