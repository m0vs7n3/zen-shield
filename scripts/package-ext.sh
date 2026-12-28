#!/usr/bin/env bash
set -euo pipefail

# Backwards-compatible alias: packages the baseline zen-slim extension.
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec bash "$SCRIPT_DIR/package-slim.sh" "$@"
