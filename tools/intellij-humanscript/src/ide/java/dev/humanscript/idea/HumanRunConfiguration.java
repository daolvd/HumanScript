package dev.humanscript.idea;

import com.intellij.execution.ExecutionException;
import com.intellij.execution.Executor;
import com.intellij.execution.ProgramRunnerUtil;
import com.intellij.execution.actions.ConfigurationContext;
import com.intellij.execution.actions.LazyRunConfigurationProducer;
import com.intellij.execution.configurations.CommandLineState;
import com.intellij.execution.configurations.ConfigurationFactory;
import com.intellij.execution.configurations.ConfigurationTypeBase;
import com.intellij.execution.configurations.ConfigurationTypeUtil;
import com.intellij.execution.configurations.LocatableConfigurationBase;
import com.intellij.execution.configurations.RunConfiguration;
import com.intellij.execution.configurations.RunConfigurationOptions;
import com.intellij.execution.lineMarker.RunLineMarkerContributor;
import com.intellij.execution.process.ProcessEvent;
import com.intellij.execution.process.ProcessHandler;
import com.intellij.execution.process.ProcessHandlerFactory;
import com.intellij.execution.process.ProcessListener;
import com.intellij.execution.process.ProcessOutputTypes;
import com.intellij.execution.process.ProcessTerminatedListener;
import com.intellij.execution.runners.ExecutionEnvironment;
import com.intellij.icons.AllIcons;
import com.intellij.openapi.options.SettingsEditor;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.project.ProjectUtil;
import com.intellij.openapi.ui.LabeledComponent;
import com.intellij.openapi.util.Key;
import com.intellij.openapi.util.Ref;
import com.intellij.openapi.vfs.VfsUtilCore;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.psi.JavaTokenType;
import com.intellij.psi.PsiElement;
import com.intellij.psi.PsiFile;
import com.intellij.ui.components.JBTextField;
import java.util.regex.Pattern;
import javax.swing.JComponent;
import org.jdom.Element;
import org.jetbrains.annotations.NotNull;

public final class HumanRunConfiguration extends LocatableConfigurationBase<RunConfigurationOptions> {
    private static final String AUTH_DIAGNOSTIC = "hs: AUT001 ";
    private static final Pattern MAIN = Pattern.compile(
        "(?m)^[ \\t]*(?:(?:public|private|protected|static|final)\\s+)*(?:void\\s+)?"
            + "(main)\\s*\\([^(){}]*\\)\\s*(?:throws\\s+[^{};]+)?\\{"
    );
    private String sourceFile = "";

    private HumanRunConfiguration(Project project, ConfigurationFactory factory) {
        super(project, factory, "HumanScript");
    }

    @Override
    public void readExternal(@NotNull Element element) {
        super.readExternal(element);
        sourceFile = element.getAttributeValue("sourceFile", "");
    }

    @Override
    public void writeExternal(@NotNull Element element) {
        super.writeExternal(element);
        element.setAttribute("sourceFile", sourceFile);
    }

    @Override
    public @NotNull SettingsEditor<HumanRunConfiguration> getConfigurationEditor() {
        return new SettingsEditor<>() {
            private final JBTextField path = new JBTextField(32);

            @Override
            protected void resetEditorFrom(@NotNull HumanRunConfiguration configuration) {
                path.setText(configuration.sourceFile);
            }

            @Override
            protected void applyEditorTo(@NotNull HumanRunConfiguration configuration) {
                configuration.sourceFile = path.getText().trim();
            }

            @Override
            protected @NotNull JComponent createEditor() {
                return LabeledComponent.create(path, "HumanScript file (project-relative)");
            }
        };
    }

