# HumanScript — Implementation Kit v0.3

**English** · [Tiếng Việt](README.vi.md)

[Documentation](docs/) · [IDE downloads](docs/releases.md)

HumanScript lets you write application logic in `.hs` files by mixing structured syntax with sentences in English or Vietnamese. Once you sync the files, the target language's compiler and debugger run the native code as a regular project. An agent participates during code translation.

```text
/** Calculate the points left after charging a fee. */
class Points {
    int afterFee(int balance, int fee) {
        int remaining = balance - fee;
        if (remaining < 0) {
            Return zero points.
        } -> {
            return remaining;
        }
    }
}
```

Use `return` to exit a function. After a braced `if`, use `-> { ... }` or `else { ... }` when the condition is false. If an older file uses `-> value`, change it to `return value`.

## How HumanScript works

Developers and AI work together on the application logic in HumanScript. The developer defines the intended behavior and reviews changes. AI translates the agreed logic into the project's target language. This gives developers a way to work with a new programming language while keeping the application logic readable and under their control.

```mermaid
flowchart TD
    HS["HumanScript (.hs)<br/>Developer and AI work on the logic together"]
    Target["Target programming language<br/>Python, Java, Rust, TypeScript, …"]
    Native["Native code<br/>Regular project source for build, run, and debug"]
    HS -->|AI translates the logic| Target
    Target -->|Validate and sync into the project| Native
```

The preview makes no provider calls. Apply uses the approved plan ID and rechecks source files before publishing. A failed comparison or build leaves the accepted files usable. Support for Steps, typed IR and debugging varies by adapter. In `BIDIRECTIONAL` mode you can also review changes from native code using `b2a`. [Sync rules](spec/04-sync.md) · [Steps and source maps](spec/03-ir-and-mapping.md)

## Current support

### Native languages

`hs init` and `hs sync` work with one native module at a time. Adoption reads recognized declarations and can populate their `.hs` bodies using Java-style signatures and everyday language. Forward sync writes code for the project's original language. Constructors and other declarations outside the adapter's scope stay in native source. [Sync rules](spec/04-sync.md) · [Adapter reference](spec/08-target-adapters.md)

| Language | What can be adopted and synced | Native validation and run | Debug from `.hs` |
| --- | --- | --- | --- |
| Java | Class methods including `main`, with supported class and interface contracts | JDK 21 for standalone apps. Single-module Maven and Gradle projects, including Spring Boot, can run their offline `test` task with `--allow-project-build`. | IntelliJ IDEA. VS Code for `build: javac`. |
| JavaScript | Top-level named functions and class methods. Top-level calls stay native. | Node.js syntax check and script launch. | VS Code |
| TypeScript | Named functions and class methods with supported type signatures. Type aliases and namespaces stay native. | `tsc` for type checking when installed. Otherwise, syntax checking and script launch require Node.js with type stripping. | VS Code |
| Python | Top-level functions and class methods. A default argument can block adoption if the generated declaration loses its calling behavior. | Python syntax check and script launch. Use the native environment to run FastAPI and LangChain apps. | VS Code |
| Rust | Top-level functions including `main`, methods in `impl` blocks and simple traits. Macro definitions and generic trait implementations stay native. | Cargo builds the crate and can launch its binary. | VS Code |
| GDScript | Script methods and simple named inheritance. Scenes, signals and nested classes stay native. | Godot 4.5+ validates scripts headlessly and can launch a configured script. Requires a root `project.godot`. Set `HS_GODOT_BIN` if Godot is outside `PATH`. | VS Code with a running Godot editor |
| C# | Simple classes, interfaces, abstract methods and overrides. Partial classes and explicit interface implementations stay native. | Staged build support is limited to one dependency-free SDK project. Runtime validation with .NET is pending. | Pending |
| Swift | Simple functions, types, protocols and overrides. Extensions and generic declarations stay native. | Standalone compilation with `swiftc`. App projects can use SDK type checking and launch through Xcode. | Pending |

**Validation coverage.** Codex adoption passed with the default comparison on Java, Rust and a Python fixture with required arguments. Java and Rust also passed real-provider forward sync in fixture workflows. The automated suite uses mock translations with native toolchains for additional targets. C, C++, Go and Kotlin have no adapter in this kit. [Test results and per-attempt logs](VALIDATION.md)

### Work in your IDE

