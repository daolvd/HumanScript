package dev.humanscript.idea;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.execution.ExecutionException;
import com.intellij.execution.process.CapturingProcessHandler;
import com.intellij.openapi.vfs.VfsUtilCore;
import com.intellij.openapi.vfs.VirtualFile;

final class DebugQueries {
    private static final HumanWorkflow WORKFLOW = new HumanWorkflow();

    private DebugQueries() {}

    static JsonObject lookup(String operation, VirtualFile root, VirtualFile file, int line)
            throws ExecutionException {
        if (IdeBridge.hasUnsavedFiles(root)) {
            throw new ExecutionException("Save and sync the edited HumanScript before using its debug map.");
        }
        String relative = VfsUtilCore.getRelativePath(file, root);
        if (relative == null) throw new ExecutionException("Source is outside this managed project.");
        var arguments = WORKFLOW.locationArguments(operation, root.getPath(), relative, line, 0);
        var output = new CapturingProcessHandler(IdeBridge.command(root, arguments.toArray(String[]::new)))
                .runProcess(3_000, true);
        if (output.isTimeout()) throw new ExecutionException("HumanScript debug lookup timed out.");
        if (output.getExitCode() != 0) {
            String detail = output.getStderr().lines().findFirst().orElse("").trim();
            throw new ExecutionException("hs exit " + output.getExitCode() + (detail.isEmpty() ? "" : " · " + detail));
        }
        return JsonParser.parseString(output.getStdout()).getAsJsonObject();
    }

    static SourceLink currentSource(JsonObject frame) {
        JsonElement source = frame.get("currentSource");
        if (source != null && source.isJsonObject()) {
            JsonObject span = source.getAsJsonObject();
            return new SourceLink(span.get("path").getAsString(), span.get("startLine").getAsInt() - 1,
                    span.get("startColumn").getAsInt() - 1);
        }
        var entries = frame.getAsJsonArray("entries");
        if (entries.size() != 1) return null;
        var human = entries.get(0).getAsJsonObject().getAsJsonArray("human");
        return new SourceLink(human.get(0).getAsString(), human.get(1).getAsInt() - 1, 0);
    }
}
