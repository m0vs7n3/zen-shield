#!/usr/bin/env bash
set -euo pipefail

# Embed zen-slim (and optionally zen-shield) into a Zen profile:
#   ./scripts/embed-zen-slim.sh [--profile PATH] [--preset balanced|aggressive]
#                               [--with-shield] [--xpi PATH] [--shield-xpi PATH] [--dry-run]
# Extra arguments are forwarded to `zen-slim embed`.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
BIN="$REPO_ROOT/target/release/zen-slim"
SLIM_XPI="$REPO_ROOT/extensions/zen-slim-ext/dist/zen-slim@neonbrowser.org.xpi"
SHIELD_XPI="$REPO_ROOT/extensions/zen-shield-ext/dist/zen-shield@neonbrowser.org.xpi"

with_shield=0
for arg in "$@"; do
  if [[ "$arg" == "--with-shield" ]]; then
    with_shield=1
    break
  fi
done

if [[ ! -x "$BIN" ]]; then
  echo "Building zen-slim release binary..."
  cargo build --manifest-path "$REPO_ROOT/Cargo.toml" --release --bin zen-slim
fi

if [[ ! -f "$SLIM_XPI" ]]; then
  echo "Packaging zen-slim extension..."
  bash "$SCRIPT_DIR/package-slim.sh"
fi

if [[ "$with_shield" -eq 1 && ! -f "$SHIELD_XPI" ]]; then
  echo "Packaging zen-shield extension..."
  bash "$SCRIPT_DIR/package-shield.sh"
fi

"$BIN" embed "$@"
echo ""
echo "Next steps: restart Zen to apply the embedded profile changes."
echo "Revert later with: \"$BIN\" revert [--profile PATH]"
