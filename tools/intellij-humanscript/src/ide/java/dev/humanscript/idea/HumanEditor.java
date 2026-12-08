package dev.humanscript.idea;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.codeInsight.AutoPopupController;
import com.intellij.codeInsight.editorActions.TypedHandlerDelegate;
import com.intellij.codeInsight.lookup.AutoCompletionPolicy;
import com.intellij.codeInsight.completion.CompletionContributor;
import com.intellij.codeInsight.completion.CompletionParameters;
import com.intellij.codeInsight.completion.CompletionResultSet;
import com.intellij.codeInsight.lookup.LookupElementBuilder;
import com.intellij.execution.ExecutionException;
import com.intellij.execution.process.CapturingProcessHandler;
import com.intellij.icons.AllIcons;
import com.intellij.lang.annotation.AnnotationHolder;
import com.intellij.lang.annotation.ExternalAnnotator;
import com.intellij.lang.annotation.HighlightSeverity;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.colors.EditorColorsManager;
import com.intellij.openapi.editor.colors.TextAttributesKey;
import com.intellij.openapi.editor.markup.TextAttributes;
import com.intellij.openapi.progress.ProgressManager;
import com.intellij.openapi.project.DumbAware;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.TextRange;
import com.intellij.openapi.vfs.VfsUtilCore;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.psi.PsiFile;
import com.intellij.psi.JavaTokenType;
import com.intellij.ui.ColorUtil;
import com.intellij.ide.highlighter.JavaHighlightingColors;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.awt.Color;
import java.awt.Font;
import javax.swing.Icon;
import org.jetbrains.annotations.NotNull;

public final class HumanEditor {
    private static final Logger LOG = Logger.getInstance(HumanEditor.class);
    private static final TextAttributesKey PROSE = TextAttributesKey.createTextAttributesKey("HUMANSCRIPT_PROSE");

    record Snapshot(VirtualFile root, String path, String text) {
        static Snapshot read(PsiFile file, String text) {
            VirtualFile source = file.getVirtualFile();
            VirtualFile root = IdeBridge.managedRoot(file.getProject(), source);
            if (root == null || !IdeBridge.isHumanFile(root, source)) {
                return null;
            }
            return new Snapshot(root, VfsUtilCore.getRelativePath(source, root), text);
        }

        JsonArray query(String operation, JsonObject arguments) {
            JsonObject input = new JsonObject();
            input.addProperty("operation", operation);
            input.addProperty("text", text);
            if (arguments != null) {
                input.add("format".equals(operation) ? "options" : "position", arguments);
            }
            CapturingProcessHandler process = null;
            try {
                process = new CapturingProcessHandler(IdeBridge.command(root, "ide", "editor", root.getPath(), path));
                try (var stdin = process.getProcessInput()) {
                    stdin.write(input.toString().getBytes(StandardCharsets.UTF_8));
                }
                var indicator = ProgressManager.getGlobalProgressIndicator();
                var output = indicator == null
                    ? process.runProcess(1800) : process.runProcessWithProgressIndicator(indicator, 1800);
                if (output.getExitCode() == 0 && !output.isTimeout() && !output.isCancelled()) {
                    return JsonParser.parseString(output.getStdout()).getAsJsonArray();
                }
            } catch (IOException | ExecutionException | IllegalArgumentException | IllegalStateException
                    | com.google.gson.JsonParseException error) {
                LOG.debug("HumanScript editor query failed", error);
            } finally {
                if (process != null && !process.isProcessTerminated()) {
                    process.destroyProcess();
                }
            }
            return new JsonArray();
        }
    }

    private record Highlights(Snapshot snapshot, JsonArray spans) {}

    public static final class Annotator extends ExternalAnnotator<Snapshot, Highlights> {
        @Override public Snapshot collectInformation(@NotNull PsiFile file) {
            return Snapshot.read(file, file.getText());
        }

        @Override public Highlights doAnnotate(Snapshot snapshot) {
            return new Highlights(snapshot, snapshot.query("highlights", null));
        }

        @Override public void apply(@NotNull PsiFile file, Highlights result, @NotNull AnnotationHolder holder) {
            if (!file.textMatches(result.snapshot.text)) {
                return;
            }
            for (var element : result.spans) {
                JsonObject span = element.getAsJsonObject();
                int start = span.get("off").getAsInt();
                int end = start + span.get("len").getAsInt();
                if (start < 0 || start >= end || end > file.getTextLength()) {
                    continue;
                }
                Style style = switch (span.get("type").getAsString()) {
                    case "class" -> new Style(JavaHighlightingColors.CLASS_NAME_ATTRIBUTES, 0x286f64, 0x59bdad);
                    case "method" -> {
                        boolean declaration = (span.get("mods").getAsInt() & 1) != 0;
                        yield new Style(declaration ? JavaHighlightingColors.METHOD_DECLARATION_ATTRIBUTES
                            : JavaHighlightingColors.METHOD_CALL_ATTRIBUTES, 0x765308, 0xe8bf6a);
                    }
                    case "property" -> new Style(JavaHighlightingColors.INSTANCE_FIELD_ATTRIBUTES, 0x753887, 0xbd93d4);
                    case "parameter" -> new Style(JavaHighlightingColors.PARAMETER_ATTRIBUTES, 0x265b90, 0x83b6e7);
                    case "variable" -> new Style(JavaHighlightingColors.LOCAL_VARIABLE_ATTRIBUTES, 0x356b28, 0xa9cf8e);
                    case "humanProse", "humanProseVerb" -> new Style(PROSE, 0x176151, 0xa7e4d2);
                    default -> null;
                };
                if (style != null) {
                    TextAttributes attributes = style.attributes();
                    if ("humanProseVerb".equals(span.get("type").getAsString())) {
                        attributes = attributes.clone();
                        attributes.setFontType(attributes.getFontType() | Font.BOLD);
                    }
                    holder.newSilentAnnotation(HighlightSeverity.INFORMATION)
                        .range(new TextRange(start, end)).enforcedTextAttributes(attributes).create();
                }
            }
        }
    }

