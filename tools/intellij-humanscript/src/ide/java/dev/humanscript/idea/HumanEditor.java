package dev.humanscript.idea;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.codeInsight.AutoPopupController;
import com.intellij.codeInsight.editorActions.TypedHandlerDelegate;
import com.intellij.codeInsight.lookup.AutoCompletionPolicy;
import com.intellij.codeInsight.completion.CompletionContributor;
import com.intellij.codeInsight.completion.CompletionUtil;
import com.intellij.codeInsight.completion.InsertionContext;
import com.intellij.codeInsight.completion.OffsetMap;
import com.intellij.codeInsight.completion.CompletionParameters;
import com.intellij.codeInsight.completion.CompletionResultSet;
import com.intellij.codeInsight.intention.IntentionAction;
import com.intellij.codeInsight.lookup.Lookup;
import com.intellij.codeInsight.lookup.LookupElement;
import com.intellij.codeInsight.lookup.LookupElementBuilder;
import com.intellij.codeInsight.lookup.LookupManager;
import com.intellij.codeInsight.template.TemplateManager;
import com.intellij.execution.ExecutionException;
import com.intellij.execution.process.CapturingProcessHandler;
import com.intellij.icons.AllIcons;
import com.intellij.lang.annotation.AnnotationHolder;
import com.intellij.lang.annotation.ExternalAnnotator;
import com.intellij.lang.annotation.HighlightSeverity;
import com.intellij.openapi.actionSystem.DataContext;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.command.WriteCommandAction;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Caret;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.actionSystem.EditorActionHandler;
import com.intellij.openapi.editor.colors.EditorColorsManager;
import com.intellij.openapi.editor.colors.TextAttributesKey;
import com.intellij.openapi.editor.event.DocumentEvent;
import com.intellij.openapi.editor.event.DocumentListener;
import com.intellij.openapi.editor.event.EditorFactoryEvent;
import com.intellij.openapi.editor.event.EditorFactoryListener;
import com.intellij.openapi.editor.ex.EditorEx;
import com.intellij.openapi.editor.markup.TextAttributes;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.progress.ProgressManager;
import com.intellij.openapi.project.DumbAware;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.Key;
import com.intellij.openapi.util.TextRange;
import com.intellij.openapi.vfs.VfsUtilCore;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.psi.PsiFile;
import com.intellij.psi.JavaTokenType;
import com.intellij.psi.JavaDocTokenType;
import com.intellij.psi.tree.IElementType;
import com.intellij.ui.ColorUtil;
import com.intellij.ide.highlighter.JavaHighlightingColors;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.awt.Color;
import java.awt.Font;
import java.awt.event.InputMethodEvent;
import java.awt.event.InputMethodListener;
import java.util.Set;
import java.util.stream.Collectors;
import javax.swing.Icon;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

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
                if ("missingImport".equals(span.get("type").getAsString())) {
                    String name = span.get("name").getAsString();
                    var edit = span.getAsJsonObject("edit");
                    holder.newAnnotation(HighlightSeverity.WEAK_WARNING, "Missing import for " + name)
                        .range(new TextRange(start, end))
                        .withFix(new ImportClass(name, result.snapshot.text, edit.get("offset").getAsInt(),
                            edit.get("newText").getAsString()))
                        .create();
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

    private record ImportClass(String name, String source, int offset, String importText)
            implements IntentionAction, DumbAware {
        @Override public @NotNull String getText() { return "Import class '" + name + "'"; }
        @Override public @NotNull String getFamilyName() { return "Import HumanScript class"; }
        @Override public boolean isAvailable(@NotNull Project project, Editor editor, PsiFile file) {
            return editor != null && file != null && file.isValid() && editor.getDocument().isWritable()
                && source.contentEquals(editor.getDocument().getCharsSequence());
        }
        @Override public void invoke(@NotNull Project project, Editor editor, PsiFile file) {
            if (isAvailable(project, editor, file)) editor.getDocument().insertString(offset, importText);
        }
        @Override public boolean startInWriteAction() { return true; }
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
        private static final java.util.regex.Pattern TYPE_CONTEXT =
            java.util.regex.Pattern.compile("(?:^\\s*import|.*\\bnew)[ \\t]*");

        @Override public @NotNull Result checkAutoPopup(char character, @NotNull Project project,
                @NotNull Editor editor, @NotNull PsiFile file) {
            if (file.getFileType() == HumanFileType.INSTANCE
                && (character == '.' || Character.isJavaIdentifierPart(character)
                    || (character == ' ' && isTypeContext(editor.getDocument(), editor.getCaretModel().getOffset())))) {
                schedule(project, editor);
                return Result.STOP;
            }
            return Result.CONTINUE;
        }

        private static void schedule(Project project, Editor editor) {
            AutoPopupController.getInstance(project).scheduleAutoPopup(editor,
                position -> position.getFileType() == HumanFileType.INSTANCE);
        }

        private static boolean isTypeContext(Document document, int offset) {
            int lineStart = document.getLineStartOffset(document.getLineNumber(offset));
            return TYPE_CONTEXT.matcher(document.getCharsSequence()).region(lineStart, offset).matches();
        }

        @Override public @NotNull Result charTyped(char character, @NotNull Project project,
                @NotNull Editor editor, @NotNull PsiFile file) {
            if (character != ';' || file.getFileType() != HumanFileType.INSTANCE
                || editor.getCaretModel().getCaretCount() != 1) {
                return Result.CONTINUE;
            }
            Document document = editor.getDocument();
            int offset = editor.getCaretModel().getOffset();
            int line = document.getLineNumber(offset);
            int lineStart = document.getLineStartOffset(line);
            if (!document.getText(new TextRange(lineStart, offset)).contains("new")) {
                return Result.CONTINUE;
            }
            Snapshot snapshot = Snapshot.read(file, document.getText());
            if (snapshot == null) {
                return Result.CONTINUE;
            }
            long stamp = document.getModificationStamp();
            JsonObject position = new JsonObject();
            position.addProperty("line", line);
            position.addProperty("character", offset - lineStart);
            var application = ApplicationManager.getApplication();
            application.executeOnPooledThread(() -> {
                var edits = snapshot.query("constructorImports", position);
                if (edits.isEmpty()) return;
                var edit = edits.get(0).getAsJsonObject();
                var start = edit.getAsJsonObject("range").getAsJsonObject("start");
                application.invokeLater(() -> {
                    if (project.isDisposed() || editor.isDisposed() || !file.isValid() || !document.isWritable()
                        || document.getModificationStamp() != stamp) return;
                    int insertion = document.getLineStartOffset(start.get("line").getAsInt())
                        + start.get("character").getAsInt();
                    WriteCommandAction.runWriteCommandAction(project, "Import HumanScript Class", null,
                        () -> document.insertString(insertion, edit.get("newText").getAsString()), file);
                });
            });
            return Result.CONTINUE;
        }
    }

    public static final class InputMethodCompletion implements EditorFactoryListener {
        private static final Key<Composition> LISTENER = Key.create("humanscript.completion.inputMethod");

        private record Selection(PsiFile file, LookupElement item, int start, int end, CharSequence text) {}

        private record CommittedLookup(Selection selection, long committedAt) {}

        private static final class Composition implements InputMethodListener, DocumentListener {
            private final Editor editor;
            private boolean composing;
            private Selection selection;
            private CommittedLookup committed;

            Composition(Editor editor) {
                this.editor = editor;
            }

            @Override public void beforeDocumentChange(@NotNull DocumentEvent event) {
                if (!composing || selection != null || !editor.getContentComponent().isFocusOwner()) return;
                var lookup = LookupManager.getActiveLookup(editor);
                if (lookup != null && lookup.isCompletion() && lookup.getCurrentItem() != null
                    && lookup.getPsiFile() != null) {
                    // The replacement of composed text can close the lookup before the IME event reaches us.
                    selection = new Selection(lookup.getPsiFile(), lookup.getCurrentItem(), lookup.getLookupStart(),
                        editor.getCaretModel().getOffset(), editor.getDocument().getImmutableCharSequence());
                }
            }

            @Override public void inputMethodTextChanged(InputMethodEvent input) {
                var text = input.getText();
                int inserted = text == null ? 0 : text.getEndIndex() - text.getBeginIndex();
                composing = input.getCommittedCharacterCount() < inserted;
                committed = !composing && inserted > 0 && selection != null
                    ? new CommittedLookup(selection, System.nanoTime()) : null;
                selection = null;
                if (text != null) {
                    // IntelliJ writes composed text directly, bypassing its typed handlers.
                    ApplicationManager.getApplication().invokeLater(() -> completeInputMethodText(editor));
                }
            }

            @Override public void caretPositionChanged(InputMethodEvent input) {}
        }

        @Override public void editorCreated(@NotNull EditorFactoryEvent event) {
            Editor editor = event.getEditor();
            if (editor.isViewer() || editor.getProject() == null) return;
            VirtualFile file = FileDocumentManager.getInstance().getFile(editor.getDocument());
            if (file == null || file.getFileType() != HumanFileType.INSTANCE) return;
            Composition listener = new Composition(editor);
            editor.putUserData(LISTENER, listener);
            editor.getContentComponent().addInputMethodListener(listener);
            editor.getDocument().addDocumentListener(listener);
        }

        @Override public void editorReleased(@NotNull EditorFactoryEvent event) {
            Editor editor = event.getEditor();
            Composition listener = editor.getUserData(LISTENER);
            if (listener != null) {
                editor.getContentComponent().removeInputMethodListener(listener);
                editor.getDocument().removeDocumentListener(listener);
                editor.putUserData(LISTENER, null);
            }
        }

        private static void completeInputMethodText(Editor editor) {
            Project project = editor.getProject();
            if (project == null || project.isDisposed() || editor.isDisposed()
                || !editor.getContentComponent().isFocusOwner() || editor.getCaretModel().getCaretCount() != 1
                || LookupManager.getActiveLookup(editor) != null) return;
            Document document = editor.getDocument();
            int offset = editor.getCaretModel().getOffset();
            if (offset == 0) return;
            char previous = document.getCharsSequence().charAt(offset - 1);
            if (Character.isJavaIdentifierPart(previous) || previous == '.'
                || (previous == ' ' && AutoPopup.isTypeContext(document, offset))) {
                AutoPopup.schedule(project, editor);
            }
        }

        private static boolean acceptCommittedLookup(Editor editor, Caret caret, Project project) {
            Composition composition = editor.getUserData(LISTENER);
            if (composition == null || composition.committed == null) return false;
            CommittedLookup committed = composition.committed;
            composition.committed = null;
            Selection selection = committed.selection();
            Document document = editor.getDocument();
            if (System.nanoTime() - committed.committedAt() > 1_000_000_000L
                || !selection.file().isValid() || selection.start() > selection.end()
                || caret.getOffset() != selection.end()
                || CharSequence.compare(document.getCharsSequence(), selection.text()) != 0) return false;
            int end = selection.end();
            CharSequence text = document.getCharsSequence();
            while (end < text.length() && Character.isJavaIdentifierPart(text.charAt(end))) end++;
            int replacementEnd = end;
            var lookup = LookupManager.getActiveLookup(editor);
            if (lookup != null) lookup.hideLookup(false);
            WriteCommandAction.runWriteCommandAction(project, "Complete HumanScript", null, () -> {
                document.deleteString(selection.start(), replacementEnd);
                OffsetMap offsets = new OffsetMap(document);
                try {
                    var context = new InsertionContext(offsets, Lookup.REPLACE_SELECT_CHAR,
                        new LookupElement[]{selection.item()}, selection.file(), editor, false);
                    CompletionUtil.emulateInsertion(selection.item(), selection.start(), context);
                } finally {
                    offsets.dispose();
                }
            }, selection.file());
            return true;
        }
    }

    public static final class Completion extends CompletionContributor implements DumbAware {
        private static final Set<String> KEYWORDS = loadKeywords();

        @Override public void fillCompletionVariants(@NotNull CompletionParameters parameters, @NotNull CompletionResultSet result) {
            var token = parameters.getPosition().getNode().getElementType();
            if (isLiteralOrComment(token)) return;
            Editor editor = parameters.getEditor();
            Document document = editor.getDocument();
            int offset = editor.getCaretModel().getOffset();
            CharSequence text = document.getCharsSequence();
            int prefixStart = identifierStart(text, offset);
            String prefix = text.subSequence(prefixStart, offset).toString();
            CompletionResultSet matches = result.withPrefixMatcher(prefix);
            boolean memberAccess = prefixStart > 0 && text.charAt(prefixStart - 1) == '.';
            if (!memberAccess && !AutoPopup.isTypeContext(document, prefixStart)) {
                for (String keyword : KEYWORDS) {
                    matches.addElement(AutoCompletionPolicy.NEVER_AUTOCOMPLETE.applyPolicy(
                        LookupElementBuilder.create(keyword).bold().withTailText("  HumanScript", true)));
                }
                if (parameters.isAutoPopup() && !prefix.isEmpty() && Character.isLowerCase(prefix.charAt(0))
                    && KEYWORDS.stream().anyMatch(keyword -> keyword.startsWith(prefix))) {
                    return;
                }
            }
            Snapshot snapshot = Snapshot.read(parameters.getOriginalFile(), document.getText());
            if (snapshot == null) {
                return;
            }
            int line = document.getLineNumber(offset);
            JsonObject position = new JsonObject();
            position.addProperty("line", line);
            position.addProperty("character", offset - document.getLineStartOffset(line));
            for (var element : snapshot.query("completion", position)) {
                JsonObject item = element.getAsJsonObject();
                int kind = item.get("kind").getAsInt();
                if (kind == 14) continue; // Built-in keywords are available without a CLI round trip.
                String label = item.get("label").getAsString();
                String insertionText = item.has("insertText") ? item.get("insertText").getAsString() : label;
                LookupElementBuilder lookup = LookupElementBuilder.create(insertionText).withIcon(icon(kind));
                if (item.has("detail")) {
                    lookup = lookup.withTailText("  " + item.get("detail").getAsString(), true);
                }
                int importOffset = -1;
                String importText = null;
                if (item.has("additionalTextEdits")) {
                    JsonObject edit = item.getAsJsonArray("additionalTextEdits").get(0).getAsJsonObject();
                    JsonObject start = edit.getAsJsonObject("range").getAsJsonObject("start");
                    importOffset = document.getLineStartOffset(start.get("line").getAsInt()) + start.get("character").getAsInt();
                    importText = edit.get("newText").getAsString();
                }
                boolean parentheses = insertionText.endsWith("()");
                boolean terminator = insertionText.endsWith(";");
                if (importText != null || parentheses || terminator) {
                    int insertionOffset = importOffset;
                    String newText = importText;
                    String previousHeader = insertionOffset < 0 ? null : snapshot.text.substring(0, insertionOffset);
                    lookup = lookup.withInsertHandler((context, selected) -> {
                        Document current = context.getDocument();
                        if (parentheses) {
                            if (context.getCompletionChar() == '(') context.setAddCompletionChar(false);
                            context.getEditor().getCaretModel().moveToOffset(context.getTailOffset() - 1);
                        }
                        if (terminator && context.getCompletionChar() == ';') context.setAddCompletionChar(false);
                        if (newText != null && insertionOffset <= context.getStartOffset()
                            && current.getText(new TextRange(0, insertionOffset)).equals(previousHeader)
                            && !current.getText().startsWith(newText, insertionOffset)) {
                            current.insertString(insertionOffset, newText);
                        }
                    });
                }
                matches.addElement(AutoCompletionPolicy.NEVER_AUTOCOMPLETE.applyPolicy(lookup));
            }
        }

        private static Set<String> loadKeywords() {
            try (var reader = new InputStreamReader(
                    HumanEditor.class.getResourceAsStream("/editor-keywords.json"), StandardCharsets.UTF_8)) {
                return JsonParser.parseReader(reader).getAsJsonArray().asList().stream()
                    .map(JsonElement::getAsString).collect(Collectors.toUnmodifiableSet());
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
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

    /** Allows a keyword to be accepted while IntelliJ opens its completion popup. */
    public static final class KeywordTab extends EditorActionHandler {
        private final EditorActionHandler original;

        public KeywordTab(EditorActionHandler original) {
            this.original = original;
        }

        @Override protected boolean isEnabledForCaret(@NotNull Editor editor, @NotNull Caret caret,
                @NotNull DataContext context) {
            return original.isEnabled(editor, caret, context);
        }

        @Override protected void doExecute(@NotNull Editor editor, @Nullable Caret caret,
                @NotNull DataContext context) {
            Project project = editor.getProject();
            var lookup = LookupManager.getActiveLookup(editor);
            Caret current = caret == null ? editor.getCaretModel().getPrimaryCaret() : caret;
            if (project != null && editor instanceof EditorEx editorEx && editorEx.getVirtualFile() != null
                && editorEx.getVirtualFile().getFileType() == HumanFileType.INSTANCE
                && (lookup == null || lookup.getCurrentItem() == null)
                && TemplateManager.getInstance(project).getActiveTemplate(editor) == null
                && editor.getCaretModel().getCaretCount() == 1
                && !editor.isViewer() && !current.hasSelection() && editor.getDocument().isWritable()) {
                if (InputMethodCompletion.acceptCommittedLookup(editor, current, project)) return;
                Document document = editor.getDocument();
                CharSequence text = document.getCharsSequence();
                int offset = current.getOffset();
                int start = identifierStart(text, offset);
                if (offset - start >= 2 && Character.isLowerCase(text.charAt(start))
                    && (start == 0 || text.charAt(start - 1) != '.')
                    && (offset == text.length() || !Character.isJavaIdentifierPart(text.charAt(offset)))
                    && !isLiteralOrComment(editorEx.getHighlighter().createIterator(start).getTokenType())) {
                    String prefix = text.subSequence(start, offset).toString();
                    var keywords = Completion.KEYWORDS.stream().filter(keyword -> keyword.startsWith(prefix)).toList();
                    // Prefer the primitive type when "in" also matches "interface".
                    String keyword = keywords.size() == 1 ? keywords.getFirst() : prefix.equals("in") ? "int" : prefix;
                    if (!prefix.equals(keyword) && !Completion.KEYWORDS.contains(prefix)) {
                        if (lookup != null) lookup.hideLookup(false);
                        ApplicationManager.getApplication().runWriteAction(() -> document.replaceString(start, offset, keyword));
                        current.moveToOffset(start + keyword.length());
                        return;
                    }
                }
            }
            original.execute(editor, caret, context);
        }
    }

    private static int identifierStart(CharSequence text, int offset) {
        while (offset > 0 && Character.isJavaIdentifierPart(text.charAt(offset - 1))) offset--;
        return offset;
    }

    private static boolean isLiteralOrComment(IElementType token) {
        return token == JavaTokenType.STRING_LITERAL || token == JavaTokenType.CHARACTER_LITERAL
            || token == JavaTokenType.TEXT_BLOCK_LITERAL || token == JavaTokenType.END_OF_LINE_COMMENT
            || token == JavaTokenType.C_STYLE_COMMENT
            || JavaDocTokenType.ALL_JAVADOC_TOKENS.contains(token);
    }
}
