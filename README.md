# HumanScript — Implementation Kit v0.3
2026-12-07 | Draft specification / handoff to developers and coding agents

HumanScript là lớp source song song với native source, giúp con người hiểu, chỉnh sửa, truy vết và debug chương trình. Không phải runtime LLM, không phải chỉ là tài liệu.

## Bắt đầu
1. Đọc `AGENTS.md`, `spec/00-decisions.md`, `spec/01-language.md`.
2. Đọc `spec/02-compiler.md`, `spec/03-ir-and-mapping.md`, `spec/04-sync.md` trước khi viết core.
3. Dùng `examples/http-java/` làm golden fixture; không gọi Google thật khi test.
4. Thực hiện từng milestone trong `implementation/ROADMAP.md`, theo ticket trong `implementation/TICKETS.md`.
5. Dùng skill tương ứng trong `skills/` cho AI agent. Các skill là hướng dẫn có thể dùng ngay bằng cách nạp file SKILL.md; CLI/plugin được mô tả là mục tiêu triển khai, chưa tồn tại.
6. Chạy `python3 tools/validate_kit.py` để kiểm tra cấu trúc, JSON schemas và fixture mapping (cần PyYAML và jsonschema). Xem `VALIDATION.md` để biết kết quả thực tế.

## Tài liệu
| File | Nội dung |
|---|---|
| spec/00-decisions.md | Các quyết định, phạm vi MVP và mặc định đề xuất |
| spec/01-language.md | Syntax, grammar, types, prose, diagnostics |
| spec/02-compiler.md | Parse, index, AI lowering, validation, incremental build |
| spec/03-ir-and-mapping.md | Human → Steps → Code/IR → Native, ID, source maps |
| spec/04-sync.md | Forward, bidirectional, adopt, conflicts, journal |
| spec/05-manager.md | YAML, framework, lib, package manager, config, modules |
| spec/06-recommendation-lsp.md | Autocomplete, project index, language server |
| spec/07-debugger.md | DAP, JDI, breakpoints, stepping, runtime evidence |
| spec/08-target-adapters.md | Java/Spring Boot, Rust, Go, Godot |
| spec/09-plugins.md | IntelliJ, VS Code, Maven, agent/MCP |
| spec/10-testing-security.md | Tests, acceptance, sandbox, privacy, permissions |
| spec/11-cli-and-api.md | CLI, exit codes, DTOs, persistence, extension contracts |
| spec/12-agent-integration.md | Provider interface, skill execution, orchestration |
| contracts/ | JSON Schema contracts for implementation and agent output |
| examples/ | Golden fixture + multi-module Spring Boot/Godot configuration |
| skills/ | Portable Agent Skills, one folder per workflow |
| implementation/ | Roadmap, ticket dependencies, agent handoff |

## Status
This kit is a specification, not an installed compiler, IDE extension or debugger. Golden fixtures and the validation script are actual files; proposed CLI commands are not executable until implemented. Java 21 + Maven is the proposed first implementation; Rust, Go and Godot are later backend targets. No real network, deployment or dependency installation is required to inspect this kit.
