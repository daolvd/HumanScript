/** Phần quyết định: chọn lệnh hs, rồi đọc JSON trả về. Không đụng giao diện. */
class HumanWorkflow {

    // Menu Auto Sync / Recommend -> lệnh hs
    public List<String> syncArguments(String operation) {
        "get":
            return ["sync", "get"]
        "on":
            return ["sync", "set", "true"]
        "off":
            return ["sync", "set", "false"]
        "recommend":
            return ["sync", "recommend"]
        khác:
            return rỗng
    }

    // Vị trí con trỏ tính từ 0. Mỗi đối số CLI là một chuỗi riêng.
    public List<String> locationArguments(String operation, String root, String file, int line, int column) {
        if (line < 0 || column < 0) {
            return danh sách rỗng
        }
        "counterpart":
            return ["ide", "counterpart", root, file, String.valueOf(line), String.valueOf(column)]
        "frame":
            return ["ide", "frame", root, file, String.valueOf(line), String.valueOf(column)]
        "steps" hoặc "breakpoint":
            return ["ide", "steps", root, file, String.valueOf(line), String.valueOf(column)]
        khác:
            return rỗng
    }

    // "Go to Counterpart": JSON -> danh sách chỗ mở được
    public List<SourceLink> counterpartLinks(JsonArray locations) {
        Với mỗi phần tử, giữ thứ tự:
            tạo SourceLink từ uri, range.start.line và range.start.character
        return danh sách link
    }

    // "Show Steps": JSON -> các dòng hiển thị
    // JSON đếm dòng và cột từ 1, SourceLink đếm từ 0.
    public List<StepRow> stepsForLine(JsonObject map) {
        Với mỗi step trong map.steps:
            nhãn =
                "<id> · <description> [<operation>]
                 · inputs: <inputs> · outputs: <outputs> · effects: <effects>"
                (viết liền một dòng; inputs, outputs, effects là JSON gọn)
            Với mỗi location:
                nhãn thêm " · <quality>"
                Nếu location.native rỗng:
                    một dòng, không link
                Có native, mỗi span:
                    một dòng: nhãn + " · <path>:<startLine>"
                    link = SourceLink từ path, startLine - 1, startColumn - 1
        Nếu không có step, mỗi entry:
            một dòng "<id> · accepted member entry"
            link = SourceLink từ entry.native [path, dòng], trừ 1 vào dòng, cột 0
        return danh sách dòng đã tạo
    }

    // "Add Java Breakpoint": chọn dòng Java để dừng
    // JSON đếm từ 1, SourceLink đếm từ 0.
    public SourceLink javaBreakpoint(JsonObject map) {
        Nếu map.language thiếu, là JSON null hoặc khác "java":
            return null
        Coi steps, entries, locations và native là danh sách rỗng khi thiếu hoặc là JSON null.
        Trong một span hoặc entry đã có, dùng đúng các trường vị trí theo hợp đồng của CLI.
        Tìm span native đầu tiên có path kết thúc bằng ".java", theo thứ tự step, location, span:
            return SourceLink từ path, startLine - 1, startColumn - 1
        Chỉ khi không có step:
            return SourceLink từ entry.native đầu tiên có path kết thúc bằng ".java", trừ 1 vào dòng, cột 0
        Không tìm được:
            return null
    }

    // Giữ mỗi Step là một dòng Human. Java chỉ là liên kết xem sâu.
    public List<DebugStep> debugSteps(JsonObject frame) {
        Tạo danh sách DebugStep rỗng.
        Với mỗi step trong frame.steps, giữ thứ tự:
            source là SourceLink từ provenance.path, provenance.startLine và provenance.startColumn.
            sources là danh sách SourceLink từ mọi span native trong các locations của step.
            Giữ nguyên thứ tự và bỏ các link Java trùng nhau.
            Tất cả dòng và cột của SourceLink tính từ 0; JSON tính từ 1.
            Thêm DebugStep từ step.id, step.description, source và sources.
        return danh sách
    }
}
