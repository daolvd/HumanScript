# Validation results
- `python3 tools/validate_kit.py`: PASS — 8 JSON schemas, sample manager YAML, agent-result fixtures, 10 skill headers, source hashes and source-map references.
- `javac -g -d <temp> src/*.java` and `java -cp <temp> Main` in `examples/http-java`: PASS — OpenJDK 21, printed `HTTP fixture PASS`. Hand-authored native fixture uses fake HTTP; no network.
- Not tested: HumanScript parser, AI compiler, native package resolver, DAP/JDI integration, plugin builds, Spring Boot/Rust/Go/Godot backends. These are specified, not implemented. The fixture map is intentionally unbound to a real debug build. Schemas are structural, not proof of semantic equivalence.

## hs init / hs sync (tools/hs-cli, Node.js) — run on Node v25.6.1
- `cd tools/hs-cli && PYTHON=<venv python with PyYAML+jsonschema> npm test`: 24 tests, 24 pass, 0 fail. Covers init from src/ (skeleton, baseline, native-only markers), no-op, a2b apply with real `javac` and `Main` run, b2a apply, blocked/conflict/stale/plan-mismatch refusals, build failure leaving files unchanged (exit 4), GEN001 rejection, add and delete with `--allow-delete`, direction aliases, schema validation of the generated manifest.
- Real agent smoke tests (one member, fixture code only): `claude -p --tools ""`, `codex exec --sandbox read-only`, `agy -p --mode plan` each returned a valid HumanScript member.
- End-to-end with real `claude` on a copy of the fixture: native `connect()` edited, `hs sync b2a --apply --provider claude` exit 0, HumanScript member updated, follow-up `hs sync both` reports no changes.
- Not tested: Maven/other build tools, multiple modules, rename detection, creating new files or classes on the other side, overloads with equal arity, real `codex`/`agy` apply runs (only the render step was smoke-tested), concurrency and crash recovery beyond the journal/rollback path.

## hs lsp, hs run, /hs skill — latest run
- `python3 tools/validate_kit.py` (venv with PyYAML and jsonschema): PASS, 8 schemas, 11 skill headers.
- `cd tools/hs-cli && PYTHON=<venv python> npm test`: 41 tests, 41 pass, 0 fail. Adds 9 LSP protocol tests (go-to-definition both ways, class definition on both sides, hover, completion, unsaved buffer use, SYNC005 and SEM001 diagnostics, quick fix creating the class file, PROJ001 for a broken manifest, no diagnostics outside a project), 2 tests for class creation on both sides in sync, and 6 tests for `hs run`.
- VS Code real host (`tools/vscode-humanscript/test/run-host-test.sh`): HOST TEST PASSED. The language server answered go-to-definition (human `GoogleService.connect` to `GoogleService.java`), hover (contains `GoogleService.connect/0`) and completion (contains `connect` and `GoogleService`) on the golden fixture.
- VSIX: `dist/humanscript-kit-tools-0.1.0.vsix` rebuilt, 312 files, runtime dependency `vscode-languageclient` included. Installed into a throwaway profile; the dependency files are present in the installed copy. The module itself was not loaded outside VS Code, because it needs the `vscode` API.
- Latency of `hs lsp` on 3-file projects (demo-app and http-java fixture), 20 requests each: definition median 0.8 ms, p95 1.7-2.0 ms; completion median 0.6 ms, p95 1.2-2.0 ms; hover median 0.8-0.9 ms, p95 1.5-1.7 ms. The index is rebuilt for each request. Not measured on large projects (T16 target: 50k symbols).
- `hs run` on demo-app (manifest main): compiled 3 files, printed `DEMO PASS`, exit 0. `hs run human/Greeter.hs` (no main): compiled only. `hs run human/Nope.hs`: exit 2. `hs run human/Main.hs` on http-java fixture: printed `HTTP fixture PASS`.
- Not tested: multiple modules, Maven or other build tools, overloads with equal arity (still reported as SEM002), rename, languages other than Java, large projects, and any real agent run of `/hs` inside Claude Code (the skill file is validated structurally only).
- Latest CLI run after the init name fix: `npm test` 42 tests, 41 pass, 1 skip (schema test, `PYTHON` not set). New test: `hs init` derives a valid name from a directory containing dots (the temp-dir case that failed before). Manual check: `hs init` in a copy of `playground/demo-app/src` created `.human`, `human`, `human.manage`, `human.rules`, `src`; a second run exited 3 and wrote nothing.
- Not run: `/hs init` through the Claude Code Skill tool itself. The skill calls the same `hs init` in the current directory; the live skill path was not exercised.
- `hs run` now checks changes first (no agent, no tokens). No change: runs the native code directly. HumanScript change: needs `--provider`, syncs with the plan gate, then runs; without a provider it stops (exit 6). Conflict exit 3, blocked exit 5, native change gives a warning and still runs, `--no-sync` skips the check. `npm test`: 48 tests, 47 pass, 1 skip (schema test, `PYTHON` unset); the 6 new change-check tests pass. Manual run in a copy of demo-app from the `hs` on PATH: no change printed `DEMO PASS`; a partial HumanScript edit was blocked with exit 5 and the native file was unchanged.
- Not run: a live `hs run --provider claude` through a real agent in this session (the mock provider covers the apply path; the real provider was checked earlier in the e2e run).
- `hs init` now also creates `project.context.md` (purpose, current work, language, architecture, constraints, build). It is sent to the agent as data with each member, capped at 8000 characters. Filled in for `playground/demo-app`, checked against its source. `hs doctor` runs and reports the tools on this machine: Node, javac, java, claude, codex, agy all present; Python with PyYAML and jsonschema missing, which only the kit validator needs.
- `npm test`: 52 tests, 51 pass, 1 skip (schema test, `PYTHON` unset). New tests: `project.context.md` created by init and not overwritten, prompt carries it as data and omits it when absent, a long context is capped, doctor lists the required tools.
- Fix for "Greeter.greet in intent prose is not clickable or highlighted": the client selected files by language only, so `human/*.hs` opened from a project folder (not the kit root, which has the `files.associations` entry) got no server. It now also selects by path (`**/human/**/*.hs`) and activates on `workspaceContains:**/human/**/*.hs`. The server also returns semantic tokens for class names and `Class.member` references, including inside `intent { }` prose. `hs` is looked up in the usual install locations when VS Code does not inherit the shell PATH.
- `npm test`: 53 tests, 52 pass, 1 skip (schema test, `PYTHON` unset). New test: semantic tokens mark `Calc` and `Calc.add` inside prose and leave the plain word `cộng` alone.
- VS Code host test (real host, kit root opened, plus `playground/demo-app/human/Main.hs` opened as a file in a project folder): HOST TEST PASSED. Prose `Greeter.greet` navigates to `Greeter.hs` and `Greeter.java`; semantic tokens are provided (5 tokens in that file).
- VSIX rebuilt: `dist/humanscript-kit-tools-0.1.0.vsix`.
- Skeleton and prompts now use plain prose, as `spec/00-decisions.md` (unmarked prose on separate lines; `intent { }` only as an escape for ambiguous syntax). `hs init` writes `CHƯA XÁC NHẬN: mô tả hành vi quan sát được của <Class.member>.` as the body line. The sync prompt asks for prose lines and `->` returns. `npm test`: 53 tests, 52 pass, 1 skip (schema test). VS Code host test: HOST TEST PASSED. VSIX rebuilt. `validate_kit.py`: PASS.
- Project-folder case: opening `playground/demo-app` as the VS Code workspace left `human/*.hs` as plaintext, because the `files.associations` entry lives only in the kit's `.vscode/settings.json`. The extension now maps `**/human/**/*.hs` to `humanscript` itself (`filenamePatterns` in `package.json`). Host test with the project folder as workspace (`HOST_WORKSPACE=playground/demo-app`): HOST TEST PASSED, including the language check, definition of prose `Greeter.greet` to `Greeter.hs` and `Greeter.java` inside the project, and semantic tokens. Host test with the kit as workspace: see the run above. VSIX rebuilt.
- Go to definition now stays on the same side (Cmd+click, F12): human file -> human file, Java file -> Java file. New counterpart lookup (`hs/goToCounterpart` request, command **HumanScript: Go to Counterpart**, bound to Option+F12 on Mac) opens the matching file on the other side. `npm test`: 53 tests, 52 pass, 1 skip (schema test). New LSP test checks both directions and both lookups.
- VS Code host test, kit as workspace: HOST TEST PASSED. The test checks that definition stays on `GoogleService.hs`, that the counterpart command opens `GoogleService.java`, and that prose `Greeter.greet` stays on `Greeter.hs`.
- VS Code host test, `playground/demo-app` as workspace: HOST TEST PASSED.
- VSIX rebuilt. `validate_kit.py`: PASS.
- Not possible in VS Code: binding Option+click to a different action. Option+click adds a cursor, and VS Code keybindings do not cover mouse combinations, so the counterpart shortcut is Option+F12.
- Highlighting: the TextMate grammar tokenizes the demo correctly when run offline (comments, keywords, types, `->`, numbers, strings), but the editor on the reported machine showed no TextMate colors. The language server now returns semantic tokens with standard VS Code types (keyword, type, class, method, property, comment, string, number, operator, decorator), so every theme colors them. Declarations and references are colored, including prose references to known classes and members. The unreviewed marker `CHƯA XÁC NHẬN` is a decorator. The extension also enables semantic highlighting for `[humanscript]` by default. `npm test`: 53 tests, 52 pass, 1 skip. VS Code host test: kit workspace and project workspace (`HOST_WORKSPACE=playground/demo-app`): HOST TEST PASSED. VSIX rebuilt. `validate_kit.py`: PASS.
- Full Java syntax coverage for highlighting, in both the language server (semantic tokens) and the TextMate grammar: all Java 21 reserved words and contextual keywords, primitive types, literals, annotations (`@Override` as decorator), hex/binary numbers and `L`/`f`/`d` suffixes, exponent forms, and operators (`==`, `&&`, `+=`, `::`...). HumanScript words `func`, `function`, `let`, `intent`, `main` are declaration keywords. A name right after `func`/`function`, or after a type before `(`, is a method declaration even when the index does not know it yet. `func` is colored only; it does not change how the language is parsed (that needs a spec change in `spec/01-language.md`).
- `npm test`: 54 tests, 53 pass, 1 skip (schema test). New test checks annotation, operators, numbers, `func` and a `func` declaration. Offline TextMate check of the same syntax: correct scopes. VS Code host test: kit workspace and project workspace, HOST TEST PASSED. VSIX rebuilt. `validate_kit.py`: PASS.
- Purpose: added to `spec/01-language.md` (two forms: `purpose("...")` and `purpose { ... }`; the first statement of a function body, or any statement in a class body). `/** */` and `//` stay plain comments. The scanner reads purpose for classes and HumanScript function bodies; Java source ignores it. Purpose is part of the member text (so a change counts for sync). The LSP hover shows `Mục đích:` for members and classes; the sync prompt includes the member's purpose as data; `hs init` writes `purpose("CHƯA XÁC NHẬN: ...")` placeholders for classes and bodies; the highlighter treats `purpose` as a declaration keyword.
- `npm test`: 58 tests, 57 pass, 1 skip (schema test). New tests: purpose in both forms, comments are not purpose, Java ignores it, skeleton writes placeholders that scan back as purpose. VS Code host test: kit and project workspaces, HOST TEST PASSED. VSIX rebuilt. `validate_kit.py`: PASS.
- Not done: a diagnostic for a missing purpose, the SEM rule for a second purpose in one body (the scanner keeps the first one), and writing the purpose back into Java as Javadoc.
- Rust demo `playground/demo-rust` (new; the Java demo `playground/demo-app` is unchanged): `cargo run` prints `DEMO PASS`, exit 0; `cargo test`: 2 passed, 0 failed. `hs sync both` and `hs run` on it refuse with `unsupported module language 'Rust': only Java is supported`, exit 6. The Rust backend is not implemented in `hs` (spec target, later), so sync and run are not verified for Rust.
- Multi-language native side (Java, JavaScript, TypeScript, Python, Rust). Go, C and C++ were dropped at the user's request. The scanner is one brace engine (`tools/hs-cli/src/langs/brace.js`) plus a Python line scanner (`src/langs/python.js`), and one adapter per language (`src/langs/adapters.js`) that says how to scan, wrap a candidate, create a class file, build and run.
- `npm test` (tools/hs-cli): 72 tests, 71 pass, 1 skip (schema test, needs PYTHON). New file `test/langs.test.js` (14 tests): scanning per language, skeleton per language, Python a2b with a real run, Python broken candidate rejected by the build with nothing written, JavaScript new class file a2b, TypeScript a2b, Rust a2b with `&self` and a real `cargo run`, Rust new file refused with the module-declaration reason.
- End-to-end with the `mock` provider (no agent calls) in temp projects: JavaScript (init, run, a2b, b2a new file, a2b new file); Python (init, run, b2a, a2b, both-directions apply, build rejects an indentation error and nothing is written); TypeScript (init, run, a2b); Rust (init, run, a2b). `hs run` prints `DEMO PASS` in each.
- Playground: `playground/demo-js`, `playground/demo-ts`, `playground/demo-py` (created with `hs init`; `hs run` prints `DEMO PASS`). `playground/demo-rust` has hand-written HumanScript and no baseline yet; `hs init` would refuse to overwrite it.
- Bug found and fixed during the run: re-indentation dedented by the smallest indent of the body, which moved a Python body to the same column as its `def`. The build check rejected the write (nothing changed on disk). Now continuation lines are relative to the first line's indentation. A second fix stops cutting characters from lines that are less indented than the first line.
- Limits: TypeScript is type-checked only when `tsc` is installed; otherwise Node checks syntax only, and `hs run` says so. Rust needs a `mod` declaration for a new file, so sync refuses it. Python and JS/TS top-level functions belong to a container named after the file.
- Language server: the index reads all five languages (checked with `buildIndex` on each demo). Non-Java native files are not yet exercised in the VS Code host test (the host test uses the Java fixture). The extension now selects `src/**/*.{java,js,ts,py,rs}`.
- VSIX rebuilt (312 files). VS Code host test: PASS in the kit workspace and in `playground/demo-app`. `validate_kit.py`: PASS.
- Pre-existing, not caused by this change: `hs sync both` on `playground/demo-app` reports 6 HumanScript changes waiting for a2b (the committed CLI reports the same). Those members still have the prose placeholders from the earlier conversion.
- Manifest direction (`sync:` in human.manage): FORWARD allows only a2b; BIDIRECTIONAL allows a2b, b2a and both; an unknown value is refused (exit 2). A direction the manifest does not allow exits 6 and writes nothing. With no direction, `hs sync` uses the manifest's set (a2b for FORWARD, both for BIDIRECTIONAL). `hs run` scans only the allowed directions. Tests: 5 new cases in `test/sync.test.js`. `npm test`: 79 tests, 78 pass, 1 skip (schema test, needs PYTHON). Smoke on a fresh `hs init` project set to FORWARD: `hs sync b2a` exits 6, `hs run` prints the native-edit note and runs `DEMO PASS`.
- Not implemented: a b2a-only manifest value. spec/04-sync.md and contracts/manager.schema.json define only FORWARD and BIDIRECTIONAL, so this needs a spec and schema decision first.
- Provider model: `claude -p` on this machine uses `claude-haiku-5-5` by default (read from `--output-format json` modelUsage). New `HS_CLAUDE_MODEL` env var passes `--model` to the claude provider.
- Real Haiku conversions (no mock): one Vietnamese prose member (`withTax`) on a scratch copy, and three English members (`subtotal`, `withTax`, `formatVnd`) on `playground/demo-invoice`. All four passed the build check and the program run (`DEMO PASS`), and the next `hs sync both` reported no changes. One apply of one member took about 7 s. This is a small sample, not a quality benchmark.
- New demo `playground/demo-invoice` (JavaScript, English code, prose, context, AGENTS.md and README). The prose placeholders and native-only comment labels that `hs init` writes are still Vietnamese.
- Smarter sync (all in `tools/hs-cli`): logic hash that ignores comments and `purpose` (edits there become `accept`, no agent call); `a2b` refuses members that still contain `CHƯA XÁC NHẬN` / `UNREVIEWED`; `--prefer human|native` for conflicts; second agent check (verify) after each render, GEN002 on mismatch, `--no-verify` to skip; written members printed after apply; plan-id hint when the id belongs to another mode; renders and checks run in parallel processes (`HS_CONCURRENCY`, default 4); `hs status`; `hs skill update`; `hs doctor` reports an outdated skill copy; `hs init --doc-lang en`; `hs init` keeps an existing `project.context.md`, `AGENTS.md`, `CLAUDE.md` or skill copy (and warns when CLAUDE.md lacks `@AGENTS.md`); Rust new files with an automatic `mod` line; language server SEM001 for both placeholder words.
- `npm test`: 89 tests, 88 pass, 1 skip (schema test, needs PYTHON).
- Real Haiku (`claude-haiku-5-5`) checks: verify flagged the earlier translation that dropped "làm tròn đến đồng" (`match: false`, reason named) and accepted the corrected one. `hs run --provider claude` on a copy of demo-invoice with "rounded to the nearest dong" wrote `Math.round(...)`, passed verify, build and run (about 15 s for render plus verify).
- Demos: demo-app, demo-js, demo-ts and demo-py re-initialized (clean baselines with logic hashes, AGENTS.md, CLAUDE.md, skill; existing project.context.md kept). demo-rust keeps its hand-written prose: `main` renamed to match `src/main.rs`, `Greeter.new` described, baseline accepted from the current files. Every demo: `hs status` in sync, `hs run` prints DEMO PASS.

