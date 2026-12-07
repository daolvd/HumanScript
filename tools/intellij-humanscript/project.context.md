# HumanScript Kit for IntelliJ IDEA

The project complements the HumanScript CLI with IntelliJ actions. Author workflow behavior in `human/dev/humanscript/idea/HumanWorkflow.hs`. It maps to `src/main/java/dev/humanscript/idea/HumanWorkflow.java`; the accepted Java signatures are the translation boundary. IntelliJ SDK callbacks, trust checks, subprocess transport and presentation are native bindings in `IdeBridge.java`, `HumanActions.java` and `HumanLsp.java`. Their generated HumanScript mirrors are adopted native code and are outside this workflow change. Keep the initial sync limited to the five HumanWorkflow members. SourceLink and StepRow are Java records with the accepted constructors below.

## Contracts

- Gradle 9, Java 21 and IntelliJ 2025.3.2. Use only the JDK and the existing Gson types from the IntelliJ SDK in HumanWorkflow. Keep the package, signatures and dependencies. Implement behavior within the five methods.
- `new SourceLink(String file, int line, int column)` represents a path or file URI and a zero-based location. `new StepRow(String label, SourceLink link)` holds a label and an optional native link.
- `hs ide counterpart ROOT FILE LINE COLUMN` returns an LSP array of `{uri,range:{start:{line,character}}}` objects. Positions are zero-based. Preserve the CLI's order.
- `hs ide steps ROOT FILE LINE COLUMN` returns `{language,entries,steps}` for the selected line from a clean accepted snapshot. Entries have `id`, a `human` tuple, and a `native` tuple of relative path and one-based line. Steps have `id`, `description`, `operation`, `inputs`, `outputs`, `effects`, and `locations`. A location has a `quality` string and a `native` array. Native spans have `path`, `startLine`, and `startColumn`, both positions one-based. An unobservable location has no native spans. The endpoint validates source maps before projecting them. IntelliJ uses its own Java debugger for runtime observations.
- The bridge passes a command argument list directly to `hs`, which runs from the managed directory. A sync setting controls `human.manage`. Agent authorization remains an explicit CLI operation.
- On this draft the Java HumanWorkflow bodies are empty. Run a forward preview, review and apply it with the selected provider, then build the plugin for host testing. Native builds and tests require `--allow-project-build`.
