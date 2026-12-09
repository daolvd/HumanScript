---
name: humanscript-compiler
description: Check HumanScript structure, calls and intent before translating .hs to native code. Use for forward sync and read-only compilation reports.
---

# HumanScript Compiler

Use this skill for HumanScript → native conversion or when asked to compile or diagnose a HumanScript draft. Use `humanscript-writer` for edits to the HumanScript source. The compiler leaves that source unchanged.

## Bundled references

- Read [Decisions and scope](references/00-decisions.md) and [Language](references/01-language.md) before compiling or diagnosing `.hs` files.
- Use [Recommendation and language server](references/06-recommendation-lsp.md) for symbol lookup, ambiguity and editor diagnostics.

## Compilation workflow

1. Follow the project's `AGENTS.md`. Read `human.manage`, `human.rules`, `human.lock` when present, and the current symbol and contract index. When working in the kit, also consult `spec/02-compiler.md` and `spec/03-ir-and-mapping.md` for compiler and mapping details.
2. Use the `hs` workflow for preview and approved sync. Let the scanner handle structured syntax. Check types, call targets and argument counts against resolved project or library contracts. Report material ambiguity at its source, with a direct question and concrete options when available.
3. Check the exact control flow, inputs, effects, errors and results, including any existing examples. Resolve ordinary implementation detail within the stated contract. Flag unresolved choices that affect behavior. Optional comments, examples or explicit parameter types are not prerequisites when the language spec permits their omission.
4. Let `hs sync` stage the native change, verify it and run native validation before acceptance. Report the artifacts and results actually produced. Use the existing Steps, IR, mapping and origin contracts where the workflow supplies them.

## Read-only compile report

For a standalone diagnostic request, give a pass/fail summary, issues grouped by who can resolve them, and a JSON block when handing the report to the writer. Keep issues ordered by source location within each group. Use native diagnostic codes when available. Each issue has an `id`, `code`, `severity`, `resolver` (`human` or `ai`), available source location and a short explanation. Human issues carry a question and optional choices. AI issues carry a meaning-preserving fix hint. Include a `call_graph` only for calls resolved from the supplied context.

Use `format: "humanscript-compile/1"`, `status: "passed"` or `"failed"`, and an `issues` array in the JSON. This report is for a human or writer. The CLI provider request has its own JSON response contract.

## Provider guidance

- Resolve each reference from the supplied member and its scoped contracts or signatures. When a missing reference or competing reading could change behavior, report the location and the decision or evidence needed in the response's existing diagnostic fields.
- Preserve comparison boundaries, iteration and branch order, returns, error cases and side effects. An implementation choice is allowed only when it preserves the stated behavior and stays within the existing contract.