    @Override
    public @NotNull CommandLineState getState(@NotNull Executor executor, @NotNull ExecutionEnvironment environment) {
        return new CommandLineState(environment) {
            @Override
            protected @NotNull ProcessHandler startProcess() throws ExecutionException {
                Project project = getProject();
                VirtualFile base = ProjectUtil.guessProjectDir(project);
                VirtualFile file = base == null || sourceFile.isBlank() ? null : base.findFileByRelativePath(sourceFile);
                VirtualFile root = file == null ? null : IdeBridge.managedRoot(project, file);
                if (root == null || !IdeBridge.isHumanFile(root, file)) {
                    throw new ExecutionException("Choose a managed HumanScript file in a trusted project.");
                }
                if (IdeBridge.hasUnsavedFiles(root)) {
                    throw new ExecutionException("Save your changes before running " + file.getName() + ".");
                }
                String relative = VfsUtilCore.getRelativePath(file, root);
                ProcessHandler handler = ProcessHandlerFactory.getInstance().createColoredProcessHandler(
                    IdeBridge.command(root, "run", relative, "--require-current"));
                ProcessTerminatedListener.attach(handler);
                var settings = environment.getRunnerAndConfigurationSettings();
                if (settings != null) {
                    handler.addProcessListener(new ProcessListener() {
                        private final StringBuilder errorPrefix = new StringBuilder(AUTH_DIAGNOSTIC.length());
                        private boolean startedProgram;

                        @Override
                        public synchronized void onTextAvailable(@NotNull ProcessEvent event, @NotNull Key outputType) {
                            if (outputType == ProcessOutputTypes.STDOUT) startedProgram = true;
                            if (outputType != ProcessOutputTypes.STDERR) return;
                            var text = event.getText();
                            int remaining = AUTH_DIAGNOSTIC.length() - errorPrefix.length();
                            errorPrefix.append(text, 0, Math.min(remaining, text.length()));
                        }

                        @Override
                        public synchronized void processTerminated(@NotNull ProcessEvent event) {
                            if (startedProgram || event.getExitCode() != 6
                                    || !AUTH_DIAGNOSTIC.contentEquals(errorPrefix)) return;
                            IdeBridge.onEdt(project, () -> HumanSyncAction.reviewBeforeRun(project, root,
                                () -> ProgramRunnerUtil.executeConfiguration(settings, executor)));
                        }
                    });
                }
                return handler;
            }
        };
    }

    private static PsiElement entryPoint(PsiFile psi) {
        if (psi == null || psi.getFileType() != HumanFileType.INSTANCE) return null;
        var matches = MAIN.matcher(psi.getViewProvider().getContents());
        while (matches.find()) {
            PsiElement leaf = psi.findElementAt(matches.start(1));
            if (leaf != null && leaf.getNode().getElementType() == JavaTokenType.IDENTIFIER) return leaf;
        }
        return null;
    }

    public static final class Type extends ConfigurationTypeBase {
        public Type() {
            super("HumanScriptRun", "HumanScript", "Run a HumanScript entry point", HumanFileType.INSTANCE.getIcon());
            addFactory(new ConfigurationFactory(this) {
                @Override
                public @NotNull String getId() { return "HumanScript"; }

                @Override
                public @NotNull RunConfiguration createTemplateConfiguration(@NotNull Project project) {
                    return new HumanRunConfiguration(project, this);
                }
            });
        }
    }

    public static final class Producer extends LazyRunConfigurationProducer<HumanRunConfiguration> {
        @Override
        public @NotNull ConfigurationFactory getConfigurationFactory() {
            return ConfigurationTypeUtil.findConfigurationType(Type.class).getConfigurationFactories()[0];
        }

        @Override
        protected boolean setupConfigurationFromContext(@NotNull HumanRunConfiguration configuration,
                @NotNull ConfigurationContext context, @NotNull Ref<PsiElement> source) {
            PsiElement contextElement = context.getPsiLocation();
            PsiElement entry = contextElement == null ? null : entryPoint(contextElement.getContainingFile());
            if (entry == null) return false;
            VirtualFile file = entry.getContainingFile().getVirtualFile();
            String relative = projectPath(context, file);
            if (relative == null) return false;
            configuration.sourceFile = relative;
            configuration.setName(file.getName());
            source.set(entry);
            return true;
        }

        @Override
        public boolean isConfigurationFromContext(@NotNull HumanRunConfiguration configuration,
                @NotNull ConfigurationContext context) {
            PsiElement location = context.getPsiLocation();
            PsiFile psi = location == null ? null : location.getContainingFile();
            return entryPoint(psi) != null
                && configuration.sourceFile.equals(projectPath(context, psi.getVirtualFile()));
        }

        private static String projectPath(ConfigurationContext context, VirtualFile file) {
            Project project = context.getProject();
            VirtualFile root = file == null ? null : IdeBridge.managedRoot(project, file);
            VirtualFile base = ProjectUtil.guessProjectDir(project);
            return root == null || base == null ? null : VfsUtilCore.getRelativePath(file, base);
        }
    }

    public static final class Marker extends RunLineMarkerContributor {
        @Override
        public Info getInfo(@NotNull PsiElement element) {
            if (element.getNode().getElementType() != JavaTokenType.IDENTIFIER || !element.textMatches("main")) {
                return null;
            }
            PsiFile psi = element.getContainingFile();
            if (element != entryPoint(psi) || IdeBridge.managedRoot(psi.getProject(), psi.getVirtualFile()) == null) {
                return null;
            }
            return withExecutorActions(AllIcons.Actions.Execute);
        }
    }
}
