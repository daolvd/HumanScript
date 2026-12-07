/** Purpose: UNREVIEWED (observed from native src/main/java/dev/humanscript/idea/IdeBridge.java). */
class IdeBridge {
    purpose("UNREVIEWED: purpose of class IdeBridge.")
    private static final HumanWorkflow WORKFLOW;
    static VirtualFile managedRoot(Project project, VirtualFile file) {
        purpose("UNREVIEWED: purpose of IdeBridge.managedRoot/2.")
        UNREVIEWED: describe the observed behavior of IdeBridge.managedRoot/2.
    }
    static boolean isHumanFile(VirtualFile root, VirtualFile file) {
        purpose("UNREVIEWED: purpose of IdeBridge.isHumanFile/2.")
        UNREVIEWED: describe the observed behavior of IdeBridge.isHumanFile/2.
    }
    static GeneralCommandLine command(VirtualFile root, String... arguments) {
        purpose("UNREVIEWED: purpose of IdeBridge.command/2.")
        UNREVIEWED: describe the observed behavior of IdeBridge.command/2.
    }
    static boolean available(AnActionEvent event, String operation) {
        purpose("UNREVIEWED: purpose of IdeBridge.available/2.")
        UNREVIEWED: describe the observed behavior of IdeBridge.available/2.
    }
    static void perform(AnActionEvent event, String operation, String title) {
        purpose("UNREVIEWED: purpose of IdeBridge.perform/3.")
        UNREVIEWED: describe the observed behavior of IdeBridge.perform/3.
    }
    private static boolean hasUnsavedFiles(VirtualFile root) {
        purpose("UNREVIEWED: purpose of IdeBridge.hasUnsavedFiles/1.")
        UNREVIEWED: describe the observed behavior of IdeBridge.hasUnsavedFiles/1.
    }
    private static void run(Project project, VirtualFile root, String title, List<String> arguments, Consumer<String> onSuccess) {
        purpose("UNREVIEWED: purpose of IdeBridge.run/5.")
        UNREVIEWED: describe the observed behavior of IdeBridge.run/5.
    }
    private static void onEdt(Project project, Runnable callback) {
        purpose("UNREVIEWED: purpose of IdeBridge.onEdt/2.")
        UNREVIEWED: describe the observed behavior of IdeBridge.onEdt/2.
    }
    private static void showSyncResult(Project project, VirtualFile root, String operation, String title, String message) {
        purpose("UNREVIEWED: purpose of IdeBridge.showSyncResult/5.")
        UNREVIEWED: describe the observed behavior of IdeBridge.showSyncResult/5.
    }
    private static void showLocationResult(Project project, VirtualFile root, String operation, String title, JsonElement data) {
        purpose("UNREVIEWED: purpose of IdeBridge.showLocationResult/5.")
        UNREVIEWED: describe the observed behavior of IdeBridge.showLocationResult/5.
    }
    private static <T> void choose(Project project, String title, List<T> items, Consumer<T> callback) {
        purpose("UNREVIEWED: purpose of IdeBridge.choose/4.")
        UNREVIEWED: describe the observed behavior of IdeBridge.choose/4.
    }
    private static VirtualFile resolveSource(VirtualFile root, SourceLink source) {
        purpose("UNREVIEWED: purpose of IdeBridge.resolveSource/2.")
        UNREVIEWED: describe the observed behavior of IdeBridge.resolveSource/2.
    }
    private static void open(Project project, VirtualFile root, SourceLink source) {
        purpose("UNREVIEWED: purpose of IdeBridge.open/3.")
        UNREVIEWED: describe the observed behavior of IdeBridge.open/3.
    }
    private static void addJavaBreakpoint(Project project, VirtualFile root, SourceLink source) {
        purpose("UNREVIEWED: purpose of IdeBridge.addJavaBreakpoint/3.")
        UNREVIEWED: describe the observed behavior of IdeBridge.addJavaBreakpoint/3.
    }
    private static void information(Project project, String title, String text) {
        purpose("UNREVIEWED: purpose of IdeBridge.information/3.")
        UNREVIEWED: describe the observed behavior of IdeBridge.information/3.
    }
    // native-only (not converted): private IdeBridge() {}
}
