# HumanScript Kit Tools (VS Code)

A thin, local VS Code extension for working on this kit. It is a **pre-LSP scaffold** for the ideas in `spec/09-plugins.md`, not the T10 plugin in `implementation/TICKETS.md`.

## What it does
- Syntax highlighting for `humanscript` files (`.hs` inside `human/` folders, opt-in via `.vscode/settings.json`).
- Command **HumanScript: Validate Kit** runs `tools/validate_kit.py`.
- Command **HumanScript: Build and Run Golden Fixture** compiles `examples/http-java/src` with `javac` into a temp directory, runs `Main`, and reports `HTTP fixture PASS`.

## What it does not do yet
- No diagnostics, completion, hover or go-to-definition (needs hs-lsp, T09).
- No Steps/Code/Native views, origin UI or sync preview (T10).
- No debugger (DAP/JDI, T11).
- Prose lines (unmarked text) are not highlighted.
- Not published to the Marketplace. A local VSIX is built at `dist/humanscript-kit-tools-0.1.0.vsix`.

## Install the local VSIX
```
code --install-extension tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix
```
Rebuild it after changes: `npx @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license --out dist/humanscript-kit-tools-0.1.0.vsix` (run in this folder).

## Tests
`test/run-host-test.sh` launches a real VS Code Extension Development Host with a throwaway profile and checks activation, command registration, `human/*.hs` language association, and that non-`human/` `.hs` files are left alone. It prints `HOST TEST PASSED` on success. It requires the `code` CLI on PATH.

## Run it from this repo
1. Open the kit root in VS Code.
2. Press F5 and choose **Run HumanScript Kit Tools** (uses `.vscode/launch.json`). An Extension Development Host window opens.
3. In that window, open the kit root and run the commands from the Command Palette (`Cmd+Shift+P`).

## Settings
- `humanscript.pythonPath` (default `python3`): needs PyYAML and jsonschema.
- `humanscript.javacPath` / `humanscript.javaPath`: JDK 21 recommended.

## Constraints
Commands use argument arrays, not a shell. The extension makes no network calls and sends nothing to an AI provider.
