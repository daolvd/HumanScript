# Delivery plan (no duration promises)
P0 Foundation: T01 contracts/parser; T02 manager/index; deterministic Java fixture and schema validation. Exit: parse diagnostics, typed signatures, no LLM.
P1 Vertical slice: T03 AI Step/IR lowering; T04 Java emitter/maps/origins; T05 CLI staging/test. Exit: one HS→Java function compiles, errors block, helper visible, normal native build works.
P2 Adopt/sync: T06 native scanner/adoption; T07 three-way baseline/journal; T08 Maven/CI check. Exit: both directions, refactor/merge conflict/race tests.
P3 Developer experience: T09 LSP; T10 VS Code; T11 actual JDI/DAP; T12 IntelliJ; four views/real debugging acceptance.
P4 Ecosystem: T13 SpringBoot profile/manager; T14 human tests/quality; T15 Go, Rust, Godot one by one with conformance; T16 MCP/agent orchestration, scale/security.
Release gates: each milestone validated independently. Do not market unimplemented targets/features. Keep project configuration and skills versioned. First production candidate only after P0–P3 and security review; Spring profile required for Spring application usage. No estimated dates assumed.
