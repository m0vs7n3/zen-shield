#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

WASM_MAX=$((230 * 1024)) # 230 KiB

WASM_CANDIDATES=(
  "$REPO_ROOT/target/wasm32-unknown-unknown/wasm-release/zen_shield_wasm.wasm"
  "$REPO_ROOT/extensions/zen-shield-ext/zen_shield.wasm"
)
WASM=""
for candidate in "${WASM_CANDIDATES[@]}"; do
  if [[ -f "$candidate" ]]; then
    WASM="$candidate"
    break
  fi
done

if [[ -z "$WASM" ]]; then
  echo "error: zen-shield WASM not found. Looked in:" >&2
  for candidate in "${WASM_CANDIDATES[@]}"; do
    echo "  - $candidate" >&2
  done
  echo "       Run ./scripts/package-shield.sh first." >&2
  exit 1
fi

file_size() {
  stat -c %s "$1" 2>/dev/null || stat -f %z "$1"
}

wasm_size=$(file_size "$WASM")
wasm_kib=$(awk -v b="$wasm_size" 'BEGIN { printf "%.1f", b / 1024 }')
if (( wasm_size <= WASM_MAX )); then
  echo "PASS wasm size: ${wasm_size} bytes (${wasm_kib} KiB) <= 230 KiB"
else
  echo "FAIL wasm size: ${wasm_size} bytes (${wasm_kib} KiB) > 230 KiB ($WASM_MAX bytes)" >&2
  exit 1
fi

xpi="$REPO_ROOT/extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi"
if [[ -f "$xpi" ]]; then
  xpi_size=$(file_size "$xpi")
  xpi_kib=$(awk -v b="$xpi_size" 'BEGIN { printf "%.1f", b / 1024 }')
  echo "INFO XPI size: $(basename "$xpi") ${xpi_size} bytes (${xpi_kib} KiB)"
else
  echo "INFO XPI size: $(basename "$xpi") not packaged yet"
fi
