# Validation results
- `python3 tools/validate_kit.py`: PASS — 8 JSON schemas, sample manager YAML, agent-result fixtures, 10 skill headers, source hashes and source-map references.
- `javac -g -d <temp> src/*.java` and `java -cp <temp> Main` in `examples/http-java`: PASS — OpenJDK 21, printed `HTTP fixture PASS`. Hand-authored native fixture uses fake HTTP; no network.
- Not tested: HumanScript parser, AI compiler, reverse/sync engine, native package resolver, LSP, DAP/JDI integration, plugin builds, Spring Boot/Rust/Go/Godot backends. These are specified, not implemented. The fixture map is intentionally unbound to a real debug build. Schemas are structural, not proof of semantic equivalence.
