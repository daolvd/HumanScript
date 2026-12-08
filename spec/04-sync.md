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

## Removed members

The accepted baseline changes only through an applied plan (or on-save acceptance). Preview writes nothing. A member removed on both sides is accepted without an agent. If the baseline had a native member, the native build must pass before its baseline entry is dropped. A member removed on one side is deleted on the other only with `--allow-delete`. An explicit `--prefer` naming the side that still has the member writes it back.

## Manual sync

Terminal `hs sync` and the IDE Sync actions use the provider priority and model pins in `human.manage`. `--config` explicitly selects the same manifest settings. A direct sync request in agent chat or `/hs sync` runs sync directly via the skill. The skill explicitly selects the provider for the current agent. All routes read the allowed direction from the manifest. Explicit reviews for conflicts, deletions, dependencies and project builds still apply. Preview never calls the provider, and applying a plan does not enable autosync. For each member that needs translation, sync calls the provider to translate it and makes a separate call to check the translation against the source. `--no-verify` skips the comparison. Staged native validation includes the configured build and test tasks. Application entry points launch through Run.

## Opt-in forward sync before run

`autosync: true` enables a forward plan before `hs run`. `hs autosync --true` authorizes the local provider list for this checkout and checks for pending changes immediately. The run applies the current forward plan through the same baseline, verification and native validation gates as manual apply. Conflict, stale plan, verification failure or native validation failure prevents launch. Native-only drift is reported. Reverse changes and deletes require manual review. `autosync: false` leaves sync as a separate command. On save, VS Code may accept comment and purpose edits which need neither an agent nor native validation. It displays a recommendation for behavioral changes.

## Journal
stage -> validated -> reviewed -> committing -> accepted (or failed/conflict). Write transaction manifest with before/after hashes and backup paths; check compare-and-swap before replacing; lock workspace; use atomic rename per file, journal for crash recovery across files. Recover rollback/complete by journal and verified hashes; never overwrite new edits during recovery. Update baseline last. Git commit recommended but do not commit/push automatically. Track .human/cache, index and staging as disposable local; lock/maps/origins/IR/steps accepted are versioned.
