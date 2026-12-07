# Ngữ cảnh dự án demo-rust

File này để cả người và agent (Claude, Codex, agy) cùng hiểu dự án. `hs sync` gửi nội dung này kèm từng member cần dịch, nên giữ ngắn và thực tế. Không để bí mật, API key, token hay dữ liệu cá nhân vào đây.

## Dự án này làm gì
Bản Rust của demo HumanScript: một bộ tính toán nhỏ và một bộ chào hỏi có tiền tố. Dùng để so sánh cùng một thiết kế giữa Java (`playground/demo-app`) và Rust.

## Đang xây dựng gì
- Đang: giữ `human/*.hs` khớp với `src/*.rs`.
- Chưa làm: `hs` chưa hỗ trợ Rust. Đồng bộ và chạy bằng `hs` chưa có; hiện chỉ build và test bằng `cargo`.

## Ngôn ngữ
- Tài liệu và ý định (intent): tiếng Việt, thuật ngữ kỹ thuật giữ tiếng Anh.
- Code native: Rust, edition 2021, không có dependency ngoài.

## Kiến trúc và quy ước
- `Calculator` (unit struct): `add`, `multiply` (i32), `average(&[i32]) -> f64`; mảng rỗng trả về 0.0.
- `Greeter`: `new(&str)`, `greet(&str) -> String` trả về `tiền tố, tên!`.
- `main.rs`: kiểm tra bằng `assert_eq!` rồi in `DEMO PASS`.

## Ràng buộc
- Không gọi mạng. Không thêm dependency.
- Giữ chữ ký public của `Calculator` và `Greeter`.

## Build và chạy
- Build và chạy: `cargo run`.
- Test đơn vị: `cargo test`.
