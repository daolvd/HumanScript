package dev.humanscript.idea;

import com.intellij.openapi.project.Project;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.xdebugger.breakpoints.XBreakpointType;
import com.intellij.xdebugger.breakpoints.XLineBreakpointType;
import java.util.EnumSet;
import org.jetbrains.java.debugger.breakpoints.properties.JavaLineBreakpointProperties;

public final class HumanBreakpointType extends XLineBreakpointType<JavaLineBreakpointProperties> {
    public HumanBreakpointType() {
        super("humanscript-line", "HumanScript Line Breakpoints");
    }

    @Override
    public boolean canPutAt(VirtualFile file, int line, Project project) {
        if (!"hs".equals(file.getExtension()) || line < 0) return false;
        var root = IdeBridge.managedRoot(project, file);
        return root != null && IdeBridge.isHumanFile(root, file);
    }

    @Override
    public JavaLineBreakpointProperties createBreakpointProperties(VirtualFile file, int line) {
        return new JavaLineBreakpointProperties();
    }

    @Override
    public JavaLineBreakpointProperties createProperties() {
        return new JavaLineBreakpointProperties();
    }

    @Override
    public EnumSet<XBreakpointType.StandardPanels> getVisibleStandardPanels() {
        return EnumSet.of(XBreakpointType.StandardPanels.SUSPEND_POLICY);
    }
}
