package dev.humanscript.idea;

/** A static Step or member-entry row, with an optional link to native source. */
public record StepRow(String label, SourceLink link) {
    @Override
    public String toString() {
        return label;
    }
}
