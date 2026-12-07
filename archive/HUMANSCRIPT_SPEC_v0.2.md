# HumanScript — Language & Project Specification

Version: 0.2.0-draft | Status: proposed, not implemented

## 1. Purpose and normative terms

HumanScript (HS) is a human-readable, statically typed source layer for conventional projects. It combines a Java-like structural grammar with Vietnamese or English natural-language statements. HS defines intended observable behavior; native source remains readable, versioned, and executable using normal toolchains. MUST, SHOULD, and MAY express requirements, recommendations, and options.

## 2. Project layout

```text
project/
  human/                       # Authoritative intent
    main/services/GoogleService.hs
    test/services/GoogleServiceTest.hs
  src/                         # Native implementation
  human.manage                 # YAML project, modules, frameworks, libraries, environments
  human.lock                   # Accepted dependencies and generation fingerprints
  human.rules                  # Project and agent policies
  .human/
    steps/                     # Generated, reviewable semantic execution plans
    ir/                        # Typed portable code / intermediate representation
    sync/                      # Last common accepted revision and conflict state
    origins/                   # Generated symbols and their provenance
    maps/                      # Semantic-to-native debug mappings
    cache/                     # Local, disposable generation cache
```

Native source retains its target's idiomatic layout (e.g. Maven, Cargo or Go modules). The relationship is by stable symbol ID, not by identical file paths. Commit HS, accepted native source, lock, accepted steps/IR and portable mapping/provenance metadata together. Generated intermediate files are not separate authorities. Local caches are disposable. Do not commit secrets, runtime values, or disposable caches.

## 3. Syntax

The structural syntax is Java-inspired, with braces for classes and functions and JavaScript-like expressions inside functions. The proposed grammar supports `let`, `const`, inferred field and parameter types, optional semicolons at unambiguous newlines, optional modifiers, explicit return types (including `void`), and `->` as the return operator. `main {}` is the entry point within `class Main`. Zero-argument functions may omit parentheses. A class purpose comment above each class is mandatory. Properties are optional; declare persistent/shared state only as needed. Inferred signatures must be resolved and recorded before generation; ambiguous inputs, missing symbols or incompatible return paths are errors. An implicit no-argument function cannot capture undeclared caller inputs. `void` functions cannot return a value.

```text
import HttpService;
/** Lấy nội dung trang web. */
class GoogleService {
    String connect() {
        -> Dùng HttpService.get để lấy nội dung https://google.com.
    }
}
```

```text
/** Khởi động ứng dụng. */
class Main {
    main {
        Khởi chạy SpringBoot.
    }
}
```

Natural-language bodies MAY mix Vietnamese, English and structured code. Proposal for unresolved grammar choice: recognize structured syntax first; use natural prose for other statements; allow an explicit `intent { ... }` escape when ambiguous. Malformed structured code produces a syntax diagnostic rather than silently becoming prose. Exact multiline and lexer rules require prototyping. Model declarations may use explicit typed fields; optional natural-language model inference is proposed pending user confirmation. All model fields must have resolved types. MVP includes classes, functions, fields, imports, common expressions and conditionals. Advanced inheritance, generic user types and async/concurrency require defined portable semantics and backend support.

## 4. Portable type and behavior contract

| HS type | Meaning | Java | Rust | Go |
|---|---|---|---|---|
| int | signed 32-bit integer | int | i32 | int32 |
| long | signed 64-bit integer | long | i64 | int64 |
| float | IEEE binary32 | float | f32 | float32 |
| double | IEEE binary64 | double | f64 | float64 |
| boolean | boolean | boolean | bool | bool |
| String | Unicode text | String | String | string |
| void | no result | void | () | no result |
| Optional<T> | explicit absence | Optional<T> (boxed if needed) | Option<T> | generated Option[T] |
| List<T> | ordered collection | List<T> | Vec<T> | []T |
| Map<K,V> | key-value collection | Map<K,V> | HashMap<K,V> | map[K]V |

These mappings are illustrative lowering choices, not equivalence by spelling. Backends MUST preserve specified value/reference behavior, collection mutability, equality, iteration requirements and error semantics, or reject unsupported constructs. MVP arithmetic uses checked integer overflow and truncating integer division; no implicit numeric narrowing. No implicit null for portable types; optionality is explicit. Map iteration has no guaranteed order unless specified. Unicode operations that require a unit MUST specify bytes, code points or grapheme clusters. Floating-point and decimal/money behavior must be explicit where observable. A portable decimal type is deferred until its precision and rounding contract is specified. Avoid automatic conversion of money to floating-point.

