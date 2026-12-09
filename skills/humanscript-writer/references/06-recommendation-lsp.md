# 06 — Index, recommendation and language server
Use SQLite local metadata: symbols(id,module,qualified_name,signature,visibility,purpose,contract_hash,source_hash); edges(from,to,kind,confidence); spans(symbol,view,path,start,end); libraries(alias,coordinate,version,contract_hash); FTS index for purpose/function text; optional multilingual embeddings for semantic ranking. Index version keyed to accepted/workspace revisions; invalidation at symbol + contract edges. Distinguish actual resolved calls from predicted dynamic edges.

The CLI can use a local CodeGraph index as a Java call hint during a confirmed sync with `HS_CODEGRAPH=1`. It checks the caller and callee against the current managed Java scan and adds eligible signatures to the existing context limit. Missing or unusable graph data falls back to the native scan. Preview, LSP, accepted IDs and build checks use the HumanScript indexes and gates.

## Completion
Given cursor, local variables, expected return, project lib/profile and phrase, retrieve exact symbol/lexical then optional multilingual semantic matches. Filter scope, type, target, dependency and effects; rank existing functions, composable functions, allowed library API, new helper proposal. Type mismatch candidates explain mismatch but are not auto-inserted. Do not call model each keystroke. Debounce semantic completion, cache, cancel stale requests, target warm lexical p95 <150ms measured locally (goal, not result). Insert true symbol reference via explicit call (`HttpService.get(url)`), or structured prose link token resolved to stable ID. If multiple overloads unresolved -> diagnostic; no invented function. Library installs require review.

## LSP
Implement standard initialize, textDocument/didOpen/change/save/close, completion, hover, definition, references, rename, documentSymbol, diagnostics, codeAction, signatureHelp, semanticTokens, inlayHint (optional). Keep unsaved buffer revision separate; requests versioned and cancellation supported. Diagnostics HS span + related native span; show inferred input type, real signature, effects and source provenance in hover. Rename preview across both sources; apply as one reviewed transaction. Completion returns edits for imports only if resolved. Custom requests `human/views`, `human/origins`, `human/impact`, `human/syncPreview`, `human/compilePreview`; use JSON-RPC, stable schema and capability negotiation. Compiler services independent of editor.

The language server republishes diagnostics for open files when the project's accepted baseline changes. `hs ide refresh [ROOT]` also requests a diagnostic refresh after an external sync, including a no-op. The request writes a local marker under `.human/run/`. Diagnostic ranges use the current editor buffers, including unsaved changes.

## Scale

Index entire project deterministically; AI sees small context packet per function. Benchmark 5k/50k synthetic symbols; measure index time, peak RSS, completion latency, model input tokens, dirty function invalidations. No quality claim until benchmark. For reflective frameworks, use profile + native analysis and conservatively report uncertain edges.

## Editing mixed HumanScript and Java

Java-shaped statements in managed HumanScript files use Java semantic roles for types, methods, fields, parameters and local variables. Completion suggests scoped symbols and can insert an import when the selected project type has a unique identity. The editor uses the managed project index and unsaved buffer. Installed Java library types outside that index need a separate Java integration or a reviewed library alias.

Prose uses a single foreground style. A local Vietnamese part-of-speech model adds emphasis to likely verbs in context, including verbs written as multiple syllables. The model is trained on UD Vietnamese VTB and editor examples. It has no effect on parsing, diagnostics, translation, or sync.

Format Document adjusts indentation around braces and multiline delimiters, preserves relative indentation inside consecutive prose, and leaves literal and comment interiors intact. IntelliJ and VS Code support indentation on Enter in block headers.
