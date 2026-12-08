# Nhật ký kiểm tra demo Rust · 2026-12-08

Môi trường gồm IntelliJ IDEA 2025.3.2 (IU-253.30387.90), plugin Rust 253.30387.122, HumanScript Kit 0.1.0 và Cargo 1.97.1. Plugin Rust tải từ Marketplace. HumanScript Kit được cài từ ZIP build cục bộ đã kiểm thử trước đó. IDE xác nhận dùng Cargo tại `/opt/homebrew/bin/cargo` và khởi động được `hs lsp` cho `classifier.hs`.

## Khởi tạo và preview

| Lần | Lệnh | Mã thoát | Kết quả |
| --- | --- | --- | --- |
| 1 | `hs init --offline --dry-run` | 0 | Phát hiện Rust, `src/` và Cargo. |
| 2 | `hs init --offline` | 0 | Tạo scaffold, baseline và ánh xạ hai member. |
| 3 | `hs sync a2b` | 0 | Plan `cd5832c232c11d97` đề xuất đồng bộ `classifier.score/2`. |
| 4 | `hs sync a2b` | 0 | Plan `4a1d2118bdf3409f` sau khi chỉnh mô tả tính điểm và cấu hình autosync. |
| 5 | `hs sync a2b` | 0 | Plan `fee8ae53fce0a3d0` sau khi hoàn thiện ngữ cảnh dự án. Một member cần đồng bộ từ `human/classifier.hs` sang `src/classifier.rs`. |
| 6 | `hs recommend human/classifier.hs` | 64 | CLI báo sai tên lệnh. |
| 7 | `hs sync recommend` | 0 | Lệnh đúng dùng chiều mặc định `both` và cho plan riêng `ca3771979c38a527` với cùng member. |
| 8 | `hs sync a2b` trên bản chuẩn bị commit | 0 | Plan `67135ee5898a8ec9` báo một mục bị chặn. Chữ ký `score` thiếu kiểu trả về nên CLI không nhận ra member và hiểu là đã xóa. |
| 9 | `hs sync a2b` sau khi thêm kiểu trả về `f64` | 0 | Cả bản chuẩn bị commit và checkout hiện tại đều cho plan `377712f312b36edb` với đúng một mục render `classifier.score/2`. |

Các lượt trên dừng ở preview, chưa gọi provider. `classifier.score/2` còn chờ apply. `main.main/0` giữ phần mô tả chưa xác nhận do init tạo. Bản Rust hiện là mã khởi động viết tay. Baseline và map hiện có ghi nhận các cặp member từ init. Chưa có bản dịch từ provider, Steps, typed IR hoặc giá trị chạy từ debugger cho demo này.

## Cargo và IntelliJ

| Lần | Thao tác | Mã thoát | Kết quả |
| --- | --- | --- | --- |
| 1 | `cargo fmt --check` | 0 | Định dạng Rust đạt. |
| 2 | `cargo test --locked --offline` | 0 | Một test đạt, một test tính điểm chi tiết đang để `ignore`. |
| 3 | `cargo run --locked --offline` | 0 | Chương trình in `sample feature score: 0.00`. |
| 4 | `cargo test --locked --offline -- --ignored` | 101 | Kiểm tra cố ý chạy test đang chờ sync. Hàm khởi động trả `0.0`, kỳ vọng `1.5`. |
| 5 | IntelliJ, cấu hình `Run humanscript-verb-model` | Chưa thấy | IDE trở về màn hình Welcome sau khi bấm Run lần đầu. |
| 6 | Mở lại project và thử toolbar Run, rồi phím Run | Chưa thấy | Bảng Run mở. Các lần thử này chưa cho output Cargo quan sát được. |
| 7 | IntelliJ, **Run Cargo Command**, `cargo run --locked --offline` | 0 | Bảng Run hiện `sample feature score: 0.00`. Editor mở `human/classifier.hs`. |
| 8 | IntelliJ, **Run Cargo Command**, `cargo test --locked --offline` | 0 | IDE hiện `1 test passed, 1 ignored`. |

## Kiểm tra bộ công cụ

- `python3 tools/validate_kit.py` thoát mã 1 vì Python mặc định thiếu PyYAML. Chạy lại với `uv run --no-project --with pyyaml --with jsonschema python tools/validate_kit.py` thoát mã 0.
- `npm --prefix tools/hs-cli test` thoát mã 0 với 119 test đạt. Hai test bỏ qua do môi trường thiếu gói Python và Godot. Chạy lại với `PYTHON` trỏ đến môi trường `uv` có PyYAML và jsonschema, thoát mã 0 với 120 test đạt và một test Godot bỏ qua. Các kết quả này đo checkout đang làm việc.
- Bản chuẩn bị commit cũng qua validator và bộ test CLI với 117 test đạt, một test Godot bỏ qua. `cargo fmt --check`, `cargo test --locked --offline` và `cargo run --locked --offline` đều thoát mã 0 trên bản này.
- Mermaid 11 đọc được cả hai sơ đồ README. Cả 40 liên kết nội bộ trong hai README và README demo đều trỏ đến đường dẫn hoặc mục có thật. Hai lượt kiểm tra thoát mã 0.