A method `T f() throws E` means success returns T or failure yields E. Java may throw E; Rust may return `Result<T,E>`; Go may return `(T,error)` with a typed error. Native target adapters must preserve propagation, and must reject any construct they cannot lower faithfully. Do not assume native exception unwinding, inheritance, ownership, or threading models are interchangeable.

## 5. Natural-language semantic rules

HS-SEM-001: Missing information that materially affects observable behavior MUST be a compiler diagnostic at the original statement. No silent business assumptions.

HS-SEM-002: Existing typed signatures, explicit contracts and accepted project policies MAY resolve a statement. Show their provenance. No requirement to repeat known contracts in every function.

HS-SEM-003: Compiler MAY choose implementation-only details (temporary variable names, equivalent library call sequences, formatting), provided observable behavior and project policies are preserved. New external dependencies, public interfaces, new data writes, retry policies, security decisions or changed error behavior require explicit authorization in source/policy or review.

HS-SEM-004: Conflicting requirements, unresolved symbols, multiple materially different interpretations and unsupported target features MUST block compilation of the affected build. Do not change HS to conceal an implementation defect.

HS-SEM-005: Explicit structured statements are compiled deterministically; the AI handles only natural-language portions and may propose diagnostics or implementation. AI-generated code is untrusted until validated. AI cannot guarantee all ambiguities are detected.

HS-SEM-006: Optional annotations/contracts may express preconditions, postconditions, invariants, side effects and error outcomes. Required domains (money, permissions, concurrency, external I/O) SHOULD define stricter project rules. Contract syntax and formal verification coverage are staged features.

Example diagnostic:
```text
human/main/services/GoogleService.hs:7:9
SEM001: Kết nối HTTP đến Google.
        ^^^^^^^^^^^^^^^^^^^^^^^^^
Missing: exact destination, method, failure behavior
          (unless resolved by an existing service contract).
Suggestion: httpService.get(String url) -> String
Status: build blocked; last accepted native source unchanged.
```

## 6. Symbols and recommendation

Maintain a symbol table of stable IDs, qualified names, signatures, visibility, docs/intent, errors, effects, dependency edges and supported targets. Index HS and native APIs. Recommend using local symbol matching + lexical search + semantic retrieval, then filter/rank by types, visibility, policy, target and behavior. Do not call an LLM for each keystroke. Accepted recommendations MUST insert a real, resolvable symbol reference, not just a similar name. Support hover, go to definition, find usages and rename. Prefer existing APIs; propose composing them before creating duplicate functions. A name match alone is not proof of behavioral compatibility.

## 7. Compilation pipeline

1. Parse structural grammar and retain exact source spans and stable semantic IDs.
2. Resolve symbols/types, existing contracts, dependency graph and project policies.
3. Analyze natural-language statements with AI; report ambiguity or missing contracts at HS spans.
4. Lower accepted intent into a reviewable Step plan with stable IDs, inputs, outputs, conditions, calls, effects, error edges and provenance. Report missing or conflicting business semantics. Lower this plan into typed, language-independent code/IR (types, control flow, call targets, effects, error edges, origin spans). Validate both artifacts. Do not treat AI's confidence score as proof. The four linked views are Human → Steps → Code/IR → Native. Steps are readable rather than a claim of runtime observations; Code is a structured rendering of the typed IR, not a second native implementation. Permit inspection before native generation and optional project-configured review gates.
5. Generate or patch native implementation using the target backend and verified symbol bindings.
6. Generate source mappings, generated-symbol reports and proposed tests; run native compiler, lint and independent tests/contracts. Generated tests alone are not proof of correctness.
7. Stage outputs and show diff; publish accepted changes to src and lock/mapping atomically. A failed generation MUST NOT overwrite the previous accepted implementation. A stale source MUST NOT silently build as the new HS revision.

Incremental unit: function where possible; include transitive dependencies, contracts, policy, target, toolchain and compiler versions in fingerprints. Use class/module invalidation when signatures or layout change. Persist accepted output and build without AI when unchanged. Re-running an LLM is not inherently deterministic; reproducibility means replaying locked, accepted artifacts with a pinned native toolchain and dependencies.

## 8. Synchronization and source ownership

Support two explicit modes, configurable per module. FORWARD (A → B): Human source is editable and native output is generated; native drift is diagnosed before overwrite, with explicit adopt or discard. BIDIRECTIONAL (A ↔ B): Human and native source are editable; compare both to their last common accepted revision at symbol/statement granularity. Disjoint changes may be merged after validation; overlapping changes or uncertain equivalence are conflicts requiring review. Human is authoritative for accepted intent; native is evidence of current implementation. Reverse conversion proposes intent changes rather than automatically legitimizing bugs. Native-only refactors may update maps/lock after validation without changing intent. Native changes affecting behavior require a proposed HS diff and human review; a conflict blocks the HS-aware build. Legacy code can enter via `adopt` (infer a draft HS for review). External or native-only modules can be exposed through typed contracts and explicit target adapters. Never claim an inferred description is already approved intent.

