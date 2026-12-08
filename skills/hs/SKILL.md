---
name: hs
description: Adopt an existing project, scaffold a new project, synchronize HumanScript and native code, or run the native project from Claude Code, Codex or AGY. Use for "/hs init", "/hs sync", "/hs autosync --true", "/hs autosync --false" or "/hs run".
argument-hint: "init | sync a>b|b>a|a<>b|get|set|recommend | autosync --true|--false | run [file] [--provider claude|codex|agy] [--no-sync] [-- args]"
metadata:
  version: "0.2.0"
---
# hs

Use the `hs` CLI for initialization, synchronization, and native validation. Implement requested behavior in HumanScript and let the CLI generate and validate the native patch. Use `return` to exit a function. After a braced `if` branch, write `-> { ... }` or `else { ... }` for the fallback.

## Init writes the project's agent files
`hs init` installs `AGENTS.md` for all agents, `CLAUDE.md` for Claude Code, and this skill under `.claude/skills/hs/` and `.agents/skills/hs/`. When an agent does not discover skills automatically, read `AGENTS.md` and this skill from the project. Existing instructions and skill copies are preserved.

Read `project.context.md` for the project layout, configuration locations and native commands. Read `human.manage` for the configured source roots, build, sync direction, autosync and provider priority. For existing members, look up the member ID in `.human/maps.json` and open its `human` and `native` paths. Init can record the first file pairs as examples in the project context. The accepted member map is refreshed on apply.

## Arguments
Parse `$ARGUMENTS` and map them to CLI arguments. Pass them as an argument array, never through a shell, so `>` and `<` are not interpreted.

