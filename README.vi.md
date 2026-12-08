# HumanScript — Implementation Kit v0.3

**Tiếng Việt** · [English](README.md)

HumanScript cho phép viết logic ứng dụng trong file `.hs`, dùng câu tiếng Việt hoặc tiếng Anh xen với cú pháp có cấu trúc. Sau khi đồng bộ, compiler và debugger của ngôn ngữ đích chạy mã native như một dự án bình thường. Agent tham gia vào bước chuyển đổi mã.

```text
/** Tính số điểm còn lại sau khi trừ phí. */
class Points {
    int afterFee(int balance, int fee) {
        int remaining = balance - fee;
        Nếu remaining âm, trả về 0.
        return remaining;
    }
}
```

## HumanScript hoạt động thế nào

```mermaid
flowchart TD
    Author["Người viết sửa .hs trong IDE"] --> Preview["hs lập plan từ hai phía và baseline đã duyệt"]
    Preview -->|Có xung đột| Stop["Hiện lỗi hoặc khác biệt để người viết xử lý"]
    Preview -->|Duyệt plan| Candidate["Phân tích cú pháp và yêu cầu provider tạo bản dịch"]
    Context["human.manage, human.rules và chữ ký liên quan"] --> Candidate
    Candidate --> Verify["Đối chiếu với ý định rồi kiểm tra native trong bản stage"]
    Verify -->|Lỗi| Stop
    Stop -->|Sửa rồi xem lại plan| Author
    Verify -->|Đạt| Accept["Ghi mã native, source map và baseline mới"]
    Accept --> Native["IDE chạy hoặc debug bằng toolchain native"]
    Native -->|Debugger dừng| Map["Ánh xạ frame thực về dòng .hs hoặc Step nếu có dữ liệu"]
    Map --> Author
```

Preview không gọi agent. Apply dùng plan ID đã duyệt và kiểm tra lại các file trước khi ghi. Nếu đối chiếu hoặc build thất bại, mã đã chấp nhận vẫn dùng được. Mức hỗ trợ cho Steps, typed IR và debugger phụ thuộc vào adapter. Chiều `b2a` cho phép xem xét thay đổi từ native khi dự án dùng `BIDIRECTIONAL`. [Quy tắc đồng bộ](spec/04-sync.md) · [Steps và source map](spec/03-ir-and-mapping.md)

### Làm việc trong IDE

- **IntelliJ IDEA** mở và chỉnh sửa `.hs` bằng HumanScript Kit. Với Java, có thể đặt breakpoint ở gutter của `.hs`, xem **Human** khi debugger dừng, rồi mở Java khi cần xem chi tiết. [Plugin IntelliJ và hướng dẫn](tools/intellij-humanscript/README.md)
- **VS Code** hỗ trợ sửa `.hs`, xem đề xuất sync và debug từ HumanScript trên các runtime được liệt kê trong hướng dẫn. [Extension VS Code](tools/vscode-humanscript/README.md)
- **Rust trong IntelliJ** dùng plugin Rust của JetBrains để chạy và kiểm thử qua Cargo. Luồng breakpoint và bảng Human dành cho Java trong plugin IntelliJ hiện tại. [Project thử nghiệm nhận diện động từ](playground/demo-rust-verbs/) · [Báo cáo từng lần kiểm tra](playground/demo-rust-verbs/VALIDATION.md)

## Bắt đầu

Cài Node.js 18 trở lên và toolchain của ngôn ngữ đích. Từ repo này, chạy `tools/install.sh` để cài lệnh `hs`. Cài plugin theo hướng dẫn cho IDE ở trên. Có thể dùng `hs init --dry-run` trong project để xem ngôn ngữ, thư mục source và cấu hình build được phát hiện trước khi tạo file.

Nếu muốn đóng góp vào bộ công cụ, đọc [quy tắc repo](AGENTS.md), [quyết định thiết kế](spec/00-decisions.md) và [ticket triển khai](implementation/TICKETS.md).

## Khởi tạo và đồng bộ bằng CLI

CLI chạy trên Node.js và dùng toolchain native của dự án. Các lệnh hiện có gồm `hs init`, `hs sync`, `hs autosync`, `hs run`, `hs status`, `hs doctor`, `hs skill update` và `hs lsp` cho VS Code. Trong agent có skill `hs`, có thể dùng `/hs sync a>b` hoặc `/hs run human/Main.hs`.

