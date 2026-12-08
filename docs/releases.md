# HumanScript IDE Plugins 0.1.0 Preview

**English** · [Tiếng Việt](releases.vi.md) · [Documentation](README.md)

These packages connect your HumanScript project to the native tools in each IDE. Install the corresponding `hs` CLI from the release source with `bash tools/install.sh`. Each IDE uses that CLI and the project's native toolchain.

| Package | Requirements and installation |
| --- | --- |
| [HumanScript for VS Code](../tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix) | VS Code 1.85 or later per the manifest in the 1.x series. Verified on VS Code 1.149.0. Use **Extensions → Install from VSIX…**. |
| [HumanScript for IntelliJ IDEA](../tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip) | IDEA 2025.3 (build 253), verified on 2025.3.2. Use **Settings → Plugins → Install Plugin from Disk…**. |

Install the language's debugger or adapter before starting a native debugging session. The IntelliJ Human debugger integration covers Java. VS Code supports mapped debugging on the adapters listed in the editor guide. Use the **Human** debugger panel or Steps picker to follow mapped execution in `.hs`. Step details depend on the project having reviewed Step mappings.

Download [SHA256SUMS](SHA256SUMS) into the same folder as both packages and run `shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux.

See the [editor guide](editors.md) for starting a session, the [validation report](../VALIDATION.md) for tested cases and the [publishing guide](publishing.md) for store submission.
