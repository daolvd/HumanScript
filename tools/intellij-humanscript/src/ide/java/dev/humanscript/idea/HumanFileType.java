package dev.humanscript.idea;

import com.intellij.extapi.psi.ASTWrapperPsiElement;
import com.intellij.extapi.psi.PsiFileBase;
import com.intellij.ide.highlighter.JavaFileHighlighter;
import com.intellij.lang.ASTNode;
import com.intellij.lang.Language;
import com.intellij.lang.ParserDefinition;
import com.intellij.lexer.Lexer;
import com.intellij.openapi.fileTypes.LanguageFileType;
import com.intellij.openapi.fileTypes.SyntaxHighlighter;
import com.intellij.openapi.fileTypes.SyntaxHighlighterFactory;
import com.intellij.openapi.fileTypes.impl.FileTypeOverrider;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.IconLoader;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.psi.FileViewProvider;
import com.intellij.psi.JavaTokenType;
import com.intellij.psi.PsiElement;
import com.intellij.psi.PsiFile;
import com.intellij.psi.tree.IFileElementType;
import com.intellij.psi.tree.TokenSet;
import java.nio.file.Files;
import javax.swing.Icon;
import org.jetbrains.annotations.NotNull;

public final class HumanFileType extends LanguageFileType {
    private static final Language LANGUAGE = new Language("HumanScript") {};
    public static final HumanFileType INSTANCE = new HumanFileType();

    private HumanFileType() { super(LANGUAGE); }

    @Override public @NotNull String getName() { return "HumanScript"; }
    @Override public @NotNull String getDescription() { return "HumanScript source"; }
    @Override public @NotNull String getDefaultExtension() { return "hs"; }
    @Override public Icon getIcon() {
        return IconLoader.getIcon("/icons/humanscript-file.svg", HumanFileType.class);
    }

    static boolean isHumanRoot(VirtualFile directory) {
        if (directory == null || !directory.isDirectory() || !directory.isInLocalFileSystem()
                || !"human".equals(directory.getName()) || directory.getParent() == null) {
            return false;
        }
        // File-type queries can run on the EDT, where loading VFS children is forbidden.
        return Files.isRegularFile(directory.getParent().toNioPath().resolve("human.manage"));
    }

    public static final class Association implements FileTypeOverrider {
        @Override
        public LanguageFileType getOverriddenFileType(@NotNull VirtualFile file) {
            if (file.isDirectory() || !file.isInLocalFileSystem() || !"hs".equals(file.getExtension())) {
                return null;
            }
            for (VirtualFile dir = file.getParent(); dir != null; dir = dir.getParent()) {
                if (isHumanRoot(dir)) return INSTANCE;
            }
            return null;
        }
    }

    public static final class Highlighter extends SyntaxHighlighterFactory {
        @Override
        public @NotNull SyntaxHighlighter getSyntaxHighlighter(Project project, VirtualFile file) {
            return new JavaFileHighlighter();
        }
    }

    public static final class Parser implements ParserDefinition {
        private static final IFileElementType FILE = new IFileElementType(LANGUAGE);

        @Override public @NotNull Lexer createLexer(Project project) {
            return new JavaFileHighlighter().getHighlightingLexer();
        }

        @Override public @NotNull com.intellij.lang.PsiParser createParser(Project project) {
            return (root, builder) -> {
                var file = builder.mark();
                while (!builder.eof()) {
                    builder.advanceLexer();
                }
                file.done(root);
                return builder.getTreeBuilt();
            };
        }

        @Override public @NotNull IFileElementType getFileNodeType() { return FILE; }
        @Override public @NotNull TokenSet getCommentTokens() {
            return TokenSet.create(JavaTokenType.END_OF_LINE_COMMENT, JavaTokenType.C_STYLE_COMMENT);
        }
        @Override public @NotNull TokenSet getStringLiteralElements() {
            return TokenSet.create(JavaTokenType.STRING_LITERAL, JavaTokenType.CHARACTER_LITERAL, JavaTokenType.TEXT_BLOCK_LITERAL);
        }
        @Override public @NotNull PsiElement createElement(ASTNode node) { return new ASTWrapperPsiElement(node); }
        @Override public @NotNull PsiFile createFile(@NotNull FileViewProvider view) {
            return new PsiFileBase(view, LANGUAGE) {
                @Override public @NotNull HumanFileType getFileType() { return INSTANCE; }
            };
        }
    }
}
