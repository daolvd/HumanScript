# Quy trình dự án

[English](workflow.md) · **Tiếng Việt** · [Tài liệu](README.vi.md)

## Chuẩn bị dự án

Từ thư mục gốc của repo, chạy `bash tools/install.sh` để cài CLI. Cài trình biên dịch hoặc runtime của ngôn ngữ đích và đăng nhập agent CLI nếu cần dịch logic. Mở thư mục chứa `human.manage` trong IDE.

```sh
hs init --dry-run
hs init --doc-lang vi
hs doctor
hs status
```

Init nhận diện ngôn ngữ đích rồi tạo manifest, quy tắc, ngữ cảnh dự án, cây HumanScript và hướng dẫn agent tại chỗ. Với cấu trúc riêng, dùng `hs init --target LANG --src PATH`. CLI hiện xử lý một module native được chọn. Với dự án nhiều module, xem kết quả nhận diện trước khi init.

`hs init` cài sẵn ba skill để làm việc với AI trong `.agents/skills/` và `.claude/skills/`. Agent dùng `hs` để thao tác với dự án, `humanscript-writer` để viết hoặc sửa file `.hs` dễ đọc, và `humanscript-compiler` để kiểm tra HumanScript và chuyển sang code native. Khi đồng bộ cần provider, CLI tự gửi hướng dẫn phù hợp với chiều chuyển đổi. Với dự án đã khởi tạo, chạy `hs skill update` để bổ sung các skill.

| File | Vai trò |
| --- | --- |
| `human.manage` | Ngôn ngữ đích, build, điểm vào, chiều đồng bộ, autosync và thứ tự provider |
| `human.rules` | Quy tắc dự án, gồm kiểm tra native và xử lý phụ thuộc |
| `project.context.md` | Ngữ cảnh giới hạn gửi kèm yêu cầu cho agent |
| `human/` và thư mục mã native | Hai cây mã có thể chỉnh sửa, liên kết bằng ID member |
| `.human/baseline.json` và `.human/maps.json` | Phiên bản và ánh xạ member đã chấp nhận. Commit cùng mã nguồn. |
| `.human/steps/` và `.human/maps/` | Tài liệu Step và ánh xạ nguồn đã duyệt, khi có |
| `.human/stage/`, `.human/journal/` và `.human/run/` | Bản kiểm tra tạm, nhật ký và đầu ra chạy cục bộ |

## Viết và đồng bộ

Dùng khai báo kiểu Java, một mô tả ngắn phía trên khai báo class và từ khóa trả về rõ ràng trong hàm. Xen câu mô tả đầu vào, hiệu ứng, kết quả và lỗi với lệnh có cấu trúc. Dùng `return` để trả về và `-> { ... }` cho nhánh sai sau một khối `if`. Khi chuyển mã native, giữ nguyên các giới hạn, giá trị mặc định và hành vi lỗi có thể quan sát.

```sh
hs sync a2b
hs sync a2b --apply --plan PLAN_ID
hs run --require-current
```

Dùng ID hiện trong bản xem trước. Lệnh terminal `hs sync` và nút **Sync HumanScript** trong IDE dùng provider và model trong `human.manage`. Khi bạn nhắn agent đồng bộ hoặc gõ `/hs sync`, skill kiểm tra plan và áp dụng ngay trong lượt đó nếu đủ điều kiện. Skill chọn provider của agent hiện tại và truyền model của phiên nếu biết. Khi không truyền model, CLI của agent dùng mặc định. Cờ `--config` chọn cùng cấu hình trong manifest như lệnh terminal `hs sync`. `hs sync --preview --json` xuất plan chỉ đọc. Dùng `hs run human/Main.hs --require-current` để chọn một điểm vào được hỗ trợ.

Với mã đã có, đặt `sync: BIDIRECTIONAL` trong module đã chọn của manifest, chạy `hs sync b2a --adopt`, rồi apply đúng chiều, cờ và ID vừa xem. Đọc lại nội dung sinh ra, đối chiếu với native và test. Phạm vi quét phụ thuộc adapter. Các khai báo chỉ hỗ trợ ở native tiếp tục nằm trong cây native.

```yaml
autosync: true
provider: [codex --model MODEL_ID, claude, agy]
```

Thay `MODEL_ID` bằng model provider hỗ trợ, hoặc bỏ tùy chọn để dùng model mặc định của provider. `--mode` tương đương `--model`. Manifest từ chối `--yolo` với mã thoát 5. Chạy `hs autosync --true` để cấp quyền cho checkout và kiểm tra thay đổi đang chờ. `hs autosync --false` thu hồi quyền. Trong IntelliJ, **Sync & Run** cho phép duyệt plan đang hiện để chạy một lần.

Với Java, tạo hoặc làm mới chỉ mục CodeGraph cục bộ rồi đặt `HS_CODEGRAPH=1` khi apply. Chữ ký Java liên quan đi vào cả yêu cầu dịch và đối chiếu. Đọc lại ngữ cảnh dự án và loại bỏ bí mật khỏi đoạn mã, quy tắc và ngữ cảnh gửi đi. [Tích hợp agent](../spec/12-agent-integration.md) · [Bảo mật](../spec/10-testing-security.md)

## Xử lý chuyển đổi thất bại

| Kết quả | Cần kiểm tra |
| --- | --- |
| `SYN002` hoặc mã thoát 2 | Kiểm tra dòng `.hs` được chỉ ra. Đổi mũi tên trả về cũ thành `return` và đặt nhánh mũi tên trong ngoặc nhọn. |
| `GEN001` / `GEN002`, mã 2 | Đọc ID member và lý do provider trả về. Đối chiếu khai báo, điều kiện, hiệu ứng, giá trị mặc định và trường hợp lỗi với ý định. |
| Mã 3 | Xem lại plan sau khi sửa. Đọc thay đổi ở hai phía trước khi xử lý xung đột. |
| Mã 4 | Đọc đầu ra compiler hoặc test của bản native tạm. Sửa HumanScript hoặc cấu hình dự án rồi xem lại plan. |
| Mã 5 | Kiểm tra quy tắc, quyền và yêu cầu duyệt build bằng `--allow-project-build`. |
| `AUT001` hoặc mã 6 | Lệnh chạy có thể báo thiếu quyền hoặc đích/tính năng chưa được hỗ trợ. Đọc thông báo cụ thể và kiểm tra plan đang chờ. |
| Mã 7 | Kiểm tra agent CLI, quyền đăng nhập, hạn mức hoặc lỗi file được in ra. |

Apply lỗi giữ nguyên bản đã chấp nhận. Khi báo lỗi, ghi lại lệnh, mã thoát, ID plan, member và thông báo. Sau khi apply thành công, kiểm tra cả `hs status` và kết quả test native. [Tham chiếu CLI](../spec/11-cli-and-api.md) · [Adapter](../spec/08-target-adapters.md)