## 8a. Generated helper transparency and review

AI MAY create private implementation helpers, local variables, classes or adapters as needed within project policy. Every generated function must be visible in the symbol index, the compilation report and the origin map, including qualified symbol, originating Human statement(s), Step ID(s), native location, reason, callers and affected dependencies. Distinguish added, changed, reused and removed helpers; report changes in IDE and CLI, even if approved automatically. Developer can navigate from a generated helper to its origin and vice versa, including through stack frames. Private mechanical helpers need not clutter the Human source; public/shared business functions require Human declarations and review for API changes. No orphan generated symbols or hidden side effects. Preserve explicit native edits in bidirectional mode. Generated-helper notifications are not blanket approval for new APIs or dependencies.

## 9. Source mapping and debugging

Each semantic statement gets a stable ID independent of its displayed line number. Record semantic span, step IDs, IR node IDs, native source ranges, generated-symbol origins, qualified symbol, target, code/build hash, and optional runtime probes. Support Human → Steps → Code → Native and reverse navigation, including generated helper frames. Steps that share a native executable location must report breakpoint granularity honestly; exact single-step behavior may require instrumentation. Multiple native ranges may map to one statement; one native range may serve several semantic statements. Mark optimized-out or unobservable steps explicitly. Refresh mappings after refactoring and verify the debug build identity before attaching. Never map stale binaries to current source.

```json
{
  "statementId": "GoogleService.connect:s01",
  "semantic": {"file":"human/main/services/GoogleService.hs","line":7},
  "native": [{"file":"src/main/java/services/GoogleService.java","startLine":12,"endLine":14}],
  "symbol":"services.GoogleService.connect()",
  "buildId":"example-only"
}
```

Debugger requirements: set a semantic breakpoint at a mapped executable location; step over the mapped region until the next logical step in the current frame; step into a callee's semantic definition when available; step out; inspect real locals and arguments, stack, return/exception and thread/task context; open native implementation at any time. Loops, multiple ranges, recursion, concurrency and exceptions require control-flow/frame-aware stepping, not simply jumping to the next source line. Report unsupported or unavailable stepping accurately.

Native debugger adapter contract: launch/attach, resolveBreakpoints, resume, pause, step, getFrames, getVariables, getException. Candidate integrations: JDI/JDWP for Java; Delve for Go; LLDB or GDB for Rust; DAP-based integrations where appropriate. Backend capabilities vary; prove features by tests before claiming support. Semantic runtime tracing is optional and separate from source debugging; DNS/TLS/etc. requires real instrumentation. AI explanations must be grounded in runtime observations, not invented values. Production debugging must respect authorization and sensitive-data redaction.

## 10. Human Manager, modules, libraries and configuration

`human.manage` is a YAML-format manifest (colon/indentation rather than Java braces). It describes the project and its technology choices. External frameworks and libraries are entries under `lib`; a short name such as SpringBoot is a local alias, not a language keyword. Empty declarations can trigger package resolution/recommendation, but ambiguity blocks installation. Actual package coordinates, versions, transitive dependency data as supported by the native ecosystem, and approved selections are recorded in `human.lock` or referenced native lock artifacts. Never claim that a library name alone resolves its version or API. `human.manage` works with Maven/Gradle, Cargo, Go modules, npm, and other native package managers via adapters rather than replacing them.

```yaml
project: MeowFarm
semantic_language: [vi, en]
modules:
  backend:
    language: Java
    version: 21
    build: Maven
    human: backend/human
    src: backend/src
    main: Main
    sync: BIDIRECTIONAL
    lib:
      SpringBoot:
        purpose: REST API and dependency injection
      SpringDataJPA:
        purpose: Database access through repositories
      MySQL:
        purpose: Primary database
      Redis:
        purpose: Cache
      JUnit:
        scope: test
    config:
      port: 8080
      environment: development
      database_password: env:DB_PASSWORD
    deploy:
      container: Docker
  game:
    language: GDScript
    build: Godot
    human: game/human
    src: game/src
    main: Main
    sync: FORWARD
    lib:
      Godot:
        purpose: Game engine
policies:
  ambiguity: error
  prefer_existing_symbols: true
  new_dependencies: review
  native_behavior_change: review
  stale_source: error
  mapping_required: true
  tests_required: true
  generated_helper_notifications: required
  step_review: on_material_change
```