## Inheritance and native adapters

- `npm --prefix tools/hs-cli test` with `PYTHON` set to a Python environment containing PyYAML and jsonschema and `HS_GODOT_BIN` set to Godot 4.7.2 exited 0. All 92 tests passed. Sync fixtures use the mock provider and run the installed native compilers and programs.
- Rust fixtures exercise a required trait method, an inherited default, a supertrait, and two trait implementations on the same type. `hs init`, `hs run`, and forward and reverse `hs sync` passed. `cargo test --offline --quiet` passed one native test. A mismatched contract exited 5. An invalid supertrait contract reached Cargo, exited 4, and kept the accepted baseline.
- GDScript fixtures exercise an abstract base, an override, and an inherited method with headless Godot 4.7.2. `hs run` passed before and after applying a method edit. A candidate with an invalid return type exited 4 and kept the original script and baseline.
- `bash tools/vscode-humanscript/test/run-host-test.sh` exited 0 in the kit and `playground/demo-app` workspaces. The host uses its own fixtures and checks Java navigation and Rust implementation, inherited definition, hover and completion.
- `python tools/validate_kit.py` with PyYAML and jsonschema and `git diff --check` both exited 0. All six playgrounds reported in sync and printed `DEMO PASS` using `hs status` and `hs run` from the checkout.
- C# scanning and standalone SDK build integration were added. C# and .NET execution were deferred. GDScript validation covers scripts; path-based inheritance and scene or resource staging are outside this implementation.

## VS Code native debugger, Steps, and full kit regression

All commands in this section exited 0 on macOS arm64. The extension host ran in a separate profile. Native debug tests used VS Code 1.149, JDK 21, LLDB, Python 3.12 with debugpy, Node with standalone js-debug, and Godot 4.7.2.

| Validation | Result |
| --- | --- |
| `PYTHON=<python-with-yaml-and-jsonschema> HS_GODOT_BIN=<godot> npm --prefix tools/hs-cli test` | 113 passed, zero failed or skipped. |
| `node --test tools/vscode-humanscript/test/debug.test.js` | 9 passed, including ambiguous Step locations, resume clearing runtime observations, and stale snapshots. |
| `bash tools/vscode-humanscript/test/run-host-test.sh` | Real VS Code host passed Java and Rust navigation, diagnostics/tokens, and JavaScript sync settings and save behavior. |
| `bash tools/vscode-humanscript/test/run-debug-host-test.sh` | 12 native VS Code sessions passed. |
| `python tools/validate_kit.py` | 8 schemas, 11 skill headers, fixture source hashes and map references passed. |
| `hs status` and `hs run --no-sync` on each playground | All six were in sync and printed `DEMO PASS`. TypeScript used syntax validation because `tsc` was absent. |
| `vsce package`, `unzip -tq`, and `code --install-extension` | 315-file VSIX with debugger and LSP client; installed and listed as `local.humanscript-kit-tools@0.1.0` in a disposable profile. |

The six basic runtime sessions each checked a resolved HumanScript breakpoint, rejection of an unmapped breakpoint, a multi-frame call stack, native local `value = 37`, step, continue, and exit. Java exposed the named worker and seven JVM threads, Rust and Python each exposed two threads. JavaScript and TypeScript each passed two additional sessions for a Node worker and child process. The GDScript session covered the Godot main thread.

At the plain Java exception stop, the call stack included:

```text
Main.normalize(int)       src/Main.java:10
Main.target(int)          human/Main.hs:2
Main.main(String[])       src/Main.java:14
```

With the reviewed Step map, the same exception appeared on `human/Main.hs:3`. The Steps request returned all three rows and their native links. The initial breakpoint was at the first mapped Step. At the later throw, `exceptionInfo` reported `IllegalArgumentException`, and the top native frame and Steps panel identified `check-value`.

