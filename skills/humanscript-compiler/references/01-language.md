# 01 — Language specification

```text
import Redis;
/** Quản lý cache thông tin người dùng. */
class UserCache {
    void save(user) {
        Lưu user vào Redis theo user.id trong 300 giây.
    }
    Optional<User> get(long id) {
        return Lấy user từ Redis theo id.
    }
    boolean exists(id) {
        return Redis.exists(id)
    }
}
/** Khởi chạy ứng dụng. */
class Main {
    main {
        Khởi chạy SpringBoot.
    }
}
```
Imports are project symbols or lib aliases, not Java package names by default. Examples assume the corresponding library contracts and User exist. Missing cache-miss or failure contract is an error, not an implicit null. `main` is unique per executable module; library modules may omit it. Parameters are explicit names; omission of parentheses means zero args; no implicit caller variable capture. Return type is mandatory (void included); `return` with a value exits the function, bare `return` exits void. Constructor optional later. Field visibility private and function visibility public by default (proposed; enforce target). Optional semicolons at unambiguous newline or before closing brace. UTF-8, case-sensitive names, Unicode prose.

## Grammar sketch (EBNF, not parser generator source)
```ebnf
file = [packageDecl], {importDecl}, {typeDecl} ;
typeDecl = [purposeComment], ( classDecl | interfaceDecl | traitImpl ) ;
classDecl = ['abstract'], 'class', identifier, [typeParams], ['extends', identifier],
            ['implements', typeNames], '{', {member}, '}' ;
interfaceDecl = 'interface', identifier, ['extends', typeNames], '{', {member}, '}' ;
traitImpl = 'impl', identifier, 'for', identifier, '{', {member}, '}' ;
typeNames = identifier, {',', identifier} ;
member = mainDecl | functionDecl | fieldDecl ;
mainDecl = 'main', block ;
functionDecl = {modifier}, type, identifier, [parameters], [throwsClause], (block | ';') ;
parameters = '(', [parameter, {',', parameter}], ')' ;
parameter = [type], identifier ;
fieldDecl = {modifier}, (type, identifier, ['=', expression] | identifier, '=', expression), terminator ;
block = '{', {statement}, '}' ;
statement = returnStmt | ifStmt | whileStmt | forEachStmt | localDecl | assignStmt | callStmt | throwStmt | proseStmt | intentBlock | purposeStmt ;
returnStmt = 'return', [expressionOrProse], terminator ;
ifStmt = 'if', '(', expression, ')', block, [('else' | '->'), block] ;
whileStmt = 'while', '(', expression, ')', block ;
forEachStmt = 'for', '(', identifier, 'in', expression, ')', block ;
localDecl = ('let' | 'const' | type), identifier, '=', expression, terminator ;
intentBlock = 'intent', '{', proseText, '}' ;
type = identifier, ['<', type, {',', type}, '>'], { '[]' } ;
terminator = ';' | logicalNewline | beforeClosingBrace ;
```
Lexer must track strings, comments, escapes, delimiter depth and source offsets. URL `https://` in prose is not comment syntax. Structured expressions use precedence (unary, multiplicative, additive, comparison, equality, &&, ||); calls and member access; no JS truthiness or implicit coercion. Recognize explicit structured prefixes before prose; syntax failures of known code forms => SYN diagnostic; mixed ambiguous lines can use intent block. `return` accepts a structured expression or prose return intent, never both competing interpretations. Newlines in nested expression delimiters do not terminate. Multiline prose continuation indented or explicit intent block; preserve original spans. Full grammar requires golden parse tests before freezing.

## Writing style

HumanScript is written so a person can understand the logic as fast as possible. The translating agent supplies ordinary implementation detail.

- Use short lines for the main steps. Projects can use indented prose to explain conditional behavior or use the braced statements below to express exact conditions. Write returns with `return`.
- Say what a reader must know to be safe: side effects, failure and refusal cases, security checks, limits, and conditions that change the result.
- Leave out plumbing: copies, casts, framework calls, string building.
- Do not write a bare function or variable name as a step. Say what happens in words and put the name after it, e.g. `show the answer (showSyncResult)`. Give an example value when a parameter name is not obvious.
- State exact values only where they are a contract (strings, formats, orderings other code or tests depend on). Tests, not longer prose, hold the details.

## Mixing structured code and prose

Structured code and prose can be mixed in one function. Use Java-style statements such as `if (...) { }`, `for`, `while` and `return` for exact rules. Describe intent in plain sentences. After `if (...) { ... }`, use `-> { ... }` or `else { ... }` for the branch taken when the condition is false. Write older `-> value` statements as `return value`. Embedded Java lambda and switch arrows keep their Java meanings. A trailing `;` is optional where the statement boundary is unambiguous. The current CLI scans member declarations and sends mixed bodies to the translation provider for Java rendering, followed by the native build check.

