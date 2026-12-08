# 11 — CLI, service interfaces and storage
The current Node CLI supports `hs init`, `hs sync`, `hs autosync`, `hs run`, `hs status`, `hs doctor`, `hs skill update` and `hs lsp`. `hs init` can adopt a supported native source tree when framework detection yields no match. Its project context records example file pairs, configuration paths and verified build metadata. `.human/maps.json` stores accepted member-to-file mappings. Translation requests draw the file pair for the requested member from the sync plan.

`hs ide refresh [ROOT]` requests fresh diagnostics from running HumanScript language servers for the project. It writes a local marker and returns once the request is recorded. The command uses no provider and does not run sync or build the project.

`hs sync b2a --adopt` includes method skeletons from `hs init` whose HumanScript and native members still match the baseline. Use `--preview` to list affected members and see counts for scanned source files, recognized function bodies and unsupported entries by file. Sync uses the standard translation comparison and staged native checks before writing HumanScript, the baseline and member mappings. The generated descriptions represent observed behavior and need human review before they are used as intent.

Adopted bodies describe inputs, decisions, results and effects in the project's everyday language. Java-style statements can express exact rules in the same body. Preserve observable limits, failures, defaults and effects. Include machine details when the behavior depends on them. Equivalent HumanScript type names describe the input and result contract. Native rules, such as saturation on overflow, still need to be expressed in the body.

`hs sync get`, `hs sync set true|false` and `hs sync recommend` read or update the autosync setting or report the current sync plan. `hs autosync --true` sets the flag, records explicit local provider authorization, and checks the forward plan immediately. `hs autosync --false` clears the flag and revokes authorization. `hs run` applies the forward plan before running when autosync is enabled. It tries authorized providers in manifest order when a CLI fails to complete a request. Invalid translations and native failures stop the run. `hs run --no-sync` skips the forward plan for that invocation.

`hs sync` without a direction selects `a2b` for `FORWARD` and `both` for `BIDIRECTIONAL`. It applies the current plan immediately after checking conflicts and policy; `--preview` only displays it. Terminal `hs sync` and IDE Sync use the provider order and model pins in `human.manage`. `--config` explicitly selects the same settings and rejects `--provider` or `--model` on the same command. On a direct sync request in chat or `/hs sync`, the skill runs sync directly. It passes `--provider` for the agent running the skill. `--model` requires `--provider`. With no explicit model, the selected provider CLI uses its default. An explicit direction also applies immediately; `--preview` requests a read-only preview. Automation can use `--apply --plan PLAN_ID`. Offline Maven and Gradle project builds also require `--allow-project-build`. For each member that needs translation, sync makes one provider call to translate it and a second to check the translation against the source. `hs sync --no-verify` and `hs run --no-verify` skip the second call. Sync validates the staged native build and configured tests. `hs run` launches the entry point where supported.

`hs run --require-current` stops before launch when the forward changes are still pending. `AUT001` (exit 6) identifies a run that needs provider approval. IntelliJ can obtain approval for the displayed forward plan, apply it and resume Run after success.

Proposed commands (not shipped):
```
hs adopt --preview [--module backend]
hs check [--json]
hs compile --preview [--symbol ID] [--offline]
hs apply PLAN_ID
hs build [--module backend] [--offline]
hs test [--symbol ID]
hs debug --module backend
hs lib list | search NAME | add NAME --preview
hs index rebuild
hs migrate --to go --out migration/go
```
No preview writes accepted source; staging allowed. `--offline` means no provider/network; missing accepted cache/deps fails. Apply validates base revision, approval, all required checks; never silently apply. JSON output stable versioned schema, stderr human logs. Exit 0 success, 2 parse/type/ambiguity, 3 conflict/stale, 4 native validation failure, 5 policy/auth blocked, 6 unsupported target/capability, 7 tool/provider failure. Cancellation nonzero. Diagnostic codes stable: SYN001 syntax, SEM001 missing intent, SEM002 ambiguous/conflict intent, REF001 unresolved, TYPE001 mismatch, LIB001 unresolved library, TGT001 unsupported, GEN001 invalid output, SYNC001 drift, SYNC002 conflict, MAP001 unmapped, MAP002 stale build, TEST001 failed. Diagnostic includes code, severity, message, source span, related spans, actions; errors block publication.

As an advisory release check, `hs init` can read the version of `/hs` from the official public GitHub repository. The lookup sends no project data and a failure does not change the init result. `--offline` and `--dry-run` skip the remote lookup. Skill releases increment `metadata.version` in `skills/hs/SKILL.md`; the CLI only installs its bundled copy.

## SPI sketch (Java interfaces; names normative only after implementation)
```
TargetAdapter { capabilities(); scan(snapshot); validate(ir, config); emit(ir, bindings); patch(base, generated); build(stage); test(stage); map(stage); }
PackageAdapter { inspect(snapshot); resolve(request, policy); stageManifest(plan); indexApi(resolved); }
Provider { lower(ContextPacket, CancellationToken): AgentResult; reverse(NativeContext): AdoptionCandidate; }
DebugAdapter { launchOrAttach(config); resolveBreakpoints(map, ids); resume(); pause(); step(mode, frame); frames(thread); variables(frame); exception(); close(); }
SyncService { preview(base, human, native): Plan; apply(planId, revision, approvals): Report; recover(journal); }
```
All requests carry schemaVersion, requestId, moduleId, workspace revision and cancellation; errors structured. No provider direct write access; output typed candidate. API/CLI call same service. Version adapters and capabilities; schema migrations explicit, no silently reinterpret old artifact.

## Persistence
SQLite for symbols/edges/FTS/index; versioned JSON files for accepted steps/IR/maps/origins; human.lock includes accepted source/contract/tool/dependency hashes. Journal and plan staging local; common baseline snapshots content-addressed. Native manifests committed as usual. `human.rules` YAML; do not put keys in it. Use workspace lock + revision CAS. CI verifies generated state and native build/test without LLM by default. Candidate approvals are bound to plan hash and invalidated when files change.
