# HumanScript Kit Tools (VS Code)

A thin, local VS Code extension for working on this kit. It starts the HumanScript language server (`hs lsp`) and adds kit commands. It is not the T10 plugin in `implementation/TICKETS.md`: there are no four views and no debugger yet.

## What it does
- Syntax highlighting for `humanscript` files (`.hs` inside `human/` folders, opt-in via `.vscode/settings.json`).
- Language server (`hs lsp`), started when a `humanscript` file is opened or a `human.manage` exists:
  - Go to definition (Cmd+click or F12) stays on the same side: in a human file it opens the human file, in a Java file the Java file.
  - Option+F12 (command **HumanScript: Go to Counterpart**) opens the matching file on the other side. VS Code does not allow binding Option+click to a different action (Option+click adds a cursor), so the shortcut is on the keyboard.
  - Hover: member key, both locations and sync status (synced, changed on one side, conflict, new, removed).
  - Completion of classes and members from both sides, plus HumanScript keywords in `human/`. Unsaved buffer text is used before saving.
  - Diagnostics: unbalanced braces, unreviewed intent (`CHƯA XÁC NHẬN`), members changed on one side, conflicts, classes missing on the other side, and `PROJ001` when `human.manage` is broken.
  - Quick fix **Create class on the other side** for a class with no counterpart. It creates the mirror file with an empty class.
- Command **HumanScript: Restart Language Server**.
- Command **HumanScript: Validate Kit** runs `tools/validate_kit.py`.
- Command **HumanScript: Build and Run Golden Fixture** compiles `examples/http-java/src` with `javac` into a temp directory, runs `Main`, and reports `HTTP fixture PASS`.

## What it does not do yet
- No rename, no overload-aware navigation (same-arity overloads are reported as SEM002), no code actions other than create class.
- No Steps/Code/Native views, origin UI or sync preview (T10).
- No debugger (DAP/JDI, T11).
- Language features only cover one Java module built with `javac`.
- Prose lines (unmarked text) are not highlighted.
- Not published to the Marketplace. A local VSIX is built at `dist/humanscript-kit-tools-0.1.0.vsix`.

## Install the local VSIX
```
code --install-extension tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix
```
Rebuild it after changes (run in this folder): `npx @vscode/vsce package --allow-missing-repository --skip-license --out dist/humanscript-kit-tools-0.1.0.vsix`. Runtime dependencies (`vscode-languageclient`) are bundled, so do not pass `--no-dependencies`.

## Tests
`test/run-host-test.sh` launches a real VS Code Extension Development Host with a throwaway profile and checks activation, command registration, `human/*.hs` language association, that non-`human/` `.hs` files are left alone, and that the language server answers go-to-definition, hover and completion on the golden fixture. It prints `HOST TEST PASSED` on success. It requires the `code` CLI on PATH.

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
