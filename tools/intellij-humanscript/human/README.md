# Đọc mã HumanScript của plugin IntelliJ

Plugin chạy lệnh `hs` và hiển thị kết quả trong IntelliJ. Các điểm vào được khai báo trong `src/main/resources/META-INF/`.

## Khi chọn Show Steps at Caret

1. `HumanActions.action` tạo mục **Show Steps at Caret** trong menu HumanScript. Mục dùng mã thao tác `steps`.
2. `IdeBridge.available` chỉ bật mục khi editor đang mở một file `.hs` trong thư mục `human` của project được tin cậy.
3. Khi người dùng bấm, `IdeBridge.perform` kiểm tra các file đã lưu rồi dùng `HumanWorkflow.locationArguments` để tạo lệnh `hs ide steps` với file, dòng và cột hiện tại.
4. `IdeBridge.run` chạy lệnh ở nền. `HumanWorkflow.stepsForLine` chuyển kết quả thành danh sách bước. Chọn một bước có link để mở source tương ứng.

## Khi mở file .hs

`HumanLsp.fileOpened` khởi động `hs lsp` cho dự án trên phiên bản IntelliJ có hỗ trợ LSP. Language server cung cấp điều hướng, hover, completion và chẩn đoán.

## Các file

| File | Vai trò | Đọc khi |
|---|---|---|
| `HumanActions.hs` | menu | thêm hoặc đổi tên mục menu |
| `IdeBridge.hs` | nói chuyện với IntelliJ và chạy `hs` | có lỗi hoặc không hiện gì |
| `HumanWorkflow.hs` | phần quyết định: lệnh và kết quả | đổi hành vi |
| `HumanLsp.hs` | khởi động language server | tính năng trong editor không chạy |
| `SourceLink.hs`, `StepRow.hs` | hai kiểu dữ liệu nhỏ | hiếm khi |
