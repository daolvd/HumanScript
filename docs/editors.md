# HumanScript in your IDE

**English** · [Tiếng Việt](editors.vi.md) · [Documentation](README.md)

Install `hs` and the target toolchain before opening a trusted local project. Install the VSIX via **Extensions → … → Install from VSIX…** and the IntelliJ ZIP via **Settings → Plugins → ⚙ → Install Plugin from Disk…**. [Downloads and version requirements](releases.md)

| Task | VS Code | IntelliJ IDEA |
| --- | --- | --- |
| Connect the CLI | Make `hs` available on PATH or set `humanscript.server.command` to its absolute path. | Make `hs` available on the IDE's PATH or set `HS_EXECUTABLE` in the IDE's launch environment. |
| Edit a method | Use completion, hover, formatting and definition in `.hs`. Use the counterpart command to inspect native source. | Edit and format `.hs` in the pink managed folder. The optional JetBrains LSP integration depends on the installed IDE modules. |
| Sync and run | **HumanScript: Recommend Sync** shows a plan. Use `hs sync` and `hs run` from the IDE terminal. | The Run gutter at a supported `main` or **Current File** launches the native entry point after required sync. Click **Sync HumanScript** to review a plan independently. |
| Debug | Run **HumanScript: Debug Project** with the adapter for your target. | Use a local Java **Application** debug configuration with its normal **Build** step. |

## Investigate a failure from HumanScript

1. Save and sync your sources. Put a breakpoint on a mapped `.hs` line or on the method declaration when the project has only member mappings.
2. Launch the native debugger. Open **Human** after it pauses. Select a Step from the panel or picker to open its `.hs` location. Use the debugger's **Step Into** to follow a call.
3. Inspect variables from the paused frame and correct the matching HumanScript method. Open native source from a Step when you need implementation detail. Sync and rebuild before verifying the fix.

A reviewed Step map enables per-Step navigation. Sync normally produces member mappings. An invalid or stale map can block a breakpoint. Debugger values depend on what the paused frame exposes. The VS Code adapter can mark a failed Step at a unique mapped exception location. [Source-map format](../spec/07-debugger.md)

For debugger prerequisites, available commands and the sandbox fixture, see the [VS Code extension guide](../tools/vscode-humanscript/README.md) and the [IntelliJ plugin guide](../tools/intellij-humanscript/README.md).
