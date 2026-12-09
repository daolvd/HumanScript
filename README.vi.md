# HumanScript — Implementation Kit v0.3

**Tiếng Việt** · [English](README.md)

[Tài liệu](docs/README.vi.md) · [Tải plugin IDE](docs/releases.vi.md)

HumanScript cho phép viết logic ứng dụng trong file `.hs`, dùng câu tiếng Việt hoặc tiếng Anh xen với cú pháp có cấu trúc. Sau khi đồng bộ, compiler và debugger của ngôn ngữ đích chạy mã native như một dự án bình thường. Agent tham gia vào bước chuyển đổi mã.

```text
/** Tính số điểm còn lại sau khi trừ phí. */
class Points {
    int afterFee(int balance, int fee) {
        int remaining = balance - fee;
        if (remaining < 0) {
            Trả về 0 điểm.
        } -> {
            return remaining;
        }
    }
}
```

Dùng `return` để thoát khỏi hàm. Sau khối `if`, dùng `-> { ... }` hoặc `else { ... }` cho nhánh chạy khi điều kiện sai. File cũ viết `-> giá_trị` thì sửa thành `return giá_trị`.

## HumanScript hoạt động thế nào

Người viết và AI cùng xây dựng logic ứng dụng trong HumanScript. Người viết xác định hành vi mong muốn và duyệt thay đổi. AI chuyển logic đã thống nhất sang ngôn ngữ đích của dự án. Cách này giúp người viết dễ tiếp cận ngôn ngữ lập trình mới, đồng thời vẫn đọc hiểu và kiểm soát được logic của chương trình.

```mermaid
flowchart TD
    HS["HumanScript (.hs)<br/>Người viết và AI cùng xây dựng logic"]
    Target["Ngôn ngữ lập trình đích<br/>Python, Java, Rust, TypeScript, …"]
    Native["Mã nguồn native<br/>Dùng toolchain của dự án để build, chạy và debug"]
    HS -->|AI chuyển logic sang ngôn ngữ đích| Target
    Target -->|Kiểm tra và đồng bộ vào dự án| Native
```

Preview không gọi agent. Apply dùng plan ID đã duyệt và kiểm tra lại các file trước khi ghi. Nếu đối chiếu hoặc build thất bại, mã đã chấp nhận vẫn dùng được. Mức hỗ trợ cho Steps, typed IR và debugger phụ thuộc vào adapter. Chiều `b2a` cho phép xem xét thay đổi từ native khi dự án dùng `BIDIRECTIONAL`. [Quy tắc đồng bộ](spec/04-sync.md) · [Steps và source map](spec/03-ir-and-mapping.md)

## Phạm vi hỗ trợ hiện tại

### Ngôn ngữ native

`hs init` và `hs sync` làm việc với một module native mỗi lần. Khi nhập dự án, CLI đọc những khai báo nhận diện được và có thể dùng agent để viết thân hàm `.hs` bằng câu đời thường với chữ ký kiểu Java. Khi đồng bộ xuôi, CLI sinh mã theo ngôn ngữ gốc của dự án. Constructor và các khai báo ngoài phạm vi adapter vẫn nằm trong source native. [Quy tắc đồng bộ](spec/04-sync.md) · [Tài liệu adapter](spec/08-target-adapters.md)

| Ngôn ngữ | Có thể nhập và đồng bộ | Kiểm tra và chạy native | Debug từ `.hs` |
| --- | --- | --- | --- |
| Java | Method trong class, gồm `main`, cùng các hợp đồng class và interface được hỗ trợ | JDK 21 cho chương trình độc lập. Dự án Maven và Gradle một module, gồm Spring Boot, có thể chạy tác vụ `test` offline với `--allow-project-build`. | IntelliJ IDEA. VS Code với `build: javac`. |
| JavaScript | Hàm có tên ở cấp file và method trong class. Lời gọi ở cấp file vẫn nằm trong source native. | Node.js kiểm tra cú pháp và chạy script. | VS Code |
| TypeScript | Hàm có tên và method với chữ ký kiểu được hỗ trợ. Type alias và namespace giữ ở native. | Kiểm tra kiểu bằng `tsc` nếu có. Kiểm tra cú pháp khi thiếu `tsc` và chạy script cần Node.js có hỗ trợ loại bỏ chú thích kiểu. | VS Code |
| Python | Hàm cấp file và method trong class. Việc nhập có thể bị chặn nếu bản dịch làm mất cách gọi với tham số mặc định. | Kiểm tra cú pháp và chạy script Python. Dùng môi trường native để chạy ứng dụng FastAPI và LangChain. | VS Code |
| Rust | Hàm cấp file gồm `main`, method trong khối `impl` và trait đơn giản. Định nghĩa macro và triển khai trait generic giữ ở native. | Cargo build crate và có thể chạy chương trình đã build. | VS Code |
| GDScript | Method trong script và kế thừa theo tên đơn giản. Scene, signal và class lồng nhau giữ ở native. | Godot 4.5+ kiểm tra script ở chế độ headless và có thể chạy script đã cấu hình. Cần `project.godot` ở thư mục gốc. Đặt `HS_GODOT_BIN` nếu Godot nằm ngoài `PATH`. | VS Code khi Godot editor đang chạy |
| C# | Class, interface, method abstract và override đơn giản. Partial class và triển khai interface tường minh giữ ở native. | Build bản staging giới hạn ở một dự án SDK không có dependency. Chưa kiểm chứng chạy với .NET. | Chưa hỗ trợ |
| Swift | Hàm, kiểu, protocol và override đơn giản. Extension và khai báo generic giữ ở native. | Biên dịch chương trình độc lập với `swiftc`. Dự án app có thể kiểm tra kiểu bằng SDK và chạy qua Xcode. | Chưa hỗ trợ |

