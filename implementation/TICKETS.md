# Agent implementation tickets
| ID | Task | Depends | Acceptance |
|---|---|---|---|
| T01 | Java core, grammar, spans, IDs, schema validation | — | parse golden & malformed tests; no AI |
| T02 | YAML manager, native project index, contracts | T01 | resolved symbols, lib ambiguity, no secret values |
| T03 | provider SPI, context builder, Step/IR validator | T01,T02 | mock provider, invalid output/ambiguity blocked |
| T04 | Java emitter, mapping, helper origins | T03 | golden Java + actual compile, origin notice, deterministic IR emission |
| T05 | CLI preview/apply, native compiler/test, journal | T04 | failed build no overwrite, approved diff, exit codes |
| T06 | Java native scan and reverse conversion | T02,T03 | adoption preserves native; uncertainty flagged |
| T07 | three-way sync, baseline, crash recovery | T05,T06 | 4 scenarios + conflicts + race + rename/delete |
| T08 | Maven integration/CI | T05,T07 | ordinary native build offline AI, CI stale check |
| T09 | LSP completion/hover/diagnostics | T02,T05 | real symbols and buffer revision, latency measured |
| T10 | VS Code plugin, four views and origin UI | T09 | open/preview/diff/review, no fake debug |
| T11 | Java JDI to DAP adapter | T04,T05 | real breakpoint, locals, step, stale rejection |
| T12 | IntelliJ plugin | T09,T11 | verified supported IDE build, native navigation/debug |
| T13 | SpringBoot profile and Maven dependency integration | T02,T07 | adopt profile, lib changes reviewed, actual app compile |
| T14 | Human test DSL, native mocks, quality/security | T03,T05 | independent assertions, mutation/contract tests |
| T15 | Go, Rust, Godot backend adapters | T04,T07,T14 | per-target capability matrix + conformance |
| T16 | MCP + agent integration, benchmark | T05,T09,T14 | scoped tools, review gates, measured 50k-symbol index |

Each ticket requires tests, docs, changed-file list, actual tool output, failures and remaining risks. Do not claim complete without acceptance evidence. Parallelize independent work only; shared schema modifications require coordinator review. No API keys in repo.
