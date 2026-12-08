package dev.humanscript.idea;

import com.intellij.debugger.engine.JavaDebugProcess;
import com.intellij.execution.ExecutionException;
import com.intellij.execution.application.ApplicationConfiguration;
import com.intellij.execution.ui.RunnerLayoutUi;
import com.intellij.execution.ui.layout.PlaceInGrid;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.fileEditor.OpenFileDescriptor;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.ui.ColoredListCellRenderer;
import com.intellij.ui.SimpleTextAttributes;
import com.intellij.ui.components.JBLabel;
import com.intellij.ui.components.JBList;
import com.intellij.ui.components.JBScrollPane;
import com.intellij.ui.content.Content;
import com.intellij.util.ui.JBUI;
import com.intellij.xdebugger.XDebugProcess;
import com.intellij.xdebugger.XDebugSession;
import com.intellij.xdebugger.XDebugSessionListener;
import com.intellij.xdebugger.XDebuggerManager;
import com.intellij.xdebugger.XDebuggerManagerListener;
import java.awt.BorderLayout;
import java.awt.FlowLayout;
import java.awt.event.KeyAdapter;
import java.awt.event.KeyEvent;
import java.awt.event.MouseAdapter;
import java.awt.event.MouseEvent;
import java.util.List;
import javax.swing.DefaultListModel;
import javax.swing.JButton;
import javax.swing.JList;
import javax.swing.JPanel;
import javax.swing.ListSelectionModel;

public final class HumanDebugPanel implements XDebuggerManagerListener {
    private static final String CONTENT_ID = "HumanScript.Debug";
    private static final HumanWorkflow WORKFLOW = new HumanWorkflow();

    @Override
    public void processStarted(XDebugProcess process) {
        var session = process.getSession();
        if (process instanceof JavaDebugProcess && session.getRunProfile() instanceof ApplicationConfiguration
                && IdeBridge.managedRoot(session.getProject(), null) != null) {
            IdeBridge.onEdt(session.getProject(), () -> install(session));
        }
    }

    private static void install(XDebugSession session) {
        var descriptor = session.getRunContentDescriptor();
        if (descriptor == null || session.isStopped()) return;
        RunnerLayoutUi layout = descriptor.getRunnerLayoutUi();
        if (layout == null || layout.isDisposed() || layout.findContent(CONTENT_ID) != null) return;
        Panel panel = new Panel(session, layout);
        panel.content = layout.createContent(CONTENT_ID, panel.component, "Human", null, panel.list);
        panel.content.setCloseable(false);
        layout.addContent(panel.content, 0, PlaceInGrid.center, false);
        session.addSessionListener(panel, panel.content);
        panel.refresh();
    }

    private static final class Panel implements XDebugSessionListener {
        private final XDebugSession session;
        private final Project project;
        private final RunnerLayoutUi layout;
        private final JPanel component = new JPanel(new BorderLayout());
        private final JBLabel status = new JBLabel();
        private final DefaultListModel<DebugStep> rows = new DefaultListModel<>();
        private final JBList<DebugStep> list = new JBList<>(rows);
        private final JButton drillDown = new JButton("Open Java Source");
        private final JButton chooser = new JButton("Steps…");
        private Content content;
        private VirtualFile root;
        private String currentStep;
        private int request;
        private boolean selectedOnPause;

        Panel(XDebugSession session, RunnerLayoutUi layout) {
            this.session = session;
            this.layout = layout;
            project = session.getProject();
            status.setBorder(JBUI.Borders.empty(6, 8));
            component.add(status, BorderLayout.NORTH);
            component.add(new JBScrollPane(list), BorderLayout.CENTER);
            JPanel footer = new JPanel(new FlowLayout(FlowLayout.LEADING));
            footer.add(chooser);
            footer.add(drillDown);
            component.add(footer, BorderLayout.SOUTH);
            list.setSelectionMode(ListSelectionModel.SINGLE_SELECTION);
            list.getAccessibleContext().setAccessibleName("HumanScript Steps");
            list.setCellRenderer(new ColoredListCellRenderer<DebugStep>() {
                @Override
                protected void customizeCellRenderer(JList<? extends DebugStep> component, DebugStep step,
                        int index, boolean selected, boolean hasFocus) {
                    append(step.description(), step.id().equals(currentStep)
                            ? SimpleTextAttributes.REGULAR_BOLD_ATTRIBUTES : SimpleTextAttributes.REGULAR_ATTRIBUTES);
                    append("  " + step.id(), SimpleTextAttributes.GRAYED_ATTRIBUTES);
                }
            });
            list.addListSelectionListener(event -> updateActions());
            list.addMouseListener(new MouseAdapter() {
                @Override
                public void mouseClicked(MouseEvent event) {
                    int index = list.locationToIndex(event.getPoint());
                    if (event.getButton() == MouseEvent.BUTTON1 && index >= 0
                            && list.getCellBounds(index, index).contains(event.getPoint())) {
                        openHuman(rows.get(index).source(), false);
                    }
                }
            });
            list.addKeyListener(new KeyAdapter() {
                @Override
                public void keyPressed(KeyEvent event) {
                    if (event.getKeyCode() == KeyEvent.VK_ENTER && list.getSelectedValue() != null) {
                        openHuman(list.getSelectedValue().source(), false);
                        event.consume();
                    }
                }
            });
            chooser.addActionListener(event -> IdeBridge.choose(project, "HumanScript Steps",
                    java.util.Collections.list(rows.elements()).stream().map(Choice::new).toList(),
                    choice -> openHuman(choice.step().source(), true)));
            drillDown.addActionListener(event -> {
                DebugStep step = list.getSelectedValue();
                if (step == null) return;
                List<SourceLink> links = step.nativeSources();
                if (links.size() == 1) IdeBridge.open(project, root, links.getFirst());
                if (links.size() > 1) {
                    IdeBridge.choose(project, "Open Java Source", links, link -> IdeBridge.open(project, root, link));
                }
            });
        }

