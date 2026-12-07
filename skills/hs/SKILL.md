---
name: hs
description: Run the HumanScript CLI from Claude Code. Use for "/hs init", "/hs sync a>b", "/hs sync b>a", "/hs sync a<>b", "/hs run" and "/hs run <file>". Run checks for changes first and syncs only when there are some. Creates the human/ mirror of a project native source, or synchronizes HumanScript (a) and native source (b) through the hs CLI.
argument-hint: "init | sync a>b | sync b>a | sync a<>b [--apply --plan <id>] [--provider claude|codex|agy] | run [file] [--provider claude|codex|agy] [--no-sync] [-- args]"
---
# hs

Thin wrapper around the `hs` CLI (`tools/hs-cli`, installed with `tools/install.sh`). It never edits human/ or src/ by hand: the CLI does the reading, planning, agent calls, build check and writing.

## Arguments
Parse `$ARGUMENTS` and map them to CLI arguments. Pass them as an argument array, never through a shell, so `>` and `<` are not interpreted.

| You type | Run |
|---|---|
| `init` | `hs init` |
| `sync a>b` or `sync a2b` or `sync a->b` | `hs sync a2b` |
| `sync b>a` or `sync b2a` or `sync b->a` | `hs sync b2a` |
| `sync a<>b`, `sync a><b`, `sync both` | `hs sync both` |
| `run` | `hs run` (manifest main class) |
| `run <file>` | `hs run <file>`: the class of `human/X.hs` (its `src/X.java`) or of `src/X.java` |
| `run <file> -- args` | the same, with the arguments after `--` passed to the program |

Direction: `a` is HumanScript (`human/`), `b` is native source (`src/`). `a>b` means human → native.

Keep the rest of the arguments as given: `--apply`, `--plan <id>`, `--provider claude|codex|agy`, `--allow-delete`, `--dir <path>`.

## Workflow for sync
1. If `hs` is not on PATH, set it up yourself: run `npm link` in `tools/hs-cli` (the package has no dependencies), then check `command -v hs`. Do not ask the user to run a script, and do not write new shell or batch files for this. Do not reimplement sync.
2. Without `--apply`, run the preview first. It writes nothing and calls no agent unless `--provider` is given. Show the plan exactly as printed, including the plan id.
3. If the user typed `--apply` and the plan id, run it. If they did not, stop after the preview and ask whether to apply. The CLI refuses to apply a plan whose id does not match the current state, so re-run the preview if anything changed.
4. Exit codes to report: 0 ok, 2 invalid/ambiguous source, 3 conflict or stale plan (nothing written), 4 native build failed (nothing written), 5 blocked by a native-side change, 6 provider or manifest problem, 64 usage error.
5. Conflicts (both sides changed the same member) are never resolved automatically. Show both sides and ask which one to keep.

## Workflow for run (the user edits HumanScript; you do the rest)
The user cares about HumanScript only. Compilation and native code are your job, not something to show them unless it fails.
The CLI does the whole chain in one call, and the same call works in a terminal:
1. Run `hs run [file] --provider <claude|codex|agy>`. The provider is the one the user named, or `claude`. It checks changes first at no cost. If nothing changed, it runs the program directly and no agent is called. If HumanScript changed, it syncs those members with that provider (this sends the changed members to the provider, so say so in the output) and then runs.
2. If the output says a conflict was found (exit 3), a change is blocked (exit 5), or no provider was given while changes are pending (exit 6), do not apply anything yourself. Show the message and ask the user.
3. Report the program output as printed. Do not claim the program behaves correctly unless its output shows it.
4. If a step fails, say which step and show its message. Explain the native error in HumanScript terms when the cause is clear.
5. For `--no-sync`, the change check is skipped. Use it only when the user asks.

Debugging at the HumanScript level (breakpoints in `human/*.hs`, locals and values shown in HumanScript) is NOT available. `hs run` only runs the native program. Do not claim a breakpoint, step or variable view worked. Offer the native run output as the only runtime evidence.

## Workflow for run (native only, for reference)
HumanScript is not executed directly. `hs run <file>` maps `human/X.hs` to `src/X.java`, compiles the whole native module with `javac` into `.human/run/classes`, then runs `main` of that class. If the class has no `main`, it only reports the compile result. Report the compile output and the program output as printed. A failed build is exit 4 and nothing runs. Do not claim the program behaves correctly unless its output shows it.

## Workflow for init
`/hs init` means: run `hs init` now, in the project the user is working in (the current directory, or the path they give with `--dir`). Do not write a script for it. Run it as an argument array, then report its output.
It creates `human.manage`, `human.rules`, the `human/` mirror from `src/`, the baseline and the maps. It refuses to overwrite existing files (exit 3 on conflicts, exit 64 on usage errors). It uses the directory name as the project name, cleaned up so it is valid; pass `--name` to choose another. If the directory has no `src/`, `init` creates only the manifest and the rules.
`project.context.md` is for both people and agents: what the project does and what is being built now. After init, draft the sections "Dự án này làm gì" and "Đang xây dựng gì" from the project's own files (README, manifest, code) and the user's words. Show the draft to the user and write it only after they confirm or correct it. Never put secrets or personal data in it.
After it runs, report the files it created and suggest `/hs sync both` as the next step.

## Doctor
`hs doctor` reports which tools are present (Node, javac, java, the agents) and which project files exist, in plain words. If something required is missing, Claude Code installs it itself, with the user's permission, and does not ask the user to run a script. Python is not needed by hs; it is used only by the kit's own validator.

## Limits to state when relevant
- The CLI currently supports one Java module built with `javac`. Maven, other build tools and multiple modules are not supported.
- Overloads with the same arity are reported as SEM002 and not synchronized.
- Creating a class file on the other side is supported; rename is not.
- Constructors are native-only.
- Other languages are not supported yet: only Java is parsed, synced and run.
- Debugging in HumanScript is not implemented (needs the T11 DAP/JDI adapter).

## Output
Report the command that ran, its exit code, the plan or result as printed, and any file that changed. Never say a sync succeeded without that output.
