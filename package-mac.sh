#!/usr/bin/env bash
# Build macOS DMG installers, self-contained apps and ZIPs for Apple Silicon (default) or Intel (--arch x64).
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "请先安装 Node.js 22.12+ 和 npm，然后重新运行本脚本。" >&2
  exit 1
fi
exec node "$ROOT_DIR/desktop/scripts/package-mac.mjs" "$@"
