# AGENTS.md: rules for agents in intellij-humanscript

Created by `hs init`. Every agent (Claude Code, Codex, agy) working in this project reads this file first. The user may edit it.

## Layout
- `project.context.md`: what the project does and what is being built. Read it before starting new work.
- Read the `hs` skill at `.agents/skills/hs/SKILL.md` for project setup, feature development and sync.
- Look up the member ID in `.human/maps.json` for its HumanScript ↔ native file pair. Read the native file and relevant symbol signatures before editing HumanScript.
- `src/main/java/`: the Java code that actually runs.
- `human/`: the HumanScript description of the same members, written as plain prose.
- `human.manage`: the manifest (language, build, main, sync). `human.rules`: policy.
- `.human/baseline.json` and `.human/maps.json`: accepted state and member mapping. Do not edit by hand.

## Rules
1. Sync and run only through the `hs` CLI: `hs sync a2b|b2a|both`, `hs run`, `hs status`. Do not rewrite the sync logic and do not create shell or batch files for it.
2. The direction must be allowed by `sync:` in `human.manage` (FORWARD allows only a2b; BIDIRECTIONAL allows a2b, b2a and both).
3. Always preview first (no `--apply`) and report the plan id. Apply only when the user asks.
4. A line marked `UNREVIEWED` is not approved. Do not fill in behavior on the user's behalf.
5. When a description is ambiguous, ask the user. Do not guess intent.
6. Both sides changed the same member is a conflict. Do not resolve it yourself: show both sides and ask which one to keep (then `--prefer human|native`).
7. Do not put secrets, API keys, tokens or personal data in the repo, in `project.context.md`, or in prompts sent to an agent. `hs sync` sends the member being translated and `project.context.md` to the agent provider.
8. No real network calls in tests. Do not add dependencies without approval.
9. Report results from the real command output: exit code, plan id, files changed. Do not say a sync succeeded without seeing its output.
10. Do not commit `.human/journal/` or `.human/stage/` (local). `.human/baseline.json` and `.human/maps.json` should be committed.
