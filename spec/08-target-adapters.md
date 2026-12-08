# 08 — Target adapter architecture
Each backend implements native scanner, type mapping, capability validation, lowering/emission, AST patch, native build/test and source map generation, package manager adapter, debugger adapter (may be separate). Portability is contract-level, not syntax translation. Unsupported feature returns TGT diagnostic, not best-effort behavior change.

## Java (MVP)
Java 21, Maven; JavaParser/Symbol Solver or javac compiler tree for type resolution. Native scanner includes package/class/method descriptor, fields, imports, annotations, throws, calls; use classpath from effective build. Emit normal `.java` with conventional formatting; preserve unrelated source via AST-aware patches, compile against actual classpath. Checked int arithmetic via Math.addExact etc. where mandated; use Optional adapter; typed failures mapped to exceptions with equivalent semantics. SpringBoot optional profile maps main to SpringApplication.run, dependency injection, controller/service/repository conventions, approved starters. Detect dynamic bean wiring, AOP, transaction and reflection uncertainty; avoid translating annotation behavior without contract.

The CLI adopts standard single-module Maven and Gradle layouts under `src/main/java`, including Spring Boot projects. Java build files, tests and resources participate in offline staged validation when the caller approves the native build with `--allow-project-build`. Use the native IDE or framework launcher to start the application.

## JavaScript, TypeScript and Python
The CLI derives source roots from common layouts and uses supported manifest settings for native entry points and recognizable frameworks. Language-level adoption and sync work without a recognized framework. When the layout is ambiguous, choose a supported module with `--target` and `--src`. FastAPI and LangChain Python projects use the Python syntax check in `hs run`. Framework tests and launchers run in the native environment, with dependencies maintained in the existing package manager.

## Go (later)
Use go/parser, go/types or go/packages; struct+methods for class, interface mapping only when compatible, explicit errors `(T,error)`, `int32` for HS int, ownership/mutation preserved by adapter. Context cancellation and goroutines require contract; no silent exception conversion. Go module dependency adapter and Delve debug. Build native tests; golden conformance suite before enable.

## Rust (later)
Use rust-analyzer/syn or compiler-aware analysis as appropriate; struct+impl, Result/Option, explicit borrow/ownership semantics, no implicit cloning that changes effects. Cargo feature/target handling. Checked arithmetic irrespective of debug/release; reject unsupported inheritance and shared mutation unless adapter specifies. LLDB/GDB mapping with debug info and optimization caveats.

The CLI subset recognizes named, non-generic traits, simple supertrait lists, and `impl Trait for Type` blocks. The implementation owner includes both type and trait so that inherent methods and methods from different traits retain separate identities. Translation requests preserve receiver and ownership contracts. Cargo validates types, ownership, borrowing, lifetimes and supertrait requirements. Generic or qualified trait implementations, associated types and associated constants stay native-only in this subset.

Rust reverse sync uses the HumanScript primitive names `boolean`, `int`, `long`, `float` and `double` for the exact `bool`, `i32`, `i64`, `f32` and `f64` types. Widths with no direct alias, platform-sized types and borrowing types keep their spelling. A forward edit to a body with the same projected HumanScript declaration must retain its existing Rust declaration. Type aliases do not imply equivalent overflow behavior.

## GDScript
The CLI subset uses Godot 4.5+ and a root `project.godot`. It recognizes top-level script classes with named bases, `@abstract`, and single-line method declarations. Path-based inheritance, nested classes, fields and signals stay native-only. During sync validation Godot imports the staged script project and loads each stage script headlessly. If configured, the main is a runnable script, typically a `SceneTree` script. Scene and resource staging, scene-based entry points, export and debugging remain pending.

## C#
The CLI recognizes simple class and interface declarations, local base lists, abstract declarations, and overrides in `.cs` files. Qualified or external base lists, partial classes, and explicit interface implementations stay native-only. Native run uses one root `.csproj` with dependencies already restored. Staged builds cover dependency-free `Microsoft.NET.Sdk` projects with standard properties. Projects that require package sources, project references, or a Godot .NET SDK cannot publish native changes through this subset. The adapter has not been exercised with the .NET toolchain.

## Swift
The CLI subset recognizes simple functions, types, protocols, conformance and overrides. Standalone Swift uses `swiftc`. SwiftUI or Xcode projects may use `--swift-sdk macosx` or `--swift-sdk iphonesimulator` for source type checks with the installed SDK. Full app builds and launch use an Xcode scheme. Swift extensions, nested or generic declarations, and full SwiftPM dependency graphs are outside this subset.

## Migration
`hs migrate --to go --out migration/go` (proposed) scans supported/unsupported constructs, framework bindings and dependency replacements. Writes candidate in isolated output, not overwriting existing target; explicit mapping review + conformance tests. Same HS can target different backends only if all used contracts supported. No promise that Spring Boot app automatically migrates to Gin.
