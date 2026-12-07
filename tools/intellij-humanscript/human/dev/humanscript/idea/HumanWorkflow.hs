/** Purpose: turn the current editor selection into HumanScript CLI and source navigation actions. */
class HumanWorkflow {
    purpose("Define the HumanScript workflow for the IntelliJ plugin.")

    public List<String> syncArguments(String operation) {
        purpose("Return the argument vector for an explicit sync settings action in the managed project.")
        For operation "get", return List.of("sync", "get").
        For "on", return List.of("sync", "set", "true").
        For "off", return List.of("sync", "set", "false").
        For "recommend", return List.of("sync", "recommend").
        Return an empty list for any other operation.
    }

    public List<String> locationArguments(String operation, String root, String file, int line, int column) {
        purpose("Request the CLI's read-only counterpart or Steps projection at a zero-based editor position.")
        If line or column is negative, return an empty list.
        For operation "counterpart", return these six arguments: "ide", "counterpart", root, file, the decimal line, and the decimal column.
        For either operation "steps" or "breakpoint", return these six arguments: "ide", "steps", root, file, the decimal line, and the decimal column.
        Return an empty list for an unknown operation. Keep root and file as separate unquoted arguments even if they contain spaces.
    }

    public List<SourceLink> counterpartLinks(JsonArray locations) {
        purpose("Preserve each LSP counterpart location and its zero-based position, in server order.")
        For each object in locations in array order, read its string uri and the integer line and character in its range.start object.
        Append a new SourceLink(uri, line, character). Return the list, which may be empty.
    }

    public List<StepRow> stepsForLine(JsonObject map) {
        purpose("List reviewed Steps for the selected line, with their declared inputs, outputs, effects, mapping quality and each native link.")
        Create an empty ArrayList of StepRow. Read the steps array from map.
        For every Step in array order, start the label with its id, " · ", description, then " [", operation, and "]".
        Append " · inputs: ", " · outputs: ", and " · effects: " each followed by its respective JSON array in compact JSON form.
        For every location of that Step, append " · " and its quality to the label.
        If that location has no native spans, append a StepRow with the label and a null link.
        Otherwise append one StepRow per native span in order. Append " · " followed by the span path, a colon and its one-based startLine to the label.
        Each span links to a new SourceLink using its path, startLine minus one, and startColumn minus one.
        If steps is empty, append one row per entries object, using its id followed by " · accepted member entry" as the label.
        An entry's native array holds path and one-based line. Its link uses that path, line minus one, and column zero.
        Return the rows. Values, failure status and execution order are absent because this is the static source map.
    }

    public SourceLink javaBreakpoint(JsonObject map) {
        purpose("Select the first mapped native location for a Java line breakpoint, with a member-entry fallback.")
        If the language in map differs from "java", return null.
        Visit the steps, then each Step's locations, then each location's native spans in their original order.
        Return the first native span with a path that ends in ".java" as a SourceLink(path, startLine minus one, startColumn minus one).
        If steps is empty, visit entries in order. The native array is path and one-based line.
        Return the first Java entry as a SourceLink with line minus one and column zero.
        Return null if there is no such location. A Step without a native mapping stays without a breakpoint.
    }
}
