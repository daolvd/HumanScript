package dev.humanscript.idea;

import com.google.gson.JsonElement;
import com.google.gson.JsonParser;
import com.intellij.debugger.ui.breakpoints.JavaLineBreakpointType;
import com.intellij.execution.configurations.GeneralCommandLine;
import com.intellij.execution.process.CapturingProcessHandler;
import com.intellij.execution.process.ProcessOutput;
import com.intellij.ide.impl.TrustedProjects;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.actionSystem.CommonDataKeys;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.LogicalPosition;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileEditor.OpenFileDescriptor;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.project.ProjectUtil;
import com.intellij.openapi.ui.Messages;
import com.intellij.openapi.ui.popup.JBPopupFactory;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VfsUtilCore;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.xdebugger.XDebuggerManager;
import com.intellij.xdebugger.XDebuggerUtil;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.function.Consumer;

final class IdeBridge {
    private static final HumanWorkflow WORKFLOW = new HumanWorkflow();

    private IdeBridge() {}

    static VirtualFile managedRoot(Project project, VirtualFile file) {
        if (project == null || project.isDisposed() || !TrustedProjects.isTrusted(project)) return null;
        VirtualFile base = ProjectUtil.guessProjectDir(project);
        if (base == null || !base.isInLocalFileSystem()) return null;
        VirtualFile dir = file == null ? base : file.isDirectory() ? file : file.getParent();
        while (dir != null && VfsUtilCore.isAncestor(base, dir, false)) {
            VirtualFile manifest = dir.findChild("human.manage");
            if (manifest != null && !manifest.isDirectory()) return dir;
            dir = dir.getParent();
        }
        return null;
    }

    static boolean isHumanFile(VirtualFile root, VirtualFile file) {
        VirtualFile human = root.findChild("human");
        return human != null && file != null && !file.isDirectory() && "hs".equals(file.getExtension())
            && VfsUtilCore.isAncestor(human, file, true);
    }

    static GeneralCommandLine command(VirtualFile root, String... arguments) {
        String executable = System.getenv("HS_EXECUTABLE");
        if (executable == null || executable.isBlank()) executable = "hs";
        return new GeneralCommandLine(executable).withParameters(arguments).withWorkDirectory(root.getPath())
            .withCharset(StandardCharsets.UTF_8);
    }

    static boolean available(AnActionEvent event, String operation) {
        VirtualFile file = event.getData(CommonDataKeys.VIRTUAL_FILE);
        VirtualFile root = managedRoot(event.getProject(), file);
        if (root == null) return false;
        return switch (operation) {
            case "steps", "breakpoint" -> isHumanFile(root, file) && event.getData(CommonDataKeys.EDITOR) != null;
            case "counterpart" -> file != null && event.getData(CommonDataKeys.EDITOR) != null;
            default -> true;
        };
    }

    static void perform(AnActionEvent event, String operation, String title) {
        if (!available(event, operation)) return;
        Project project = event.getProject();
        VirtualFile file = event.getData(CommonDataKeys.VIRTUAL_FILE);
        VirtualFile root = managedRoot(project, file);
        if (root == null) return;
        boolean location = switch (operation) {
            case "counterpart", "steps", "breakpoint" -> true;
            default -> false;
        };
        if (hasUnsavedFiles(root)) {
            information(project, title, "Save the project's files before using this action.");
            return;
        }
        if (!location) {
            run(project, root, title, WORKFLOW.syncArguments(operation),
                message -> showSyncResult(project, root, operation, title, message));
            return;
        }
        Editor editor = event.getData(CommonDataKeys.EDITOR);
        if (editor == null || file == null) return;
        LogicalPosition position = editor.getCaretModel().getLogicalPosition();
        long stamp = editor.getDocument().getModificationStamp();
        String relative = VfsUtilCore.getRelativePath(file, root);
        if (relative == null || relative.isEmpty()) return;
        run(project, root, title, WORKFLOW.locationArguments(operation, root.getPath(), relative, position.line, position.column), output -> {
            if (editor.isDisposed() || editor.getDocument().getModificationStamp() != stamp) {
                information(project, title, "The editor changed while reading the source map. Run this action again.");
                return;
            }
            showLocationResult(project, root, operation, title, JsonParser.parseString(output));
        });
    }

    private static boolean hasUnsavedFiles(VirtualFile root) {
        FileDocumentManager files = FileDocumentManager.getInstance();
        return Arrays.stream(files.getUnsavedDocuments()).map(files::getFile)
            .anyMatch(file -> file != null && VfsUtilCore.isAncestor(root, file, true));
    }

