# CLAUDE.md — HumanScript Implementation Kit (v0.3)

## What this repo is
A **specification kit** for HumanScript: a human-readable source layer that runs in parallel with native source (`human/` ↔ `src/`), linked by stable IDs. It is NOT yet a compiler, IDE plugin, or debugger. Current contents: normative docs (`spec/`), JSON Schema contracts (`contracts/`), a golden fixture (`examples/http-java/`), portable agent skills (`skills/`), a roadmap and ticket list (`implementation/`), and a validation script (`tools/validate_kit.py`).

Proposed first implementation: Java 21 + Maven, SQLite, JavaParser/Symbol Solver (or javac analysis), LSP/DAP. Rust, Go, and Godot are later targets.

## Read order before any change
1. `AGENTS.md` — binding repo rules (authoritative for agents).
2. `spec/00-decisions.md` — confirmed requirements, proposed defaults, MVP scope.
3. `spec/01-language.md`, `spec/02-compiler.md`, `spec/03-ir-and-mapping.md`, `spec/04-sync.md` — before writing any core code.
4. `implementation/TICKETS.md` (one ticket at a time) and `implementation/ROADMAP.md`.

## Rules for agents
- **Specs are normative.** If a spec conflicts with another spec or with a request, stop and surface a decision. Do not invent behavior.
- **One ticket at a time** from `implementation/TICKETS.md`. Respect the `Depends` column. Shared schema changes need coordinator review.
- **Do not claim completion** without acceptance evidence: tests, docs, changed-file list, actual command output, failures, and remaining risks.
- **Do not claim things are installed or working** when they are only specified. Proposed CLI commands, plugins, and backends are not executable until implemented.
- **Reuse existing symbols and contracts** before adding new ones. Check the existing schemas and `examples/` first.
- **Parse structured code deterministically.** AI handles prose only. Material ambiguity is a source diagnostic; do not repair intent automatically.
- **Native build must stay independent of AI.** Never bypass native build/test, authorization, package review, security, or secrets redaction.
- **Bidirectional sync:** compare against the accepted baseline (three-way). Never silently overwrite concurrent edits. Build failures leave accepted files unchanged.
- **Debugging:** use only actual runtime values. Do not claim debugger evidence that was not captured.
- **Privacy/secrets:** no API keys or secrets in the repo. Do not send unrelated repo content to any AI provider.

## Testing and validation
- Structural validation (schemas, sample YAML, skill headers, source hashes, source-map references):
  ```
  python3 tools/validate_kit.py
  ```
  Requires PyYAML and jsonschema.
- Golden fixture (Java 21, no network):
  ```
  javac -g -d <tmpdir> examples/http-java/src/*.java
  java -cp <tmpdir> Main
  ```
  Expected output: `HTTP fixture PASS`. Use the fake HTTP in the fixture; never call real Google or any external service in tests.
- `VALIDATION.md` records the last real results. Update it only with output you actually ran.

## Known gaps (do not assume these exist)
HumanScript parser, AI compiler, native package resolver, DAP/JDI integration, plugin builds, four-view UI, rename, overload-aware keys, Maven/other build tools, multi-module projects, and Spring Boot/Rust/Go/Godot backends. The reverse/sync engine and LSP exist only for one Java module (see the CLI and VS Code notes). The fixture map is intentionally not bound to a real debug build.

## Tooling in this repo
- Agent skills: `skills/hs-*` and `skills/hs/` (the `/hs` command that wraps the CLI) are the single source. `.claude/` is git-ignored and holds local-only symlinks to `skills/hs-*`, so Claude Code can load them as project skills on this machine. Edit skills under `skills/` only.
- VS Code: `tools/vscode-humanscript/` starts `hs lsp` and provides syntax highlighting, go-to-definition, hover, completion, diagnostics, a create-class quick fix, and the "Validate Kit" and "Build and Run Golden Fixture" commands. It is not the T10 plugin. Launch via `.vscode/launch.json` (F5). `.vscode/settings.json` maps `human/**/*.hs` to `humanscript` (opt-in, so Haskell `.hs` files are unaffected).
- CLI: `tools/hs-cli/` is a Node.js package (no dependencies) with the `hs` bin. Native languages are adapters in `tools/hs-cli/src/langs/` (Java, JavaScript, TypeScript, Python, Rust); add a language there, not in the engine. Go, C and C++ are not supported yet. Commands: `hs status`, `hs skill update`, `hs doctor`, `hs run`, `hs init` (creates project files and the mirrored `human/` skeleton from `src/`) and `hs sync a2b|b2a|both` (three-way sync against `.human/baseline.json`, preview by default, `--apply --plan <id> --provider claude|codex|agy`). Install with `tools/install.sh` (uses `npm link`). Tests: `cd tools/hs-cli && npm test`. Do not reintroduce Java for the CLI; the team chose npm. The native build check runs the project's own toolchain (javac, node, python3 or cargo) because that is the project's build, not the CLI implementation.
- Agent providers get one member per request, run in an empty temp dir with tools disabled, and return text only. Real agents were smoke-tested; the test suite uses the `mock` provider only.
- Extension checks: `tools/vscode-humanscript/test/run-host-test.sh` (real VS Code host, throwaway profile). Local package: `tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix`. Rebuild it after changing the extension.
- Describe the VS Code extension only with the features it has: LSP navigation, hover, completion, diagnostics and create-class. Do not say it has rename, a debugger (T11) or four views (T10). T09 is not closed: latency was measured only on 3-file projects.

## Working notes
- Documentation is primarily Vietnamese with English technical terms; keep existing language when editing a file.
- Keep edits minimal and scoped to the ticket or request. Do not rewrite specs for style.
- This directory is not a git repository at present; list changed files explicitly in reports.
