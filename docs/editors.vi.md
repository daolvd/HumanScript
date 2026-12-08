# HumanScript trong IDE

[English](editors.md) · **Tiếng Việt** · [Tài liệu](README.vi.md)

Cài `hs` và bộ công cụ của ngôn ngữ đích trước khi mở dự án cục bộ đã tin cậy. Trong VS Code, cài VSIX từ **Extensions → … → Install from VSIX…**. Trong IntelliJ, cài ZIP từ **Settings → Plugins → ⚙ → Install Plugin from Disk…**. [Tải gói và xem phiên bản yêu cầu](releases.vi.md)

| Việc cần làm | VS Code | IntelliJ IDEA |
| --- | --- | --- |
| Kết nối CLI | Đưa `hs` vào PATH hoặc đặt đường dẫn tuyệt đối qua `humanscript.server.command`. | Đưa `hs` vào PATH của IDE hoặc đặt `HS_EXECUTABLE` trong môi trường khởi động IDE. |
| Sửa một hàm | Dùng gợi ý, hover, định dạng và nhảy tới khai báo trong `.hs`. Dùng lệnh mở bản tương ứng khi cần xem native. | Sửa và định dạng `.hs` trong thư mục HumanScript màu hồng. Phần tích hợp JetBrains LSP phụ thuộc các module IDE đã cài. |
| Đồng bộ và chạy | **HumanScript: Recommend Sync** hiện plan. Dùng `hs sync` và `hs run` trong terminal của IDE. | Nút Run bên lề `main` được hỗ trợ hoặc **Current File** chạy điểm vào native sau khi hoàn tất đồng bộ cần thiết. Nút **Sync HumanScript** mở plan riêng. |
| Debug | Chạy **HumanScript: Debug Project** với debugger của ngôn ngữ đích. | Chạy cấu hình debug Java **Application** cục bộ với bước **Build** thông thường. |

## Tìm lỗi từ tầng HumanScript

1. Lưu và đồng bộ mã. Đặt breakpoint ở dòng `.hs` có ánh xạ, hoặc ở khai báo hàm khi dự án chỉ có ánh xạ mức member.
2. Khởi chạy debugger native. Khi dừng, mở **Human**. Chọn một Step trong panel hoặc popup để tới vị trí `.hs`. Dùng **Step Into** để đi vào lời gọi hàm.
3. Xem biến từ frame đang dừng và sửa hàm HumanScript tương ứng. Mở mã native từ Step khi cần xem chi tiết triển khai. Đồng bộ và build lại trước khi kiểm tra bản sửa.

Ánh xạ Step đã duyệt cho phép đi tới từng Step. Sync thường tạo ánh xạ mức member. Ánh xạ sai hoặc cũ có thể chặn breakpoint. Giá trị hiển thị phụ thuộc các biến mà frame đang dừng cung cấp. VS Code có thể đánh dấu Step lỗi nếu vị trí exception ánh xạ duy nhất. [Định dạng ánh xạ](../spec/07-debugger.md)

Để xem yêu cầu debugger, danh sách lệnh và fixture sandbox, đọc [hướng dẫn extension VS Code](../tools/vscode-humanscript/README.md) và [hướng dẫn plugin IntelliJ](../tools/intellij-humanscript/README.md).
