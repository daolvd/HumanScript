# 00 — Decisions & scope
MUST/SHOULD/MAY denote normative requirements, recommendations and options. This v0.3 kit supersedes v0.2. Target-neutral human source; native projects remain ordinary projects and build without an LLM after acceptance.

## Confirmed product requirements
- Java-like class structure/braces; optional purpose (see [language](01-language.md)). Explicit return type including void; `return` exits a function; `-> { ... }` is the fallback immediately after a braced `if` branch; optional parameter types and fields; main {} inside class Main. Function bodies combine normal expressions/statements and natural language; AI repairs implementation not intent.
- human/ parallel to src/; FORWARD (HS→native) and BIDIRECTIONAL (both editable). Initial native→HS adoption also required.
- human.manage YAML-style, short lib aliases for external frameworks/libraries, modules, configuration and deployment description. Existing package manager remains responsible for actual dependencies.
- Autocomplete recommends real symbols/libraries, not vague text. Ambiguity fails at source. Helpers can be generated but must show where/why and how they were created.
- Four views Human → Steps → Code → Native; debug can drill down and inspect actual execution. Human tests and native tests; multi-module and multi-target architecture.
- AI may fix syntax/implementation and add helpers, but API/schema/behavior/dependency changes obey review rules.

## Proposed defaults (not explicitly confirmed)
1. Models use typed/inferred fields; natural model descriptions are allowed if resolved into explicit field contracts and reviewed. No hidden state creation for prose unless declared/approved.
2. Parse structured code first; unmarked prose on separate lines; explicit intent { ... } escape for ambiguous syntax. Reject malformed code-like statements rather than reinterpret as prose. MVP limits mixed syntax on same line.
3. Step review on material behavior/effect changes; all views inspectable before acceptance. Initially Steps and Code read-only projections; edits offered as explicit proposals to Human/native, never independent sources. No need to commit disposable renderings.
4. Java 21, Maven, SQLite, JavaParser/Symbol Solver or javac analysis, LSP/DAP. First plugin VS Code (thin client); IntelliJ next or in parallel after service interfaces stabilize. Java first, not multi-backend simultaneous implementation.
5. Error semantics use typed throws contracts; nullability explicit; checked integer overflow, ordered List, unspecified Map iteration. Native-only constructs must be marked and migration may block.
6. Accepted HS/native/steps/IR/map/origins/lock baseline is versioned; cache/index/session logs local. SHA-256 build fingerprints; IDs allocated and retained (not line-based). No online registry service in MVP.
7. AI provider is replaceable; no runtime AI dependency. Strict no-silent-assumptions with documented project policy allowed only if already accepted.

## Scope
MVP: Java ordinary classes, a small Spring Boot profile, primitive types, String, List/Optional subset, fields, function calls, if/else, loops subset, return, local inference, typed failures; manifest and native adoption; Steps/IR, generated helper report, source maps; CLI, validation, sync, LSP completion and real Java debug; human tests. Advanced generics, inheritance/overloads beyond supported subset, concurrency, formal verification, full Spring introspection, other backends, plugin marketplaces are staged. Unknown constructs MUST be preserved as native-only/adoption diagnostics, not dropped.
