package dev.humanscript.idea;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.ArrayList;
import java.util.List;

/** The accepted Java signatures for the workflows authored in human/. */
public class HumanWorkflow {
    public List<String> syncArguments(String operation) {
        return switch (operation) {
            case "get" -> List.of("sync", "get");
            case "on" -> List.of("sync", "set", "true");
            case "off" -> List.of("sync", "set", "false");
            case "recommend" -> List.of("sync", "recommend");
            case null, default -> List.of();
        };
    }

    public List<String> locationArguments(String operation, String root, String file, int line, int column) {
        if (line < 0 || column < 0) {
            return List.of();
        }
        if ("counterpart".equals(operation)) {
            return java.util.Arrays.asList("ide", "counterpart", root, file, String.valueOf(line), String.valueOf(column));
        }
        if ("frame".equals(operation)) {
            return java.util.Arrays.asList("ide", "frame", root, file, String.valueOf(line), String.valueOf(column));
        }
        if ("steps".equals(operation) || "breakpoint".equals(operation)) {
            return java.util.Arrays.asList("ide", "steps", root, file, String.valueOf(line), String.valueOf(column));
        }
        return List.of();
    }

    public List<SourceLink> counterpartLinks(JsonArray locations) {
        List<SourceLink> links = new ArrayList<>();
        for (JsonElement element : locations) {
            JsonObject location = element.getAsJsonObject();
            String uri = location.get("uri").getAsString();
            JsonObject start = location.getAsJsonObject("range").getAsJsonObject("start");
            links.add(new SourceLink(uri, start.get("line").getAsInt(), start.get("character").getAsInt()));
        }
        return links;
    }

    public List<StepRow> stepsForLine(JsonObject map) {
        List<StepRow> rows = new ArrayList<>();
        JsonArray steps = map.getAsJsonArray("steps");
        for (JsonElement stepElement : steps) {
            JsonObject step = stepElement.getAsJsonObject();
            String label = step.get("id").getAsString() + " · "
                    + step.get("description").getAsString() + " ["
                    + step.get("operation").getAsString() + "]"
                    + " · inputs: " + step.get("inputs")
                    + " · outputs: " + step.get("outputs")
                    + " · effects: " + step.get("effects");
            for (JsonElement locationElement : step.getAsJsonArray("locations")) {
                JsonObject location = locationElement.getAsJsonObject();
                String locationLabel = label + " · " + location.get("quality").getAsString();
                JsonArray spans = location.getAsJsonArray("native");
                if (spans.size() == 0) {
                    rows.add(new StepRow(locationLabel, null));
                } else {
                    for (JsonElement spanElement : spans) {
                        JsonObject span = spanElement.getAsJsonObject();
                        String path = span.get("path").getAsString();
                        int startLine = span.get("startLine").getAsInt();
                        int startColumn = span.get("startColumn").getAsInt();
                        rows.add(new StepRow(locationLabel + " · " + path + ":" + startLine,
                                new SourceLink(path, startLine - 1, startColumn - 1)));
                    }
                }
            }
        }
        if (steps.size() == 0) {
            for (JsonElement entryElement : map.getAsJsonArray("entries")) {
                JsonObject entry = entryElement.getAsJsonObject();
                String label = entry.get("id").getAsString() + " · accepted member entry";
                JsonArray nativeEntry = entry.getAsJsonArray("native");
                rows.add(new StepRow(label,
                        new SourceLink(nativeEntry.get(0).getAsString(), nativeEntry.get(1).getAsInt() - 1, 0)));
            }
        }
        return rows;
    }

    public SourceLink javaBreakpoint(JsonObject map) {
        JsonElement language = map.get("language");
        if (language == null || !language.isJsonPrimitive()
                || !language.getAsJsonPrimitive().isString() || !"java".equals(language.getAsString())) {
            return null;
        }

        JsonElement stepsValue = map.get("steps");
        JsonArray steps = stepsValue == null || stepsValue.isJsonNull()
                ? new JsonArray() : stepsValue.getAsJsonArray();
        for (JsonElement step : steps) {
            JsonElement locations = step.getAsJsonObject().get("locations");
            if (locations == null || locations.isJsonNull()) {
                continue;
            }
            for (JsonElement location : locations.getAsJsonArray()) {
                JsonElement spans = location.getAsJsonObject().get("native");
                if (spans == null || spans.isJsonNull()) {
                    continue;
                }
                for (JsonElement spanValue : spans.getAsJsonArray()) {
                    JsonObject span = spanValue.getAsJsonObject();
                    String path = span.get("path").getAsString();
                    if (path.endsWith(".java")) {
                        return new SourceLink(path, span.get("startLine").getAsInt() - 1,
                                span.get("startColumn").getAsInt() - 1);
                    }
                }
            }
        }

        if (steps.size() == 0) {
            JsonElement entries = map.get("entries");
            if (entries != null && !entries.isJsonNull()) {
                for (JsonElement entry : entries.getAsJsonArray()) {
                    JsonElement nativeValue = entry.getAsJsonObject().get("native");
                    if (nativeValue == null || nativeValue.isJsonNull()) {
                        continue;
                    }
                    JsonArray nativeTuple = nativeValue.getAsJsonArray();
                    if (nativeTuple.size() == 0) {
                        continue;
                    }
                    String path = nativeTuple.get(0).getAsString();
                    if (path.endsWith(".java")) {
                        return new SourceLink(path, nativeTuple.get(1).getAsInt() - 1, 0);
                    }
                }
            }
        }
        return null;
    }

    public List<DebugStep> debugSteps(JsonObject frame) {
        List<DebugStep> debugSteps = new ArrayList<>();
        for (JsonElement stepElement : frame.getAsJsonArray("steps")) {
            JsonObject step = stepElement.getAsJsonObject();
            JsonObject provenance = step.getAsJsonObject("provenance");
            SourceLink source = new SourceLink(
                    provenance.get("path").getAsString(),
                    provenance.get("startLine").getAsInt() - 1,
                    provenance.get("startColumn").getAsInt() - 1);

            List<SourceLink> sources = new ArrayList<>();
            for (JsonElement locationElement : step.getAsJsonArray("locations")) {
                JsonObject location = locationElement.getAsJsonObject();
                for (JsonElement spanElement : location.getAsJsonArray("native")) {
                    JsonObject span = spanElement.getAsJsonObject();
                    SourceLink link = new SourceLink(
                            span.get("path").getAsString(),
                            span.get("startLine").getAsInt() - 1,
                            span.get("startColumn").getAsInt() - 1);
                    if (!sources.contains(link)) {
                        sources.add(link);
                    }
                }
            }

            debugSteps.add(new DebugStep(
                    step.get("id").getAsString(),
                    step.get("description").getAsString(),
                    source,
                    sources));
        }
        return debugSteps;
    }
}
