# 04 — Synchronization and adoption
FORWARD: Human is authoritative. Native edits detected; do not overwrite until explicitly discard/import/switch mode. BIDIRECTIONAL: both sides editable; common accepted baseline per symbol and manager entries. `adopt` bootstraps HS from existing native project (observed behavior, not presumed original intent), creates review queue and records unmapped code. No source destruction during adoption.

## Three-way rules (H0,N0 baseline; H1,N1 working)
| H changed | N changed | action |
|---|---|---|
| no | no | no-op |
| yes | no | analyze H, stage N and maps |
| no | yes | classify native edit: implementation-only refresh maps/origins; contract/behavior change propose HS update and review |
| yes | yes | merge nonoverlapping independently verified changes; otherwise conflict and stop publication |

Renames use stable IDs and AST evidence; deletes use tombstones until accepted. Move paths safely. New native public function creates candidate human declaration. Native refactor may preserve Human; update map only after validating contract/test. Native behavior changes must not automatically rewrite intent to legitimize a defect. If semantic and native change overlap or cannot prove equivalence, display both diffs and common baseline; choices keep Human, keep Native (explicit behavior review), manual merge. Preserve both pending edits and allow abort. No last-write-wins.

Manager manifests follow same three-way policy, dependency resolution only after review. File watcher debounces and coalesces; generation writes tagged by transaction ID/hash, prevent loops. No watcher writes while editor unsaved buffers or conflicts. Per-symbol cache invalidated by contract/version changes.

## Journal
stage -> validated -> reviewed -> committing -> accepted (or failed/conflict). Write transaction manifest with before/after hashes and backup paths; check compare-and-swap before replacing; lock workspace; use atomic rename per file, journal for crash recovery across files. Recover rollback/complete by journal and verified hashes; never overwrite new edits during recovery. Update baseline last. Git commit recommended but do not commit/push automatically. Track .human/cache, index and staging as disposable local; lock/maps/origins/IR/steps accepted are versioned.
