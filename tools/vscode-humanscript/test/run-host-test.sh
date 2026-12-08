#!/usr/bin/env bash
# Runs test/host-test.js inside a real VS Code Extension Development Host.
# Uses a throwaway profile and extensions dir, so your own VS Code settings are not touched.
# Requires the `code` CLI on PATH (VS Code: Cmd+Shift+P > "Shell Command: Install 'code' command in PATH").
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
EXT="$(cd "$HERE/.." && pwd)"
KIT="$(cd "$EXT/../.." && pwd)"
PY_BIN="${PY_BIN:-$(command -v python3)}"
JAVAC_BIN="${JAVAC_BIN:-$(command -v javac)}"
JAVA_BIN="${JAVA_BIN:-$(command -v java)}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/humanscript-host-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
WORK="$(cd "$WORK" && pwd -P)"

export KIT_ROOT="$KIT" PY_BIN JAVAC_BIN JAVA_BIN HOST_FIXTURES="$WORK/projects" RESULTS_FILE="$WORK/results.txt"
: > "$RESULTS_FILE"

# Set the server command before activation so the host tests this checkout's CLI.
mkdir -p "$WORK/ud/User"
node - "$WORK/ud/User/settings.json" <<'NODE'
const fs = require('fs');
const path = require('path');
fs.writeFileSync(process.argv[2], JSON.stringify({
  'humanscript.server.command': path.join(process.env.KIT_ROOT, 'tools/hs-cli/bin/hs.js'),
  'humanscript.pythonPath': process.env.PY_BIN,
  'humanscript.javacPath': process.env.JAVAC_BIN,
  'humanscript.javaPath': process.env.JAVA_BIN,
}));
NODE

# The isolated test host writes its verdict before it shuts down. The CLI's --wait
# marker can be left behind when an extension host closes its own window.
code --new-window --disable-workspace-trust \
  --extensions-dir="$WORK/ext" --user-data-dir="$WORK/ud" \
  --extensionDevelopmentPath="$EXT" --extensionTestsPath="$HERE/host-test.js" "${HOST_WORKSPACE:-$KIT}"
deadline=$((SECONDS + 120))
until grep -q '^RESULT ' "$RESULTS_FILE"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    cat "$RESULTS_FILE"
    echo "HOST TEST FAILED (no verdict within 120s)" >&2
    exit 1
  fi
  sleep 0.25
done

cat "$RESULTS_FILE"
if ! grep -q '^RESULT PASS$' "$RESULTS_FILE"; then
  echo "HOST TEST FAILED" >&2
  exit 1
fi
echo "HOST TEST PASSED"
