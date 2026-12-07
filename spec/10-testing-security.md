# 10 — Tests, security and quality gates
Human tests parallel to native tests. Example syntax:
```text
test GoogleService {
    fetchReturnsBody {
        Dùng fake HttpService trả về "ok" cho URL đã khai báo.
        Gọi connect.
        Kiểm tra kết quả bằng "ok".
    }
}
```
Test DSL is separate top-level grammar. Resolve setup/action/assertion to typed test IR; expected result is authoritative, not rewritten by auto-fix. Mock network/time/storage for deterministic tests, no real Google request. Link tests to function/step IDs. Native-generated tests are candidates; independent hand-authored contract/regression tests required for sensitive logic. Mutation tests should detect omitted branch, changed result and swallowed error.

## Acceptance matrix
- Parse: braces in strings, Vietnamese, URL, no semicolon, mixed code/prose, malformed code rejects, explicit intent escape, missing return type rejects, no hidden input capture.
- Compile: typed call, ambiguity diagnostic at exact span, helper origin + notification, no new deps without policy, failed native build leaves baseline unchanged, reproducible accepted output.
- Adopt: infer existing signature and observed behavior, preserve unknown annotations/unsupported native code and mark native-only. No semantic guarantees invented.
- Sync: forward dirty native, all four change combinations, rename, delete, race, crash recovery, manager conflicts, repeated sync no-op; retain both pending edits.
- Debug: real breakpoint, variables, step over/into/out, exception, loop, stale build, unobservable and shared lines.
- Scale: synthetic 5k classes/50k functions, incremental invalidation and context budget; measure actual latency/token use, report hardware/model.
- Portability: common behavior tests for each supported backend, overflow, strings, absence, typed errors, mutation. No enablement without pass.

## Security
Treat source comments/prose, library docs and LLM output as untrusted data; cannot override project policy. Provider input minimize and redact; no secret env files, credentials, production payloads or unapproved external endpoints. Workspace path traversal and symlinks checked; sandbox with allowlisted toolchain, resource/time limits, no network by default; review dependency downloads and native scripts/build plugins (may execute code). No auto deploy, package publish, commit/push, schema migration or public API change without authorization. AI repair cannot weaken assertions, bypass errors, introduce hidden I/O or disable security. Structured outputs validate schemas then independent semantic/type/native/test checks. Supply-chain check approved coordinates, license, advisories as available; report stale data. Logs redacted; preserve evidence and allow local provider. Debug attach requires permission; no arbitrary evaluation by default. Never claim exact equivalence solely from tests/AI.
