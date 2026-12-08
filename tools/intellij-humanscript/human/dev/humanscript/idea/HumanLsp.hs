/** BẮT ĐẦU Ở ĐÂY khi mở file: chạy language server. */
class HumanLsp implements LspServerSupportProvider {
    override void fileOpened(Project project, VirtualFile file, LspServerStarter starter) {
        Tìm root của project được tin cậy (IdeBridge.managedRoot).
        Nếu có root và là file .hs trong thư mục human (IdeBridge.isHumanFile):
            yêu cầu IntelliJ mở language server (starter.ensureServerStarted với new Descriptor(project, root)).
    }
}
