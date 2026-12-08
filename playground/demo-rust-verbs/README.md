# Nhận diện động từ tiếng Việt và tiếng Anh

Project Rust để phát triển mô hình nhận diện động từ trong IntelliJ IDEA. Phần đầu tiên là hàm tính điểm từ các trọng số học được.

1. Mở thư mục này trong IntelliJ IDEA có plugin **Rust** và **HumanScript Kit**. IntelliJ nhận dạng project qua `Cargo.toml`.
2. Làm việc trong [`human/classifier.hs`](human/classifier.hs). Hàm `score` xen khai báo, phép gán và `return` với câu tiếng Việt mô tả cách cộng trọng số.
3. Trong bảng **Cargo** của IntelliJ, dùng **Run Cargo Command** với `cargo run --locked --offline` hoặc `cargo test --locked --offline`. Sau lần đầu, chọn cấu hình tương ứng ở cạnh nút Run. Kết quả hiện trong bảng **Run**.

Bản khởi động in điểm `0.00`. Sau khi đồng bộ và kiểm tra logic của `score`, kết quả của mẫu phải là `1.50`. Test tính điểm chi tiết đang được đánh dấu `ignore` đến lúc sync hàm lần đầu. Phần huấn luyện và đo chất lượng trên câu chưa thấy sẽ được làm sau.

[Luồng HumanScript](../../README.vi.md#humanscript-hoạt-động-thế-nào) · [Nhật ký kiểm tra](VALIDATION.md)
