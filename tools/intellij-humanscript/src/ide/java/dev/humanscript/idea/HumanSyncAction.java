package dev.humanscript.idea;

import com.google.gson.JsonElement;
import com.google.gson.JsonParser;
import com.intellij.execution.ExecutionException;
import com.intellij.execution.process.CapturingProcessHandler;
import com.intellij.execution.process.ProcessOutput;
import com.intellij.openapi.actionSystem.ActionUpdateThread;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.actionSystem.CommonDataKeys;
import com.intellij.openapi.application.WriteIntentReadAction;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.progress.ProgressIndicator;
import com.intellij.openapi.progress.Task;
import com.intellij.openapi.project.DumbAwareAction;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.DialogWrapper;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.ui.components.JBScrollPane;
import com.intellij.ui.components.JBTextArea;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import javax.swing.JComponent;
import org.jetbrains.annotations.NotNull;

public final class HumanSyncAction extends DumbAwareAction {
    private static final String TITLE = "Sync HumanScript";

    @Override
    public @NotNull ActionUpdateThread getActionUpdateThread() { return ActionUpdateThread.BGT; }

    @Override
    public void update(@NotNull AnActionEvent event) {
        event.getPresentation().setEnabled(root(event) != null);
    }

    @Override
    public void actionPerformed(@NotNull AnActionEvent event) {
        VirtualFile root = root(event);
        if (root == null) return;
        Project project = event.getProject();
        WriteIntentReadAction.run((Runnable) FileDocumentManager.getInstance()::saveAllDocuments);
        preview(project, root, List.of(), null);
    }

    static void reviewBeforeRun(Project project, VirtualFile root, Runnable resumeRun) {
        preview(project, root, List.of("a2b"), resumeRun);
    }

    private static void preview(Project project, VirtualFile root, List<String> direction, Runnable resumeRun) {
        var args = new ArrayList<>(List.of("sync"));
        args.addAll(direction);
        args.addAll(List.of("--config", "--preview", "--json"));
        execute(project, root, args, 15_000, result -> review(project, root, result, resumeRun));
    }

    private static VirtualFile root(AnActionEvent event) {
        Project project = event.getProject();
        VirtualFile root = IdeBridge.managedRoot(project, event.getData(CommonDataKeys.VIRTUAL_FILE));
        return root != null ? root : IdeBridge.managedRoot(project, null);
    }

    private static void review(Project project, VirtualFile root, ProcessOutput result, Runnable resumeRun) {
        if (result.getExitCode() != 0 && result.getExitCode() != 3) {
            showResult(project, result);
            return;
        }
        SyncPlan plan;
        try {
            var json = JsonParser.parseString(result.getStdout()).getAsJsonObject();
            var providerOrder = new ArrayList<String>();
            for (JsonElement provider : json.getAsJsonArray("providerOrder")) {
                providerOrder.add(provider.getAsString());
            }
            var build = json.get("projectBuild");
            plan = new SyncPlan(json.get("id").getAsString(), json.get("mode").getAsString(),
                json.get("summary").getAsString(),
                json.get("count").getAsInt(), json.get("conflicts").getAsBoolean(),
                json.get("blocked").getAsBoolean(), json.get("missingProvider").getAsBoolean(),
                providerOrder, build.isJsonNull() ? null : build.getAsString());
        } catch (RuntimeException error) {
            IdeBridge.information(project, TITLE, "Could not read the sync plan. Check the installed hs version.");
            return;
        }
        if (resumeRun != null && plan.count() == 0) {
            resumeRun.run();
            return;
        }
        var details = new StringBuilder(plan.summary());
        if (plan.conflicts()) details.append("\n\nResolve the conflicts before applying.");
        if (plan.missingProvider()) details.append("\n\nAdd a provider in human.manage and preview again.");
        if (!plan.providerOrder().isEmpty()) {
            details.append("\n\nProviders in human.manage: ").append(String.join(", ", plan.providerOrder()));
            if (resumeRun != null) {
                details.append("\n\nSync & Run sends the affected members and relevant context to an agent, then checks the translation.");
            }
        }
        if (plan.build() != null) {
            details.append("\n\nApply also authorizes offline ").append(plan.build()).append(" build and tests.");
        }
        boolean canApply = plan.count() > 0 && !plan.conflicts() && !plan.blocked() && !plan.missingProvider();
        String applyLabel = resumeRun == null ? "Apply" : "Sync & Run";
        if (!new SyncDialog(project, details.toString(), canApply ? applyLabel : null).showAndGet() || !canApply) return;

        var args = new ArrayList<>(List.of("sync", plan.mode(), "--config", "--apply", "--plan", plan.id()));
        if (plan.build() != null) args.add("--allow-project-build");
        execute(project, root, args, 0, applied -> {
            root.refresh(true, true);
            if (applied.getExitCode() == 0 && resumeRun != null) {
                resumeRun.run();
            } else {
                showResult(project, applied);
            }
        });
    }

    private static void execute(Project project, VirtualFile root, List<String> arguments, int timeout,
            Consumer<ProcessOutput> onResult) {
        new Task.Backgroundable(project, TITLE, true) {
            @Override
            public void run(@NotNull ProgressIndicator indicator) {
                indicator.setIndeterminate(true);
                if (IdeBridge.managedRoot(project, root) == null) return;
                if (IdeBridge.hasUnsavedFiles(root)) {
                    IdeBridge.onEdt(project, () -> IdeBridge.information(project, TITLE,
                        "Project files changed. Save and preview again."));
                    return;
                }
                try {
                    ProcessOutput result = new CapturingProcessHandler(IdeBridge.command(root, arguments.toArray(String[]::new)))
                        .runProcessWithProgressIndicator(indicator, timeout, true);
                    if (result.isCancelled()) return;
                    IdeBridge.onEdt(project, () -> {
                        if (result.isTimeout()) {
                            IdeBridge.information(project, TITLE, "The HumanScript CLI timed out.");
                        } else {
                            onResult.accept(result);
                        }
                    });
                } catch (ExecutionException error) {
                    IdeBridge.onEdt(project, () -> IdeBridge.information(project, TITLE,
                        "Could not start hs. Check HS_EXECUTABLE or IntelliJ's PATH."));
                }
            }
        }.queue();
    }

    private static void showResult(Project project, ProcessOutput result) {
        String report = "hs exit " + result.getExitCode() + "\n\n"
            + (result.getStderr() + "\n" + result.getStdout()).strip();
        new SyncDialog(project, report, null).show();
    }

    private record SyncPlan(String id, String mode, String summary, int count, boolean conflicts, boolean blocked,
                            boolean missingProvider, List<String> providerOrder, String build) {}

    private static final class SyncDialog extends DialogWrapper {
        private final String details;
        private final boolean canApply;

        private SyncDialog(Project project, String details, String applyLabel) {
            super(project);
            this.details = details;
            this.canApply = applyLabel != null;
            setTitle(TITLE);
            setOKButtonText(canApply ? applyLabel : "Close");
            init();
        }

        @Override
        protected javax.swing.Action[] createActions() {
            return canApply ? super.createActions() : new javax.swing.Action[] { getOKAction() };
        }

        @Override
        protected @NotNull JComponent createCenterPanel() {
            var text = new JBTextArea(details, 16, 74);
            text.setEditable(false);
            text.setLineWrap(true);
            text.setWrapStyleWord(true);
            text.setCaretPosition(0);
            return new JBScrollPane(text);
        }
    }
}
