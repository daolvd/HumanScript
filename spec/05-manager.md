# 05 — Human Manager and package integration
`human.manage` is YAML; `lib: {SpringBoot: {}}` or indented `SpringBoot:` declares an external alias, not an HS keyword. See example `examples/multi-module/human.manage`. Allow empty/null alias declaration normalized to {}. Fields: project, modules, policies; module language/version/build/human/src/main/sync/lib/config/deploy/resources/build commands/contracts; module paths must be relative and confined to workspace. No executable YAML tags. Schema `contracts/manager.schema.json` after YAML parse. Unknown keys fail MVP validation unless explicit extensions namespace.

`autosync` is a top-level boolean and defaults to `false` when omitted. `hs init` writes `autosync: false` and `provider: claude --model haiku` to new manifests. `provider` accepts one entry or an inline YAML sequence. Names must be distinct and come from `codex`, `claude`, and `agy`. Priority follows sequence order. Each entry can append `--model MODEL_ID` or its alias `--mode MODEL_ID`. Terminal `hs sync` and IDE Sync use this list. The `/hs sync` skill selects the agent running the skill through an explicit CLI option. A pin applies to both translation and comparison. With no pin, use the provider's configured default. Authorization is local to the checkout for automatic sync or bound to a reviewed plan for one apply.

## Library resolution
1. Scan native manifests and resolved dependency graph; match aliases using verified coordinates and framework metadata.
2. Empty `lib` can recommend a compatible dependency; if identity/version ambiguous, report LIB001 and choices. Do not silently install.
3. Approved alias -> coordinate(s), version constraints, scopes, target, profile, source and contract fingerprint. Native package manager performs resolution; lock records effective selected versions and native lock/graph hash where available (Maven does not guarantee a universal lockfile). Pin approved resolved artifacts where toolchain allows; report nondeterministic resolution risk.
4. Compare native manifest and manager baseline. Stage changes; review new packages per policy, security/license checks; run resolution in sandbox with explicit network authorization. Record direct/transitive dependencies distinctly. Do not pretend a running service such as Redis or MySQL is itself the client dependency; profile resolves client and config separately.
5. Index public API signatures and documented contract, version provenance and supported target. Autocomplete suggests installed/project libraries first; missing libraries are proposals, not installs. Do not infer package ownership from name alone.

| Target | Native source of truth | Adapter responsibilities |
|---|---|---|
| Java | pom.xml / Gradle | effective POM, BOM-managed versions, scopes, profile, dependency graph |
| Rust | Cargo.toml / Cargo.lock | features, crates, target flags |
| Go | go.mod / go.sum | modules, packages, minimum-version selection |
| JS/TS | package.json + lock | dependencies/dev/peer, workspace |
| Godot | project.godot / addons | engine version, enabled plugins, resources |

Framework profiles describe startup, dependency injection, lifecycle, annotations, routing, config, architecture rules and explicit target-specific behavior. Do not treat convention as framework law. SpringBoot profile uses selected verified Boot BOM, starter-web/data-jpa/etc. as configured, constructor injection by convention. JPA entities, transactional behavior, lazy proxies, security rules require explicit contracts; unsupported behavior stays native-only. Generate native manifests only after resolve/review, preserve unknown native config. No fake cross-target equivalence. Migration creates compatibility report by symbol, lib, API, error, concurrency, storage and side effect.

## Environment and modules
Store env references (`env:DB_PASSWORD`), never values. Infrastructure/deploy descriptions are declarative; actual deployment separately authorized. Cross-module links use API/schema contracts for cross-language services; native calls only inside compatible module. Module graph acyclic in MVP; reject unresolved cycle. Build/test topological order; runtime services do not imply native import. Paths may mirror but mapping uses IDs.
