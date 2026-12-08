package dev.humanscript.idea;

import com.intellij.openapi.actionSystem.ActionGroup;
import com.intellij.openapi.actionSystem.ActionUpdateThread;
import com.intellij.openapi.actionSystem.AnAction;
import com.intellij.openapi.actionSystem.AnActionEvent;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

public final class HumanActions extends ActionGroup {
    private final AnAction[] children = {
            action("Go to Counterpart", "counterpart"),
            action("Show Steps at Caret", "steps"),
            action("Add Java Breakpoint at Caret", "breakpoint"),
            action("Show Auto Sync Setting", "get"),
            action("Turn Auto Sync On", "on"),
            action("Turn Auto Sync Off", "off"),
            action("Recommend Sync", "recommend")
        };

    @Override
    public AnAction @NotNull [] getChildren(@Nullable AnActionEvent event) {
        return children.clone();
    }

    @Override
    public @NotNull ActionUpdateThread getActionUpdateThread() {
        return ActionUpdateThread.BGT;
    }

    static AnAction action(String title, String operation) {
        return new AnAction(title) {
            @Override
            public @NotNull ActionUpdateThread getActionUpdateThread() {
                return ActionUpdateThread.BGT;
            }

            @Override
            public void update(@NotNull AnActionEvent event) {
                event.getPresentation().setEnabled(IdeBridge.available(event, operation));
            }

            @Override
            public void actionPerformed(@NotNull AnActionEvent event) {
                IdeBridge.perform(event, operation, title);
            }
        };
    }
}
