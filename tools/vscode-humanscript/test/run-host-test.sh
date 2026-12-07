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

export KIT_ROOT="$KIT" PY_BIN JAVAC_BIN JAVA_BIN RESULTS_FILE="$WORK/results.txt"
: > "$RESULTS_FILE"

# --wait blocks until the test host exits; the test writes its verdict to RESULTS_FILE.
set +e
code --new-window --wait --disable-workspace-trust \
  --extensions-dir="$WORK/ext" --user-data-dir="$WORK/ud" \
  --extensionDevelopmentPath="$EXT" --extensionTestsPath="$HERE/host-test.js" "${HOST_WORKSPACE:-$KIT}"
status=$?
set -e

cat "$RESULTS_FILE"
if [ "$status" -ne 0 ] || ! grep -q '^RESULT PASS$' "$RESULTS_FILE"; then
  echo "HOST TEST FAILED (code exit $status)" >&2
  exit 1
fi
echo "HOST TEST PASSED"
