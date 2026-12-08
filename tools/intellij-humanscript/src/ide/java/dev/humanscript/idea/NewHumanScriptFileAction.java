package dev.humanscript.idea;

import com.intellij.ide.IdeView;
import com.intellij.ide.actions.CreateFileFromTemplateAction;
import com.intellij.ide.actions.CreateFileFromTemplateDialog;
import com.intellij.openapi.actionSystem.DataContext;
import com.intellij.openapi.actionSystem.LangDataKeys;
import com.intellij.openapi.project.DumbAware;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.InputValidator;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.psi.PsiDirectory;
import com.intellij.psi.PsiFile;
import java.util.Arrays;
import java.util.regex.Pattern;
import org.jetbrains.annotations.NotNull;

public final class NewHumanScriptFileAction extends CreateFileFromTemplateAction implements DumbAware {
    private static final Pattern NAME = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*(?:\\.hs)?");

    public NewHumanScriptFileAction() {
        super("HumanScript File", "Create a HumanScript source file", HumanFileType.INSTANCE.getIcon());
    }

    @Override
    protected boolean isAvailable(@NotNull DataContext context) {
        if (!super.isAvailable(context)) return false;
        IdeView view = LangDataKeys.IDE_VIEW.getData(context);
        return view != null && Arrays.stream(view.getDirectories()).allMatch(dir -> inHumanSource(dir.getVirtualFile()));
    }

    private static boolean inHumanSource(VirtualFile directory) {
        for (VirtualFile parent = directory; parent != null; parent = parent.getParent()) {
            if (HumanFileType.isHumanRoot(parent)) return true;
        }
        return false;
    }

    @Override
    protected void buildDialog(@NotNull Project project, @NotNull PsiDirectory directory,
            @NotNull CreateFileFromTemplateDialog.Builder builder) {
        var icon = HumanFileType.INSTANCE.getIcon();
        builder.setTitle("New HumanScript File")
            .addKind("Class", icon, "HumanScript Class")
            .addKind("Interface", icon, "HumanScript Interface")
            .addKind("Empty File", icon, "HumanScript Empty File")
            .setValidator(new InputValidator() {
                @Override public boolean checkInput(String name) { return NAME.matcher(name).matches(); }
                @Override public boolean canClose(String name) { return checkInput(name); }
            });
    }

    @Override
    protected PsiFile createFile(String name, String template, PsiDirectory directory) {
        if (!inHumanSource(directory.getVirtualFile()) || !NAME.matcher(name).matches()) return null;
        String base = name.endsWith(".hs") ? name.substring(0, name.length() - 3) : name;
        return super.createFile(base, template, directory);
    }

    @Override
    protected String getActionName(PsiDirectory directory, @NotNull String name, @NotNull String template) {
        return "Create HumanScript file " + name;
    }
}