**Phạm vi đã kiểm thử.** Codex đã chuyển từ native sang HumanScript và qua bước đối chiếu mặc định cho Java, Rust và một mẫu Python có tham số bắt buộc. Đồng bộ xuôi bằng agent thật cũng đã qua kiểm thử trên các mẫu Java và Rust. Bộ test tự động dùng bản dịch mô phỏng với toolchain native để kiểm tra thêm các ngôn ngữ khác. C, C++, Go và Kotlin chưa có adapter trong bộ công cụ này. [Kết quả và log từng lần thử](VALIDATION.md)

### Làm việc trong IDE

- **IntelliJ IDEA và VS Code** tô màu method, field và biến theo cú pháp kiểu Java trong `.hs`, tô dòng tiếng Việt và in đậm từ được mô hình nhận diện là động từ. Cả hai có căn lề theo khối, format và gợi ý khi gõ. Chọn một kiểu có đúng một kết quả trong project được quản lý có thể tự chèn import vào `.hs`. [Kiểm thử trình soạn thảo](VALIDATION.md#mixed-java-and-vietnamese-editing-in-intellij-and-vs-code-2026-12-08)
- **Debug** bắt đầu từ breakpoint ở lề file `.hs`. Khi có ánh xạ Steps đã duyệt, bảng **Human** và popup Steps đưa người dùng đến Step tương ứng trong `.hs`. Dùng **Step Into** để đi vào hàm được gọi, hoặc mở source native bằng liên kết riêng khi cần xem chi tiết. IntelliJ hiện giá trị runtime trong **Variables**. VS Code còn có thể hiện giá trị quan sát được trong **Human** và đánh dấu Step bị lỗi khi ngoại lệ ánh xạ tới đúng một Step. [Hướng dẫn debug IntelliJ](tools/intellij-humanscript/README.md#test-in-the-sandbox-ide) · [Hướng dẫn debug VS Code](tools/vscode-humanscript/README.md#debug-a-humanscript-project)
- **Run** từ nút bên lề hàm `main` trong file `.hs` hoặc chọn **Current File** trên thanh công cụ IntelliJ. Nếu có thay đổi cần dịch và provider cần được duyệt, **Sync & Run** hiện plan rồi tự tiếp tục build và chạy khi sync thành công. Nút **Sync HumanScript** dùng để xem và duyệt plan riêng. [Hướng dẫn IntelliJ](tools/intellij-humanscript/README.md#run-and-sync-from-the-editor)

## Bắt đầu

Cài Node.js 18 trở lên và toolchain của ngôn ngữ đích. Từ repo này, chạy `tools/install.sh` để cài lệnh `hs`. Cài plugin theo hướng dẫn cho IDE ở trên. Có thể dùng `hs init --dry-run` trong project để xem ngôn ngữ, thư mục source và cấu hình build được phát hiện trước khi tạo file.

Nếu muốn đóng góp vào bộ công cụ, đọc [quy tắc repo](AGENTS.md), [quyết định thiết kế](spec/00-decisions.md) và [ticket triển khai](implementation/TICKETS.md).

## Khởi tạo và đồng bộ bằng CLI

CLI chạy trên Node.js và dùng toolchain native của dự án. Các lệnh hiện có gồm `hs init`, `hs sync`, `hs autosync`, `hs run`, `hs status`, `hs doctor`, `hs skill update` và `hs lsp` cho VS Code. Trong agent có skill `hs`, có thể dùng `/hs sync a>b` hoặc `/hs run human/Main.hs`.

```
tools/install.sh                 # npm link: cài lệnh `hs` (Node 18+)
cd my-project
hs init                          # tạo human.manage, human.rules và human/ (skeleton từ src/ nếu có)
hs sync a2b --provider codex      # đồng bộ HumanScript sang native
```

- **a** = HumanScript (`human/`), **b** = source native trong `human.manage`. `a2b` = a→b, `b2a` = b→a, `both` = a↔b. Trong shell hãy đặt `'a>b'` trong dấu nháy, hoặc dùng `a2b`/`b2a`.
- `hs init` cũng tạo `AGENTS.md`, `CLAUDE.md` và skill `hs` trong `.agents/skills/hs/` và `.claude/skills/hs/`. CLI giữ các bản đã có.
- `hs init` tạo `human/` theo cấu trúc source đã chọn và giữ chữ ký được adapter hỗ trợ. Thân hàm bắt đầu với dòng `CHƯA XÁC NHẬN` hoặc `UNREVIEWED`. Constructor và các khai báo ngoài phạm vi adapter được ghi là `native-only`.
- Mỗi thay đổi được so với **baseline đã chấp nhận** (`.human/baseline.json`). Cả hai phía cùng đổi một member là **conflict**, dừng lại, không có last-write-wins.
- Lệnh terminal `hs sync` và nút **Sync HumanScript** trong IntelliJ hoặc VS Code dùng provider và model trong `human.manage`. Skill `/hs sync` dùng agent đang chạy skill. Cả ba đọc chiều từ manifest. **FORWARD** chọn `a2b`, **BIDIRECTIONAL** chọn `both`. Lệnh terminal và skill đồng bộ trực tiếp. IDE hiển thị thay đổi để duyệt trước khi ghi.
- Dùng `hs sync --preview` để xem các thay đổi đang chờ. Khi ghi, CLI kiểm tra lại hash các file liên quan (CAS). Thay đổi mã native hoặc hợp đồng kế thừa phải qua bước kiểm tra native trên bản stage. Nếu kiểm tra lỗi, CLI giữ mã đã chấp nhận và thoát mã 4.
- Xóa member cần `--allow-delete`.
- Sửa chỉ comment hoặc `purpose` thì plan ghi `accept`: cập nhật baseline, **không gọi agent**.
- Chiều `a2b` chặn member HumanScript còn dòng `CHƯA XÁC NHẬN` / `UNREVIEWED` trong thân hàm.
- Sync gọi provider hai lượt cho mỗi member cần dịch. Lượt đầu dịch, lượt sau đối chiếu với nguồn. Sync kiểm tra build native trên bản tạm trước khi ghi. Dùng `hs run` để chạy ứng dụng. Lỗi GEN002 chặn ghi file. Kết quả apply in ra từng member đã ghi.
- Xung đột: `--prefer human` hoặc `--prefer native` để chọn bên giữ lại.
- Agent chạy song song (`HS_CONCURRENCY`, mặc định 4).
- `hs status`: tình trạng project và lệnh tiếp theo. `hs skill update`: cập nhật bản copy skill trong project.
- `hs init --doc-lang en`: placeholder `UNREVIEWED`, tài liệu và `AGENTS.md` tiếng Anh, `semantic_language: [en]`. `hs init` giữ nguyên `project.context.md`, `AGENTS.md`, `CLAUDE.md` và skill đã có.
- Rust: tạo được file mới ở `src/`, CLI tự thêm dòng `mod` vào `src/main.rs` hoặc `src/lib.rs`.
- Provider (`--provider claude|codex|agy`) nhận một member cần dịch, bản tương ứng, cặp đường dẫn, `project.context.md` và một số import/chữ ký liên quan. Provider trả JSON để CLI kiểm tra và ghi.
- Mã thoát: 0 thành công/không đổi, 2 output không hợp lệ hoặc lỗi parse, 3 conflict/stale/plan không khớp, 4 build hoặc test native lỗi, 5 bị chặn, 6 không hỗ trợ, 7 lỗi agent/I-O, 64 dùng sai CLI.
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

### Tùy chỉnh Writer skill theo cách nhóm bạn đọc code

Mỗi dự án nên tự chọn cách viết HumanScript. Mở `humanscript-writer/SKILL.md` trong `.agents/skills/` nếu dùng Codex, hoặc `.claude/skills/` nếu dùng Claude. Viết lại mục **Project writing rules**, thay ví dụ trong `references/style-examples.md` bằng ví dụ từ dự án, rồi yêu cầu agent dùng skill đó khi sửa `.hs`. Quy ước kiểu Java là điểm khởi đầu. Chọn dạng cú pháp mà adapter hỗ trợ và ghi rõ cách nhóm bạn muốn diễn giải nguồn gọi hàm, từng quyết định và nơi nhận kết quả. Ví dụ, có thể yêu cầu thêm một dòng đầu vào → đầu ra cho các hàm áp dụng giới hạn nghiệp vụ. [Mẫu Writer skill](skills/humanscript-writer/SKILL.md)

Để áp dụng cùng cách viết khi chạy `hs sync b2a`, sửa thêm mục **Provider guidance** trong Writer skill của bản kit mà bạn dùng. CLI đọc mục này từ kit. Khi chạy `hs skill update`, CLI lưu bản project đã chỉnh vào file `.bak` trước khi cập nhật.

### Dùng CodeGraph với bot dịch Java

Nếu máy đã có [CodeGraph](https://github.com/colbymchenry/codegraph), chạy các lệnh sau trong thư mục có `human.manage`.

```sh
codegraph init -i
hs sync a2b
HS_CODEGRAPH=1 hs sync a2b --apply --plan PLAN_ID --provider claude
```

Thay `PLAN_ID` bằng ID từ bước preview. Khi dịch một hàm đã có bản Java, `hs` ưu tiên chữ ký của các hàm Java mà CodeGraph tìm thấy trong lời gọi của hàm đó. Mỗi chữ ký được lấy từ lần quét source hiện tại trong module. Ví dụ, khi dịch `GoogleService.connect`, bot có thể thấy `HttpService.get/1` dù lời gọi viết là `http.get(...)`. Dùng `codegraph sync` để cập nhật chỉ mục local và thêm `.codegraph/` vào `.gitignore` của dự án.

## Đồng bộ khi cần

`hs init` ghi sẵn hai dòng này ở cấp ngoài cùng của `human.manage` mới.

```yaml
autosync: false
provider: claude --model haiku
```

| Cách đồng bộ | Provider và model |
| --- | --- |
| Nhắn agent đồng bộ hoặc gõ `/hs sync` | Skill xem plan rồi áp dụng ngay trong lượt đó nếu đủ điều kiện. CLI dùng cùng provider với agent đang chạy và truyền model của phiên nếu biết. |
| Gõ `hs sync` trong terminal | Xem và xác nhận plan để CLI gọi provider cấu hình trong `human.manage`. Cấu hình mẫu ở trên chọn Claude Haiku. |
| Bấm **Sync HumanScript** trong IntelliJ hoặc VS Code | Dùng provider và model trong `human.manage`. |

Dùng `hs sync --preview` để xem plan mà không gọi agent. Trong terminal không tương tác, áp dụng plan đã duyệt bằng `hs sync --apply --plan PLAN_ID`. Cờ `--config` chọn cùng cấu hình trong manifest. Model ghi trong manifest được dùng cho cả lượt dịch và lượt đối chiếu hành vi. Provider không ghi model sẽ dùng mặc định của CLI tương ứng. Với project đã khởi tạo, dùng `hs skill update` để cập nhật bản skill `/hs` trong project.

Trong IntelliJ, **Sync & Run** cấp quyền cho đúng plan đang hiện. Trên CLI, `hs run --provider claude` yêu cầu đồng bộ cho một lần chạy. Để bật lại đồng bộ tự động trong checkout này, dùng `hs autosync --true` hoặc `/hs autosync --true` trong agent đã nạp skill. CLI đối chiếu bản dịch và kiểm tra native trước khi chạy. Nếu cấu hình nhiều provider, CLI thử provider kế tiếp khi provider hiện tại không hoàn thành được yêu cầu. Xung đột, bản dịch sai ý định hoặc build lỗi sẽ dừng lệnh.

`hs autosync --false` tắt chế độ và thu hồi quyền cục bộ. Trong VS Code, dùng **Get Auto Sync**, **Set Auto Sync** và **Recommend Sync**. Khi lưu file với autosync bật, extension tự ghi nhận thay đổi comment hoặc `purpose`. Thay đổi logic sẽ hiện plan để xem trước. `HS_CONCURRENCY` đặt số tiến trình dịch hoặc đối chiếu song song, từ 1 đến 32, mặc định 4.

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
| spec/08-target-adapters.md | Phạm vi và giới hạn của từng adapter native |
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