```
tools/install.sh                 # npm link: cài lệnh `hs` (Node 18+)
cd my-project
hs init                          # tạo human.manage, human.rules và human/ (skeleton từ src/ nếu có)
hs sync a2b                      # xem plan từ HumanScript sang native
# Thay PLAN_ID bằng ID trong preview và chọn provider đã cài.
hs sync a2b --apply --plan PLAN_ID --provider codex
```

- **a** = HumanScript (`human/`), **b** = source native trong `human.manage`. `a2b` = a→b, `b2a` = b→a, `both` = a↔b. Trong shell hãy đặt `'a>b'` trong dấu nháy, hoặc dùng `a2b`/`b2a`.
- `hs init` cũng tạo `AGENTS.md`, `CLAUDE.md` và skill `hs` trong `.agents/skills/hs/` và `.claude/skills/hs/`. CLI giữ các bản đã có.
- `hs init` tạo `human/` theo cấu trúc source đã chọn và giữ chữ ký được adapter hỗ trợ. Thân hàm bắt đầu với dòng `CHƯA XÁC NHẬN` hoặc `UNREVIEWED`. Constructor và các khai báo ngoài phạm vi adapter được ghi là `native-only`.
- Mỗi thay đổi được so với **baseline đã chấp nhận** (`.human/baseline.json`). Cả hai phía cùng đổi một member là **conflict**, dừng lại, không có last-write-wins.
- Chiều đồng bộ do `sync:` trong `human.manage` quyết định: **FORWARD** chỉ cho `a2b` (người là chuẩn, sửa native không được đồng bộ ngược); **BIDIRECTIONAL** cho `a2b`, `b2a`, `both`. Chọn chiều không được phép thì thoát mã 6 và không làm gì. Không ghi chiều thì dùng tập đầy đủ mà manifest cho phép.
- Preview chỉ đọc dữ liệu. Apply cần đúng **plan id** vừa xem và kiểm tra hash các file liên quan (CAS). Thay đổi mã native hoặc hợp đồng kế thừa phải qua bước kiểm tra native trên bản stage. Nếu kiểm tra lỗi, CLI giữ mã đã chấp nhận và thoát mã 4.
- Xóa member cần `--allow-delete`.
- Sửa chỉ comment hoặc `purpose` thì plan ghi `accept`: cập nhật baseline, **không gọi agent**.
- Chiều `a2b` chặn member HumanScript còn dòng `CHƯA XÁC NHẬN` / `UNREVIEWED` trong thân hàm.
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

### Chuyển một dự án native có sẵn sang HumanScript

Với dự án dùng `BIDIRECTIONAL`, khởi tạo rồi xem trước những thân hàm mà agent sẽ diễn đạt từ source hiện có.

```sh
hs init
hs sync b2a --adopt
hs sync b2a --adopt --apply --plan PLAN_ID --provider codex
```

Thay `PLAN_ID` bằng ID trong bản xem trước. Apply đối chiếu nội dung sinh ra và kiểm tra bản sao native trước khi ghi HumanScript, baseline và ánh xạ member. Source native được giữ nguyên. Đọc lại nội dung `.hs` trước khi dùng nó làm cơ sở để sửa logic.

Bản xem trước liệt kê các hàm có thể chuyển, gồm cả điểm vào nhận diện được như `main` của Java, và đếm những mục chỉ có ở native theo từng file. HumanScript dùng chữ ký và khối lệnh quen thuộc kiểu Java. Dùng câu đời thường để mô tả việc cần làm, ví dụ “Thêm một món vào giỏ hàng.” Giữ các quy tắc ảnh hưởng kết quả, như giới hạn số món, và dùng cú pháp có cấu trúc ở chỗ cần diễn đạt chính xác. Với Rust, `i32` hiển thị là `int` và `bool` là `boolean`. Kiểu phụ thuộc nền tảng như `usize` giữ tên native.

Phạm vi chuyển phụ thuộc vào adapter. Một số cấu trúc như định nghĩa macro Rust vẫn nằm ở source native. Bước đối chiếu có thể từ chối bản chuyển nếu làm mất quy tắc gọi hàm, chẳng hạn tham số Python có giá trị mặc định. C và C++ chưa có adapter. [Quy tắc chuyển đổi và đồng bộ](spec/04-sync.md) · [Phạm vi từng adapter](spec/08-target-adapters.md)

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

## Tình trạng triển khai

Repo có CLI, plugin IntelliJ, extension VS Code, fixtures và validator. Xem báo cáo để biết khả năng đã được kiểm thử theo từng IDE và ngôn ngữ. [Kiểm thử thực tế](VALIDATION.md) · [Roadmap](implementation/ROADMAP.md)
