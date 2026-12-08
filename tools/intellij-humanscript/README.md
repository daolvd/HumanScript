# HumanScript for IntelliJ IDEA

The workflow for counterpart navigation, Steps, breakpoints and sync settings is authored in [HumanWorkflow.hs](human/dev/humanscript/idea/HumanWorkflow.hs). Codex synced six workflow members and 21 IntelliJ SDK members to Java. Package declarations, imports, class hierarchy and records use a Java scaffold based on commit `9607971`, with a new `DebugStep` record. The debugger tab, breakpoint handler and editor integration use IntelliJ's native APIs in [src/ide/java](src/ide/java).

The [tested plugin ZIP](dist/humanscript-intellij-0.1.0.zip) ran in an isolated IntelliJ IDEA 2025.3.2 sandbox. See the [per-attempt validation report](../../VALIDATION.md#debugger-in-humanscript--intellij-and-vs-code).

The Project tree displays the `human/` folder next to `human.manage` with a pink icon and label.

## Run and sync from the editor

Open a trusted HumanScript project and save `human/main.hs`. Click the Run triangle beside `main` or choose **Current File** in the toolbar and click **Run**. The HumanScript configuration invokes `hs run` for that file. A Rust project runs its Cargo binary. Maven and Gradle application launches use their native configuration.

New projects have `autosync: false` and `provider: claude --model haiku` in `human.manage`. If a saved edit needs translation and the checkout has no local agent grant, IntelliJ displays the affected members and provider order. Click **Sync & Run** to approve the displayed plan. The native run starts after the translation comparison and native validation pass. Cancel closes the plan. To authorize future autosyncs for this checkout, run `hs autosync --true` once.

The **Sync HumanScript** toolbar button opens a separate review using the sync direction, providers and model pins in `human.manage`, just like `hs sync` in a terminal. In a bidirectional project this can also show native edits that should be synced back.

## Sync and build

Use JDK 21, Gradle 9, Node.js and IntelliJ IDEA 2025.3.2. Build against the full IntelliJ distribution for its Java and JetBrains LSP APIs. The packaged plugin loads its actions in free mode with Java enabled. IntelliJ's Ultimate and LSP modules enable the optional language service. Start at the kit root and use the CLI from this checkout so the plugin gets the matching LSP and source-map commands.

```sh
export HS_EXECUTABLE="$PWD/tools/hs-cli/bin/hs.js"
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
export INTELLIJ_IDEA_PATH="/Applications/IntelliJ IDEA.app"
cd tools/intellij-humanscript
"$HS_EXECUTABLE" sync a2b
```

`INTELLIJ_IDEA_PATH` selects an installed SDK. Gradle downloads the pinned SDK when the variable is unset. On macOS adjust the path for a Toolbox installation. Check that `gradle --version` and `node --version` work in this shell. If you use Gradle from an existing wrapper cache, add that distribution's `bin` directory to PATH. On a fresh setup, run `gradle compileTestJava` to populate the dependency cache first. The CLI runs the staged Gradle test offline. The accepted sources preview as up to date. After editing HumanScript, preview again and use the new plan ID if there are changes to apply. To include related Java signatures in the prompts, refresh the local index with `codegraph sync` and set `HS_CODEGRAPH=1`.

```sh
PLAN_ID='<plan ID from the preview>'
"$HS_EXECUTABLE" sync a2b --apply --plan "$PLAN_ID" --provider codex --allow-project-build &&
gradle clean test buildPlugin verifyPluginStructure &&
gradle runIde
```

Replace `codex` with `claude` or `agy` if that is your configured provider. Run the Gradle commands after sync exits successfully. Add `--offline` when your Gradle dependencies are already cached. The distribution is in `build/distributions/` after packaging. `runIde` launches a sandbox IDE and inherits `HS_EXECUTABLE`.

## Test in the sandbox IDE

From the kit root, make a scratch copy of the checked debugger fixture with its three reviewed Steps.

The debugger fixture maps `target()` in `Main.hs`. Its Java source also contains `normalize()` and the `main(String[] args)` test harness. IntelliJ's toolbar Run and Debug use the selected Java configuration. Sync saved `.hs` changes before launching to include them in the build.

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
2. Click the gutter on line 3 of `human/Main.hs`. Start a local Java **Application** debug configuration for `Main` with its normal **Build** step and no program arguments.
3. In **Debug → Threads & Variables → Human**, the first suspended Step is `call-normalize`. The **Variables** tab shows live `value = 37`. Click **Step Into** in the debugger toolbar to enter `normalize`. **Human** highlights `check-value` and the editor opens its mapped HumanScript line.
4. Select a Step in **Human**, or select it in the **Steps…** popup. Both open the corresponding `.hs` position. Use **Open Java Source** to inspect the underlying statement when needed. In this fixture, `check-value` links to `src/Main.java:10`.
5. Edit the method in `.hs`, save, and use the sync workflow above before starting another build. Member maps update during sync. Updating reviewed Step maps after an edit requires a separate review.

IntelliJ uses the native Java debugger's verified breakpoint and stepping controls. The plugin checks accepted source hashes and the native debugger resolves the executable line. The IntelliJ path relies on the application's normal **Build** step for fresh classes. Independently checking compiled class hashes in this path remains open.