        @Override
        public void sessionPaused() {
            IdeBridge.onEdt(project, this::refresh);
        }

        @Override
        public void stackFrameChanged(boolean isTopFrame) {
            IdeBridge.onEdt(project, this::refresh);
        }

        @Override
        public void beforeSessionResume() {
            IdeBridge.onEdt(project, () -> {
                request++;
                clear("Running");
            });
        }

        @Override
        public void sessionStopped() {
            IdeBridge.onEdt(project, () -> {
                request++;
                clear("Session ended");
            });
        }

        private void refresh() {
            int revision = ++request;
            var position = session.getCurrentPosition();
            if (layout.isDisposed() || session.isStopped()) return;
            if (!session.isSuspended() || position == null) {
                clear("Pause on a mapped HumanScript line to see its Steps.");
                return;
            }
            VirtualFile file = position.getFile();
            VirtualFile projectRoot = IdeBridge.managedRoot(project, file);
            if (projectRoot == null || !"java".equals(file.getExtension())) {
                clear("No HumanScript mapping for this frame.");
                return;
            }
            clear("Reading the accepted HumanScript map…");
            ApplicationManager.getApplication().executeOnPooledThread(() -> {
                try {
                    var frame = DebugQueries.lookup("frame", projectRoot, file, position.getLine());
                    List<DebugStep> steps = WORKFLOW.debugSteps(frame);
                    var current = frame.get("currentStep");
                    String stepId = current.isJsonNull() ? null : current.getAsString();
                    boolean shared = frame.get("sharedOrApproximate").getAsBoolean();
                    SourceLink source = DebugQueries.currentSource(frame);
                    IdeBridge.onEdt(project, () -> {
                        if (!isCurrent(revision)) return;
                        if (IdeBridge.hasUnsavedFiles(projectRoot)) {
                            clear("Save and sync the edited HumanScript.");
                            return;
                        }
                        root = projectRoot;
                        currentStep = stepId;
                        rows.addAll(steps);
                        status.setText(shared ? "Paused · shared or approximate mapping"
                                : stepId != null ? "Paused at " + stepId
                                : source != null ? "Paused at a mapped method entry"
                                : "No HumanScript mapping for this frame.");
                        if (stepId != null) {
                            steps.stream().filter(step -> step.id().equals(stepId)).findFirst()
                                    .ifPresent(step -> list.setSelectedValue(step, true));
                        }
                        updateActions();
                        if (!selectedOnPause && !steps.isEmpty()) {
                            layout.selectAndFocus(content, false, false);
                            selectedOnPause = true;
                        }
                        if (source != null) openHuman(source, false);
                    });
                } catch (ExecutionException | RuntimeException error) {
                    IdeBridge.onEdt(project, () -> {
                        if (isCurrent(revision)) {
                            clear(error instanceof ExecutionException ? error.getMessage() : "Invalid HumanScript frame response.");
                        }
                    });
                }
            });
        }

        private boolean isCurrent(int revision) {
            return revision == request && !layout.isDisposed() && session.isSuspended() && !session.isStopped()
                    && XDebuggerManager.getInstance(project).getCurrentSession() == session;
        }

        private void clear(String message) {
            status.setText(message);
            rows.clear();
            currentStep = null;
            root = null;
            updateActions();
        }

        private void updateActions() {
            chooser.setEnabled(!rows.isEmpty());
            DebugStep step = list.getSelectedValue();
            drillDown.setEnabled(step != null && !step.nativeSources().isEmpty());
        }

        private void openHuman(SourceLink source, boolean focus) {
            if (root == null || IdeBridge.hasUnsavedFiles(root)) return;
            VirtualFile file = IdeBridge.resolveSource(root, source);
            if (file != null && "hs".equals(file.getExtension())) {
                new OpenFileDescriptor(project, file, source.line(), source.column()).navigate(focus);
            }
        }
    }

    private record Choice(DebugStep step) {
        @Override
        public String toString() {
            return step.description() + " · " + step.id();
        }
    }
}
