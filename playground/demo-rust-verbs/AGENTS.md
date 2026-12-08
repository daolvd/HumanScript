# AGENTS.md: quy tắc cho agent trong dự án demo-rust-verbs

File này do `hs init` tạo. Mọi agent (Claude Code, Codex, agy) làm việc trong dự án này phải đọc file này trước. Người dùng có thể sửa nó.

## Cấu trúc
- `project.context.md`: dự án làm gì và đang xây dựng gì. Đọc trước khi bắt đầu việc mới.
- Skill `hs`: đọc `../../skills/hs/SKILL.md` để cấu hình, tạo tính năng và đồng bộ.
- Tra ID member trong `.human/maps.json` để tìm cặp file HumanScript ↔ native. Đọc file native tương ứng và chữ ký các symbol liên quan trước khi sửa HumanScript.
- `src/`: code native (Rust). Đây là code chạy thật.
- `human/`: HumanScript, mô tả cùng member bằng văn xuôi. Đây là phía người đọc và sửa.
- `human.manage`: manifest (ngôn ngữ, build, main). `human.rules`: chính sách.
- `.human/baseline.json`, `.human/maps.json`: trạng thái đã chấp nhận và ánh xạ member. Không sửa tay.

## Quy tắc
1. Đồng bộ và chạy bằng CLI `hs`: `hs sync a2b|b2a|both`, `hs run`. Không viết lại logic đồng bộ, không tạo file shell hay batch cho việc này.
2. Chiều đồng bộ theo `sync:` trong `human.manage`: FORWARD chỉ cho `a2b`; BIDIRECTIONAL cho `a2b`, `b2a`, `both`. Không chạy chiều manifest không cho phép.
3. Xem preview trước (không có `--apply`) và báo đúng plan id. Chỉ áp dụng khi người dùng yêu cầu rõ.
4. Dòng `CHƯA XÁC NHẬN` là mô tả chưa được người duyệt. Không tự điền hành vi thay người dùng. Nếu được yêu cầu điền, báo lại đã điền gì.
5. Khi mô tả mơ hồ, hỏi người dùng. Không tự đoán ý định. Lỗi mơ hồ là lỗi ở source, không tự sửa.
6. Xung đột (cả hai phía cùng đổi một member) không tự giải quyết. Hiện cả hai bên và hỏi người dùng giữ bên nào.
7. Không đưa bí mật, API key, token hay dữ liệu cá nhân vào repo, vào `project.context.md`, hay vào prompt gửi agent. `hs sync` gửi member đang dịch và `project.context.md` cho nhà cung cấp agent.
8. Không gọi mạng thật trong test. Không thêm dependency mới khi chưa được duyệt.
9. Báo kết quả bằng output thật của lệnh: exit code, plan id, file đã đổi. Không nói là đã đồng bộ khi chưa thấy output.
10. Không commit `.human/journal/` và `.human/stage/` (cục bộ). `.human/baseline.json` và `.human/maps.json` nên commit.
