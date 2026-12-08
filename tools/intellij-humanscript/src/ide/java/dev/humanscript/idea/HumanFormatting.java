package dev.humanscript.idea;

import com.google.gson.JsonObject;
import com.intellij.application.options.CodeStyle;
import com.intellij.codeInsight.editorActions.enter.EnterHandlerDelegateAdapter;
import com.intellij.formatting.FormattingContext;
import com.intellij.formatting.service.AsyncDocumentFormattingService;
import com.intellij.formatting.service.AsyncFormattingRequest;
import com.intellij.lang.BracePair;
import com.intellij.lang.PairedBraceMatcher;
import com.intellij.openapi.actionSystem.DataContext;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.ex.EditorEx;
import com.intellij.openapi.util.TextRange;
import com.intellij.psi.JavaTokenType;
import com.intellij.psi.PsiFile;
import com.intellij.psi.TokenType;
import com.intellij.psi.tree.IElementType;
import java.util.Set;
import org.jetbrains.annotations.NotNull;

public final class HumanFormatting extends AsyncDocumentFormattingService {
    @Override public boolean canFormat(@NotNull PsiFile file) {
        return file.getFileType() == HumanFileType.INSTANCE;
    }

    @Override public @NotNull Set<Feature> getFeatures() { return Set.of(); }
    @Override protected @NotNull String getName() { return "HumanScript"; }
    @Override protected @NotNull String getNotificationGroupId() { return "HumanScript Formatting"; }

    @Override protected void prepareForFormatting(@NotNull Document document, @NotNull FormattingContext context) {
        // The CLI formats the current buffer from stdin, so the IDE can leave it unsaved.
    }

    @Override protected FormattingTask createFormattingTask(@NotNull AsyncFormattingRequest request) {
        var file = request.getContext().getContainingFile();
        var snapshot = HumanEditor.Snapshot.read(file, request.getDocumentText());
        if (snapshot == null) return null;
        var indent = request.getContext().getCodeStyleSettings().getIndentOptionsByFile(file);
        JsonObject options = new JsonObject();
        options.addProperty("tabSize", indent.TAB_SIZE);
        options.addProperty("indentSize", indent.INDENT_SIZE);
        options.addProperty("insertSpaces", !indent.USE_TAB_CHARACTER);
        return new FormattingTask() {
            private volatile boolean cancelled;

            @Override public void run() {
                var edits = snapshot.query("format", options);
                if (cancelled) return;
                var formatted = new StringBuilder(snapshot.text());
                for (int i = edits.size() - 1; i >= 0; i--) {
                    var edit = edits.get(i).getAsJsonObject();
                    int start = edit.get("off").getAsInt();
                    formatted.replace(start, start + edit.get("len").getAsInt(), edit.get("newText").getAsString());
                }
                request.onTextReady(formatted.toString());
            }

            @Override public boolean cancel() {
                cancelled = true;
                return true;
            }
        };
    }

    public static final class Braces implements PairedBraceMatcher {
        private static final BracePair[] PAIRS = {
            new BracePair(JavaTokenType.LBRACE, JavaTokenType.RBRACE, true),
            new BracePair(JavaTokenType.LPARENTH, JavaTokenType.RPARENTH, false),
            new BracePair(JavaTokenType.LBRACKET, JavaTokenType.RBRACKET, false)
        };

        @Override public BracePair @NotNull [] getPairs() { return PAIRS.clone(); }
        @Override public boolean isPairedBracesAllowedBeforeType(@NotNull IElementType left, IElementType context) {
            return context == null || context == TokenType.WHITE_SPACE || context == JavaTokenType.RBRACE
                || context == JavaTokenType.RPARENTH || context == JavaTokenType.RBRACKET
                || context == JavaTokenType.SEMICOLON || context == JavaTokenType.COMMA;
        }
        @Override public int getCodeConstructStart(PsiFile file, int offset) { return offset; }
    }

    public static final class Enter extends EnterHandlerDelegateAdapter {
        @Override public Result postProcessEnter(@NotNull PsiFile file, @NotNull Editor editor, @NotNull DataContext context) {
            if (file.getFileType() != HumanFileType.INSTANCE || !(editor instanceof EditorEx extended)) return Result.Continue;
            var doc = editor.getDocument();
            var caret = editor.getCaretModel();
            int line = doc.getLineNumber(caret.getOffset());
            if (line == 0) return Result.Continue;
            int previousStart = doc.getLineStartOffset(line - 1);
            int previousEnd = doc.getLineEndOffset(line - 1);
            if (previousEnd == previousStart) return Result.Continue;
            var iterator = extended.getHighlighter().createIterator(previousEnd - 1);
            if (iterator.atEnd() || iterator.getEnd() > previousEnd) return Result.Continue;
            while (!iterator.atEnd() && iterator.getStart() >= previousStart
                && (iterator.getTokenType() == TokenType.WHITE_SPACE || iterator.getTokenType() == JavaTokenType.END_OF_LINE_COMMENT)) {
                iterator.retreat();
            }
            var token = iterator.atEnd() || iterator.getEnd() <= previousStart ? null : iterator.getTokenType();
            var chars = doc.getCharsSequence();
            int previousIndentEnd = indentEnd(chars, previousStart, previousEnd);
            String previousIndent = chars.subSequence(previousStart, previousIndentEnd).toString();
            int start = doc.getLineStartOffset(line);
            int end = indentEnd(chars, start, doc.getLineEndOffset(line));
            var options = CodeStyle.getIndentOptions(file);
            String indent = previousIndent;
            if (token == JavaTokenType.LBRACE || token == JavaTokenType.LPARENTH || token == JavaTokenType.LBRACKET
                || token == JavaTokenType.COLON) {
                int columns = 0;
                int tabSize = Math.max(1, options.TAB_SIZE);
                for (int i = 0; i < previousIndent.length(); i++) {
                    columns += previousIndent.charAt(i) == '\t' ? tabSize - columns % tabSize : 1;
                }
                columns += options.INDENT_SIZE;
                int tabs = options.USE_TAB_CHARACTER ? columns / tabSize : 0;
                indent = "\t".repeat(tabs) + " ".repeat(columns - tabs * tabSize);
            }
            if (end < doc.getLineEndOffset(line) && (chars.charAt(end) == '}' || chars.charAt(end) == ')'
                || chars.charAt(end) == ']')) {
                return Result.Continue; // The platform's paired-brace Enter handler owns this case.
            }
            if (!doc.getText(new TextRange(start, end)).equals(indent)) doc.replaceString(start, end, indent);
            caret.moveToOffset(start + indent.length());
            return Result.Continue;
        }

        private static int indentEnd(CharSequence chars, int start, int end) {
            while (start < end && (chars.charAt(start) == ' ' || chars.charAt(start) == '\t')) start++;
            return start;
        }
    }
}