| Step | Runtime observation at throw | Native source |
| --- | --- | --- |
| `call-normalize` | Unobserved at this stop | `src/Main.java:3` |
| `check-value` | Failed; local `value = -1` of type `int` | `src/Main.java:10` |
| `adjust-value` | Unobserved at this stop | `src/Main.java:4` |

Failure cases include unsynced sources and stale or dangling Step maps (`MAP002`, CLI exit 3), malformed HumanScript (exit 2), Java compile failure (exit 4, baseline unchanged), Rust without a lockfile (exit 5), unresolved native breakpoint relocation, and DAP disconnect, malformed framing and timeout. A synthetic shared-location exception verifies both Steps report ambiguity and the response retains the native exception link. The provider concurrency test uses four local test processes with a limit of two. Two really overlap, an exit 9 returns provider exit 7, and results retain input order.

For a repeat run, set `HS_DEBUG_EXTENSIONS` to a VS Code extensions directory with Language Support for Java and Debugger for Java, `HS_DEBUG_PYTHON` to a Python interpreter with debugpy, `HS_JS_DEBUG_SERVER` to standalone js-debug's `src/dapDebugServer.js`, and `HS_GODOT_BIN` to Godot. Put Java, Cargo, LLDB and the `code` command on PATH. Optional `HS_DEBUG_TARGETS` selects a comma-separated subset. The runner creates scratch fixtures and starts a local Godot editor.

Changes are in `tools/hs-cli/src/debug*.js`, the VS Code adapter and Steps panel, their host and protocol tests, and the extension manifest and VSIX. The main new entry points are `prepareDebug`, `readSteps`, the `human/steps` request and `registerStepsView`. The checkpoint also includes the previously pending sync, init discovery, adapter, provider, LSP, skill and demo changes. The Steps panel uses reviewed Step documents when provided. Automatic Step/IR generation, branch-aware semantic stepping, the T11 HTTP-specific acceptance fixture, Java Maven/Gradle debug, Godot worker inspection, and C#/Swift debugging remain outside the tested debugger scope.

## IntelliJ HumanScript draft

The CLI and VS Code checkpoint was committed as `482eb21` before the IntelliJ work. The IntelliJ project in `tools/intellij-humanscript` contains the five HumanScript workflow methods and the Java SDK bindings. The read-only `ideCommand` in `tools/hs-cli/src/ide.js` and shared debug snapshot helpers `readDebugSnapshot` and `checkDebugSnapshot` project the accepted map without running a build. The Java bindings handle trust, LSP startup, CLI arguments, and source navigation. The breakpoint action chooses the first mapped Java location or the accepted member entry on a declaration line. The Steps chooser displays Step IDs, operations, inputs, outputs, effects, mapping quality and native links.

| Validation | Result |
| --- | --- |
| `hs sync a2b` in the IntelliJ module | Exit 0, five pending HumanWorkflow renders. No provider calls or edits. |
| `gradle --offline --no-daemon buildPlugin verifyPluginStructure compileTestJava` with JDK 21 and IntelliJ 2025.3.2 | Exit 0. Compiled the SDK bindings and tests and passed the package structure check. `unzip -tq` returned 0 for the ZIP. |
| Staged `hs sync a2b --apply --provider mock --allow-project-build`, deliberately incorrect Java candidate in a scratch copy | Exit 4. `checkHumanWorkflow` failed on the sync settings argument assertion. The Java source and accepted baseline hashes were unchanged. |
| Staged `hs sync a2b --apply --provider mock --allow-project-build`, valid deterministic candidate in the scratch copy | Exit 0. Follow-up preview reported no changes. Independent `gradle --offline --no-daemon test` exited 0 and printed `HumanWorkflow smoke tests passed`. |
| `hs ide counterpart` and `hs ide steps` on the documented Java fixture | Exit 0, correct native counterpart and the three mapped Steps. A source edit in the scratch fixture produced `MAP002`, exit 3. |
| CLI tests, debug protocol tests, VS Code host tests and kit validator after sharing the CLI projection | Exit 0 for all commands. 113 CLI tests, 10 debug protocol and policy tests, 12 real debug sessions, editor host test and kit validator passed. |

The five IntelliJ workflow implementations are pending the user's provider sync. The checkout contains the HumanScript source and the native method stubs. The ZIP from this check contains the scaffolding. See [IntelliJ setup and host acceptance](tools/intellij-humanscript/README.md).

The IntelliJ plugin was initially skipped in free mode because its main descriptor required Ultimate. The follow-up makes the LSP registration optional in `plugin.xml` and `dev.humanscript.idea-withLsp.xml`. The SDK bindings and the five HumanScript methods are identical to the draft commit.

| Follow-up validation | Result |
| --- | --- |
| `gradle --offline --no-daemon buildPlugin verifyPluginStructure compileTestJava` in the checkout | Exit 0 with the updated descriptors. |
| `gradle --offline --no-daemon test buildPlugin verifyPluginStructure prepareSandbox` in the mock-synced copy | Exit 0. `HumanWorkflow smoke tests passed`. |
| IntelliJ IDEA 2025.3.2 isolated sandbox in free mode | The IDE log reported `Loaded custom plugins: HumanScript Kit (0.1.0)`. The HumanScript actions appeared in Tools. |
| IntelliJ native Java debugger on the mapped fixture, with breakpoints placed directly in Java | Success stopped at `src/Main.java:3` on `human-worker` with `value = 37`, then exited 0. Failure stopped at `src/Main.java:3` with `value = -1`, then at `normalize:10`, the source line for `check-value`. The console reported `IllegalArgumentException`, with frames at lines 10, 3 and 14, and exit 1. |
| `hs ide counterpart` and `hs ide steps` on the same sandbox fixture | Exit 0 after restoring the accepted source. The counterpart pointed to line 2. The three Step links pointed to lines 3, 10 and 4. A changed native source was refused with `MAP002`, exit 3. |
| `npm --prefix tools/hs-cli test` with `PYTHON` and `HS_GODOT_BIN` set, `node --test tools/vscode-humanscript/test/debug.test.js`, VS Code editor host and kit validator | All exited 0. 114 CLI tests, 10 debug protocol tests, editor host assertions and kit validator passed. |
| `bash tools/vscode-humanscript/test/run-debug-host-test.sh` | All 12 runtime cases passed on both runs. The first runner exited 1 during scratch cleanup while the Java language server was still writing. The retry exited 0. |

End-to-end activation of the IntelliJ menu actions, the Ultimate LSP module and full binary compatibility verification remain unverified. IntelliJ runtime values and stack are displayed in the native debugger. The Steps chooser shows static map data and source links. The follow-up introduces no new helpers.

## T12 — Real-provider sync and IntelliJ sandbox acceptance (2026-12-08)

