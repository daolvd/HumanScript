---
name: humanscript-writer
description: Write and revise readable .hs source from reviewed intent, native behavior or a compiler report. Use for HumanScript authoring and native-to-HumanScript sync.
---

# HumanScript Writer

Write so a teammate can follow a function from its trigger and inputs to its result or side effects by reading the `.hs` file. Use the project's vocabulary and the reader's language.

## Before writing

Read the project's `AGENTS.md`, `human.manage`, `human.rules`, and `human.lock` when present. Check the symbol and contract index or source mappings for the function and its calls. Use the corresponding native implementation, tests and verified call sites when translating existing behavior.

- Read [Decisions and scope](references/00-decisions.md) and [Language](references/01-language.md) for syntax and behavior requirements.
- Consult [Recommendation and language server](references/06-recommendation-lsp.md) when resolving calls, looking up library contracts or proposing a helper.
- See [Writing examples](references/style-examples.md) for examples of short prose, Java-shaped control flow and function context.

## Project writing rules

Edit this section to match how your team reads and explains logic. Choose names, phrasing, block layout and examples that work for your project. Pick syntax forms supported by the language reference and the active adapter. A new declaration, operator or control-flow form requires parser and adapter support before it can be used as structured code.

1. **Declaration.** Default to Java naming: `UpperCamelCase` for types, `lowerCamelCase` for methods and variables, and `UPPER_SNAKE_CASE` for constants. Use four-space indentation and same-line opening braces. Use explicit return types, including `void`, with the language's exceptions for `main` and constructors. Keep mapped names, arity, return contracts and stable IDs. Use an existing target alias only when the adapter resolves it uniquely.
2. **Context.** Put a short purpose comment above each class. For a function whose signature leaves important context unclear, explain what triggers it, what the inputs mean and where the result goes. Name a caller only when you can verify it. Add an input → output example when it clarifies an edge case. A `purpose` statement is optional.
3. **Flow.** Trace operations in execution order. Put one meaningful action on each line. Show guards and their exits, the state needed for later steps, each decision and its action, and the final result. Use short sentences for domain rules and braced Java-style control flow for exact conditions. Show what significant calls produce and where those results go. Preserve observable limits, units, defaults, ordering, failure paths and side effects. Use `return` for exits. Use `else { ... }` or `-> { ... }` for the fallback after a braced `if`.
4. **Detail.** Omit mechanical work when a short sentence captures its exact behavior. Keep the details that change results, errors or state. Reuse real symbols and write actual calls with parentheses. Prefer a descriptive name when a value is used across steps. Leave a note for review if a required behavior or contract is ambiguous.

## Review and handoff

Read the function top to bottom and trace a typical input and a boundary case. Check that signatures and branch outcomes still match the evidence. Use `CHƯA XÁC NHẬN` or `UNREVIEWED` for unresolved behavior and ask about the specific decision. Apply compiler-report fixes by issue ID and source location, respecting the scope of any user answer. Use `humanscript-compiler` to check a revised draft and `hs sync` for native generation.

## Provider guidance

The CLI loads this section from the kit into native-to-HumanScript translation prompts. Keep it aligned with the project writing rules when you customize your own kit.

- Use Java-style naming, four-space indentation, same-line opening braces and explicit return types where required. Keep mapped names, arity, return contracts and inheritance markers. Use the supplied target mapping when resolving aliases.
- Explain the trigger or caller, inputs and result destination when the supplied context makes them known and the signature leaves them unclear. Include a compact example only when it clarifies the behavior.
- Trace operations in execution order, one meaningful action per line. Use braced Java-style control flow where precision matters. Describe domain actions in short prose. Keep parenthesized calls and show where significant results go.
- Preserve observable behavior, including condition boundaries, units, ordering, defaults, failures, returns and side effects. Ask for the missing decision when the evidence cannot support a faithful description.
