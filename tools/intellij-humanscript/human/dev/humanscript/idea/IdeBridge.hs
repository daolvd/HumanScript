/** Nối IntelliJ với lệnh hs. Đọc từ perform: perform -> run -> show...Result. */
class IdeBridge {
    private static final HumanWorkflow WORKFLOW = new HumanWorkflow();

    // 1. Người dùng bấm menu
    static void perform(AnActionEvent event, String operation, String title) {
        if (!available(event, operation)) {
            return;
        }
        Lấy project, file và root được quản lý từ sự kiện (managedRoot).
        if (root == null || !root.isValid()) {
            return;
        }
        Nếu còn file chưa lưu:
            nhắc lưu rồi dừng
        Với đúng các mã sync "on", "off", "get", "recommend":
            chọn lệnh sync theo operation (WORKFLOW.syncArguments), chạy ở nền rồi hiện kết quả (run, showSyncResult), sau đó return
        Với "counterpart", "steps" hoặc "breakpoint":
            Nếu không có file, editor hoặc đường dẫn file tương đối với root:
                dừng
            lấy đường dẫn file và vị trí logic của con trỏ để tạo lệnh hs ide (WORKFLOW.locationArguments)
            ghi lại modification stamp trước khi chạy
            chạy lệnh ở nền (run)
            Nếu editor đã đóng hoặc nội dung tài liệu đổi trong lúc chạy:
                bỏ kết quả, nhắc chạy lại
            Ngược lại:
                đọc JSON từ stdout, rồi mở source tương ứng, hiện danh sách Steps hoặc đặt breakpoint (showLocationResult)
        Với operation khác:
            return;
    }

    // 2. Chạy hs
    static void run(Project project, VirtualFile root, String title, List<String> arguments, Consumer<String> onSuccess) {
        Nếu không có lệnh:
            báo cần sync HumanScript trước, dừng
        Chạy hs:
            ở nền, tối đa 15 giây
            kiểm tra ngay trên luồng nền rằng project.isOpen(), chưa isDisposed() và TrustedProjects.isTrusted(project) trước khi tạo tiến trình
            kết thúc tiến trình nếu quá giờ
        Khi trả kết quả về luồng giao diện (onEdt):
            Nếu quá giờ, mã thoát khác 0, không chạy được hoặc có file chưa lưu trong root:
                báo lỗi tương ứng, gồm mã thoát và stderr nếu hs trả lỗi
            Ngược lại:
                đưa stdout cho bước hiển thị (onSuccess)
                Nếu không hiển thị được phản hồi:
                    báo kiểm tra phiên bản hs
    }

    // 3. Hiện kết quả
    static void showSyncResult(Project project, VirtualFile root, String operation, String title, String message) {
        Nếu vừa bật/tắt:
            nạp lại human.manage
        Hiện stdout. Nếu rỗng hoặc chỉ có khoảng trắng, hiện "No output from hs.".
    }

    static void showLocationResult(Project project, VirtualFile root, String operation, String title, JsonElement data) {
        counterpart:
            đọc mảng JSON (WORKFLOW.counterpartLinks)
            không có link thì báo, một link thì mở, nhiều thì cho chọn
        steps:
            đọc object JSON (WORKFLOW.stepsForLine)
            danh sách rỗng thì báo; nếu có dòng thì cho chọn và chỉ mở khi dòng có link
        breakpoint:
            đọc object JSON (WORKFLOW.javaBreakpoint)
            nếu có link, đặt breakpoint vào code Java (addJavaBreakpoint); nếu không, báo
        Mã thao tác khác:
            throw new IllegalArgumentException("Unknown location action: " + operation);
    }