| Attempt | Observed result |
| --- | --- |
| Prior Claude workflow apply | The log records provider process exit 1. Claude reported a usage limit until 14:10 Sydney time. |
| First Codex workflow apply | `GEN002` (CLI exit 2). `javaBreakpoint` threw for missing or JSON-null language and missing Steps, locations or native spans. The gate rejected the candidate before publication. |
| Codex workflow retry, plan `ea628f36c6fa1ac2` | Applied 5 methods after the default comparison and staged Gradle gate. The log ends with `Applied 5 operation(s)` and the journal is `accepted`. The earlier shell exit was not recorded. A fresh `hs sync a2b` in that scratch copy exited 0 with no changes for the sources present there. |
| SDK staging and preview | Copied the current HumanScript and test inputs into the scratch build with the accepted workflow. `HS_CODEGRAPH=1 hs sync a2b` exited 0 on plan `0b32e90f986e4a12`, with 21 SDK member renders. The Java declarations from `9607971` avoided the two `TGT001` blockers from the empty Java tree. |
| CodeGraph refresh | `codegraph sync --path ...` rejected the unknown option (exit 1). Running `codegraph sync` inside the scratch module exited 0 and refreshed three changed files. The live SDK apply uses `HS_CODEGRAPH=1`. |
| Codex SDK apply 1, plan `0b32e90f986e4a12` | Exit 2 (`GEN002`). The comparison flagged four `IdeBridge` members. `managedRoot` and `onEdt` lacked an open-project check, `perform` lacked root validity and an explicit sync-operation route, and `resolveSource` mishandled uppercase file URI schemes and permission errors. The existing Java and baseline stayed unchanged. The Gradle gate did not run. See `codex-sdk-attempt-1.log` in the scratch root. |
| CLI regression suite | `npm --prefix tools/hs-cli test` exited 0. 120 tests, 118 passed, two skipped. Includes the mixed Java and prose prompt and CodeGraph signatures in both the translation and comparison prompts. |
| SDK contract clarification | Updated the staged `IdeBridge.hs` with explicit project lifecycle and trust checks, valid-root and operation guards, and file URI and read-error handling. `codegraph sync` and the new `HS_CODEGRAPH=1 hs sync a2b` preview exited 0. Plan `ba3572a3264ce704` still contains 21 renders. |
| Codex SDK apply 2, plan `ba3572a3264ce704` | Exit 2 (`GEN002`). The earlier findings cleared. The comparison flagged the breakpoint duplicate check outside the write action, a null operation passed to a Java switch, and IntelliJ's command-line whitespace and macro processing. No Java was published and the Gradle gate did not run. See `codex-sdk-attempt-2.log`. |
| SDK breakpoint and CLI argument clarification | The staged `.hs` now places the duplicate check and insertion in one write action, defines the null-operation case, and uses IntelliJ's literal parameter value API. CodeGraph refresh and preview exited 0. Plan `6d6a167d62f35bae` has 21 renders. |
| Codex SDK apply 3, plan `6d6a167d62f35bae` | Exit 2 (`GEN002`). The only rejection was `IdeBridge.addJavaBreakpoint`: a non-null but invalid `VirtualFile` could reach `canPutAt`. No Java was published and the Gradle gate did not run. See `codex-sdk-attempt-3.log`. |
| SDK virtual file guard | The staged `.hs` now checks `target == null || !target.isValid()` before querying the Java breakpoint type and keeps lookup plus insertion inside a single write action. CodeGraph refresh and preview exited 0 on plan `7b554f367ee06dab`. |
| Codex SDK apply 4, plan `7b554f367ee06dab` | Exit 0 with Codex CLI `0.174.0`, `HS_CODEGRAPH=1`, default semantic comparison, and the staged Gradle `test` gate. Published all 21 SDK members. Journal `2026-12-08T00-35-55-441Z-7b554f367ee06dab` is `accepted`. See `codex-sdk-attempt-4.log`. |
| Post-apply SDK preview | `HS_CODEGRAPH=1 hs sync a2b` exited 0, plan `766e68cc9b1d3252`, with no changes against the accepted baseline. |
| Clean Gradle build and generated Java test | `gradle --offline --no-daemon --console=plain --info clean test buildPlugin verifyPluginStructure` exited 0 on Gradle 9.0.0, Microsoft OpenJDK 21.0.10 and IntelliJ IDEA 2025.3.2 (IU-253.30387.90). `:checkHumanWorkflow` executed `WorkflowSmoke` on newly compiled Java and printed `HumanWorkflow smoke tests passed`. The assertions cover CLI arguments and zero-based line/column, Steps labels and multiple mappings, JSON null and missing fields, and breakpoint selection with fallback rules. The Gradle `:test` task itself was `NO-SOURCE` because the smoke test is a JavaExec dependency. `buildPlugin` and `verifyPluginStructure` both executed. See `gradle-sdk-validation.log`. |
| ZIP integrity | `unzip -tq` exited 0. The archive SHA-256 is `56da57d0b1595d6b25c664cdffab08885e490225459055a9572fcc76fe0ce29b`. |
| Standalone Java fixture | JDK 21 `javac -g` and `java Main` both exited 0. The fixture asserts that `target(37)` returns 42. |
| Sandbox ZIP installation | Extraction and digest comparison exited 0. The installed JAR and the ZIP entry have SHA-256 `d62db86943b82490746f6f58443cc0c09575adbefea0b224ee23d93f7304f7b7`. The sandbox uses its own config, plugin directory and fixture project. |
| IntelliJ sandbox launch | The separate process opened `HumanScript-Plugin-Smoke` in IDEA build IU-253.30387.90. Its `idea.log` lists `Loaded custom plugins: HumanScript Kit (0.1.0)`. The host remains open. The earlier mock sandbox was closed through IntelliJ because desktop automation initially selected it. |
| IntelliJ action invocation, first attempt | The Tools menu listed the three HumanScript actions. Direct accessibility click on a collapsed native submenu returned `AXError.invalidUIElement`. The alternative Find Action shortcut conflicted with macOS and sent the search text to the editor. Undid the scratch edit immediately. No plugin outcome was recorded from these attempts. |
| IntelliJ action invocation, second attempt | The sandbox Search Everywhere dialog opened, but the dynamically created menu action was absent from its results. Desktop automation also could not select it through the macOS native submenu. Continued with a sandbox-only in-window menu configuration. |
| Sandbox restart with in-window menu | Restarted the same sandbox with the macOS screen menu disabled. Verified the fixture on disk after the failed native-menu keyboard attempt. Direct `hs ide counterpart` and `hs ide steps` each exited 0, resolving the declaration to `src/Main.java:2` and the `check-value` Step to `src/Main.java:10`. These commands checked the fixture before the desktop actions. |
| IntelliJ Go to Counterpart | Passed from `human/Main.hs` using Tools → HumanScript → Go to Counterpart in the in-window menu. IntelliJ opened `src/Main.java` and displayed caret position `2:5` on the Java declaration. |
| IntelliJ Show Steps at Caret | Passed from `human/Main.hs:3:14`. The chooser displayed `call-normalize`, `check-value` and `adjust-value` with their operations, inputs, outputs, effects and exact Java mappings. Selecting `check-value` moved the active editor to `src/Main.java:10:9` on `if (value < 0)`. |
| IntelliJ Add Java Breakpoint at Caret | Passed from `human/Main.hs:3:14`. IntelliJ displayed the HumanScript Java Breakpoint confirmation. The Java editor showed a new red breakpoint at `src/Main.java:3` on `int result = normalize(value);`. |
| IntelliJ native Java debugger, breakpoint hit | The `Debug Fixture` configuration suspended at `target:3, Main` on thread `human-worker`. The IntelliJ Variables pane showed the actual parameter `value = 37`. The editor displayed `src/Main.java:3:1`. |
| IntelliJ native Java debugger, resume | Resumed `Debug Fixture`. The IntelliJ console disconnected from the target VM and reported `Process finished with exit code 0`. |
| IntelliJ Steps with Java suspended | Repeated `Debug Fixture` and opened Show Steps at Caret manually from `human/Main.hs:3:14` while Java was paused. Selecting `check-value` opened `src/Main.java:10:9` while the debugger still showed `value = 37` from the suspended frame. Resume exited 0. The Debug panel has the native Threads & Variables and Console tabs. A dedicated Steps tab, automatic popup on suspend, and a breakpoint marker in the HumanScript gutter are absent in this build. |
| Handoff to the checkout | The guarded copy exited 0. The source, tests, Gradle files and module settings matched their preflight snapshot. Copied the six accepted Java files, the clarified `IdeBridge.hs`, the accepted baseline and its 26 member mappings, and the exact sandbox-tested ZIP to [tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip](tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip). Each copied file matched its scratch counterpart byte for byte. |

## Debugger in HumanScript — IntelliJ and VS Code

| Attempt | Observed result |
| --- | --- |
| Debug frame workflow preview | CodeGraph index and `HS_CODEGRAPH=1 hs sync a2b` exited 0. Plan `f2c2a4b39fe218b9` contains `HumanWorkflow.debugSteps/1` and `HumanWorkflow.locationArguments/5`. |
| Codex debug frame workflow, plan `f2c2a4b39fe218b9` | Exit 0. The default comparison and staged Gradle test accepted both bodies. The journal is accepted. The `DebugStep` Java record declaration was supplied as a scaffold. The previous generated Java hash and the HumanScript input matched before copying the output, baseline and source map. Log `/private/tmp/hs-human-debug.ZP24yS/codex-debug-attempt-1.log`. |
| CLI regression suite | `npm --prefix tools/hs-cli test` exited 0 with 118 passed and two skipped. Direct `hs ide frame ... src/Main.java 9 0` exited 0 and resolved `check-value` to `human/Main.hs:3:9`, with three Steps in its group. |
| IntelliJ Gradle runs 1 and 2 | Each `clean test buildPlugin verifyPluginStructure` run exited 0 with JDK 21 and IDEA 2025.3.2. Run 2 compiled the newly synced Java and ran the expanded `WorkflowSmoke`, including frame CLI arguments and distinct native links. Logs `/private/tmp/hs-human-debug.ZP24yS/gradle-human-{1,2}.log`. |
| VS Code adapter tests | Exit 0, 10 passed. The suite includes unresolved or stale mappings, read-only runtime inspection, and ambiguous Step attribution. Log `/private/tmp/hs-human-debug.ZP24yS/vscode-unit-1.log`. |
| VS Code Java extension host | Exit 0. The real debugger verified a breakpoint in `human/Main.hs`, suspended with `value = 37`, stepped, and exited 0. On a separate uncaught exception the debugger reported `IllegalArgumentException` with runtime `value = -1`. The Human adapter identified `check-value` as failed and left its sibling Steps unobserved. Log `/private/tmp/hs-human-debug.ZP24yS/vscode-host-1.log`. |
| IntelliJ sandbox launch 1 | Copied config included the old sandbox's `.lock`. IDEA rejected startup with `DirectoryLock.CannotActivateException`. The test stopped at startup. |
| IntelliJ sandbox launch 2 | Started an isolated IDEA 2025.3.2 sandbox after removing the copied lock from its config. `idea.log` confirmed `Loaded custom plugins: HumanScript Kit (0.1.0)`. The extracted ZIP tested with `unzip -tq` (exit 0), SHA-256 `42fa79f40bd4c1cfa043e93095e491c67b5dd783027395fcd151b316ef8b54c0`. |
| IntelliJ breakpoint in HumanScript | Clicked the gutter at `human/Main.hs:3` and started **Debug Fixture**. IntelliJ verified the breakpoint and stopped at Java frame `target:3` on `human-worker`. The active editor stayed on `Main.hs`. **Human** opened alongside **Variables** and showed `Paused at call-normalize`. Native Variables reported runtime `value = 37`. |
| IntelliJ native Step Into and source links | The Step Into toolbar action entered `normalize:10`, with live `value = 37` and **Human** showing `Paused at check-value`. The active editor was `human/Main.hs:3:9`. Selecting the Step in the panel and from the **Steps…** popup kept `.hs` open. Explicit **Open Java Source** switched to `src/Main.java:10:9`. Resume reported JVM exit 0. All three reviewed Steps in this fixture share the same HumanScript line. |
| VS Code package 1 | `vsce package` and `unzip -tq` exited 0. SHA-256 `fdb9c044c48acd78f9ce1e290f14ea0c43e20973371922ad5228431b8ba10b66`. |
| VS Code package 2 and install | Packaging, `unzip -tq`, isolated install, and installed debugger file comparisons exited 0. VSIX SHA-256 `1ffb624473f40fc55a98af287b9d4f77553410861abc2a86cb27d3a1fbd1e87d`. |
| VS Code installed package, run 2 | The extension host reported `RESULT PASS`. The shell exited 1 while removing the temporary Java workspace because the Java language server was still writing there. |
| VS Code installed package, run 3 | The host and shell exited 0 on VS Code 1.149.0 with Red Hat Java 1.59 and Debugger for Java 0.60. The host ran the installed extension from the verified VSIX in an isolated profile. It verified the `.hs` breakpoint, runtime `value = 37`, native Step Into and Out, clean JVM exit, and selection in the actual Steps popup at `human/Main.hs:3:9`. In a separate failing launch the **Human** adapter attributed the real exception with `value = -1` to `check-value`. Log `/private/tmp/hs-human-debug.ZP24yS/vscode-host-3.log`. |
| Repair a Java failure through HumanScript | Fixture Gradle `:checkNegative` initially exited 1 with `IllegalArgumentException` in `normalize`. Changed only the `.hs` method to assign zero to negative input. CodeGraph refresh and preview exited 0. Real Codex apply `8c42042b2f73ecad`, including comparison and staged Gradle, exited 0. A fresh `gradle clean test` exited 0 with `normalize(-1)=4` and `normalize(37)=41`. Logs `/private/tmp/hs-human-debug.ZP24yS/repair-{before,apply-1,after}.log`. |
| Final artifact handoff | Checksum comparisons and ZIP/VSIX integrity checks exited 0. The accepted Java, baseline, and source map are in the checkout. `HS_CODEGRAPH=1 hs sync a2b` exited 0 with no differences in the IntelliJ module. The verified packages are [IntelliJ ZIP](tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip) and [VS Code VSIX](tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix). |

The final Java includes six unique `HumanWorkflow` methods and 21 SDK members generated from HumanScript. The Java class and SDK declaration scaffolds came from `9607971` or were added for `DebugStep`. The IntelliJ debugger glue in `src/ide/java` uses the native Java debugger. `DebugQueries` resolves managed locations, `HumanDebugPanel` presents Steps and source links, and `HumanBreakpointType` and `HumanBreakpointHandlerFactory` connect the Human gutter to the JVM. The source map preserves the original member IDs.

