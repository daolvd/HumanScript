# 08 — Target adapter architecture
Each backend implements native scanner, type mapping, capability validation, lowering/emission, AST patch, native build/test and source map generation, package manager adapter, debugger adapter (may be separate). Portability is contract-level, not syntax translation. Unsupported feature returns TGT diagnostic, not best-effort behavior change.

## Java (MVP)
Java 21, Maven; JavaParser/Symbol Solver or javac compiler tree for type resolution. Native scanner includes package/class/method descriptor, fields, imports, annotations, throws, calls; use classpath from effective build. Emit normal `.java` with conventional formatting; preserve unrelated source via AST-aware patches, compile against actual classpath. Checked int arithmetic via Math.addExact etc. where mandated; use Optional adapter; typed failures mapped to exceptions with equivalent semantics. SpringBoot optional profile maps main to SpringApplication.run, dependency injection, controller/service/repository conventions, approved starters. Detect dynamic bean wiring, AOP, transaction and reflection uncertainty; avoid translating annotation behavior without contract.

## Go (later)
Use go/parser, go/types or go/packages; struct+methods for class, interface mapping only when compatible, explicit errors `(T,error)`, `int32` for HS int, ownership/mutation preserved by adapter. Context cancellation and goroutines require contract; no silent exception conversion. Go module dependency adapter and Delve debug. Build native tests; golden conformance suite before enable.

## Rust (later)
Use rust-analyzer/syn or compiler-aware analysis as appropriate; struct+impl, Result/Option, explicit borrow/ownership semantics, no implicit cloning that changes effects. Cargo feature/target handling. Checked arithmetic irrespective of debug/release; reject unsupported inheritance and shared mutation unless adapter specifies. LLDB/GDB mapping with debug info and optimization caveats.

## Godot (later)
GDScript scenes/resources/lifecycle managed by adapter; main mapped to configured startup node/scene rather than universal executable main. Signals/Node ownership/frame timing are target contracts. Build/export with Godot CLI and preconfigured native toolchain; OTA separate and content-only according to platform policy. No claims of native debugger support until implemented.

## Migration
`hs migrate --to go --out migration/go` (proposed) scans supported/unsupported constructs, framework bindings and dependency replacements. Writes candidate in isolated output, not overwriting existing target; explicit mapping review + conformance tests. Same HS can target different backends only if all used contracts supported. No promise that Spring Boot app automatically migrates to Gin.