- **IntelliJ IDEA and VS Code** highlight Java-style methods, fields and variables in `.hs`, style Vietnamese prose with likely verbs in bold, indent blocks, and offer formatting and completion. Selecting a uniquely matched managed project type can add its import in `.hs`. [Editor validation](VALIDATION.md#mixed-java-and-vietnamese-editing-in-intellij-and-vs-code-2026-12-08)
- **Debugging** starts with a breakpoint in the `.hs` gutter. With reviewed Step maps, the **Human** panel and Steps picker navigate Steps in `.hs`. **Step Into** enters the called method, and a separate link opens native source for details. IntelliJ shows live values in **Variables**. VS Code can also show observed values in **Human** and mark the failed Step when the exception maps to one Step. [IntelliJ debugger guide](tools/intellij-humanscript/README.md#test-in-the-sandbox-ide) · [VS Code debugger guide](tools/vscode-humanscript/README.md#debug-a-humanscript-project)
- **Run** a HumanScript entry point from the gutter at `main` or select **Current File** in IntelliJ. If there are pending edits and the provider needs approval, **Sync & Run** shows the plan and continues to the native build after sync passes. Use the **Sync HumanScript** toolbar button to review a plan independently of Run. [IntelliJ guide](tools/intellij-humanscript/README.md#run-and-sync-from-the-editor)

## Get started with a project

Install Node.js 18 or later and the toolchain for your native project. From this kit, run `tools/install.sh` to put `hs` on your PATH. Install the IDE package using its guide above.

```sh
cd my-project
hs init --dry-run
hs init
hs sync a2b --provider codex
```

`hs init` detects the language, source root and build, then writes `human.manage`, `human.rules`, project context and agent instructions. For an existing project, it also creates `.hs` skeletons from supported native signatures. Replace `CHƯA XÁC NHẬN` or `UNREVIEWED` in a function body with the intended behavior before syncing that function. For an English project scaffold, use `hs init --doc-lang en`. [CLI and storage](spec/11-cli-and-api.md) · [Agent skill](skills/hs/SKILL.md)

| Command | What it does |
| --- | --- |
| `hs status` | Show project state and suggested next steps |
| `hs doctor` | Check tools and project files |
| `hs sync` | Sync directly using the providers and models in `human.manage`. |
| `/hs sync` (agent skill) | Sync directly using the current agent's provider. |
| `hs sync --config` | Sync directly using the provider order and models in `human.manage`. |
| **Sync HumanScript** (IntelliJ or VS Code) | Review and apply using the same provider configuration as `hs sync --config`. |
| `hs sync a2b` | Sync HumanScript → native |
| `hs sync b2a` | Sync native → HumanScript in a bidirectional project |
| `hs sync b2a --adopt` | Include untouched method skeletons from `hs init` in reverse sync |
| `hs sync both` | Sync both sides of a bidirectional project |
| `hs sync --preview` | Show pending changes without applying them |
| `hs run` | Validate or launch the native project according to its adapter |
| `hs skill update` | Refresh the project's copy of the HumanScript agent skill |

The accepted baseline lives in `.human/baseline.json`. Keep it and `.human/maps.json` with the project. `human.manage` selects the sync direction. `FORWARD` allows only `a2b`, while `BIDIRECTIONAL` allows both directions. The CLI surfaces competing edits to a member as a conflict. A metadata-only change can update the baseline without a provider call. A function's `purpose` is optional context.

Sync calls the provider to translate each changed member, then makes a separate call to check the translation against its source. It validates the staged native build before writing. Use `hs run` to launch the application. If it reports `GEN002`, read the affected member and the reason for rejection in the CLI output. Exit code 2 covers translation and parse errors, 3 covers conflicts and stale plans, 4 covers native build or test failures, and 7 covers provider or I/O failures. A rejected apply leaves the accepted artifacts in place. [CLI exit codes](spec/11-cli-and-api.md) · [Security and testing](spec/10-testing-security.md)

### Adopt an existing native project

For a project using `BIDIRECTIONAL` sync, initialize it and preview which method bodies the provider will describe from the existing source.

```sh
hs init
hs sync b2a --adopt
hs sync b2a --adopt --apply --plan PLAN_ID --provider codex
```

Replace `PLAN_ID` with the ID from the preview. Apply checks the generated descriptions and validates a staged copy of the native project before writing the HumanScript, baseline and member mappings. It keeps the native source intact. Review the resulting `.hs` before using it as the basis for changes.

The preview lists functions it can adopt, including recognized entry points such as Java's `main`, and counts native-only entries by file. HumanScript uses familiar Java-style declarations and blocks. Explain the work in everyday language, such as “Add one item to the cart.” Keep rules that affect the result, such as a maximum count, and use structured code where it makes an exact rule easier to read. In Rust, `i32` appears as `int` and `bool` as `boolean`. Types with platform-specific behavior, such as `usize`, retain their native names.

### Customize your Writer skill

Give each project its own HumanScript writing style. Open the installed `humanscript-writer/SKILL.md` under `.agents/skills/` for Codex or `.claude/skills/` for Claude. Rewrite **Project writing rules** in your team's words and replace the examples in `references/style-examples.md`. Tell the agent to use that skill for `.hs` edits. Java naming and braced control flow are starting points. Choose syntax forms your adapter supports, and show how your team wants to explain what calls a function, its decisions and where the result goes. For example, require a short input → output example on functions that apply a business limit. [Writer skill template](skills/humanscript-writer/SKILL.md)

To apply the same style to automated adoption via `hs sync b2a`, also edit **Provider guidance** in the Writer skill in your own kit checkout. The CLI reads that section from the kit. `hs skill update` saves a `.bak` of a changed project copy before refreshing it.

### Use CodeGraph with Java

With CodeGraph installed, run these commands in the directory that contains `human.manage`.

```sh
codegraph init -i
hs sync a2b
HS_CODEGRAPH=1 hs sync a2b --apply --plan PLAN_ID --provider codex
```

Replace `PLAN_ID` with the ID from the preview. The provider receives the changed member pair and bounded relevant context. CodeGraph helps resolve Java calls so the translator and the verification call can see related signatures. Use `codegraph sync` to refresh the local index and add `.codegraph/` to the project's `.gitignore`.

### Sync on demand

`hs init` includes these defaults in new manifests.

```yaml
autosync: false
provider: claude --model haiku
```

| Where you sync | Provider and model |
| --- | --- |
| Ask the agent to sync or type `/hs sync` | The skill previews and applies an eligible plan in that turn. The CLI uses the same provider as the active agent and its model when known. |
| Terminal with `hs sync` | Review the plan and confirm it to launch the external provider in `human.manage`. The example above selects Claude Haiku. |
| IntelliJ or VS Code with **Sync HumanScript** | Uses the providers and models in `human.manage`. |

Use `hs sync --preview` for a read-only plan with zero agent calls. In a non-interactive terminal, apply the reviewed plan with `hs sync --apply --plan PLAN_ID`. `--config` explicitly selects the same manifest settings. A model pin applies to both translation and behavior comparison. An entry without a pin uses the provider CLI default. Run `hs skill update` in existing projects to refresh their copy of `/hs`.

IntelliJ's **Sync & Run** approves the displayed plan for one run. In the CLI, `hs run --provider claude` explicitly requests sync for that run. Use `hs autosync --true` to authorize ongoing automatic sync in this checkout. Sync checks the translation and runs native validation before launching. If several providers are configured, the next one is tried when the current provider cannot complete the request. Conflicts, rejected translations and native validation failures stop the run.

Use `hs autosync --false` to revoke local authorization and turn autosync off. `hs run --no-sync` uses the accepted native code for that CLI invocation. [Sync before run](spec/04-sync.md#opt-in-forward-sync-before-run)

## Project layout

For a custom layout, select the source root with `hs init --target LANG --src PATH`. Use the normal framework and IDE launchers for framework apps. [Target adapters and limits](spec/08-target-adapters.md)

| Location | What it contains |
| --- | --- |
| `human/` and the configured native source root | HumanScript and the linked native code |
| `human.manage`, `human.rules`, `project.context.md` | Build, sync policy and relevant project conventions |
| `.human/baseline.json` and `.human/maps.json` | Accepted state and member mappings |
| [`spec/`](spec/) and [`contracts/`](contracts/) | Language, compiler, debugger and data contracts |
| [`examples/`](examples/) | Golden fixtures and runnable examples |
| [`implementation/`](implementation/) | Roadmap and tickets |

Run `npm --prefix tools/hs-cli test` for the CLI checks and `python3 tools/validate_kit.py` for the kit schemas and fixtures. The validator requires PyYAML and jsonschema. A few target checks require their own toolchains. [Validation results](VALIDATION.md)
