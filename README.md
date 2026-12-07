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

## CLI (`hs`): init và sync
Node.js, không phụ thuộc bên ngoài. Đã triển khai: `hs init`, `hs sync`, `hs run` và `hs lsp` (language server cho VS Code). Các lệnh khác trong `spec/11-cli-and-api.md` chưa tồn tại. Trong Claude Code, skill `/hs` gọi các lệnh này: `/hs sync a>b`, `/hs run human/Main.hs`.

```
tools/install.sh                 # npm link: cài lệnh `hs` (Node 18+)
cd my-project
hs init                          # tạo human.manage, human.rules và human/ (skeleton từ src/ nếu có)
hs sync both                     # xem thay đổi so với baseline (chỉ preview, không ghi)
hs sync a2b --provider claude    # human -> native: xem plan, rồi:
hs sync a2b --apply --plan <id> --provider claude
hs sync b2a ...                  # native -> human (cùng cách dùng)
tools/install.sh --uninstall
```

- **a** = HumanScript (`human/`), **b** = native (`src/`). `a2b` = a→b, `b2a` = b→a, `both` = a↔b. Trong shell hãy đặt `'a>b'` trong dấu nháy, hoặc dùng `a2b`/`b2a`.
- `hs init` khi đã có `src/*.java`: tạo `human/` cùng cấu trúc, chỉ có chữ ký; thân hàm thành dòng văn xuôi `CHƯA XÁC NHẬN: ...` (chưa được duyệt). Constructor và phần không hỗ trợ được ghi là `native-only`, không bị bỏ.
- Mỗi thay đổi được so với **baseline đã chấp nhận** (`.human/baseline.json`). Cả hai phía cùng đổi một member là **conflict**, dừng lại, không có last-write-wins.
- Preview không ghi gì và không gọi agent. Apply cần đúng **plan id** vừa xem, kiểm tra hash từng file (CAS), build native (`javac`) và chạy `main` trên bản stage trước khi ghi. Build lỗi thì file không đổi (exit 4).
- Xóa member cần `--allow-delete`.
- Agent (`--provider claude|codex|agy`) chỉ nhận **một member** cần dịch (text), chạy trong thư mục tạm, tắt tool, không thấy repo. Agent chỉ trả JSON; CLI kiểm tra và tự ghi.
- Mã thoát: 0 thành công/không đổi, 2 output không hợp lệ hoặc lỗi parse, 3 conflict/stale/plan không khớp, 4 build hoặc test native lỗi, 5 bị chặn, 6 không hỗ trợ, 7 lỗi agent/I-O, 64 dùng sai CLI.
- Giới hạn hiện tại: một module Java, build `javac`, overload cùng số tham số là lỗi (SEM002), chưa tạo file/class mới phía bên kia, chưa đổi tên (rename).
- Nên thêm vào `.gitignore` của project: `.human/journal/` và `.human/stage/` (cục bộ). `.human/baseline.json` và `.human/maps.json` nên được commit.

Chạy test: `cd tools/hs-cli && npm test` (41 test, gồm LSP và `hs run`) (đặt `PYTHON=<python có PyYAML và jsonschema>` để kiểm tra manifest theo schema).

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
