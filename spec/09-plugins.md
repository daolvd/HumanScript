# 09 — IDE, build and agent plugins
All plugins are proposed implementations. Thin clients call common compiler/index/debug services; no duplicated AI rules per IDE.

## VS Code (first reference client)
TypeScript extension: language id humanscript, `.hs` file association configurable (avoid Haskell collision; prefer workspace-specific association, optionally `.human` later), YAML human.manage, TextMate grammar; language client connects to hs-lsp via stdio, DAP adapter via registered debug type `humanscript`. Commands: Human: Adopt Project, Check, Compile Preview, Apply, Sync Preview, Resolve Conflict, Open Four Views, Show Origins, Manage Libraries, Debug, Run Human Tests. Views: Project tree, Problems, Generated Changes, Steps/Code/Native split, Debug stack, Libraries. Native content opened with normal language tooling; generated views read-only by default. File watcher does not overwrite unsaved buffer; show stale state. Workspace trust and explicit provider setup. Publish only after test; package VSIX later.

## IntelliJ plugin
Use IntelliJ Platform SDK, Kotlin or Java. FileType/Language, lexer/parser/PSI for structure, completion/annotator/navigation via LSP bridge or direct service client, ToolWindow for manager/origins, actions, native navigation. XDebugger integration or DAP bridge; verify Java debugging bridge capabilities and avoid two debuggers competing for same process. Build plugin with supported IntelliJ Gradle tooling pinned during implementation. Use plugin verifier and UI integration tests. Do not assume all IDE editions support same APIs. Avoid Haskell extension collision with opt-in association. No need to build an IDE from scratch.

## Maven plugin
Goals `hs:check`, `hs:compile`, `hs:sync`, `hs:verify`, optional `hs:test`; default check in CI verify, never auto-send code to AI on ordinary Maven build. Explicit generation goal, staging, native build without recursive invoking same goal (flag or separate reactor). Provide configuration skip only for non-production local workflows and report it; CI disallows skip. Gradle/Cargo/Go adapters later. Native build tool remains authoritative for native dependencies.

## CLI/MCP integration
MCP server optional; read tools `project_info`, `search_symbols`, `get_contract`, `get_views`, `get_origins`, `get_diagnostics`, `sync_status`; stage tools `plan_compile`, `plan_adopt`, `plan_sync`, `plan_fix`; write tool `apply_plan` requires approved plan ID, base revision and policy authorization. Test/debug tools require sandbox and real runtime evidence. No arbitrary shell endpoint. Separate read vs write capabilities. Agent Skills in kit can be loaded into compatible host; host-specific installation instructions may vary. Use AGENTS.md as policy, not hidden global prompt. Plugin manifests under implementation are templates, not installed plugins.

## UI acceptance
1. Type natural request and select existing API; Ctrl-click to definition, hover signature, rename preview.
2. Missing intent appears red diagnostic at original prose line; native not modified.
3. Four views and origin helper report display same function ID, source hashes and mapping.
4. Native edit -> sync preview, conflicts visible with keep/manual options.
5. Breakpoint in HS shows verified state, actual locals/stack after real debug.
6. Manager lists actual resolved libs/framework and version, not guessed names; user can inspect usages. Secrets never shown.
