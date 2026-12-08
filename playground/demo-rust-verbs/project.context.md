# Ngữ cảnh dự án demo-rust-verbs

Mục tiêu là huấn luyện một mô hình nhỏ bằng Rust để nhận diện động từ tiếng Việt và tiếng Anh trong câu. Dự án dùng Cargo và chưa có dữ liệu huấn luyện.

- `human/classifier.hs` mô tả cách tính điểm từ trọng số và chỉ số đặc trưng. Chữ ký tương ứng nằm trong `src/classifier.rs`. Mỗi chỉ số do bên gọi cung cấp phải hợp lệ và mỗi lần xuất hiện đều đóng góp vào điểm.
- `src/main.rs` in điểm của một bộ đặc trưng mẫu để kiểm tra đường chạy trong IDE. Thân hàm trong `human/main.hs` đang chờ mô tả đã duyệt.
- Tra ID trong `.human/maps.json` trước khi sửa. Dùng test Cargo với trọng số cố định để kiểm chứng hàm tính điểm. Test của dự án hiện không cần dịch vụ mạng.
