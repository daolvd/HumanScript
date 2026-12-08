# Đưa plugin lên Marketplace

[English](publishing.md) · **Tiếng Việt** · [Tài liệu](README.vi.md)

[Bản 0.1.0 thử nghiệm](releases.vi.md) gồm hai gói cài cục bộ. Để gửi lên store, dùng publisher hoặc vendor do chủ dự án quản lý và lưu điều khoản giấy phép đã duyệt. Manifest VS Code của bản thử dùng publisher `local` và khai báo `UNLICENSED`. Build VSIX mới bằng publisher ID chính thức trước khi upload. Các bản cập nhật cần giữ cùng publisher và tên extension.

## Visual Studio Marketplace

1. Đăng nhập **Manage Publishers & Extensions**, tạo publisher và cấp quyền upload cho tài khoản sẽ gửi gói.
2. Sửa `tools/vscode-humanscript/package.json` để dùng publisher ID, giấy phép đã duyệt và phiên bản phát hành. Cập nhật lockfile và đưa giấy phép vào gói. Từ thư mục extension, chạy `npm ci` rồi `npx @vscode/vsce package`. Cài VSIX vào profile sạch và thử cùng CLI tương ứng.
3. Trong trang publisher chọn **New extension → Visual Studio Code** rồi tải file `.vsix` vừa tạo. Hoàn thiện thông tin listing và xem trạng thái kiểm tra.
4. Muốn tự động phát hành bằng GitHub Actions, tạo chính sách Trusted Publishing cho workflow trong trang Marketplace. Cho job quyền `contents: read` và `id-token: write`, rồi chạy `npx @vscode/vsce publish --oidc` từ thư mục extension. Tăng version mỗi lần cập nhật. Microsoft đã ngừng global PAT từ ngày 1/12/2026.

[Trang quản lý publisher](https://marketplace.visualstudio.com/manage) · [Hướng dẫn Microsoft](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)

## JetBrains Marketplace

1. Đăng nhập JetBrains Account, tạo hồ sơ vendor và chấp nhận Developer Agreement. Chọn điều khoản phân phối và chuẩn bị mô tả plugin.
2. Giữ ID plugin `dev.humanscript.idea`. Kiểm tra version và dải build IDE trong `tools/intellij-humanscript/build.gradle.kts`. Dùng JDK 21 và Gradle 9 để chạy `gradle clean test buildPlugin verifyPluginStructure` từ thư mục plugin. Thử ZIP trong `build/distributions/` với sandbox IDEA 2025.3.2. Trước khi mở rộng dải tương thích, chạy Plugin Verifier cho các bản IDE bổ sung.
3. Chọn **Upload Plugin** trong JetBrains Marketplace rồi gửi ZIP để xét duyệt. Chuẩn bị thông tin giấy phép và tương thích, rồi làm theo [hướng dẫn ký plugin](https://plugins.jetbrains.com/docs/intellij/plugin-signing.html) trước khi gửi.
4. Sau khi upload thủ công lần đầu, có thể gửi bản cập nhật từ trang plugin hoặc cấu hình `intellijPlatform.publishing.token` của Gradle đọc từ biến môi trường bí mật như `PUBLISH_TOKEN`, rồi chạy `gradle publishPlugin`. Giữ token ngoài Git.

[Upload lần đầu lên JetBrains](https://plugins.jetbrains.com/docs/marketplace/uploading-a-new-plugin.html) · [Phát hành bằng Gradle](https://plugins.jetbrains.com/docs/intellij/publishing-plugin.html)
