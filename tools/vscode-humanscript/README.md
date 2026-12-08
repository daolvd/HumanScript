# HumanScript Kit Tools (VS Code)

A local VS Code extension that connects the HumanScript language server and source maps to native IDE tools.

## What it does
- Syntax highlighting for `humanscript` files (`.hs` inside `human/` folders).
- Language server (`hs lsp`), started when a `humanscript` file is opened or a `human.manage` exists:
  - Go to definition (Cmd+click or F12) stays on the same side: in a human file it opens the human file, in a Java file the Java file.
  - Option+F12 (command **HumanScript: Go to Counterpart**) opens the matching file on the other side. VS Code does not allow binding Option+click to a different action (Option+click adds a cursor), so the shortcut is on the keyboard.
  - Hover: member key, both locations and sync status (synced, changed on one side, conflict, new, removed).
  - Completion of classes and members from both sides, plus HumanScript keywords in `human/`. Unsaved buffer text is used before saving.
  - Diagnostics: unbalanced braces, unreviewed intent (`CHƯA XÁC NHẬN`), members changed on one side, conflicts, classes missing on the other side, and `PROJ001` when `human.manage` is broken.
  - Quick fix **Create class on the other side** for a class with no counterpart. It creates the mirror file with an empty class.
- Command **HumanScript: Restart Language Server**.
- The **Sync HumanScript** icon in a HumanScript editor opens a plan for review using the provider and model settings in `human.manage`, just like `hs sync` in a terminal.
- Commands **HumanScript: Get Auto Sync**, **HumanScript: Set Auto Sync**, and **HumanScript: Recommend Sync** read or update `autosync` in `human.manage` or show the current plan. In a trusted workspace with autosync enabled, saving can record comment or `purpose` changes when the project has no pending unsaved edits. Behavioral edits surface a sync recommendation. Authorize provider calls with `/hs autosync --true` in the agent CLI or `hs autosync --true` in a terminal, and run `hs run` to sync before native execution.
- Command **HumanScript: Validate Kit** runs `tools/validate_kit.py`.
- Command **HumanScript: Build and Run Golden Fixture** compiles `examples/http-java/src` with `javac` into a temp directory, runs `Main`, and reports `HTTP fixture PASS`.

## Debug a HumanScript project

Open a trusted workspace containing `human.manage`. Save and synchronize both sources, set a breakpoint in `human/`, and run **HumanScript: Debug Project** or select **Debug HumanScript** in Run and Debug.

| Language | Local debugger |
| --- | --- |
| Java (`build: javac`) | **Debugger for Java** and a JDK |
| Rust | `cargo`, `Cargo.lock`, and `lldb-dap` |
| Python | `debugpy` installed for `humanscript.pythonPath` |
| JavaScript and TypeScript | Standalone js-debug server, set with `humanscript.debug.jsDebugServer` |
| GDScript | Running Godot editor with the configured local DAP port |

Set a breakpoint in the `.hs` gutter. In Run and Debug, **Human** shows the Steps for the selected paused frame. Select a Step to open its HumanScript source. The **Show Steps** button on the view opens the same Steps in a picker. Expand a Step to inspect its operation, declared inputs and outputs, observed values, and **Open Java Source** or **Open Native Source** links. Use the standard **Step Into** control to enter a callee. Mapped frames open in HumanScript, with native source available for frames that have no map.

Step values appear when the selected paused frame exposes the matching variable. At an exception stop, a unique exact Step in the top frame gets the failure marker. Shared locations show their ambiguity and the native exception link.

On a line with reviewed Step mappings, the breakpoint uses the first mapped native location. With member-level sync metadata alone, set breakpoints at function declarations. Stepping follows the native debugger. The source binding format is in `spec/07-debugger.md` at the kit root.

## Current limits
- No rename, no overload-aware navigation (same-arity overloads are reported as SEM002), no code actions other than create class.
- The dedicated Code, Native and origin views are tracked in T10. Steps lives in Run and Debug.
- The selected native language in `human.manage` determines the indexed files. Java, JavaScript, TypeScript, Python, Rust, GDScript, C# and Swift are recognized. Locally indexed inherited members link to their declaring file.
- Prose lines (unmarked text) are not highlighted.
- Not published to the Marketplace. A local VSIX is built at `dist/humanscript-kit-tools-0.1.0.vsix`.

## Install the local VSIX
```
code --install-extension tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix
```
Rebuild it after changes (run in this folder): `npx @vscode/vsce package --allow-missing-repository --skip-license --out dist/humanscript-kit-tools-0.1.0.vsix`. Runtime dependencies (`vscode-languageclient`) are bundled, so do not pass `--no-dependencies`.

## Tests
`test/run-host-test.sh` launches a real VS Code Extension Development Host with a throwaway profile. It checks activation, file associations, Java and Rust navigation, and JavaScript sync settings and save behavior. It prints `HOST TEST PASSED` on success and requires the `code` CLI on PATH.

`node --test test/debug.test.js` covers preparation and DAP failures. `test/run-debug-host-test.sh` exercises native runtimes in a real VS Code host. See `VALIDATION.md` at the kit root for setup and results.

## Run it from this repo
1. Open the kit root in VS Code.
2. Press F5 and choose **Run HumanScript Kit Tools** (uses `.vscode/launch.json`). An Extension Development Host window opens.
3. In that window, open the kit root and run the commands from the Command Palette (`Cmd+Shift+P`).

## Settings
- `humanscript.server.command` (default `hs`) and `humanscript.server.args` (default `["lsp"]`): how the language server starts. Use an absolute path if `hs` is not on the VS Code PATH.
- `humanscript.pythonPath` (default `python3`): needs PyYAML and jsonschema.
- `humanscript.javacPath` / `humanscript.javaPath`: JDK 21 recommended.

## Constraints
Commands use argument arrays, not a shell. The extension makes no network calls and sends nothing to an AI provider.
