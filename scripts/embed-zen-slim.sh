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

if [[ ! -x "$BIN" ]]; then
  echo "Building zen-slim release binary..."
  cargo build --manifest-path "$REPO_ROOT/Cargo.toml" --release --bin zen-slim
fi

if [[ ! -f "$SLIM_XPI" ]]; then
  echo "Packaging zen-slim extension..."
  bash "$SCRIPT_DIR/package-slim.sh"
fi

"$BIN" embed "$@"
status=$?
if [[ $status -eq 0 ]]; then
  echo ""
  echo "Next steps: restart Zen to apply the embedded profile changes."
  echo "Revert later with: \"$BIN\" revert [--profile PATH]"
fi
exit "$status"
