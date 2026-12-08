package dev.humanscript.idea;

import com.intellij.execution.configurations.GeneralCommandLine;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.platform.lsp.api.LspServerDescriptor;
import com.intellij.platform.lsp.api.LspServerSupportProvider;
import com.intellij.platform.lsp.api.customization.LspCompletionSupport;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

public final class HumanLsp implements LspServerSupportProvider {
    @Override
    public void fileOpened(@NotNull Project project, @NotNull VirtualFile file, @NotNull LspServerStarter starter) {
        VirtualFile root = IdeBridge.managedRoot(project, file);
        if (root != null && IdeBridge.isHumanFile(root, file)) {
            starter.ensureServerStarted(new Descriptor(project, root));
        }
    }

    private static final class Descriptor extends LspServerDescriptor {
        private final VirtualFile root;

        private Descriptor(Project project, VirtualFile root) {
            super(project, "HumanScript", root);
            this.root = root;
        }

        @Override
        public boolean isSupportedFile(@NotNull VirtualFile file) {
            return root.equals(IdeBridge.managedRoot(getProject(), file)) && IdeBridge.isHumanFile(root, file);
        }

        @Override
        public @NotNull GeneralCommandLine createCommandLine() {
            return IdeBridge.command(root, "lsp");
        }

        @Override
        public @NotNull String getLanguageId(@NotNull VirtualFile file) {
            return "humanscript";
        }

        @Override
        public @Nullable LspCompletionSupport getLspCompletionSupport() {
            return null; // HumanEditor supplies completion from local keywords and the CLI index.
        }
    }
}