```text
List<String> stepsArguments(String root, String file, int line, int column) {
    if (line < 0 || column < 0) {
        return danh sách rỗng
    }
    Tạo danh sách tham số theo thứ tự "ide", "steps", root, file, số dòng và cột ở dạng chuỗi.
    return danh sách tham số
}
```

## Inheritance and interface contracts

- Java class declarations can extend one class and implement interfaces. An abstract class can declare required methods with `abstract ReturnType name(...);`. Interface methods ending in `;` declare requirements. Interface methods with bodies can supply defaults.
- `override` marks an implementation of an inherited declaration. The editor checks simple local declarations by name and arity. The native compiler checks signatures and target-specific rules. Inherited members retain their declaring source and identity. Implementations replace inherited members for lookup on the implementing type without duplicating them in its file.
- For Rust, `interface Derived extends Base` denotes a trait with a supertrait. `impl Interface for Type` binds a trait to a concrete type. An implementation belongs to the trait named in its `impl`; a supertrait needs its own implementation. A trait body supplies a default and `abstract` declares a required member without a body. Rust has no class inheritance or Java-style abstract classes.
- For GDScript, `class Child extends Base` maps to a script class and its single named base. `abstract class` and bodyless `abstract` methods map to Godot 4.5+ `@abstract`. GDScript declares an override by redeclaring the inherited method. The adapter adds the HumanScript `override` marker for locally indexed matches. GDScript has no interface declaration.
- For C#, `abstract class`, `abstract` methods and `override` keep their native meaning. The adapter resolves the names in the native colon-delimited base list against local declarations to distinguish `extends` from `implements`. A class implementing an interface with a public method does not require a C# `override` modifier.
- The CLI adopts simple native declarations and synchronizes members inside matched containers. Changes to inheritance declarations must be made explicitly on both sides and checked against the native build before baseline acceptance. Unsupported target syntax or mismatched hierarchy declarations produce a `TGT001` diagnostic.

## Purpose
Purpose states what a class or a function is for. It is a statement, not a comment, so tools can read it, show it on hover, and send it to agents.

Two forms, both allowed:
```text
purpose("Tính tổng hai số để hiển thị hóa đơn.")
purpose {
    Nhận danh sách giá, cộng thuế 10%, trả về tổng đã làm tròn.
}
```
- A class purpose is a purpose statement anywhere in the class body. Put it first by convention.
- A function purpose is a purpose statement as the first statement of the function body.
- Purpose is optional context for classes and functions, like a comment: it tells readers and agents what the code is for. `hs init` does not write purpose placeholders. A missing purpose is not a diagnostic, and an unreviewed purpose placeholder does not block sync; only the behavior lines do.
- A class or function has at most one purpose. A second one is a SEM error (not yet enforced by the CLI).
- `/** ... */` and `//` are ordinary comments and never count as purpose. They may still explain code.
- Purpose is part of the member text: changing it counts as a change to the member for sync.
- The purpose text is data for agents and tools. It does not add behavior.

Grammar addition:
```ebnf
purposeStmt = 'purpose', ( '(', stringLiteral, ')' | '{', proseText, '}' ), [terminator] ;
```

## Types and contracts
`int` i32, `long` i64, `float` IEEE binary32, `double` binary64, `boolean`, `String` Unicode, `void`, `Optional<T>`, `List<T>`, `Map<K,V>` (later typed map), user types. Checked integer overflow; truncating division, divide by zero typed error. No implicit narrowing; no implicit null (legacy native null requires adapter); no implicit coercion. String length must specify units if observable. Explicit decimal/money type deferred; use integer minor units with specified currency/overflow. Types inferred from declarations, calls and constraints only if unique; record concrete signature and fail on drift. Parameter or return API change requires review. Error contracts: `T f(...) throws E {}`; target maps typed failure to exceptions or result/error. Fields define shared state; no hidden new state by AI without review. `let` mutable local, `const` immutable binding. Collection aliasing/ownership and mutation must be explicit in portable contract; reject unsupported semantics.

Class purpose describes responsibility not inferred guarantee. Model prose is tentative until field schema is resolved. Contracts/effects stored in symbol index; optional future syntax `requires`, `ensures`, `modifies`. Native-specific symbols allowed only for declared target and capability. Never invent package or type when unresolved.

## Ambiguity
`Kết nối HTTP đến Google.` without sufficient contract → SEM001 with missing destination/method/failure behavior. `return HttpService.get("https://google.com")` may compile if real signature and effects known. No mandatory repetition of library contract. AI may choose temporary names, formatting and equivalent local implementation; not retries, security, side effects or external dependency changes. Distinguish explicit user policy from model assumption.
