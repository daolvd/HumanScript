# HumanScript for IntelliJ IDEA

The five workflow methods for counterpart navigation, Steps, mapped Java breakpoints and sync settings are authored in [HumanWorkflow.hs](human/dev/humanscript/idea/HumanWorkflow.hs). They map to [HumanWorkflow.java](src/main/java/dev/humanscript/idea/HumanWorkflow.java). The Java SDK bindings register the IDE actions, run the local CLI and open source locations. The initial forward sync is pending. The Java workflow bodies are stubs until that sync succeeds.

## Sync and build

Use JDK 21, Gradle 9, Node.js and IntelliJ IDEA 2025.3.2. Build against the full IntelliJ distribution for its Java and JetBrains LSP APIs. The packaged plugin loads its actions in free mode with Java enabled. IntelliJ's Ultimate and LSP modules enable the optional language service. Start at the kit root and use the CLI from this checkout so the plugin gets the matching LSP and source-map commands.

```sh
export HS_EXECUTABLE="$PWD/tools/hs-cli/bin/hs.js"
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
export INTELLIJ_IDEA_PATH="/Applications/IntelliJ IDEA.app"
cd tools/intellij-humanscript
"$HS_EXECUTABLE" sync a2b
```

`INTELLIJ_IDEA_PATH` selects an installed SDK. Gradle downloads the pinned SDK when the variable is unset. On macOS adjust the path for a Toolbox installation. Check that `gradle --version` and `node --version` work in this shell. If you use Gradle from an existing wrapper cache, add that distribution's `bin` directory to PATH. On a fresh setup, run `gradle compileTestJava` to populate the dependency cache first. The CLI runs the staged Gradle test offline. The preview should show five renders, all in `HumanWorkflow`. Use the plan ID printed by the current preview.

```sh
PLAN_ID='<plan ID from the preview>'
"$HS_EXECUTABLE" sync a2b --apply --plan "$PLAN_ID" --provider codex --allow-project-build &&
gradle test buildPlugin verifyPluginStructure &&
gradle runIde
```

Replace `codex` with `claude` or `agy` if that is your configured provider. Run the Gradle commands after sync exits successfully. Add `--offline` when your Gradle dependencies are already cached. The distribution is in `build/distributions/` after packaging. `runIde` launches a sandbox IDE and inherits `HS_EXECUTABLE`.

## Test in the sandbox IDE

From the kit root, make a scratch copy of the checked debugger fixture with its three reviewed Steps.

```sh
FIXTURE="$(mktemp -d -t hs-intellij-demo)"
node - "$FIXTURE" <<'NODE'
const { makeFixture, addJavaSteps } = require('./tools/vscode-humanscript/test/debug-fixture');
makeFixture(process.argv[2], 'java');
addJavaSteps(process.argv[2]);
NODE
printf '%s\n' "$FIXTURE"
```

1. Open the printed directory as a trusted project in the sandbox. Set JDK 21 and mark `src` as a Sources Root. Open `human/Main.hs` as text if prompted for its file type.
2. Place the caret on `target` in the method declaration. Use **Tools → HumanScript → Go to Counterpart** and verify that it opens `target` in `src/Main.java`.
3. Go back and place the caret on `-> value + 5` on line 3. **Show Steps at Caret** lists three Steps. Select `check-value` to open the native throw condition at `src/Main.java:10`. In this view the inputs, outputs and effects are declarations from the reviewed map.
4. On the same HumanScript line, **Add Java Breakpoint at Caret** uses the first mapped Java line, `src/Main.java:3`. Start the native Java Debug configuration for `Main` with no arguments. Check the call stack and local `value = 37` at the stop. To exercise the failure path, use program arguments `"fail with spaces" "a\"b"` and enable an uncaught `IllegalArgumentException` breakpoint. Check the exception and `value = -1` in the native debugger.
5. Use **Show Auto Sync Setting**, **Turn Auto Sync On**, **Turn Auto Sync Off** and **Recommend Sync**. The setting lives in `human.manage`. Authorize any provider-driven automatic sync separately in the agent CLI.
6. Save a comment change in one mapped source file and retry **Show Steps at Caret**. The plugin should show the stale-map diagnostic `MAP002`. Discard that scratch edit to restore the map.

In the IntelliJ 2025.3.2 sandbox, the plugin loaded and the HumanScript menu appeared with a mock-synced workflow. The native Java debugger stopped on the mapped lines when breakpoints were placed directly in Java. The full action path through the menu still needs host acceptance after the provider sync. The Steps chooser shows static mapping information and source links. Live values and failure badges inside IntelliJ's Steps chooser still need runtime integration.
