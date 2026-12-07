package dev.humanscript.idea;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.util.List;

public final class WorkflowSmoke {
    public static void main(String[] args) {
        var workflow = new HumanWorkflow();
        equal(List.of("sync", "get"), workflow.syncArguments("get"));
        equal(List.of("sync", "set", "true"), workflow.syncArguments("on"));
        equal(List.of("sync", "set", "false"), workflow.syncArguments("off"));
        equal(List.of("sync", "recommend"), workflow.syncArguments("recommend"));
        equal(List.of(), workflow.syncArguments("invalid"));
        equal(List.of("ide", "counterpart", "/a folder", "human/Foo.hs", "1", "2"),
            workflow.locationArguments("counterpart", "/a folder", "human/Foo.hs", 1, 2));
        equal(List.of("ide", "steps", "/a folder", "human/Foo.hs", "0", "0"),
            workflow.locationArguments("breakpoint", "/a folder", "human/Foo.hs", 0, 0));
        equal(List.of("ide", "steps", "/a folder", "human/Foo.hs", "0", "0"),
            workflow.locationArguments("steps", "/a folder", "human/Foo.hs", 0, 0));
        equal(List.of(), workflow.locationArguments("steps", "/a folder", "human/Foo.hs", -1, 0));
        equal(List.of(), workflow.locationArguments("invalid", "/a folder", "human/Foo.hs", 0, 0));

        var counterparts = JsonParser.parseString("""
            [{"uri":"file:///tmp/Foo.java","range":{"start":{"line":4,"character":8}}},
             {"uri":"file:///tmp/Bar.java","range":{"start":{"line":6,"character":1}}}]
            """).getAsJsonArray();
        equal(List.of(new SourceLink("file:///tmp/Foo.java", 4, 8), new SourceLink("file:///tmp/Bar.java", 6, 1)),
            workflow.counterpartLinks(counterparts));

        JsonObject steps = map("""
            {"language":"java","entries":[],"steps":[
              {"id":"review","description":"Read value","operation":"read","inputs":["arg"],"outputs":["value"],
               "effects":[],"locations":[{"quality":"unobservable","native":[]}]},
              {"id":"check","description":"Validate value","operation":"branch","inputs":["value"],"outputs":[],
               "effects":["throw"],"locations":[{"quality":"exact","native":[
                 {"path":"src/Foo.java","startLine":7,"startColumn":9},
                 {"path":"src/Bar.java","startLine":9,"startColumn":1}]}]}
            ]}
            """);
        equal(List.of(
            new StepRow("review · Read value [read] · inputs: [\"arg\"] · outputs: [\"value\"] · effects: [] · unobservable", null),
            new StepRow("check · Validate value [branch] · inputs: [\"value\"] · outputs: [] · effects: [\"throw\"] · exact · src/Foo.java:7",
                new SourceLink("src/Foo.java", 6, 8)),
            new StepRow("check · Validate value [branch] · inputs: [\"value\"] · outputs: [] · effects: [\"throw\"] · exact · src/Bar.java:9",
                new SourceLink("src/Bar.java", 8, 0))
        ), workflow.stepsForLine(steps));
        equal(new SourceLink("src/Foo.java", 6, 8), workflow.javaBreakpoint(steps));

        var entry = map("""
            {"language":"java","steps":[],"entries":[{"id":"Foo.f/0","native":["src/Foo.java",3]}]}
            """);
        equal(List.of(new StepRow("Foo.f/0 · accepted member entry", new SourceLink("src/Foo.java", 2, 0))),
            workflow.stepsForLine(entry));
        equal(new SourceLink("src/Foo.java", 2, 0), workflow.javaBreakpoint(entry));
        steps.addProperty("language", "rust");
        equal(null, workflow.javaBreakpoint(steps));
        var empty = map("{\"language\":\"java\",\"steps\":[],\"entries\":[]}");
        equal(List.of(), workflow.stepsForLine(empty));
        equal(null, workflow.javaBreakpoint(empty));
        System.out.println("HumanWorkflow smoke tests passed");
    }

    private static JsonObject map(String json) {
        return JsonParser.parseString(json).getAsJsonObject();
    }

    private static void equal(Object expected, Object actual) {
        if (!java.util.Objects.equals(expected, actual)) {
            throw new AssertionError("Expected " + expected + ", got " + actual);
        }
    }
}
