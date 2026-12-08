# HumanScript — Implementation Kit v0.3

**English** · [Tiếng Việt](README.vi.md)

HumanScript lets you write application logic in `.hs` files by mixing structured syntax with sentences in English or Vietnamese. Once you sync the files, the target language's compiler and debugger run the native code as a regular project. An agent participates during code translation.

```text
/** Calculate the points left after charging a fee. */
class Points {
    int afterFee(int balance, int fee) {
        int remaining = balance - fee;
        If remaining is negative, return 0.
        return remaining;
    }
}
```

## How HumanScript works

```mermaid
flowchart TD
    Author["Developer edits .hs in the IDE"] --> Preview["hs plans from both source trees and the accepted baseline"]
    Preview -->|Conflict| Stop["Show the diagnostics or diff to the developer"]
    Preview -->|Approve plan| Candidate["Parse the source and ask the provider for a translation"]
    Context["human.manage, human.rules and relevant signatures"] --> Candidate
    Candidate --> Verify["Check the translation against the intent and validate staged native code"]
    Verify -->|Failed| Stop
    Stop -->|Fix and preview again| Author
    Verify -->|Passed| Accept["Publish native code, source maps and the new baseline"]
    Accept --> Native["Run or debug in the IDE with the native toolchain"]
    Native -->|Debugger pauses| Map["Map the real frame back to .hs or a Step when available"]
    Map --> Author
```

The preview makes no provider calls. Apply uses the approved plan ID and rechecks source files before publishing. A failed comparison or build leaves the accepted files usable. Support for Steps, typed IR and debugging varies by adapter. In `BIDIRECTIONAL` mode you can also review changes from native code using `b2a`. [Sync rules](spec/04-sync.md) · [Steps and source maps](spec/03-ir-and-mapping.md)

### Work in your IDE

- **IntelliJ IDEA** opens `.hs` with HumanScript Kit. For Java, set a breakpoint in the `.hs` gutter, inspect **Human** when the debugger pauses, and open Java source for details when needed. [IntelliJ plugin and guide](tools/intellij-humanscript/README.md)
- **VS Code** supports editing `.hs`, reviewing sync recommendations, and debugging from HumanScript on the runtimes listed in its guide. [VS Code extension](tools/vscode-humanscript/README.md)
- **Rust in IntelliJ** uses JetBrains' Rust plugin to run and test with Cargo. HumanScript gutter breakpoints and the Human debug panel in the current IntelliJ plugin are integrated with Java. [Verb-detection starter project](playground/demo-rust-verbs/) · [Validation report](playground/demo-rust-verbs/VALIDATION.md)

## Get started with a project

Install Node.js 18 or later and the toolchain for your native project. From this kit, run `tools/install.sh` to put `hs` on your PATH. Install the IDE package using its guide above.

```sh
cd my-project
hs init --dry-run
hs init
hs sync a2b
# Replace PLAN_ID with the ID in the preview and choose a provider you have installed.
hs sync a2b --apply --plan PLAN_ID --provider codex
```

`hs init` detects the language, source root and build, then writes `human.manage`, `human.rules`, project context and agent instructions. For an existing project, it also creates `.hs` skeletons from supported native signatures. Replace `CHƯA XÁC NHẬN` or `UNREVIEWED` in a function body with the intended behavior before syncing that function. For an English project scaffold, use `hs init --doc-lang en`. [CLI and storage](spec/11-cli-and-api.md) · [Agent skill](skills/hs/SKILL.md)

| Command | What it does |
| --- | --- |
| `hs status` | Show project state and suggested next steps |
| `hs doctor` | Check tools and project files |
| `hs sync a2b` | Preview HumanScript → native |
| `hs sync b2a` | Preview native → HumanScript for a bidirectional project |
| `hs sync b2a --adopt` | Include untouched method skeletons from `hs init` in the reverse preview |
| `hs sync both` | Preview changes from both sides of a bidirectional project |
| `hs run` | Validate or launch the native project according to its adapter |
| `hs skill update` | Refresh the project's copy of the HumanScript agent skill |

The accepted baseline lives in `.human/baseline.json`. Keep it and `.human/maps.json` with the project. `human.manage` selects the sync direction. `FORWARD` allows only `a2b`, while `BIDIRECTIONAL` allows both directions. The CLI surfaces competing edits to a member as a conflict. A metadata-only change can update the baseline without a provider call. A function's `purpose` is optional context.

