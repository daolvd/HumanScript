---
name: humanscript-writer
description: Write and revise readable .hs source from reviewed intent, native behavior or a compiler report. Use for HumanScript authoring and native-to-HumanScript sync.
---

# HumanScript Writer

Write HumanScript in the user's language and use the project's vocabulary. Each function should let a reader see its inputs, steps, calls and result in order. Read the project rules, manifest and existing symbol mappings before editing. Use the kit's `spec/01-language.md` for syntax.

1. Write the signature and behavior from the user's requirements or the corresponding native implementation and tests. When authoring from native code, preserve observed behavior and identify gaps in intent for review.
2. Use Java-style declarations and braced control flow for exact rules. Use `return` for a result and `-> { ... }` or `else { ... }` for the fallback after a braced `if`. Use normal parenthesized calls and resolve existing symbols before introducing a helper. Semicolons are optional at unambiguous boundaries. Write short prose steps in execution order, explaining what a call does when its name alone is unclear.
3. Keep effects, order, error cases, units, exact comparisons, rounding and defaults where they change the result. Use examples from the contract or tests to illustrate boundaries. Omit technical detail with no effect on the contract. Use `purpose` for optional context when requested, and keep it distinct from executable behavior.
4. If a decision affects meaning and existing evidence does not settle it, ask the user. For an incomplete draft, mark unreviewed behavior using the project's existing `UNREVIEWED` or `CHƯA XÁC NHẬN` convention until the user answers.

## Apply a compiler report

Use the report's issue IDs and source locations. Apply human answers only to the decisions they resolve. Apply AI-resolvable fixes only when they preserve meaning. Review the changed source against the report and use `humanscript-compiler` to check it again if validation is requested. For native generation, use the `hs` sync workflow with the compiler.

## Provider guidance

- Write each step in execution order and describe the action in words when a name alone is unclear. Keep named inputs, outputs and actual calls traceable from the supplied evidence.
- Preserve observable behavior from the native source, including error conditions, boundaries and effects. Decline if missing evidence prevents a faithful description.