    static void addJavaBreakpoint(Project project, VirtualFile root, SourceLink source) {
        VirtualFile target = resolveSource(root, source);
        String title = "HumanScript Java Breakpoint";
        if (target == null || !target.isValid()) {
            Hiện thông báo không đặt được Java breakpoint ở vị trí đã map (information).
            return;
        }
        Lấy JavaLineBreakpointType qua XDebuggerUtil.getInstance().findBreakpointType.
        Nếu thiếu kiểu breakpoint hoặc type.canPutAt(target, source.line(), project) là false:
            hiện thông báo không đặt được breakpoint ở vị trí đã map rồi return
        Lấy breakpoint manager của project qua XDebuggerManager.
        Trong cùng một ApplicationManager.getApplication().runWriteAction:
            kiểm tra manager.findBreakpointsAtLine(type, target, source.line())
            nếu danh sách rỗng thì gọi manager.addLineBreakpoint với kiểu, URL, dòng và properties do type.createBreakpointProperties tạo
        Mở file (open), nhắc chạy Debug (information).
    }

    // Kiểm tra an toàn
    static VirtualFile managedRoot(Project project, VirtualFile file) {
        if (project == null || project.isDisposed() || !project.isOpen() || !TrustedProjects.isTrusted(project)) {
            return null;
        }
        Lấy base qua ProjectUtil.guessProjectDir(project).
        Nếu base thiếu, không còn hợp lệ hoặc không thuộc local filesystem:
            return null
        Tìm từ file (thư mục của nó nếu cần), hoặc base khi file không có.
        return thư mục gần nhất có file human.manage, trong phạm vi base của project
        Không có:
            return null
    }

    static VirtualFile resolveSource(VirtualFile root, SourceLink source) {
        Nếu dòng hoặc cột âm:
            return null
        Lấy đường dẫn thực của root (Path.toRealPath).
        Nhận tiền tố "file:" không phân biệt hoa thường, kể cả "FILE:", rồi dùng Path.of(URI.create(source.file())); với link còn lại thì resolve theo root. Lấy đường dẫn thực của đích bằng Path.toRealPath.
        Nếu đường dẫn thực của link ở trong root, đọc được theo java.nio.file.Files.isReadable và là file trên LocalFileSystem:
            return file
        Nếu nằm ngoài root, là thư mục, không tìm thấy, không đọc được, hoặc gặp IOException, IllegalArgumentException hay SecurityException trong lúc phân giải và kiểm tra:
            return null
    }

    static boolean available(AnActionEvent event, String operation) {
        Tìm thư mục có human.manage trong project local được tin cậy (managedRoot).
        Nếu không tìm thấy:
            return false
        if (operation == null) {
            return true;
        }
        Với "steps" hoặc "breakpoint":
            return đang mở file .hs thuộc thư mục human trong editor (isHumanFile)
        Với "counterpart":
            return đang mở một file trong editor
        return true
    }

    // Hàm phụ
    static boolean isHumanFile(VirtualFile root, VirtualFile file) {
        return file có đuôi .hs, không phải thư mục và nằm bên dưới root/human
    }

    static GeneralCommandLine command(VirtualFile root, String... arguments) {
        String executable = System.getenv("HS_EXECUTABLE");
        Nếu biến thiếu, rỗng hoặc chỉ có khoảng trắng, dùng "hs". Với giá trị còn lại, bỏ khoảng trắng hai đầu bằng trim().
        Tạo GeneralCommandLine cho executable, thư mục chạy root.getPath(), UTF-8, không qua shell.
        Mỗi argument là một đối số nguyên văn, gồm cả khoảng trắng và chuỗi giống macro. Thêm bằng commandLine.getParametersList().add(new com.intellij.execution.configurations.CompositeParameterTargetedValue(argument)).
        return commandLine;
    }

    static boolean hasUnsavedFiles(VirtualFile root) {
        return có file chưa lưu trong root
    }

    static void onEdt(Project project, Runnable callback) {
        Đưa callback vào ApplicationManager.getApplication().invokeLater.
        Trong callback trên luồng giao diện, chỉ gọi callback.run() khi project.isOpen(), !project.isDisposed() và TrustedProjects.isTrusted(project).
    }

    static <T> void choose(Project project, String title, List<T> items, Consumer<T> callback) {
        Hiện danh sách để người dùng chọn.
        Khi chọn một mục:
            làm tiếp với mục đó (callback)
    }

    static void open(Project project, VirtualFile root, SourceLink source) {
        Mở file tại dòng/cột.
        Không tìm được:
            báo
    }

    static void information(Project project, String title, String text) {
        Hiện hộp thoại.
    }
}
