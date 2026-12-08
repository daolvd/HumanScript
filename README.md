# HumanScript — Implementation Kit v0.3
2026-12-07 | Draft specification / handoff to developers and coding agents

HumanScript là lớp source song song với native source, giúp con người hiểu, chỉnh sửa, truy vết và debug chương trình. Không phải runtime LLM, không phải chỉ là tài liệu.

## Bắt đầu
1. Đọc `AGENTS.md`, `spec/00-decisions.md`, `spec/01-language.md`.
2. Đọc `spec/02-compiler.md`, `spec/03-ir-and-mapping.md`, `spec/04-sync.md` trước khi viết core.
3. Dùng `examples/http-java/` làm golden fixture; không gọi Google thật khi test.
4. Thực hiện từng milestone trong `implementation/ROADMAP.md`, theo ticket trong `implementation/TICKETS.md`.
5. Dùng skill tương ứng trong `skills/` cho AI agent. Xem các lệnh `hs` đã triển khai ở phần dưới.
6. Chạy `python3 tools/validate_kit.py` để kiểm tra cấu trúc, JSON schemas và fixture mapping (cần PyYAML và jsonschema). Xem `VALIDATION.md` để biết kết quả thực tế.

## CLI (`hs`): init và sync
CLI chạy trên Node.js và dùng toolchain native của dự án. Các lệnh hiện có gồm `hs init`, `hs sync`, `hs autosync`, `hs run`, `hs status`, `hs doctor`, `hs skill update` và `hs lsp` cho VS Code. Trong agent có skill `hs`, có thể dùng `/hs sync a>b` hoặc `/hs run human/Main.hs`.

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