| You type | Run |
|---|---|
| `init` | `hs init` |
| `sync a>b` or `sync a2b` or `sync a->b` | `hs sync a2b` |
| `sync b>a` or `sync b2a` or `sync b->a` | `hs sync b2a` |
| `sync a<>b`, `sync a><b`, `sync both` | `hs sync both` |
| `sync get`, `sync set true\|false`, `sync recommend` | `hs sync get`, `hs sync set true\|false`, `hs sync recommend` |
| `autosync --true` | `hs autosync --true` to authorize this project and sync pending HumanScript changes |
| `autosync --false` | `hs autosync --false` to disable and revoke the local authorization |
| `status` | `hs status` (where the project stands and the next command; no agent calls) |
| `skill update` | `hs skill update` (refresh this skill's copy from the kit) |
| `run` | `hs run` (validate or launch using the manifest) |
| `run <file>` | `hs run <file>` for a HumanScript file or its native counterpart |
| `run <file> -- args` | the same, with the arguments after `--` passed to the program |

Direction: `a` is HumanScript (`human/`), `b` is the native source tree configured in `human.manage`. `a>b` means human → native.

Keep the rest of the arguments as given: `--apply`, `--plan <id>`, `--provider claude|codex|agy`, `--model MODEL_ID`, `--config`, `--allow-delete`, `--dir <path>`.

## Workflow for sync
1. If `hs` is not on PATH, set it up yourself: find the HumanScript kit (ask the user for its path if you do not know it), run `npm link` in its `tools/hs-cli` folder (the package has no dependencies), then check `command -v hs`. Do not ask the user to run a script, and do not write new shell or batch files for this. Do not reimplement sync.
2. For `/hs sync` or a direct request in chat to sync this project, inspect the plan with `hs sync --preview --json`. Preserve the requested direction. When omitted, use the manifest default (`a2b` for FORWARD, `both` for BIDIRECTIONAL). If the user only asks to preview or see what changed, return the plan and stop. Preview never calls a provider.
3. For actual sync, pass `--provider claude`, `--provider codex`, or `--provider agy` for the agent running this skill. Pass `--model MODEL_ID` only if the session model is known or the user specifies it. Honor an explicit provider override, or pass `--config` on its own if requested. Use the same selection for preview and apply. If the plan has work and no conflicts, blocked changes or unresolved approvals, immediately apply it with `hs sync --apply --plan ID` and the same direction and options. The user's sync request authorizes this apply. Keep explicit review requirements for deletion, conflict resolution, dependencies and project build scripts. If the CLI rejects a stale plan, preview again and stop if new work falls outside the user's request. Report the plan ID and the result. A supplied `--apply --plan ID` uses that exact ID.
4. Exit codes to report: 0 success, 2 invalid or ambiguous source or translation, 3 conflict or stale plan, 4 native validation failure, 5 blocked plan or policy, 6 unsupported capability or missing provider authorization, 7 provider failure, 64 usage error.
5. Conflicts (both sides changed the same member) are never resolved automatically. Show both sides and ask which one to keep, then run with `--prefer human` or `--prefer native`.
6. Edits to comments or `purpose` only show as `accept`: applying them updates the baseline and calls no agent.
7. A HumanScript member that still has a `CHƯA XÁC NHẬN` / `UNREVIEWED` line (body or purpose) is blocked and never sent to an agent. Ask the user to write the real text; do not fill it in for them.
8. After each translation a second agent call checks that it does what its source says (GEN002 when it does not, nothing written). Report the issues it names. `--no-verify` skips it; use that only when the user asks.
9. The apply output prints each member it wrote (`--- written ...`). Show it to the user.

## Enable autosync and run
1. On explicit `/hs autosync --true`, read `human.manage`. If `provider` is present, run `hs autosync --true` to authorize the listed providers for this checkout on this machine. If it is absent, pass `--provider claude`, `--provider codex` or `--provider agy` for the current agent. Ask which one to use only if the current agent is unclear. The command attempts a forward sync immediately. `/hs autosync --false` disables it and removes the local authorization.
2. Use `hs run [file]` both from the agent and from a terminal. With `autosync: true`, it checks for pending HumanScript changes, translates using the first authorized provider in `human.manage`, verifies and validates the staged native changes, then runs the native adapter. For `provider: [codex, claude, agy]`, the priority is index 0 `codex`, index 1 `claude`, then index 2 `agy`. Advance only when a provider cannot complete a CLI request. Adding a provider requires a fresh opt-in. Pass a one-time `--provider` only when the user explicitly supplies it.
3. With `autosync: false`, `hs run` works on current native files unless the user explicitly supplies `--provider` for this run. `--no-sync` skips the change check. Use `hs sync` to preview and apply separately. File saves can record comment or purpose edits automatically. Use a reviewed sync to translate behavioral edits.
4. Report conflicts, blocked changes, translation issues and native build failures with the CLI message. If the adapter validates without launching, use the verified native launcher from project context. Ask about the framework or launch command only when the project lacks that information and the request requires launching. Report the actual program output.

Debugging at the HumanScript level (breakpoints in `human/*.hs`, locals and values shown in HumanScript) is NOT available. Use the native program's output for runtime evidence and the adapter output for build or type-check evidence.

## Workflow for run (native only, for reference)
`hs run <file>` uses the corresponding relative path under the native source root in `human.manage`. It builds or checks the configured module, then runs a native entry point where the adapter supports one. Rust runs the crate binary. Framework tests and launchers may need the native project environment. Report the checks and program output you actually observed. A failed build exits 4.

## Adopt an existing project
1. Locate the native project root and read its instructions, README, build manifests and representative source locally. Identify its language, production source root and public interfaces. Identify its framework, package manager, entry points and tests where the project establishes them. Use manifests, imports and tests as evidence. Framework recognition is optional for adoption and sync. If the framework is unclear, continue with the supported language adapter. Ask about the framework when a requested scaffold, launch or framework-specific change depends on that answer.
2. Run `hs init --dry-run` in that root. Compare the reported language, source directory and build with what you found. If the repository contains several modules or a different layout, pass the matching `--target LANG --src PATH` and preview again. Select the module the user wants to work in. Keep tests, vendored code and generated files outside the managed source tree.
3. Run `hs init` with the same options, minus `--dry-run`. Keep the native source, dependencies, IDE configuration and build files as they are. If the project is already initialized, inspect `human.manage` and run `hs status`.
4. Record verified framework conventions, native configuration paths, module and API roles, entry points and build/test commands in `project.context.md`. Include a few real HumanScript ↔ native file pairs, then use `.human/maps.json` for individual mappings. Record native configuration by path and purpose. Keep credentials, environment values, personal data and unrelated source out of context and prompts.
5. Read the mapped native member and its nearby declarations before editing the HumanScript mirror. Derive observed behavior from the matching native source, tests and user requirements. Mark gaps in intent for review. For new behavior, write the HumanScript contract first and use the sync workflow above. The CLI sends the changed member, its native counterpart, their paths and bounded context to the selected provider.
6. For Maven and Gradle projects, review the build and tests before using `--allow-project-build`. The CLI runs the offline native test task. For other frameworks, check what the adapter validates and run the project's native tests and launcher in its own environment. Report the commands and results.

## Create a new project
When the user asks for a new project, use their chosen framework and language. If the request needs a framework and the choice is unclear, ask which framework they want. In an empty directory, create the minimal native project, including its manifest, source root and build/test entry points. Use the framework's standard scaffold when available and observe the project's dependency-review rules. Then follow the adoption workflow above. Create the first feature in `human/`, preview the HumanScript → native plan, and verify the generated patch with native checks.

Init reports a newer version of this skill from the official HumanScript GitHub repository when published. Use `--offline` to skip the lookup. After updating the kit, `hs skill update` refreshes the local copies with backups.

### Create and run FastAPI, LangChain, or both

- **FastAPI.** For a new project using uv, initialize a Python project with `uv init --bare`, add `uv add 'fastapi[standard]'`, and create an app package with an ASGI object such as `app` in `app/main.py`. Declare `entrypoint = "app.main:app"` under `[tool.fastapi]` in `pyproject.toml`. Keep route decorators, dependency injection and app lifespan in native wiring. Put the feature behavior in an importable service function with a HumanScript contract. Adopt the project with `hs init`, apply the reviewed sync plan, run the app's tests (for example with FastAPI's `TestClient`), then launch it locally using `uv run fastapi dev`. Verify a route response before reporting that it ran.
- **LangChain.** Use Python 3.11 or newer and the project's dependency manager, for example `uv add langchain`. Choose a model integration only if required by the task. Keep API keys in the project's existing secret mechanism. Put the workflow behind a function with explicit inputs and outputs in `human/`. Use a fake or injected model to test it locally, and run the native entry point in the project environment (for example `uv run python -m app.main` for a package with a runnable entry point).
- **Both.** Have the FastAPI route call an importable LangChain service. For integration tests, inject a fake model and assert the HTTP status and response body. Use `hs run` for the managed Python syntax check, then the app's own tests and server command for runtime evidence.

