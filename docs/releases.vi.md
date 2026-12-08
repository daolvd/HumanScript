# HumanScript IDE Plugins 0.1.0 Preview

[English](releases.md) · **Tiếng Việt** · [Tài liệu](README.vi.md)

Hai gói kết nối dự án HumanScript với công cụ của từng IDE. Từ mã nguồn của bản phát hành, chạy `bash tools/install.sh` để cài CLI `hs` tương ứng. Mỗi IDE sử dụng CLI này cùng bộ công cụ của ngôn ngữ đích trong dự án.

| Gói | Yêu cầu và cách cài |
| --- | --- |
| [HumanScript cho VS Code](../tools/vscode-humanscript/dist/humanscript-kit-tools-0.1.0.vsix) | Manifest yêu cầu VS Code từ 1.85 trong dòng 1.x. Đã kiểm tra trên VS Code 1.149.0. Chọn **Extensions → Install from VSIX…**. |
| [HumanScript cho IntelliJ IDEA](../tools/intellij-humanscript/dist/humanscript-intellij-0.1.0.zip) | IDEA 2025.3 (build 253), đã kiểm tra trên 2025.3.2. Chọn **Settings → Plugins → Install Plugin from Disk…**. |

Cài debugger hoặc adapter của ngôn ngữ đích trước khi bắt đầu debug. Debugger Human trong IntelliJ hỗ trợ Java. VS Code hỗ trợ debug qua các adapter liệt kê trong hướng dẫn IDE. Dùng panel **Human** hoặc bộ chọn Steps để theo dõi vị trí thực thi trong `.hs`. Chi tiết từng Step phụ thuộc vào bản đồ Step đã duyệt của dự án.

Tải [SHA256SUMS](SHA256SUMS) vào cùng thư mục chứa hai gói. Chạy `shasum -a 256 -c SHA256SUMS` trên macOS hoặc `sha256sum -c SHA256SUMS` trên Linux để kiểm tra.

Xem [hướng dẫn IDE](editors.vi.md) để chạy và debug, [báo cáo kiểm chứng](../VALIDATION.md) để xem các ca đã thử và [hướng dẫn phát hành](publishing.vi.md) để gửi lên store.
