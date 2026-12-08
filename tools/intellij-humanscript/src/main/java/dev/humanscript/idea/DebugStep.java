package dev.humanscript.idea;

import java.util.List;

/** A reviewed Step with a HumanScript location and optional Java drill-down. */
public record DebugStep(String id, String description, SourceLink source, List<SourceLink> nativeSources) {}
