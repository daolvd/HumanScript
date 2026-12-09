# Project workflow

**English** · [Tiếng Việt](workflow.vi.md) · [Documentation](README.md)

## Set up a project

Install the CLI from the repository root with `bash tools/install.sh`. Install the compiler or runtime for your target and authenticate an agent CLI if you plan to translate logic. Open the folder with `human.manage` as the IDE project.

```sh
hs init --dry-run
hs init --doc-lang en
hs doctor
hs status
```

Init detects the target and writes the manifest, rules, project context, HumanScript source tree and local agent instructions. For a custom layout use `hs init --target LANG --src PATH`. The current CLI works with a single selected native module. Check the detection output before initializing a project with multiple modules.

For AI-assisted work, `hs init` installs three skills under `.agents/skills/` and `.claude/skills/`. The agent uses `hs` for the project workflow, `humanscript-writer` to write or revise readable `.hs` files, and `humanscript-compiler` to check HumanScript and convert it to native code. The CLI automatically sends the relevant guidance when a sync needs a provider. In an existing project, run `hs skill update` to install the skills.

| File | Role |
| --- | --- |
| `human.manage` | Target, build, entry point, sync direction, autosync and provider order |
| `human.rules` | Project policy, including native validation and dependency rules |
| `project.context.md` | Bounded project context used in agent requests |
| `human/` and the native source root | Editable source trees linked by member IDs |
| `.human/baseline.json` and `.human/maps.json` | Accepted revision and member map. Commit them with source changes. |
| `.human/steps/` and `.human/maps/` | Reviewed Step documents and their source bindings, when available |
| `.human/stage/`, `.human/journal/` and `.human/run/` | Local staging, journal and run output |

## Write and sync

Use Java-style declarations, a short description of the class above its declaration, and explicit method returns. Mix exact statements with prose about inputs, effects, outputs and errors. Use `return` for a result and `-> { ... }` for the fallback of a braced `if`. Preserve observable boundaries, defaults and error behavior when adapting native code.

```sh
hs sync a2b
hs sync a2b --apply --plan PLAN_ID
hs run --require-current
```

Use the ID printed in the preview. Terminal `hs sync` and **Sync HumanScript** in the IDE use the providers and models in `human.manage`. A direct sync request in chat or `/hs sync` asks the skill to review and apply the plan in the same turn. The skill selects the provider for the current agent and passes the session model when known. With no model override, the agent CLI uses its default. `--config` explicitly selects the same manifest settings as terminal `hs sync`. `hs sync --preview --json` prints a read-only plan. Use `hs run human/Main.hs --require-current` to target a specific supported entry point.

For existing source, set `sync: BIDIRECTIONAL` in the selected module in the manifest and use `hs sync b2a --adopt`, then apply the same direction and flags with the preview ID. Review the generated behavior against native code and tests. Scan coverage depends on the adapter. Keep native-only declarations in the native tree.

```yaml
autosync: true
provider: [codex --model MODEL_ID, claude, agy]
```

Replace `MODEL_ID` with a model supported by the selected provider, or remove the model option to use the provider's default. `--mode` is an alias for `--model`. The manifest rejects `--yolo` with exit 5. Run `hs autosync --true` to authorize the checkout and inspect pending changes. `hs autosync --false` revokes that authorization. In IntelliJ, **Sync & Run** can approve the displayed plan for a single launch.

For Java, initialize or refresh the local CodeGraph index, then set `HS_CODEGRAPH=1` for apply. Related Java signatures go to the translation and comparison prompts. Review project context and exclude secrets from source snippets, rules and context. [Agent integration](../spec/12-agent-integration.md) · [Security](../spec/10-testing-security.md)

## Diagnose a failed conversion

| Result | What to check |
| --- | --- |
| `SYN002` or exit 2 | Check the indicated `.hs` line. Replace legacy return arrows with `return` and give a fallback arrow a braced body. |
| `GEN001` / `GEN002`, exit 2 | Read the member ID and provider failure detail. Check declarations, omitted conditions, effects, defaults and error cases against the intended behavior. |
| Exit 3 | Re-preview after edits. Review both sides of a conflict before choosing a resolution. |
| Exit 4 | Read the compiler or test output from the staged native build. Fix the HumanScript input or project setup and repeat preview. |
| Exit 5 | Check project policy, authorization and whether the build needs explicit `--allow-project-build`. |
| `AUT001` or exit 6 | The run can report a missing authorization or unsupported target/capability. Read the specific message and inspect the pending plan. |
| Exit 7 | Check the provider CLI, authentication, quota or filesystem error shown by the command. |

A failed apply leaves accepted files in place. Preserve the command, exit code, plan ID, member and diagnostic when reporting a failure. Check both `hs status` and your native test output after a successful apply. [CLI reference](../spec/11-cli-and-api.md) · [Target adapters](../spec/08-target-adapters.md)
