# 07 — Semantic debugger
Use DAP as IDE-facing boundary, native debugger adapter (JDI/JDWP for Java first). Do not implement JVM debugger from scratch. Other adapters: Delve Go, LLDB/GDB Rust, Godot debugger later after capability proof. DAP capabilities negotiated, unsupported features disabled.

## Session protocol
Launch/attach only to authorized local process; verify binary/class hash matches accepted source map build identity. Reject stale mapping (MAP002), offer rebuild or native-only view. Resolve HS line/statement to one or more native executable locations using JDI; DAP breakpoint verified only after actual resolution, otherwise pending/unverified with reason. Native-only locations show native stack and parent origin if known. Use debug info (line and variable tables), report optimized-out variables.

- Semantic step over: run current frame until next executed logical step or exit/error, with temporary event requests and same thread/frame identity; not next textual line. Handle branches, loops, recursion, exceptions; cancel temporary breakpoints on stop. Step into enters mapped callee or native library; step out returns caller frame. Multiple steps sharing bytecode location -> expose actual granularity, optional instrumentation later.
- Runtime inspect: arguments, locals, scopes, return/exception, call stack, threads; values from debugger only. Avoid arbitrary evaluation and implicit getters/toString side effects; redact secrets. No fake values. Do not treat timeout/rejection as always a bug.
- Four synchronized views, active step highlight, expand generated helpers, origin links, native fallback. Runtime trace separate from static plan; DNS/TLS substeps only when actual instrumentation exists. Paused breakpoint before instruction does not imply step completed.

## DAP operations
initialize, launch/attach, setBreakpoints, configurationDone, threads, stackTrace, scopes, variables, continue, pause, next, stepIn, stepOut, exceptionInfo (if supported), disconnect/terminate. DAP breakpoint line mapped to source view, actual location and verified state reported. Send stopped/continued/terminated events. Use custom `human/stepLocations`, `human/origin`, `human/executionState` optionally. Native adapter API in spec/11. Session data stays local; AI explanation opt-in with redacted evidence packet and provenance. Separate debug permissions from edit permissions.

## Acceptance
Real Java fixture: breakpoint HS HTTP call maps to executable native line; inspect URL; step into mock client; return; exception path; loop/branch test; stale build rejected. Test two semantic steps one line marked approximate. Do not advertise support until actual JDI/DAP integration passes. Fixture in kit only validates mapping and normal Java execution; debugger not implemented.
