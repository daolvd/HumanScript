package dev.humanscript.idea;

/** A source link at a zero-based editor position. */
public record SourceLink(String file, int line, int column) {}
