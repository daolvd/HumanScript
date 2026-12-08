#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
extension="$(cd "$here/.." && pwd)"
work="$(mktemp -d)"
work="$(cd "$work" && pwd -P)"
godot_pid=
trap 'if [ -n "$godot_pid" ]; then kill "$godot_pid" 2>/dev/null || true; fi; rm -rf "$work"' EXIT
export HS_DEBUG_TARGETS="${HS_DEBUG_TARGETS:-java,rust,python,javascript,typescript,gdscript}"
export RESULTS_FILE="$work/results.txt"
export HS_DEBUG_ROOT="$work"
: > "$RESULTS_FILE"
mkdir -p "$work/user/User"
node - "$here" <<'NODE'
const fs = require('fs');
const path = require('path');
const { makeFixture } = require(path.join(process.argv[2], 'debug-fixture'));
const out = process.env.HS_DEBUG_ROOT;
const folders = process.env.HS_DEBUG_TARGETS.split(',').map((name) => {
  const folder = path.join(out, name);
  makeFixture(folder, name);
  return { name, path: folder };
});
fs.writeFileSync(path.join(out, 'tests.code-workspace'), JSON.stringify({ folders }));
fs.writeFileSync(path.join(out, 'user/User/settings.json'), JSON.stringify({
  'humanscript.server.command': path.resolve(process.argv[2], '../../hs-cli/bin/hs.js'),
  'humanscript.debug.jsDebugServer': process.env.HS_JS_DEBUG_SERVER || '',
  'humanscript.pythonPath': process.env.HS_DEBUG_PYTHON || 'python3',
  'java.import.gradle.enabled': false,
  'java.import.maven.enabled': false,
  'java.configuration.updateBuildConfiguration': 'automatic',
  'java.server.launchMode': 'Standard',
  'workbench.startupEditor': 'none',
}));
NODE

if [[ ",$HS_DEBUG_TARGETS," = *,gdscript,* ]]; then
  export HS_GODOT_DAP_PORT="${HS_GODOT_DAP_PORT:-24806}"
  "${HS_GODOT_BIN:-godot}" --headless --editor --path "$work/gdscript" --dap-port "$HS_GODOT_DAP_PORT" >"$work/godot.log" 2>&1 &
  godot_pid=$!
fi

code --new-window --disable-workspace-trust \
  --extensions-dir="${HS_DEBUG_EXTENSIONS:-$work/extensions}" --user-data-dir="$work/user" \
  --extensionDevelopmentPath="$extension" --extensionTestsPath="$here/debug-host-test.js" "$work/tests.code-workspace"

deadline=$((SECONDS + 240))
until grep -q '^RESULT ' "$RESULTS_FILE"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    cat "$RESULTS_FILE"
    echo 'No debug test verdict' >&2
    exit 1
  fi
  sleep 0.25
done
cat "$RESULTS_FILE"
if [ -f "$work/godot.log" ]; then cat "$work/godot.log"; fi
grep -q '^RESULT PASS$' "$RESULTS_FILE"
