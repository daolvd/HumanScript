package dev.humanscript.idea;

import com.intellij.ide.projectView.PresentationData;
import com.intellij.ide.projectView.ProjectViewNode;
import com.intellij.ide.projectView.ProjectViewNodeDecorator;
import com.intellij.openapi.util.IconLoader;
import com.intellij.ui.JBColor;
import java.awt.Color;
import javax.swing.Icon;
import org.jetbrains.annotations.NotNull;

public final class HumanSourceFolder implements ProjectViewNodeDecorator {
    private static final Icon ICON = IconLoader.getIcon("/icons/humanscript-folder.svg", HumanSourceFolder.class);
    private static final Color FOREGROUND = new JBColor(0xAA326C, 0xF38CBE);

    @Override
    public void decorate(@NotNull ProjectViewNode<?> node, @NotNull PresentationData presentation) {
        if (HumanFileType.isHumanRoot(node.getVirtualFile())) {
            presentation.setIcon(ICON);
            presentation.setForcedTextForeground(FOREGROUND);
        }
    }
}