The verified IntelliJ launch is a local Java Application run configuration. It uses accepted source hashes and a normal IDE build. The plugin does not independently attest the class bytes loaded by the JVM. Runtime Step attribution requires a unique reviewed Step location. A member-only map can still resolve navigation to its declaration.

### Commit and video checks

| Attempt | Observed result |
| --- | --- |
| Staged CLI suite, run 1 | Exit 1. The staged test still expected an unrelated, unstaged change to the `hs init` scaffold. Kept the baseline scaffold expectation in the staged commit. The working version of that test was preserved. |
| Staged CLI suite, run 2 | Exit 0. Tested an isolated checkout from the index with `npm --prefix tools/hs-cli test`. 115 tests, 113 passed and two skipped. Log `/private/tmp/hs-human-debug.ZP24yS/cli-staged-2.log`. |
| IntelliJ video | Export and decode check exited 0. The window recording shows the HumanScript breakpoint, the Human panel, native Step Into, explicit Java source navigation, and normal JVM exit. The separately rendered Steps popup was tested interactively and falls outside this window-only capture. |
| VS Code video, run 1 | The live extension host test exited 0. VS Code's first-run sign-in dialog covered the recording. Retained the test log and discarded this take for delivery. |

## HumanScript icon and Marketplace checks

| Attempt | Observed result |
| --- | --- |
| VS Code video, run 2 | The extension host, capture, export, and decode check exited 0. The video shows the `.hs` breakpoint, **Human**, the Steps picker, and the exception at `check-value` with the HumanScript editor active. The host observed runtime `value = -1`; see `/private/tmp/hs-human-debug.ZP24yS/vscode-video-2.log`. |
| Video files | `IntelliJ-HumanScript-debug.mp4` (51 seconds) and `VSCode-HumanScript-debug.mp4` (34 seconds) are in `~/Documents/HumanScript validation 2026-12-08/`. Both decoded end to end. |
| IntelliJ icon package | `gradle --offline --no-daemon --console=plain clean test buildPlugin verifyPluginStructure` exited 0 with JDK 21 and IDEA 2025.3.2. `WorkflowSmoke` passed. Archive integrity and icon extraction exited 0. The new JAR contains the 40×40 `META-INF/pluginIcon.svg`. All 20 Java class files and the existing resources match the sandbox-tested JAR byte for byte. A separate sandbox loaded HumanScript Kit 0.1.0 from the new ZIP. Log `/private/tmp/hs-human-debug.ZP24yS/brand/idea/log/idea.log`. [IntelliJ ZIP](tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip), SHA-256 `0d7bafa1d8f5efd32fa3abde331223c84d0d26a234f04b1f3d2c97eac23f1c20`. |
| VS Code icon package | `npx --offline @vscode/vsce package --skip-license`, archive integrity and an isolated `code --install-extension` each exited 0. The packaged manifest points to the 256×256 PNG. The installed icon matches the source. All 170 JavaScript files match the runtime-tested VSIX byte for byte. [VS Code VSIX](tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix), SHA-256 `c619f393bf22944333bfe16ef67004dff163e25db42053fa4857450320df9d1e`. |
| VS Code Marketplace | No upload. The browser connection returned “browser access host is unavailable.” An unauthenticated request to publisher management redirected to Microsoft sign-in (HTTP 203). `vsce ls-publishers` exited 0 without returning a saved publisher. The VSIX uses the local development publisher. Publication needs access to the intended publisher and a rebuilt VSIX with its ID. [VS Code publishing docs](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) |
| JetBrains Marketplace | No upload. The public upload route returned HTTP 200. Submitting a listing requires an authenticated vendor profile and an authorized license or EULA. A first-time vendor must accept the Developer Agreement. The public source repository has no declared license and the VS Code package declares `UNLICENSED`. [JetBrains upload requirements](https://plugins.jetbrains.com/docs/marketplace/uploading-a-new-plugin.html) |

## Mixed Java and Vietnamese editing in IntelliJ and VS Code (2026-12-08)

The editor recognizes Java-shaped classes, method declarations and calls, fields, parameters, and locals in managed `.hs` files. The same document can contain Vietnamese prose. A single foreground color spans the prose and a local part-of-speech model bolds likely verbs in context. It bolds “Tính” and “kiểm tra” in “Tính tổng rồi kiểm tra kết quả.” and leaves “Tính năng” regular when used as a noun phrase. The [UD Vietnamese VTB](https://universaldependencies.org/treebanks/vi_vtb/index.html) model plus the checked-in editor examples scored 0.789 precision, 0.758 recall, and 0.773 F1 on held-out VTB verb syllables. Inference runs locally. The model affects the editor style only.

| Attempt | Observed result |
| --- | --- |
| Editor bridge and focused LSP tests | Exit 0. The stand-alone editor bridge assertion and all 14 LSP tests passed. They cover Java roles in a mixed unsaved method, whole-prose and verb spans, scoped completion, single and ambiguous imports, delimiter indentation, and preserved literal and comment interiors. Logs `editor-1.log` and `lsp-3.log`. |
| IntelliJ build 1 | Gradle exit 1. The compiler rejected outdated SDK imports for `AutoCompletionPolicy` and `JavaHighlightingColors`. Corrected the imports against the 2025.3.2 SDK. Log `idea-1.log`. |
| IntelliJ build and sandbox 2 | Gradle exit 0. In the UI a VFS file association lookup initiated from the background editor pass failed IntelliJ's dispatch-thread check. Replaced the lookup with a direct file check. Logs `idea-2.log` and `idea-launch-1.log`. |
| IntelliJ build and sandbox 3 | Gradle exit 0. Semantic roles, manual completion, and Enter indentation worked. Automatic suggestions did not open while typing. Registered the IDE typed handler that schedules the completion popup. Log `idea-3.log`. |
| IntelliJ build and sandbox 4 | Gradle exit 0. Typing opened the native completion popup. Selecting `Helper` inserted `import Helper;` once in the same `.hs` editor. Enter in the block indented to column 9. The native Reformat Code action left a misindented line unchanged. Log `idea-4.log`. |
| IntelliJ formatter diagnostic run | Gradle exit 0. The trace showed the IDE invoking the formatter with the document and a valid range, followed by zero edits. The pooled formatting thread had no progress indicator and was passing null to the SDK overload that requires one. The editor bridge now uses the timed non-indicator overload on that thread. Formatting passes the current buffer on stdin and skips the platform's pre-format save. Logs `idea-format-trace-build.log` and `idea/log/idea.log`. |
| IntelliJ build and sandbox 5 | `gradle --offline --no-daemon --console=plain clean test buildPlugin verifyPluginStructure` exited 0 with JDK 21 and IDEA 2025.3.2. `checkHumanWorkflow` printed `HumanWorkflow smoke tests passed`. The sandbox loaded the final ZIP. Native Reformat Code moved `return normalize(total);` from column 1 to column 9 in `Main.hs`, preserving the Vietnamese line. The saved file and before/after captures confirm the result. Log `idea-5.log`. |
| VS Code installed host 1 | The host reported `RESULT FAIL` while waiting for the semantic token provider on first startup. The assertion was reached before an initial token response. Log `vscode-host-1.log`. |
| VS Code installed host 2 | Exit 0. The host detected Java roles and accepted `Helper` from the suggestion widget. It inserted the import once in the unsaved `.hs` file. Log `vscode-host-2.log`. |
| VS Code final package and installed host | Packaging and isolated installation exited 0. The host exited 0 and reported `RESULT PASS`. It checked Java roles, two bold verb spans with regular surrounding prose, native suggestion and import insertion, indentation on Enter to column 9, and Format Document correcting a method header and return statement. Logs `vsce-final.log`, `vscode-install-final.log`, and `vscode-host-final.log`. |
| CLI regression | `npm --prefix tools/hs-cli test` exited 0 with 119 passing and two skipped in the working checkout. A separate run from the staged editor sources exited 0 with 116 passing and two skipped. Logs `node-final.log` and `node-staged.log`. |
| CodeGraph sync preview | `HS_CODEGRAPH=1 hs sync a2b` exited 0, plan `766e68cc9b1d3252`. HumanScript and native Java matched the accepted baseline. No translation was needed for the editor changes. The real provider for the accepted plugin workflow and SDK members was Codex 0.174.0, as detailed in the earlier T12 run. Log `sync-a2b.log`. |
| Final local packages | Both `unzip -tq` checks and comparison of the sandbox-loaded IntelliJ JAR to the ZIP entry exited 0. [IntelliJ ZIP](tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip) SHA-256 `7de14920f11e4d5ec48236caaf91ecb09de267226621793296fcb15eb49c00b2`. [VS Code VSIX](tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix) SHA-256 `d3a83fcced40c42f92460842301af1765aa2a11bccb1a19857e4487daa16d916`. Marketplace accounts and release authorization remain pending as described above. |

Logs are under `/private/tmp/hs-editor-work/`. The decoded editor video `IntelliJ-HumanScript-editor.mp4` shows the native popup, import, and Enter indentation. `IntelliJ-HumanScript-format-before.png` and `IntelliJ-HumanScript-format-after.png` show the final sandbox. These files and both debugger videos are in `~/Documents/HumanScript validation 2026-12-08/`.

The editor changes are in the CLI language service, IntelliJ editor bindings, and VS Code package. `editor-java.js` supplies semantic roles and project completion, `prose-verbs.js` tags the prose, and `editor-format.js` supplies the shared indentation edits. IntelliJ uses its file type, annotator, completion and formatting extension points. VS Code uses semantic tokens and the language configuration. Auto-import resolves managed project types with a unique match. It does not index arbitrary JDK or dependency classpaths. Reformat normalizes the structural indentation of mixed documents. Verb tagging is probabilistic and can miss or misclassify a verb.

## Pink HumanScript folder in IntelliJ (2026-12-08)

| Check | Observed result |
| --- | --- |
| Gradle | `clean test buildPlugin verifyPluginStructure` exited 0 with JDK 21 and the IntelliJ IDEA 2025.3.2 SDK. `HumanWorkflow` smoke tests passed. |
| IntelliJ sandbox | IDEA loaded HumanScript Kit 0.1.0 from the new ZIP. The screenshot from the sandbox shows a pink icon and label on the managed `human/` folder. Log `/private/tmp/hs-pink-folder.r7AEJ8/log/idea.log`. |
| ZIP | `unzip -tq` and comparison of the ZIP's JAR to the loaded JAR both exited 0. SHA-256 `a9f5a2a973b0c1915b6d61e81e3bafc982e8beb4c20073ea1570f369d74d27a0`. [IntelliJ ZIP](tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip) |
| Run configuration | The selected `Debug Fixture` configuration targets Java `Main` with the IDE Build step. Compiling its source with JDK 21 `javac -g` and running it with `java` both exited 0. The fixture emitted no output. This run was outside the IDE. Toolbar Run uses the existing Java and has no HumanScript sync task. |

The folder decorator and icon are in the IntelliJ plugin. A shared folder check now serves both the existing file association and the decorator. No HumanScript translation was needed for these SDK changes. The debugger smoke fixture only supplies HumanScript for `target()`; Java also contains `normalize()` and the JVM entry point.

## T06 — Adopt native method bodies in Java-style HumanScript (2026-12-08)

The screenshot shows the hand-written debugger smoke fixture. Its `Main.hs` holds only `target()`, the one method the fixture maps. The native `Debug Fixture` run configuration launches `Main.main` under Java. The adoption test used a separate copy of that exact Java file.

| Attempt | Provider and observed result |
| --- | --- |
| Java 1, initial skeleton and preview | `hs init --offline` and `hs sync b2a --adopt` exited 0. `Main.hs` included the signatures for `target`, `normalize` and `main` with body placeholders. Preview plan `dc8d6bc777e4c13c` listed all three and made no writes. Log `/private/tmp/hs-entrypoint.Xk8m4t/plan.txt`. |
| Java 1, apply | `hs sync b2a --adopt --apply --plan dc8d6bc777e4c13c --provider codex` exited 0 using Codex CLI 0.174.0, the default second comparison and the staged JDK 21 build/run gate. All three bodies were written. `main` kept `String[] args`, `throws Exception`, the quoted arguments, the worker thread and its assertion. `cmp` exited 0 against the screenshot's original Java, and the three member IDs have links in `.human/maps.json`. The repeat preview exited 0 with no changes. Logs `/private/tmp/hs-entrypoint.Xk8m4t/codex-adoption-1.log` and `runtime-checks.log`. |
| Java 1, runtime | `javac -g` and `java -cp … Main` exited 0 with JDK 21. Passing `fail with spaces` and `a"b` as two arguments exited 1 as expected, with `IllegalArgumentException: HS_DEBUG_EXPECTED_FAILURE` at `Main.java:10`. These launches were outside the IDE. Log `/private/tmp/hs-entrypoint.Xk8m4t/runtime-checks.log`. |
| Rust 1 | Init, preview, Codex apply with the default comparison, `cmp`, and `hs run --no-sync` each exited 0. The Java-style HumanScript kept `i32`, the negative case, and the saturation boundary. Cargo ran native assertions for 40, −1 and `i32::MAX` and printed `RUST PASS`. Log `/private/tmp/hs-java-style.7t74H5/rust/codex-adoption-1.log`. |
| Python 1, default argument | Init and preview exited 0. Codex apply exited 2 with `GEN002` on `main.bump/2`. The HumanScript declaration made `count` required even though native callers can omit it and receive the default 2. The placeholder remained, `cmp` exited 0, and existing native tests printed `PYTHON PASS` with exit 0. Log `/private/tmp/hs-java-style.7t74H5/python/codex-adoption-1.log`. |
| Python 2, required arguments | Init, preview, Codex apply with the default comparison, `cmp`, and `hs run --no-sync` each exited 0. A separate fixture with two required arguments produced `int bump(int value, int count)` with the floor division and `ValueError` retained. Native assertions printed `PYTHON PASS`. Log `/private/tmp/hs-python-required.WTUMy8/codex-adoption-2.log`. |
| CLI regression | `npm --prefix tools/hs-cli test` exited 0 with 121 passed and 2 skipped in the working checkout. The staged code passed 119 with 1 skipped (Godot). The Java regression also simulates a changed `throws` declaration (`GEN001`) and a translation dropping CLI behavior (`GEN002`), then verifies successful adoption and a no-op preview. Logs `/private/tmp/hs-entrypoint.Xk8m4t/cli-tests.log` and `/private/tmp/hs-adopt-staged.wv4ASV/cli-tests.log`. |
| Kit validator | System Python exited 1 because PyYAML was missing. The existing validation environment with PyYAML and jsonschema ran `tools/validate_kit.py` successfully against the checkout and the staged snapshot. |

Changes span `cli.js`, `sync.js`, the provider prompts, the Python and TypeScript declaration adapters, `langs.test.js` and the CLI documentation. `isInitialScaffold` recognizes untouched init body placeholders, including the older form with a purpose placeholder. This work creates no helper members in the adopted source. The maps link members to files. The adoption tests produce no new Steps, typed IR, runtime debugger trace or HumanScript-to-Java round-trip evidence. Python default values still need a supported HumanScript calling contract, and C and C++ have no adapters.

## T06 follow-up — Native adoption in everyday language (2026-12-08)

HumanScript uses Java-style declarations with concise descriptions of inputs, decisions, results and effects in the project's language. Native details that determine the result stay visible, such as a saturation limit. The adoption preview reports recognized function bodies and separately counts entries the scanner identifies as native-only.

| Attempt | Observed result |
| --- | --- |
| Rust preview | `cargo generate-lockfile --offline`, `hs init --offline --doc-lang vi` and `hs sync b2a --adopt` each exited 0. Plan `60b3cd14ac02a05f` listed `add_item`, `has_items` and `main`. Two native-only entries remained, the `STORE_LABEL` constant and the Rust test module. |
| Rust → HumanScript, Codex 1 | `hs sync b2a --adopt --apply --plan 60b3cd14ac02a05f --provider codex` exited 0 with Codex CLI 0.174.0, the default comparison and the staged Cargo build and run. The output preserved the negative count case, the exact limit of 2,147,483,647 and `main`'s checks. It used `int` and `boolean` in the declarations. The native file comparison, `cargo test --offline`, `hs run --no-sync` and the repeat preview each exited 0. The program printed `RUST PASS`. The baseline and member mappings contain all three IDs. |
| HumanScript → Rust, Codex 1 | The edit in `human/main.hs` reads “Có món để xử lý khi số món từ 1 đến 999, tính cả hai đầu. Ngoài khoảng này thì trả về sai.” Preview and `hs sync a2b --apply --plan 01202b44b0f5648b --provider codex` exited 0 with the default comparison and staged Cargo build and run. Codex wrote `count >= 1 && count <= 999`. A separate comparison confirmed the declaration and all text outside `has_items` were unchanged. |
| Generated Rust validation | `cargo test --offline` and `hs run --no-sync` exited 0. The program printed `RUST PASS`. An extra `rustc --edition 2021 --test` run tested the generated source with both bounds and adjacent values. Compilation and execution exited 0 with two tests passed. `hs sync both` exited 0 with no changes. |
| Java → HumanScript, Codex 1 | Using the staged CLI and a fresh copy of the screenshot's `Main.java`, init, preview and `hs sync b2a --adopt --apply --plan bc2e74d8a6d90cd0 --provider codex` each exited 0. The default comparison and staged JDK 21 gate accepted `main`, `normalize` and `target`. The output kept the two CLI arguments, worker thread, error path and Java `int` wrapping behavior. Native file comparison, `javac -g`, default `java` launch and repeat preview each exited 0. The launch with `fail with spaces` and `a"b` exited 1 as expected, with `HS_DEBUG_EXPECTED_FAILURE` at `Main.java:10`. Logs `/private/tmp/hs-readable-java.nu2w4w/`. |
| CLI suite 1 | Exit 1. The existing provider-context assertion expected a sentence that the revised prompt had removed. Restored that instruction and kept the added everyday-language guidance. Log `/private/tmp/hs-readable-adopt-suite.log`. |
| CLI suite 2 | Exit 0. `npm test` passed 122 tests in the working checkout, with one skipped (Godot unavailable). This includes a mocked Rust translation that tries to widen `i32` to `i64`. The guard returned `GEN001`, and the test confirmed native source and baseline were unchanged. Log `/private/tmp/hs-readable-adopt-suite-2.log`. |
| Staged CLI suite | Exit 0. `npm --prefix tools/hs-cli test` passed 119 tests, with one skipped (Godot unavailable). This isolated snapshot excludes unrelated working changes. Log `/private/tmp/hs-readable-adopt-staged.UFyZPd/cli-tests.log`. |
| Kit validator | System `python3` exited 1 because PyYAML was missing. The existing Python environment with PyYAML and jsonschema returned 0 in the working checkout and the staged snapshot. |

The implementation changes the Rust and brace adapters, sync, provider prompts and CLI adoption tests. README guidance is available in English and Vietnamese. No helper functions were added to the fixture. The Rust logs, source, baseline and member map are in `/private/tmp/hs-readable-adopt.0TCCaJ/`. The map links files at member granularity. This run has no new Steps, typed IR or debugger trace. Native-only counts depend on the scanner and do not certify whole-project coverage.

## IntelliJ Current File Run and Sync

| Attempt | Observed result |
| --- | --- |
| Existing Rust demo | The IDE run stopped with exit 6 and AUT001 while `main.main/0` was pending. In a copy of its configuration, provider parsing exited 5 and pointed to `--yolo` on line 4. The accepted provider list syntax is `provider: [codex, claude, agy]`. An optional `--model MODEL` selects a model. Omitting it uses the provider's default. |
| Rust prose print with Codex | `hs run human/main.hs --require-current --provider codex` exited 0 in an isolated Rust fixture. Codex CLI 0.174.0 used its default model. Plan `d4b4ece01f586d33` passed the independent comparison and staged Cargo build. The generated `println!` printed `đệp vkl nhề`. Evidence in `/private/tmp/hs-print-run.fRfn4s`. |
| IntelliJ package | The first Gradle invocation exited 127 because Gradle was absent from PATH. Retried with cached Gradle and JDK 21. `clean test buildPlugin verifyPluginStructure` exited 0 against IDEA 2025.3.2. WorkflowSmoke exercised CLI arguments, line and column, Steps selection, JSON null and missing fields. ZIP integrity and the comparison with the installed JAR each exited 0. [Tested ZIP](tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip), SHA-256 `1430e8ebe1e5405b9930c7ce4c0b66cfeae1119cc32302c6dbfe735b7c4f9d07`. |
| IntelliJ sandbox | The first accessibility click hit an IntelliJ read-action error. Clicking the toolbar Run control with `Current File` selected prompted for plan `c9dd8112d808e0c0`. Choosing Sync & Run accepted the plan. The Run console reported a Cargo build, `HUMANSCRIPT_SYNC_OK` and process exit 0. The standalone Sync icon was visible. Its separate action was not exercised in this run. Sandbox `/private/tmp/hs-sync-run-final.RSMZQb`. |
| CLI regression | Initial worktree test exited 1 because five fixtures duplicated the new provider entry in the init template. Updated the fixtures and reran, with exit 0, 123 passed and two skipped. Initial staged suite exited 1 because a fixture assumed the unstaged init scaffold. After correcting that fixture, the isolated staged suite exited 0 with 120 passed and two skipped. Kit validator exited 0. |
| Recording | The six-second recording shows the initial AUT001 and a successful Current File run. Video decoding exited 0. File `~/Documents/HumanScript validation 2026-12-08/IntelliJ-HumanScript-sync-run.mp4`. |

The IntelliJ action and run configuration are Java SDK glue. They reuse the existing CLI sync and native run gates. Provider and model defaults, initialization templates and CLI settings are covered in the English and Vietnamese READMEs. This run covered the Rust binary and did not create a new JVM debugger trace.

## T01 — Explicit return and else arrow (2026-12-08)

`return` exits the function. After `if (...) { ... }`, either `-> { ... }` or `else { ... }` runs when the condition is false. Java lambda and switch arrows retain their meanings. `SYN002` points to old standalone return arrows and malformed fallback arrows before a provider runs.

| Attempt | Observed result |
| --- | --- |
| Java fixture preparation | `hs init --offline` and `hs sync a2b` exited 0. Plan `396542fbe913ef9f` selected `Main.adjust/1`. Its positive branch is explicit Java-style `return`. The fallback mixes Vietnamese prose with a second `return`. |
| HumanScript → Java, Codex | `hs sync a2b --apply --plan 396542fbe913ef9f --provider codex` exited 0 with Codex CLI 0.174.0, its default model, the default independent comparison and the staged JDK 21 build. The patch used `else`, printed `ELSE_BRANCH`, and retained both return expressions. |
| Generated Java runtime | `hs run --require-current` exited 0. The fixture asserted `adjust(3) == 13` and `adjust(0) == -10`, then printed `JAVA_BRANCH_PASS`. `ELSE_BRANCH` appeared once. A repeat `hs sync both` found no pending changes, and the installed CLI ran the same Java again with exit 0. Logs, accepted baseline and member map are in `/private/tmp/hs-else-java.HQXy0n/`. |
| Kit validator, attempt 1 | `tools/validate_kit.py` exited 1 because the HTTP example's Steps and map referenced the pre-migration source hash. Updated the hash and mapped end columns after replacing `->` with `return`. |
| Migrated examples | The kit validator, JDK 21 `javac -g` and Java HTTP fixture each exited 0. The fixture printed `HTTP fixture PASS`. `hs run --no-sync`, `hs sync both` and `hs run --require-current` exited 0 in the JavaScript and Rust demos. Both printed `DEMO PASS`. Rust `cargo test --offline` exited 0 with two tests passed. The migrated baselines retain the native hashes. |
| CLI suite, working checkout | Exit 0, 126 passed and two skipped. This checkout contains unrelated local edits. Log `/private/tmp/hs-else-cli-worktree.log`. |
| CLI suite, staged attempt 1 | Exit 1, 123 passed and one skipped. The older scaffold includes `purpose(...)` before the body. A legacy return arrow immediately after that metadata escaped `SYN002` because the scanner allowed a Java arrow after `)`. Log `/private/tmp/hs-else-staged.LfbV84/cli-tests.log`. |
| CLI suite, staged attempt 2 | Exit 0, 124 passed and one skipped (Godot unavailable). The scanner now recognizes a preceding `purpose(...)` and keeps valid lambda and switch arrows. Tests cover nested and multiline fallback blocks, editor highlighting, exact diagnostic ranges, and both CodeGraph-enabled prompts. The staged kit validator exited 0. Log `/private/tmp/hs-else-staged.VfamkJ/cli-tests.log`. |
| VS Code debug regression | `node --test tools/vscode-humanscript/test/debug.test.js` exited 0 with JDK 21 and 10 passed, including the `check-value` mapping to `Main.java:10`. Log `/private/tmp/hs-else-staged.VfamkJ/vscode-debug-tests.log`. |
| IntelliJ sandbox | The new branch syntax was exercised via the CLI. A request to open the Java fixture reached the sandbox, but the UI run was not completed. The preceding IntelliJ 2025.3.2 Sync & Run and debugger recordings apply to their recorded fixtures. |

The parser records original arrow offsets and expands them to `else` in the translation and comparison prompts. Source hashes and member maps use the `.hs` text. The CLI, editor semantic tokens, examples and both READMEs use the new rule. No helper member was added to the generated Java. This fixture produced a native patch, member map and test evidence. It has no new Steps, typed IR, or runtime debugger trace.

## 0.1.0 preview release preparation

| Check | Result |
| --- | --- |
| Local playground | Removed 91 paths from the index. SHA-256 verification of all 91 local files exited 0. Git ignores new files under `playground/`. |
| CLI tests, attempt 1 | `npm --prefix tools/hs-cli test` exited 0 in an isolated committed-source snapshot. 123 passed and two skipped because the selected Python lacked schema dependencies and Godot was unavailable. |
| CLI tests, attempt 2 | Re-ran with `PYTHON` pointing to a Python 3.12 environment with schema dependencies. Exit 0, 124 passed and only the Godot runtime test skipped. `python tools/validate_kit.py` exited 0 in the same environment. |
| IntelliJ build | `gradle --offline clean test buildPlugin verifyPluginStructure` exited 0 with JDK 21 and IDEA 2025.3.2. The `checkHumanWorkflow` task ran `WorkflowSmoke` on compiled Java. The JAR inside the rebuilt ZIP matches the JAR in the sandbox-tested distribution byte for byte. |
| VS Code install and DAP tests | Isolated installation of the packaged VSIX in VS Code 1.149.0 exited 0. `node --test tools/vscode-humanscript/test/debug.test.js` exited 0 with 10 passes. The nine packaged files also present in the extension source tree matched byte for byte. |
| Packages and documentation | ZIP and VSIX integrity and SHA-256 checks exited 0. Local guide links resolved in both languages. See the [preview packages](docs/releases.md), [checksums](docs/SHA256SUMS) and [Marketplace instructions](docs/publishing.md). |

This pass used the committed source and previous native debugger recordings. It ran no new provider conversions or interactive debugger sessions and submitted neither package to an IDE Marketplace. It added no helpers.

## Sync removal handling and GitHub snapshot (2026-12-08)

| Check | Result |
|---|---|
| Focused CLI tests, attempt 1 | Exit 1. The success fixture had removed the main method, so the Java runtime test stopped the apply. |
| Focused CLI tests, attempt 2 | Exit 0. All three tests passed after the success fixture switched to an unused member. A native validation failure returned exit 4 and kept the baseline. A valid removal cleared both entries. The preference case planned restoration. |
| CLI suite | `npm --prefix tools/hs-cli test` exited 0 with 127 passes and one skip because Godot was unavailable. Python 3.12 with schema dependencies was used. |
| Kit validation | System Python exited 1 because PyYAML was missing. The Python 3.12 environment with schema dependencies ran `tools/validate_kit.py` with exit 0. |
| VS Code debugger tests | `node --test tools/vscode-humanscript/test/debug.test.js` exited 0 with ten passes. |

Only the removal handling, its CLI help, spec and tests are included from the pending code changes. The optional-purpose work and other draft edits are retained locally. No new production helpers. The sync tests used a mock translation provider and real Java validation. The IDE packages retain the build and runtime evidence from the preceding release checks.

## On-demand sync and Rust verb detector workspace (2026-12-08)

| Check | Result |
| --- | --- |
| CLI suite, attempts 1 and 2 | Exit 1 in both runs. Seven fixtures relied on the old enabled default. An explicit `hs run --provider` also skipped sync under the new default. Updated the opt-in fixtures and made the explicit provider request work for one run without enabling autosync. Logs `/tmp/hs-haiku-default-tests.log` and `/tmp/hs-haiku-default-tests-py312.log`. |
| CLI suite, attempt 3 | `npm --prefix tools/hs-cli test` exited 0. 128 passed, with one skip because Godot was unavailable. Log `/tmp/hs-haiku-default-tests-final.log`. |
| Haiku flags | Local Claude stub exited 0. Both translation and comparison passed `--model haiku` and disabled tools. No live provider requests or token usage measurements. |
| Existing Rust demo | `hs autosync --false` and `hs sync --preview` exited 0. Plan `462191ad3315505c` shows `classifier.score/2` and `main.main/0` pending and Claude Haiku configured. The preview made no agent calls. |
| Rust verb detector | `cargo new`, `hs init --target rust --offline`, `hs sync get`, and `cargo test --offline` exited 0. The scaffold compiled and contains zero tests. The first init reported that Cargo.lock was still missing. Cargo generated it on the next test run. |
| IntelliJ IDEA 2025.3.2 | Opened `playground/verb-detector`. The window title showed `verb-detector – main.hs`. The IDE log recorded Cargo checks and successful HumanScript LSP initialization for the project. |
| Kit and VS Code | `tools/validate_kit.py` exited 0 with Python 3.12 and the schema dependencies. The VS Code Extension Development Host reported `RESULT PASS` and exited 0. |

Updated CLI initialization and run behavior, both READMEs, the manager spec, the sync skill and regression fixtures. The Rust workspace stays in the ignored playground. It contains the Cargo scaffold and project context for training a local bilingual verb model. There is no trained model, new generated patch, debugger trace or production helper in this pass.

## Terminal and IDE sync provider routing (2026-12-08)

| Check | Result |
| --- | --- |
| Installed CLI preview on `playground/verb-detector` | `hs sync --preview --json` and `hs sync --config --preview --json` each exited 0. Both showed plan `23867f22eb01e4d4` for `main.main/0`. The current Codex terminal selected `codex`. The configured route selected `claude (haiku)`. |
| Installed CLI preview on `playground/demo-rust-verbs` | Both commands exited 0 and showed plan `462191ad3315505c` with the same provider split. Neither preview contacted an agent or wrote source files. |
| CLI suite, first and final runs | `npm --prefix tools/hs-cli test` exited 0 both times with 128 passes and one skip because Godot was absent. The final run used provider stubs to verify the terminal and manifest model arguments on translation and comparison. Java processed the applied fixture. The rejected translation exited 2 and left the accepted baseline unchanged. Logs `/private/tmp/hs-sync-routing-cli.log` and `/private/tmp/hs-sync-routing-cli-final.log`. |
| IntelliJ IDEA 2025.3.2, JDK 21 | `clean test buildPlugin verifyPluginStructure` and `unzip -tq` exited 0. HumanWorkflow smoke tests passed. [Local IntelliJ ZIP](tools/intellij-humanscript/build/distributions/humanscript-intellij-0.1.0.zip). Log `/private/tmp/hs-sync-routing-intellij.log`. |
| VS Code | Extension Development Host registered the Sync command and exited 0. Debugger regression tests exited 0 with 10 passes. VSIX packaging and `unzip -tq` exited 0. Local VSIX `/private/tmp/humanscript-sync-routing.vsix`. Logs `/private/tmp/hs-sync-routing-vscode.log`, `/private/tmp/hs-sync-routing-vscode-debug.log`, and `/private/tmp/hs-sync-routing-vsix.log`. |
| Kit and diff | `tools/validate_kit.py` with Python 3.12 and `git diff --check` exited 0. |

Updated the CLI and sync diagnostics, IntelliJ and VS Code actions, regression tests, bilingual README and workflow guides, and agent skill. New production entry points are the CLI provider-selection helper and the VS Code manual Sync handler. This pass used provider stubs for Apply. Live provider conversion and interactive button clicks with the new packages remain unverified.

## Agent skill and terminal sync defaults (2026-12-08)

This entry supersedes the provider defaults described in the preceding report.

| Check | Result |
| --- | --- |
| Installed terminal CLI on `playground/verb-detector` | `hs sync --preview --json` and `hs sync --config --preview --json` exited 0. Both selected Claude Haiku from `human.manage` for plan `23867f22eb01e4d4`. The first command inherited conflicting test agent and model environment variables. |
| Agent skill on the same project | `hs skill update` exited 0 and refreshed both project copies with backups. The skill's equivalent CLI preview with `--provider codex` exited 0 and selected Codex's default. Adding `--model session-model` selected the specified model and exited 0. |
| CLI suite with JDK 21 and Python 3.12 | `npm --prefix tools/hs-cli test` exited 0 with 128 passes and one skip because Godot was unavailable. Provider stubs verified manifest priority, an explicit skill model on translation and comparison, and a rejected translation (exit 2) that kept the baseline. The successful apply exercised native Java validation. Log `/private/tmp/hs-sync-entrypoints-cli.log`. |
| Kit and diff | `tools/validate_kit.py` with Python 3.12 and `git diff --check` exited 0. |

Updated CLI provider routing and diagnostics, the agent skill, regression tests, the English and Vietnamese README and workflow guides, and the CLI and IDE documentation. No new production helpers. The IDE actions already pass `--config`. This round exercised the installed CLI without calling a live provider or opening the IDEs.

## Sync requests in agent chat (2026-12-08)

| Check | Result |
| --- | --- |
| Installed skill | `hs skill update` in `playground/verb-detector` exited 0. Both the Claude and shared agent copies matched the canonical skill with `cmp` (exit 0). |
| Installed CLI previews | `hs sync --preview --json`, `hs sync --config --preview --json`, and `hs sync --provider codex --preview --json` exited 0. Plan `23867f22eb01e4d4` contains one forward change, `main.main/0`. Shell and config selected Claude Haiku. The explicit skill selection used Codex's CLI default. |
| CLI suite with JDK 21 and Python 3.12 | `npm --prefix tools/hs-cli test` exited 0. 128 passed and one was skipped because Godot was unavailable. Provider stubs covered translated Java with native validation, a verification rejection (exit 2), and the skill's explicit model on both calls. The terminal confirmation test covered cancel (1), stale plan (3), and apply (0). Log `/private/tmp/hs-sync-in-chat-cli.log`. |
| Kit and diff | `tools/validate_kit.py` with Python 3.12 and `git diff --check` exited 0. |

Updated the agent skill, bilingual README and workflow guides, and the sync and CLI specs. The skill now reviews and applies routine sync requests within one turn. Rendering and comparison use the selected provider CLI. This pass tested the CLI sequence with stubs and previewed the real Rust workspace. It made no live provider request and left the pending Rust change untouched. No new production helpers.

The staged sync changes were tested separately from the local drafts before commit. The CLI suite exited 0 with 127 passes and one Godot skip. All 10 VS Code debugger tests and the kit validator exited 0. CLI log `/private/tmp/hs-sync-commit-cli.log`.

## IntelliJ Sync toolbar on verb-detector (2026-12-08)

| Attempt | Result |
| --- | --- |
| Installed HumanScript plugin, version 0.1.0 | The installed JAR lacked the `HumanScript.Sync` action. The IntelliJ toolbar did not show Sync with `human/main.hs` open. |
| Reinstalled the local ZIP from the previous build | ZIP verification and installation exited 0. The Sync button appeared before Run. Invoking it through the toolbar raised IntelliJ's write-intent assertion in `FileDocumentManager.saveAllDocuments()` before the CLI started. See the IntelliJ IDEA 2025.3 log at 17:55:52. |
| First rebuild with an explicit write-intent read action | Gradle exited 1 in `:compileJava` because the lambda matched two SDK overloads. Log `/private/tmp/hs-intellij-sync-toolbar-build.log`. The next build selects the `Runnable` overload. |
| CLI preview from the same Rust project | `hs sync --config --preview --json` exited 0. Plan `23867f22eb01e4d4` contains one pending member, `main.main/0`, with provider Claude Haiku. |
| Final rebuild and install on IntelliJ IDEA 2025.3.2 with JDK 21 | `clean test buildPlugin verifyPluginStructure` exited 0 and ran `WorkflowSmoke`. ZIP integrity and installation both exited 0. The installed JAR matched the JAR in the [tested ZIP](tools/intellij-humanscript/build/distributions/humanscript-intellij-0.1.0.zip). Build log `/private/tmp/hs-intellij-sync-toolbar-build-final.log`. |
| Final toolbar click in `verb-detector` | Opened the `Sync HumanScript` dialog with `human/main.hs → src/main.rs` for `main.main/0`, provider `claude (haiku)`, and enabled Apply. Cancel returned to `main.hs` with Sync visible. No provider call or Rust code generation was attempted. |

Updated `HumanSyncAction.java` to save documents under the lock required by the IntelliJ SDK. No new helpers.

## IntelliJ Tab completion and project imports (2026-12-08)

| Check | Result |
| --- | --- |
| IntelliJ IDEA 2025.3.2 and a Rust-backed HumanScript project | With the packaged plugin, typing `voi` or `in` and immediately pressing Tab produced `void` and `int`. The keyword actions issued no CLI completion request. Selecting `Cat` with Tab inserted `import Cat;` for `human/data/Cat.hs`. In a fresh file, typing the final semicolon of `Cat c = new Cat();` also added exactly one import. |
| CLI and editor bridge | `npm --prefix tools/hs-cli test` exited 0 with 133 passes and one skip for unavailable Godot. The Rust-backed regression exercises class completion, the constructor edit, and cases involving duplicate types, an existing import, and comments. |
| Plugin and kit | Gradle `--offline test buildPlugin verifyPluginStructure` with JDK 21 exited 0 and passed `WorkflowSmoke`. `unzip -t` on the distribution, the VS Code `test/run-host-test.sh` host suite, `tools/validate_kit.py` with Python 3.12, and `git diff --check` exited 0. |

The CLI editor bridge and LSP implementations are in `tools/hs-cli/src/ide.js` and `lsp.js`. IntelliJ uses the shared `editor-keywords.json` resource through `HumanEditor.java`, `build.gradle.kts` and `plugin.xml`. `HumanLsp.java` registers IntelliJ's LSP server with completion delegated to the plugin contributor. The package is in `tools/intellij-humanscript/dist/`. Regression evidence is in `tools/hs-cli/test/lsp.test.js` and `tools/vscode-humanscript/test/host-test.js`.

New editor helper and handler origin IDs are `Server.humanEditor/1`, `Server.constructorImports/2`, `HumanEditor.identifierStart/2`, `HumanEditor.isLiteralOrComment/1`, `HumanEditor.Completion.loadKeywords/0`, `HumanEditor.KeywordTab.isEnabledForCaret/3`, `HumanEditor.KeywordTab.doExecute/3`, `HumanEditor.AutoPopup.charTyped/4`, and `HumanLsp.Descriptor.getLspCompletionSupport/0`. These are editor implementation symbols. The change stays at the editor bridge and does not generate Steps, typed IR, native output, or source maps for edited programs. Automatic import on typed input is scoped to a uniquely resolved project class in a constructor statement ending in a typed semicolon.

## IntelliJ class and import completion

- On IntelliJ IDEA 2025.3.2 with an isolated Rust-backed HumanScript project, typing the final letter in `new Cat` displayed `Cat()` with its source and import hint. Tab inserted `Cat()` and one `import Cat;`. Typing `import ` opened completion, and Tab after `Ca` saved `import Cat;`. Option+Enter on an incomplete `new Cat` offered the import quick fix and applying it inserted the header import.
- `npm --prefix tools/hs-cli test` from the staged source snapshot exited 0 with 132 passes and 2 skips. Gradle `--offline test buildPlugin verifyPluginStructure` with JDK 21 and local IntelliJ exited 0 and ran the workflow smoke test.
- Editor source anchors for new helpers are `analyzeJavaEditor.recordConstructors/1`, `importHeader/1`, `Server.importSuggestions/1`, `HumanEditor.AutoPopup.isTypeContext/2`, and `HumanEditor.ImportClass`. These hand-written editor changes did not require a HumanScript render or sync, so no generated Steps, typed IR, target patch, origin report, or source map was produced.
- Import candidates come from the managed project index. IDE-wide JDK and library indexing and overload resolution remain unsupported by this completion path.

## IntelliJ completion with macOS Vietnamese Telex

- The previously running IntelliJ fixture received highlight requests for `new Cat` but received no completion request while the text was composed. IntelliJ sends composed text directly to the editor document, bypassing the plugin's typed-character handler.
- Native IntelliJ IDEA 2025.3.2, isolated Rust-backed HumanScript fixture, and macOS input source `com.apple.inputmethod.VietnameseIM.VietnameseSimpleTelex`: typing `new Cat` displayed `Cat()` with `human/data/Cat.hs` and an import hint. Tab selected it, saved `new Cat()`, and inserted exactly one `import Cat;`. Immediate Tab after `voi` and `in` produced `void` and `int`.
- Gradle `--offline test buildPlugin verifyPluginStructure` with JDK 21 and local IntelliJ IDEA exited 0 and ran `WorkflowSmoke`. ZIP integrity and the staged diff check exited 0.
- New editor source anchors are `HumanEditor.AutoPopup.schedule/2` and `HumanEditor.InputMethodCompletion`, including its `Composition` listener, `completeInputMethodText/1`, and `acceptCommittedLookup/3`. The selection is restored only for a matching committed document and caret. This hand-written plugin change does not invoke HumanScript sync or generate program Steps, typed IR, an origin report, or a source map. Other input methods and other IDE versions have not been checked.