    private record Style(TextAttributesKey key, int light, int dark) {
        TextAttributes attributes() {
            var scheme = EditorColorsManager.getInstance().getGlobalScheme();
            TextAttributes configured = scheme.getAttributes(key);
            Color foreground = configured == null ? null : configured.getForegroundColor();
            if (foreground != null && !foreground.equals(scheme.getDefaultForeground())) {
                return configured;
            }
            TextAttributes attributes = configured == null ? new TextAttributes() : configured.clone();
            attributes.setForegroundColor(new Color(ColorUtil.isDark(scheme.getDefaultBackground()) ? dark : light));
            return attributes;
        }
    }

    public static final class AutoPopup extends TypedHandlerDelegate {
        @Override public @NotNull Result checkAutoPopup(char character, @NotNull Project project,
                @NotNull Editor editor, @NotNull PsiFile file) {
            if (file.getFileType() == HumanFileType.INSTANCE
                && (character == '.' || Character.isJavaIdentifierPart(character))) {
                AutoPopupController.getInstance(project).scheduleAutoPopup(editor);
                return Result.STOP;
            }
            return Result.CONTINUE;
        }
    }

    public static final class Completion extends CompletionContributor implements DumbAware {
        @Override public void fillCompletionVariants(@NotNull CompletionParameters parameters, @NotNull CompletionResultSet result) {
            var token = parameters.getPosition().getNode().getElementType();
            if (token == JavaTokenType.STRING_LITERAL || token == JavaTokenType.CHARACTER_LITERAL
                || token == JavaTokenType.TEXT_BLOCK_LITERAL || token == JavaTokenType.END_OF_LINE_COMMENT
                || token == JavaTokenType.C_STYLE_COMMENT) {
                return;
            }
            Document document = parameters.getEditor().getDocument();
            Snapshot snapshot = Snapshot.read(parameters.getOriginalFile(), document.getText());
            if (snapshot == null) {
                return;
            }
            int offset = Math.min(parameters.getOffset(), document.getTextLength());
            int line = document.getLineNumber(offset);
            JsonObject position = new JsonObject();
            position.addProperty("line", line);
            position.addProperty("character", offset - document.getLineStartOffset(line));
            for (var element : snapshot.query("completion", position)) {
                JsonObject item = element.getAsJsonObject();
                LookupElementBuilder lookup = LookupElementBuilder.create(item.get("label").getAsString())
                    .withIcon(icon(item.get("kind").getAsInt()));
                if (item.has("detail")) {
                    lookup = lookup.withTailText("  " + item.get("detail").getAsString(), true);
                }
                if (item.has("additionalTextEdits")) {
                    JsonObject edit = item.getAsJsonArray("additionalTextEdits").get(0).getAsJsonObject();
                    JsonObject start = edit.getAsJsonObject("range").getAsJsonObject("start");
                    int insertionOffset = document.getLineStartOffset(start.get("line").getAsInt()) + start.get("character").getAsInt();
                    String previousHeader = snapshot.text.substring(0, insertionOffset);
                    String newText = edit.get("newText").getAsString();
                    lookup = lookup.withInsertHandler((context, selected) -> {
                        Document current = context.getDocument();
                        if (insertionOffset <= context.getStartOffset()
                            && current.getText(new TextRange(0, insertionOffset)).equals(previousHeader)
                            && !current.getText().startsWith(newText, insertionOffset)) {
                            current.insertString(insertionOffset, newText);
                        }
                    });
                }
                result.addElement(AutoCompletionPolicy.NEVER_AUTOCOMPLETE.applyPolicy(lookup));
            }
        }

        private static Icon icon(int kind) {
            return switch (kind) {
                case 2 -> AllIcons.Nodes.Method;
                case 5, 10 -> AllIcons.Nodes.Field;
                case 6 -> AllIcons.Nodes.Variable;
                case 7 -> AllIcons.Nodes.Class;
                case 8 -> AllIcons.Nodes.Interface;
                default -> AllIcons.Nodes.Tag;
            };
        }
    }
}
