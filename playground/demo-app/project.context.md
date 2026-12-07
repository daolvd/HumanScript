# Ngữ cảnh dự án demo-app

File này để cả người và agent (Claude, Codex, agy) cùng hiểu dự án. `hs sync` gửi nội dung này kèm từng member cần dịch, nên giữ ngắn và thực tế. Không để bí mật, API key, token hay dữ liệu cá nhân vào đây.

## Dự án này làm gì
Ứng dụng Java nhỏ để thử HumanScript: một bộ tính toán (cộng, nhân, trung bình) và một bộ chào hỏi có tiền tố. Dùng để kiểm tra luồng `hs init`, `hs sync` và `hs run` trên một project thật.

## Đang xây dựng gì
- Đang: kiểm tra đồng bộ hai chiều giữa `human/*.hs` và `src/*.java` trên class `Calculator` và `Greeter`.
- Chưa làm: overload cùng số tham số, đổi tên member, nhiều module.

## Ngôn ngữ
- Tài liệu và ý định (intent): tiếng Việt, thuật ngữ kỹ thuật giữ tiếng Anh.
- Code native: Java 21.

## Kiến trúc và quy ước
- `Calculator`: `add(int, int)`, `multiply(int, int)`, `average(int[])`. Trung bình của mảng rỗng trả về 0.
- `Greeter`: constructor nhận tiền tố, `greet(String)` trả về `tiền tố, tên!`.
- `Main`: chạy các kiểm tra và in `DEMO PASS` khi tất cả đúng.

## Ràng buộc
- Không gọi mạng. Không thêm dependency mới.
- Giữ chữ ký public của `Calculator` và `Greeter`, vì `Main` và các kiểm tra phụ thuộc vào chúng.

## Build và chạy
- Build: javac (xem human.manage).
- Chạy: `hs run`.