- **a** = HumanScript (`human/`), **b** = source native trong `human.manage`. `a2b` = a→b, `b2a` = b→a, `both` = a↔b. Trong shell hãy đặt `'a>b'` trong dấu nháy, hoặc dùng `a2b`/`b2a`.
- `hs init` cũng tạo `AGENTS.md`, `CLAUDE.md` và skill `hs` trong `.agents/skills/hs/` và `.claude/skills/hs/`. CLI giữ các bản đã có.
- `hs init` tạo `human/` theo cấu trúc source đã chọn và giữ chữ ký được adapter hỗ trợ. Thân hàm bắt đầu với dòng `CHƯA XÁC NHẬN` hoặc `UNREVIEWED`. Constructor và các khai báo ngoài phạm vi adapter được ghi là `native-only`.
- Mỗi thay đổi được so với **baseline đã chấp nhận** (`.human/baseline.json`). Cả hai phía cùng đổi một member là **conflict**, dừng lại, không có last-write-wins.
- Chiều đồng bộ do `sync:` trong `human.manage` quyết định: **FORWARD** chỉ cho `a2b` (người là chuẩn, sửa native không được đồng bộ ngược); **BIDIRECTIONAL** cho `a2b`, `b2a`, `both`. Chọn chiều không được phép thì thoát mã 6 và không làm gì. Không ghi chiều thì dùng tập đầy đủ mà manifest cho phép.
- Preview chỉ đọc dữ liệu. Apply cần đúng **plan id** vừa xem và kiểm tra hash các file liên quan (CAS). Thay đổi mã native hoặc hợp đồng kế thừa phải qua bước kiểm tra native trên bản stage. Nếu kiểm tra lỗi, CLI giữ mã đã chấp nhận và thoát mã 4.
- Xóa member cần `--allow-delete`.
- Sửa chỉ comment hoặc `purpose` thì plan ghi `accept`: cập nhật baseline, **không gọi agent**.
- Member HumanScript còn dòng `CHƯA XÁC NHẬN` / `UNREVIEWED` (thân hoặc purpose) bị chặn và **không được gửi cho agent**.
- Sau mỗi bản dịch, một lần gọi agent thứ hai **đối chiếu bản dịch với mô tả** (GEN002 nếu lệch, không ghi gì). Bỏ qua bằng `--no-verify`. Kết quả apply in ra từng member đã ghi.
- Xung đột: `--prefer human` hoặc `--prefer native` để chọn bên giữ lại.
- Agent chạy song song (`HS_CONCURRENCY`, mặc định 4).
- `hs status`: tình trạng project và lệnh tiếp theo. `hs skill update`: cập nhật bản copy skill trong project.
- `hs init --doc-lang en`: placeholder `UNREVIEWED`, tài liệu và `AGENTS.md` tiếng Anh, `semantic_language: [en]`. `hs init` giữ nguyên `project.context.md`, `AGENTS.md`, `CLAUDE.md` và skill đã có.
- Rust: tạo được file mới ở `src/`, CLI tự thêm dòng `mod` vào `src/main.rs` hoặc `src/lib.rs`.
- Provider `claude` dùng model mặc định của Claude Code. Đặt `HS_CLAUDE_MODEL` để chọn model, ví dụ `HS_CLAUDE_MODEL=claude-sonnet-5-5`.
- Provider (`--provider claude|codex|agy`) nhận một member cần dịch, bản tương ứng, cặp đường dẫn, `project.context.md` và một số import/chữ ký liên quan. Provider trả JSON để CLI kiểm tra và ghi.
- Mã thoát: 0 thành công/không đổi, 2 output không hợp lệ hoặc lỗi parse, 3 conflict/stale/plan không khớp, 4 build hoặc test native lỗi, 5 bị chặn, 6 không hỗ trợ, 7 lỗi agent/I-O, 64 dùng sai CLI.
- Ngôn ngữ native gồm **Java**, **JavaScript**, **TypeScript**, **Python**, **Rust**, **GDScript**, **C#** và **Swift**. TypeScript cần `tsc` để kiểm tra kiểu. GDScript cần Godot 4.5+ và `project.godot` ở thư mục gốc. Đặt `HS_GODOT_BIN` nếu binary Godot ngoài PATH. Adapter C# chưa được thử bằng .NET.
- `purpose("...")` và `purpose { ... }` là mục đích của class hoặc hàm (xem `spec/01-language.md`).
- HumanScript hỗ trợ `extends`, `implements`, `interface`, `abstract` và `override` theo khả năng của từng adapter. Rust dùng `interface` cho trait và `impl Trait for Type` cho triển khai. Editor tra member kế thừa tại nơi khai báo. Đổi quan hệ kế thừa cần chỉnh ở cả hai phía trước khi sync. Xem [cú pháp](spec/01-language.md#inheritance-and-interface-contracts) và [phạm vi adapter](spec/08-target-adapters.md).
- Các giới hạn khác gồm một module, overload cùng số tham số (SEM002), chưa có rename, và khai báo module thủ công cho file Rust mới trong thư mục con.
- Nên thêm vào `.gitignore` của project: `.human/journal/` và `.human/stage/` (cục bộ). `.human/baseline.json` và `.human/maps.json` nên được commit.

Chạy test bằng `npm --prefix tools/hs-cli test`. Đặt `PYTHON` trỏ đến Python có PyYAML và jsonschema để kiểm tra manifest theo schema. Ca kiểm thử GDScript cần lệnh `godot` hoặc `HS_GODOT_BIN`.

### Dùng CodeGraph với bot dịch Java

Nếu máy đã có [CodeGraph](https://github.com/colbymchenry/codegraph), chạy các lệnh sau trong thư mục có `human.manage`.

```sh
codegraph init -i
hs sync a2b
HS_CODEGRAPH=1 hs sync a2b --apply --plan PLAN_ID --provider claude
```

Thay `PLAN_ID` bằng ID từ bước preview. Khi dịch một hàm đã có bản Java, `hs` ưu tiên chữ ký của các hàm Java mà CodeGraph tìm thấy trong lời gọi của hàm đó. Mỗi chữ ký được lấy từ lần quét source hiện tại trong module. Ví dụ, khi dịch `GoogleService.connect`, bot có thể thấy `HttpService.get/1` dù lời gọi viết là `http.get(...)`. Dùng `codegraph sync` để cập nhật chỉ mục local và thêm `.codegraph/` vào `.gitignore` của dự án.

## Đồng bộ trước khi chạy

Thêm ở cấp ngoài cùng của `human.manage`:

```yaml
autosync: true
provider: [codex, claude, agy]
```

Thứ tự ưu tiên tính từ trái sang phải, bắt đầu ở index `0`. Cấu hình trên ưu tiên `codex`, rồi `claude`, rồi `agy`. Có thể dùng một tên, ví dụ `provider: codex`.

Chạy `/hs autosync --true` trong agent CLI đã nạp skill hoặc `hs autosync --true` từ terminal để cấp quyền cho danh sách này trên máy và đồng bộ các thay đổi đang chờ. Sau đó `/hs run` hoặc `hs run` gọi trực tiếp CLI của provider khi có thay đổi cần dịch, kiểm tra bản dịch và mã native rồi mới chạy. Provider kế tiếp được thử khi CLI trước không khả dụng hoặc gọi thất bại. Xung đột, bản dịch sai ý định hoặc build lỗi sẽ dừng lệnh. Khi sửa danh sách để thêm provider, chạy lại `hs autosync --true` để cấp quyền cho tên mới.

`/hs autosync --false` hoặc `hs autosync --false` tắt chế độ và thu hồi quyền cục bộ. Khi tắt, `hs run` chạy mã native hiện có và `hs sync` là bước riêng. Trong VS Code, dùng **Get Auto Sync**, **Set Auto Sync** và **Recommend Sync**. Khi lưu file với autosync bật, extension tự ghi nhận thay đổi comment hoặc `purpose`. Thay đổi logic sẽ hiện plan để xem trước. Việc cấp quyền gọi provider thực hiện qua CLI. `HS_CONCURRENCY` đặt số tiến trình dịch hoặc đối chiếu song song, từ 1 đến 32, mặc định 4.

### Debug từ HumanScript

Trong VS Code, dùng **HumanScript: Debug Project** để đặt breakpoint từ `.hs`, xem call stack, thread và biến của runtime. Khi dòng có bản đồ Steps đã duyệt, khung **HumanScript Steps** hiển thị từng thao tác, giá trị tại điểm dừng và link mở source native. [Hướng dẫn và yêu cầu theo ngôn ngữ](tools/vscode-humanscript/README.md). [Kết quả kiểm thử](VALIDATION.md).

## Dùng với project có framework

Chạy `hs init --dry-run` trong thư mục dự án để xem ngôn ngữ, source root và build được phát hiện. Chạy `hs init` để nhập source vào `human/`. Với layout riêng, chọn module bằng `hs init --target <ngôn-ngữ> --src <thư-mục>`. Framework chưa nhận diện vẫn đồng bộ qua adapter ngôn ngữ.

`project.context.md` lưu ví dụ cặp file, đường dẫn cấu hình native và thông tin build hoặc entry point. Agent tra `.human/maps.json` theo ID member để lấy mapping đã chấp nhận mới nhất và dùng `human.manage` để đọc cấu hình sync. Dự án đã init có thể cập nhật hướng dẫn bằng `hs skill update`.

Skill `hs` hướng dẫn agent đọc manifest và cấu hình dự án hiện có, hoặc tạo scaffold theo framework bạn chọn. Agent hỏi khi cần xác định framework để tạo hoặc chạy dự án. FastAPI có thể chạy trong môi trường native bằng `uv run fastapi dev`. Với LangChain, dùng entry point Python của dự án, ví dụ `uv run python -m app.main`. Spring Boot chạy từ IntelliJ hoặc Maven/Gradle. `hs run --allow-project-build` chạy kiểm tra Maven/Gradle offline sau khi build được duyệt. Với Swift, `--swift-sdk macosx` hoặc `--swift-sdk iphonesimulator` chọn SDK kiểm tra kiểu. Dùng scheme trong Xcode để build và chạy app. [Skill hs](skills/hs/SKILL.md) · [Phạm vi adapter](spec/08-target-adapters.md)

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
Repo có CLI, mã nguồn extension VS Code, fixtures và validator. Debugger HumanScript và các lệnh đề xuất khác được theo dõi trong roadmap. [Kiểm thử thực tế](VALIDATION.md) · [Roadmap](implementation/ROADMAP.md)
