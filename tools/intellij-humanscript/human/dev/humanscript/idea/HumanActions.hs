/** Menu "HumanScript". BẮT ĐẦU Ở ĐÂY. Tiếp theo: IdeBridge.perform. */
class HumanActions extends ActionGroup {
    // Bên trái là tên trên menu. Bên phải là mã thao tác gửi cho IdeBridge.
    private final AnAction[] children = {
        action("Go to Counterpart", "counterpart"),
        action("Show Steps at Caret", "steps"),
        action("Add Java Breakpoint at Caret", "breakpoint"),
        action("Show Auto Sync Setting", "get"),
        action("Turn Auto Sync On", "on"),
        action("Turn Auto Sync Off", "off"),
        action("Recommend Sync", "recommend")
    };

    // Ví dụ: title = "Show Steps at Caret", operation = "steps".
    // Người dùng thấy tên đầu tiên. Mã "steps" yêu cầu hiện các bước tại con trỏ.
    static AnAction action(String title, String operation) {
        Tạo một mục menu mang tên title.
        Dùng AnAction với ActionUpdateThread.BGT.
        Khi IntelliJ cập nhật menu (update):
            kiểm tra điều kiện của operation rồi bật hoặc làm mờ mục (IdeBridge.available)
        Khi người dùng bấm (actionPerformed):
            chạy thao tác tương ứng với operation (IdeBridge.perform)
            Ví dụ với "steps", hiện các bước tại vị trí con trỏ.
        return mục menu vừa tạo
    }

    override AnAction[] getChildren(AnActionEvent event) {
        return bản sao của children
    }

    override ActionUpdateThread getActionUpdateThread() {
        return ActionUpdateThread.BGT;
    }
}
