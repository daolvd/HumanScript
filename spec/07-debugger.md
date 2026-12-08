# 07 — Semantic debugger
Use DAP as the IDE-facing boundary and reuse native debugger adapters. Negotiate capabilities and disable unsupported features.

## Session protocol
Launch/attach only to authorized local process; verify binary/class hash matches accepted source map build identity. Reject stale mapping (MAP002), offer rebuild or native-only view. Resolve HS line/statement to one or more native executable locations using JDI; DAP breakpoint verified only after actual resolution, otherwise pending/unverified with reason. Native-only locations show native stack and parent origin if known. Use debug info (line and variable tables), report optimized-out variables.

- Semantic step over: run current frame until next executed logical step or exit/error, with temporary event requests and same thread/frame identity; not next textual line. Handle branches, loops, recursion, exceptions; cancel temporary breakpoints on stop. Step into enters mapped callee or native library; step out returns caller frame. Multiple steps sharing bytecode location -> expose actual granularity, optional instrumentation later.
- Runtime inspect: arguments, locals, scopes, return/exception, call stack, threads; values from debugger only. Avoid arbitrary evaluation and implicit getters/toString side effects; redact secrets. No fake values. Do not treat timeout/rejection as always a bug.
- Four synchronized views, active step highlight, expand generated helpers, origin links, native fallback. Runtime trace separate from static plan; DNS/TLS substeps only when actual instrumentation exists. Paused breakpoint before instruction does not imply step completed.

## DAP operations
initialize, launch/attach, setBreakpoints, configurationDone, threads, stackTrace, scopes, variables, continue, pause, next, stepIn, stepOut, exceptionInfo (if supported), disconnect/terminate. DAP breakpoint line mapped to source view, actual location and verified state reported. Send stopped/continued/terminated events. Use custom `human/stepLocations`, `human/origin`, `human/executionState` optionally. Native adapter API in spec/11. Session data stays local; AI explanation opt-in with redacted evidence packet and provenance. Separate debug permissions from edit permissions.

## Acceptance
Real Java fixture: breakpoint HS HTTP call maps to executable native line; inspect URL; step into mock client; return; exception path; loop/branch test; stale build rejected. Test two semantic steps one line marked approximate. Do not advertise support until actual JDI/DAP integration passes.

## Local VS Code implementation

The launch adapter prepares an accepted source snapshot with `hs debug-prepare`. Java and Rust builds include debug information. Breakpoints on reviewed Step mappings use the first native location on the selected HumanScript line. Projects with member mappings can set breakpoints on the declaration line. Native stepping and mixed HumanScript/native frames are supported. Branch-aware semantic stepping and runtime traces remain acceptance targets.

Supply reviewed Step and map documents as `.human/steps/<name>.json` and `.human/maps/<name>.json` with the same filename. Use the corresponding [contracts](../contracts/) and an accepted member key, for example `Main.target/1`, as `functionId`. For a source-bound map, `buildId` is `source:` followed by the SHA-256 of the UTF-8 JSON array of `[relativePath, sha256]` pairs from `sourceHashes`, ordered lexicographically by path. Source hashes cover the exact bytes of each mapped file. The debugger validates these pairs and binds the artifacts to its freshly prepared session snapshot. The fixture helper `addJavaSteps` in `tools/vscode-humanscript/test/debug-fixture.js` creates a complete example. Initial sync produces member mappings. Step documents need a separate reviewed source.

The custom DAP request `human/steps` takes optional `source.path`, `line` (1-based), `threadId`, and `frameId`. It returns the Steps for the requested line or selected mapped frame, their mapping quality and source locations, and observed variables from the selected paused frame. The Human view opens HumanScript from a Step and exposes native source links inside the Step details. A failure marker requires a unique exact Step at the top exception frame. Shared locations yield `shared-or-approximate` and a native failure link. Resume clears observed values.