For an existing project, use its package manager, ASGI import path, dependency set and test commands. Record them in `project.context.md`. Apply the same workflow to frameworks such as Flask, Django, Express and NestJS using their projects' own manifests and launch commands.

## Doctor
`hs doctor` reports which tools and project files are present. Install required tools according to the project's instructions. The Python adapter uses `python3`; the kit validator also requires PyYAML and jsonschema.

## Limits to state when relevant
- The CLI supports one native module: Java (javac or a standard Maven/Gradle project), JavaScript, TypeScript, Python, Rust, GDScript, C# and Swift. Frontend bundlers, npm/pnpm workspaces and multi-module builds need their own validation outside the CLI. SwiftUI apps use Xcode to build the scheme and launch the app.
- Overloads with the same arity are reported as SEM002 and not synchronized.
- Creating a class file on the other side is supported; rename is not.
- Constructors are native-only.
- Go, C and C++ are outside the current adapters. Rust can create top-level module files and adds their `mod` declaration. Rust ownership, borrowing and lifetimes are checked by the native compiler.
- Python and JavaScript/TypeScript classes map to files by name. Top-level functions belong to a container named after the file.
- Syntax that the scanner does not classify is native-only, not synced.
- Debugging in HumanScript is not implemented (needs the T11 DAP/JDI adapter).

## Output
Report the command that ran, its exit code, the plan or result as printed, and any file that changed. Never say a sync succeeded without that output.