The sample is illustrative, not a description of a real project configuration. Manager indexes framework API/lifecycle and selected project conventions, native manifests, resolved dependencies, infrastructure services, environments, resources/assets, build/test/deploy commands and external secret references. Distinguish infrastructure services from installable client packages and framework profiles. Inspect existing manifests for adopted projects and detect drift. FORWARD and BIDIRECTIONAL policies also govern manager-to-native manifest changes; unknown package identities, unsupported adapters and conflicting changes are diagnostics. Secrets must not enter the manifest, AI context or debug logs. Deploy actions require separate authorization. Cross-module communication uses declared API/schema contracts rather than assuming direct cross-language function calls.

Changing a target does not automatically port framework-dependent code. Provide adapters and compatibility reports; unsupported target features must fail explicitly. Each module retains its native layout, dependency solver and compiler.

## 10a. Human tests and AI permissions

Use parallel `human/test/` and native test sources. A proposed test DSL uses named test blocks with natural-language setup, actions and assertions. Test expectations are authoritative and cannot be changed automatically to make code pass. Link tests to functions, steps and native implementations. Run independent regression and contract checks; AI-generated tests alone do not prove equivalence.

AI may repair generated syntax, optimize implementation after validation, add local variables and private helpers (with origin reports), and reuse authorized libraries. New libraries follow project approval policy. Public API changes and database schema changes require review. AI cannot silently change intended business behavior; ambiguity produces a source diagnostic. Automatic repair must not bypass tests, weaken security or overwrite concurrent edits.

## 11. Proposed CLI and diagnostics

`hs init`, `hs adopt`, `hs check`, `hs compile`, `hs sync`, `hs build`, `hs test`, `hs debug`. These are specifications, not existing executable commands. `hs check` validates without overwriting files; `hs compile` stages source/maps; `hs build` verifies the lock before invoking the target build. A standard native build can run without AI but CI must explicitly invoke HS verification to enforce the policy.

Diagnostic classes: SYN (grammar), SEM (ambiguity/behavior), REF (symbol), TYPE (type), TGT (unsupported target), GEN (invalid generated output), SYNC (drift/conflict), MAP (missing or stale mapping), TEST (failed verification). Include severity, precise HS span, related native spans, reason and actionable suggestions. Build status must not report success when required validation was skipped.

## 12. Agent rules (mandatory for participating agents)

1. Read human.manage, human.rules, HS files and symbol index before editing implementations.
2. Search existing symbols before proposing a new function or library.
3. Preserve explicit signatures, visibility, contracts, IDs and target restrictions unless asked to change them.
4. Report meaningful ambiguity at the HS statement. Do not invent a business default.
5. Propose a minimal native diff, show the Step plan and generated-helper origin report, and update mapping and tests together.
6. Do not overwrite authoritative intent from generated code. Surface conflicts for review.
7. Run the native compiler and relevant tests; report what actually ran and what remains unverified.
8. Do not claim debugger results without real debugger/runtime evidence.
9. Never introduce hidden network calls, dependencies, data writes or side effects.
10. Update accepted hashes only after the review/validation policy is satisfied.

## 13. MVP acceptance criteria

Start with Java only. Implement YAML manager and module model, grammar and symbol index, generated helper provenance, four linked views, FORWARD and BIDIRECTIONAL sync; typed declarations and basic control flow; per-function AI lowering and diagnostics; incremental source generation; mapping with real breakpoint/variables via one debugger adapter; CLI and CI checks. Use a small HTTP service and wallet fixture to test ambiguity, autocomplete, native generation, compile failures, stale mappings, runtime breakpoints and native-only refactors. Add Go and Rust backends after the portable IR and cross-target behavior tests pass. Advanced inheritance, generics, async, full formal verification, IDE extensions and multilingual model calibration remain later work.

No compiler, IDE plugin, backend or debugger has been implemented or tested by this specification. All sample paths, mappings, commands and code are illustrative.

## 14. Open design choices

The user confirmed generated-helper notifications, YAML-style project management, Human tests, multi-module support, the AI permission model, and the four-level Human/Steps/Code/Native view. Two earlier options remain unconfirmed: whether natural-language model field descriptions are accepted in addition to typed model fields, and whether all mixed-language statements are automatically distinguished without an explicit escape. The current draft proposes support for both model styles with resolved types and structured-syntax-first parsing with an escape. Step review gate default is proposed, not explicitly approved. The exact grammar, stable ID format, IR representation and adapter APIs remain implementation design decisions.
