package dev.humanscript.idea;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.ArrayList;
import java.util.List;

/** The accepted Java signatures for the workflows authored in human/. */
public class HumanWorkflow {
    public List<String> syncArguments(String operation) {
        return List.of();
    }

    public List<String> locationArguments(String operation, String root, String file, int line, int column) {
        return List.of();
    }

    public List<SourceLink> counterpartLinks(JsonArray locations) {
        return List.of();
    }

    public List<StepRow> stepsForLine(JsonObject map) {
        return List.of();
    }

    public SourceLink javaBreakpoint(JsonObject map) {
        return null;
    }
}
