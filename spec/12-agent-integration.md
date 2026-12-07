# 12 — Agent integration and skills
Skills implement reusable workflows now as instructions; they are not executable compiler modules. `skills/<name>/SKILL.md` includes YAML frontmatter name/description, compatible with Agent Skills convention. Load relevant skill and referenced specs/contracts; when copied out of kit, keep spec/contracts reachable or point agent to kit root. Agent host installs/discovers skills by its own convention. AGENTS.md is shared policy. Do not assume all CLI agents support the same folder or tool syntax.

## Context packet / provider
For each symbol include schemaVersion, requestId, baseRevision, target/capabilities, exact HS source+span, class purpose, resolved input/output, local symbols, selected dependency contracts, policies, previous accepted steps/IR/native patch context, relevant test evidence; redacted. Avoid full repository upload; request missing contracts by stable ID, bounded iterations. Provider returns JSON `agent-result.schema.json`, status ok/ambiguous/unsupported, diagnostics, plan and IR only when valid; helper proposals with origins; no shell instructions. Independent parser/validator owns decisions, not LLM. For reverse adoption capture observed behavior + unknowns; do not assign intent not present.

## Orchestration
Coordinator allocates one task per function or SCC, isolated git worktree/staging, revision lease, context budget; worker can use Codex/Claude/AGY or another configured provider. Reviewer validates plan, code, origins and tests; CI independent. Merge only nonoverlapping validated patches; conflict blocks. No background daemon required for MVP; optional orchestration later. Record model/config/prompt hash and accepted outputs, no credentials. Limit retries and time budgets; cancellation propagates. User sees helper report, changed API/deps, errors and actual test outcome.

## Skill routing
hs-convert, hs-adopt, hs-sync, hs-manage, hs-recommend, hs-debug, hs-test, hs-review, hs-target, hs-plugin. Each is packaged with specific workflow and output. When proposed CLI not implemented, use native tools and manual staging; mark missing artifacts/checks, never simulate successful compiler/debugger output.