During apply, a second provider call checks the translation by default. If it reports `GEN002`, read the affected member and the reason for rejection in the CLI output. Exit code 2 covers translation and parse errors, 3 covers conflicts and stale plans, 4 covers native build or test failures, and 7 covers provider or I/O failures. A rejected apply leaves the accepted artifacts in place. [CLI exit codes](spec/11-cli-and-api.md) · [Security and testing](spec/10-testing-security.md)

### Adopt an existing native project

For a project using `BIDIRECTIONAL` sync, initialize it and preview which method bodies the provider will describe from the existing source.

```sh
hs init
hs sync b2a --adopt
hs sync b2a --adopt --apply --plan PLAN_ID --provider codex
```

Replace `PLAN_ID` with the ID from the preview. Apply checks the generated descriptions and validates a staged copy of the native project before writing the HumanScript, baseline and member mappings. It keeps the native source intact. Review the resulting `.hs` before using it as the basis for changes.

The preview lists functions it can adopt, including recognized entry points such as Java's `main`, and counts native-only entries by file. HumanScript uses familiar Java-style declarations and blocks. Explain the work in everyday language, such as “Add one item to the cart.” Keep rules that affect the result, such as a maximum count, and use structured code where it makes an exact rule easier to read. In Rust, `i32` appears as `int` and `bool` as `boolean`. Types with platform-specific behavior, such as `usize`, retain their native names.

Coverage depends on the adapter. Some constructs, such as Rust macro definitions, stay in native source. The comparison can reject a translation when it loses a calling rule, such as a Python argument with a default value. C and C++ are outside the current adapter set. [Adoption and sync rules](spec/04-sync.md) · [Adapter limits](spec/08-target-adapters.md)

### Use CodeGraph with Java

With CodeGraph installed, run these commands in the directory that contains `human.manage`.

```sh
codegraph init -i
hs sync a2b
HS_CODEGRAPH=1 hs sync a2b --apply --plan PLAN_ID --provider codex
```

Replace `PLAN_ID` with the ID from the preview. The provider receives the changed member pair and bounded relevant context. CodeGraph helps resolve Java calls so the translator and the verification call can see related signatures. Use `codegraph sync` to refresh the local index and add `.codegraph/` to the project's `.gitignore`.

### Sync before running

To opt in, list the providers in priority order in `human.manage`, for example `provider: [codex, claude, agy]`, and run `hs autosync --true` once for this checkout. The first authorization also checks pending changes. After that, `hs run` syncs through the same comparison and native gates before launching. It tries the next authorized provider if the current provider is unavailable or the request fails. Conflicts, rejected translations and native validation failures stop the run.

Use `hs autosync --false` to turn it off and revoke local provider authorization. `hs run --no-sync` uses the accepted native code for that invocation. IDE actions can show or change the setting and recommend a sync. Provider authorization uses the CLI. Native IDE Run configurations launch the selected native target. [Sync before run](spec/04-sync.md#opt-in-forward-sync-before-run)

## Targets and project layout

The CLI supports a single native module in Java, JavaScript, TypeScript, Python, Rust, GDScript, C# or Swift. Supported declarations and validation depend on the adapter. Rust uses Cargo and supports top-level module files. For a custom layout, use `hs init --target LANG --src PATH`. Maven and Gradle validation runs offline after opting into the project build with `--allow-project-build`. Use the normal framework and IDE launchers for framework apps. [Target adapters and limits](spec/08-target-adapters.md)

| Location | What it contains |
| --- | --- |
| `human/` and the configured native source root | HumanScript and the linked native code |
| `human.manage`, `human.rules`, `project.context.md` | Build, sync policy and relevant project conventions |
| `.human/baseline.json` and `.human/maps.json` | Accepted state and member mappings |
| [`spec/`](spec/) and [`contracts/`](contracts/) | Language, compiler, debugger and data contracts |
| [`examples/`](examples/) and [`playground/`](playground/) | Golden fixtures and runnable examples |
| [`implementation/`](implementation/) | Roadmap and tickets |

Run `npm --prefix tools/hs-cli test` for the CLI checks and `python3 tools/validate_kit.py` for the kit schemas and fixtures. The validator requires PyYAML and jsonschema. A few target checks require their own toolchains. [Validation results](VALIDATION.md)
