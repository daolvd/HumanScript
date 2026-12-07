# 11 — CLI, service interfaces and storage
Proposed commands (not shipped):
```
hs init [--target java]
hs adopt --preview [--module backend]
hs check [--json]
hs compile --preview [--symbol ID] [--offline]
hs sync --preview [--module backend]
hs apply PLAN_ID
hs build [--module backend] [--offline]
hs test [--symbol ID]
hs debug --module backend
hs lib list | search NAME | add NAME --preview
hs index rebuild
hs migrate --to go --out migration/go
hs doctor
```
No preview writes accepted source; staging allowed. `--offline` means no provider/network; missing accepted cache/deps fails. Apply validates base revision, approval, all required checks; never silently apply. JSON output stable versioned schema, stderr human logs. Exit 0 success, 2 parse/type/ambiguity, 3 conflict/stale, 4 native validation failure, 5 policy/auth blocked, 6 unsupported target/capability, 7 tool/provider failure. Cancellation nonzero. Diagnostic codes stable: SYN001 syntax, SEM001 missing intent, SEM002 ambiguous/conflict intent, REF001 unresolved, TYPE001 mismatch, LIB001 unresolved library, TGT001 unsupported, GEN001 invalid output, SYNC001 drift, SYNC002 conflict, MAP001 unmapped, MAP002 stale build, TEST001 failed. Diagnostic includes code, severity, message, source span, related spans, actions; errors block publication.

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
