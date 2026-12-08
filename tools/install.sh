#!/usr/bin/env bash
# Installs the `hs` command from tools/hs-cli with npm (npm link, global).
#   tools/install.sh               install
#   tools/install.sh --uninstall   remove the global link
set -euo pipefail

CLI_DIR="$(cd "$(dirname "$0")/hs-cli" && pwd)"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node.js 18+ and npm are required (node/npm not found on PATH)." >&2
  exit 1
fi
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" -lt 18 ]; then
  echo "Node.js 18+ is required; found $(node -v)." >&2
  exit 1
fi

cd "$CLI_DIR"
if [ "${1:-}" = "--uninstall" ]; then
  npm unlink -g humanscript-hs-cli
  echo "removed global hs link"
  exit 0
fi

npm link
echo "installed: $(command -v hs || echo 'hs (not on PATH yet; check: npm config get prefix)')"
hs help >/dev/null && echo "run: hs help"