    private static void run(Project project, VirtualFile root, String title, List<String> arguments, Consumer<String> onSuccess) {
        if (arguments.isEmpty()) {
            information(project, title, "This workflow still needs its HumanScript sync.");
            return;
        }
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                if (project.isDisposed() || !TrustedProjects.isTrusted(project)) return;
                ProcessOutput result = new CapturingProcessHandler(command(root, arguments.toArray(String[]::new)))
                    .runProcess(15_000, true);
                onEdt(project, () -> {
                    if (result.isTimeout()) information(project, title, "The HumanScript CLI timed out.");
                    else if (result.getExitCode() != 0) {
                        information(project, title, "hs exit " + result.getExitCode() + "\n" + result.getStderr());
                    } else if (hasUnsavedFiles(root)) {
                        information(project, title, "Project files changed while the action ran. Save and retry.");
                    } else {
                        try {
                            onSuccess.accept(result.getStdout());
                        } catch (RuntimeException error) {
                            information(project, title, "The CLI response could not be displayed. Check the installed hs version.");
                        }
                    }
                });
            } catch (com.intellij.execution.ExecutionException error) {
                onEdt(project, () -> information(project, title, "Could not start hs. Check HS_EXECUTABLE or IntelliJ's PATH."));
            }
        });
    }

    private static void onEdt(Project project, Runnable callback) {
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!project.isDisposed() && TrustedProjects.isTrusted(project)) callback.run();
        });
    }

    private static void showSyncResult(Project project, VirtualFile root, String operation, String title, String message) {
        VirtualFile manifest = root.findChild("human.manage");
        if (manifest != null && ("on".equals(operation) || "off".equals(operation))) manifest.refresh(true, false);
        information(project, title, message.isBlank() ? "No output from hs." : message);
    }

    private static void showLocationResult(Project project, VirtualFile root, String operation, String title, JsonElement data) {
        switch (operation) {
            case "counterpart" -> {
                List<SourceLink> choices = WORKFLOW.counterpartLinks(data.getAsJsonArray());
                if (choices.isEmpty()) information(project, title, "No counterpart found at the caret.");
                else if (choices.size() == 1) open(project, root, choices.getFirst());
                else choose(project, title, choices, link -> open(project, root, link));
            }
            case "steps" -> {
                List<StepRow> rows = WORKFLOW.stepsForLine(data.getAsJsonObject());
                if (rows.isEmpty()) information(project, title, "There are no reviewed Steps or accepted member entry on this line.");
                else choose(project, title, rows, row -> {
                    if (row.link() != null) open(project, root, row.link());
                });
            }
            case "breakpoint" -> {
                SourceLink link = WORKFLOW.javaBreakpoint(data.getAsJsonObject());
                if (link == null) information(project, title, "There is no mapped Java breakpoint location on this line.");
                else addJavaBreakpoint(project, root, link);
            }
            default -> throw new IllegalArgumentException("Unknown location action: " + operation);
        }
    }

    private static <T> void choose(Project project, String title, List<T> items, Consumer<T> callback) {
        JBPopupFactory.getInstance().createPopupChooserBuilder(items)
            .setTitle(title).setItemChosenCallback(callback::accept).createPopup().showCenteredInCurrentWindow(project);
    }

    private static VirtualFile resolveSource(VirtualFile root, SourceLink source) {
        if (source.line() < 0 || source.column() < 0) return null;
        try {
            Path base = Path.of(root.getPath()).toRealPath();
            Path path = source.file().startsWith("file:")
                ? Path.of(URI.create(source.file()))
                : base.resolve(source.file());
            path = path.toRealPath();
            if (!path.startsWith(base)) return null;
            VirtualFile found = LocalFileSystem.getInstance().findFileByNioFile(path);
            return found != null && !found.isDirectory() ? found : null;
        } catch (IOException | IllegalArgumentException error) {
            return null;
        }
    }

    private static void open(Project project, VirtualFile root, SourceLink source) {
        VirtualFile target = resolveSource(root, source);
        if (target == null) information(project, "HumanScript", "The mapped source is unavailable in this project.");
        else new OpenFileDescriptor(project, target, source.line(), source.column()).navigate(true);
    }

    private static void addJavaBreakpoint(Project project, VirtualFile root, SourceLink source) {
        String title = "HumanScript Java Breakpoint";
        VirtualFile target = resolveSource(root, source);
        var type = XDebuggerUtil.getInstance().findBreakpointType(JavaLineBreakpointType.class);
        if (target == null || type == null || !type.canPutAt(target, source.line(), project)) {
            information(project, title, "IntelliJ cannot place a Java line breakpoint at the mapped location.");
            return;
        }
        var manager = XDebuggerManager.getInstance(project).getBreakpointManager();
        if (manager.findBreakpointsAtLine(type, target, source.line()).isEmpty()) {
            ApplicationManager.getApplication().runWriteAction(() -> {
                manager.addLineBreakpoint(type, target.getUrl(), source.line(), type.createBreakpointProperties(target, source.line()));
            });
        }
        open(project, root, source);
        information(project, title, "Java breakpoint added or already present. Run the native Debug configuration to resolve it.");
    }

    private static void information(Project project, String title, String text) {
        Messages.showInfoMessage(project, text, title);
    }
}
