package dev.humanscript.idea;

import com.intellij.debugger.SourcePosition;
import com.intellij.debugger.engine.DebugProcessImpl;
import com.intellij.debugger.engine.JavaBreakpointHandler;
import com.intellij.debugger.engine.JavaBreakpointHandlerFactory;
import com.intellij.debugger.ui.breakpoints.Breakpoint;
import com.intellij.debugger.ui.breakpoints.JavaLineBreakpointType;
import com.intellij.debugger.ui.breakpoints.LineBreakpoint;
import com.intellij.execution.ExecutionException;
import com.intellij.execution.application.ApplicationConfiguration;
import com.intellij.openapi.application.ReadAction;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.psi.PsiManager;
import com.intellij.xdebugger.XDebuggerUtil;
import com.intellij.xdebugger.breakpoints.XBreakpoint;
import com.intellij.xdebugger.breakpoints.XLineBreakpoint;
import org.jetbrains.java.debugger.breakpoints.properties.JavaLineBreakpointProperties;

public final class HumanBreakpointHandlerFactory implements JavaBreakpointHandlerFactory {
    @Override
    public JavaBreakpointHandler createHandler(DebugProcessImpl process) {
        return new Handler(process);
    }

    private static final class Handler extends JavaBreakpointHandler {
        private static final HumanWorkflow WORKFLOW = new HumanWorkflow();

        Handler(DebugProcessImpl process) {
            super(HumanBreakpointType.class, process);
        }

        @Override
        @SuppressWarnings("rawtypes")
        public void registerBreakpoint(XBreakpoint point) {
            // Validate against the current accepted map even when IntelliJ cached a binding.
            if (point instanceof XLineBreakpoint<?> line) {
                var previous = point.getUserData(Breakpoint.DATA_KEY);
                if (previous != null) super.unregisterBreakpoint(point, true);
                var binding = createJavaBreakpoint(line);
                point.putUserData(Breakpoint.DATA_KEY, binding);
                if (binding != null) super.registerBreakpoint(point);
            }
        }

        @Override
        @SuppressWarnings("rawtypes")
        protected Breakpoint<?> createJavaBreakpoint(XBreakpoint point) {
            if (!(point instanceof XLineBreakpoint<?> line)) return null;
            var session = myProcess.getSession().getXDebugSession();
            if (session == null || !(session.getRunProfile() instanceof ApplicationConfiguration)) return null;
            var human = line.getSourcePosition();
            if (human == null) return null;
            Project project = myProcess.getProject();
            VirtualFile root = IdeBridge.managedRoot(project, human.getFile());
            if (root == null || !IdeBridge.isHumanFile(root, human.getFile())) return null;
            try {
                var map = DebugQueries.lookup("breakpoint", root, human.getFile(), human.getLine());
                SourceLink source = WORKFLOW.javaBreakpoint(map);
                MappedLine mapped = source == null ? null : ReadAction.compute(() -> bind(project, root, line, source));
                if (mapped != null) return mapped;
                session.setBreakpointInvalid(line, "No executable Java location on this HumanScript line.");
            } catch (ExecutionException | RuntimeException error) {
                session.setBreakpointInvalid(line, error instanceof ExecutionException ? error.getMessage()
                        : "Invalid HumanScript breakpoint response.");
            }
            return null;
        }

        private static MappedLine bind(Project project, VirtualFile root, XLineBreakpoint<?> breakpoint, SourceLink source) {
            VirtualFile target = IdeBridge.resolveSource(root, source);
            if (target == null || !target.isValid() || IdeBridge.hasUnsavedFiles(root)) return null;
            var psi = PsiManager.getInstance(project).findFile(target);
            var nativeType = XDebuggerUtil.getInstance().findBreakpointType(JavaLineBreakpointType.class);
            if (psi == null || nativeType == null || !nativeType.canPutAt(target, source.line(), project)) return null;
            return new MappedLine(project, breakpoint, SourcePosition.createFromLine(psi, source.line()), nativeType);
        }
    }

    private static final class MappedLine extends LineBreakpoint<JavaLineBreakpointProperties> {
        private final SourcePosition position;
        private final JavaLineBreakpointType type;

        MappedLine(Project project, XLineBreakpoint<?> breakpoint, SourcePosition position, JavaLineBreakpointType type) {
            super(project, breakpoint);
            this.position = position;
            this.type = type;
        }

        @Override
        public SourcePosition getSourcePosition() {
            return position;
        }

        @Override
        public int getLineIndex() {
            return position.getLine();
        }

        @Override
        protected VirtualFile getVirtualFile() {
            return position.getFile().getVirtualFile();
        }

        @Override
        public Document getDocument() {
            return FileDocumentManager.getInstance().getDocument(getVirtualFile());
        }

        @Override
        protected JavaLineBreakpointType getXBreakpointType() {
            return type;
        }
    }
}
