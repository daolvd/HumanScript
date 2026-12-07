# 01 — Language specification

```text
import Redis;
/** Quản lý cache thông tin người dùng. */
class UserCache {
    void save(user) {
        Lưu user vào Redis theo user.id trong 300 giây.
    }
    Optional<User> get(long id) {
        -> Lấy user từ Redis theo id.
    }
    boolean exists(id) {
        -> Redis.exists(id)
    }
}
/** Khởi chạy ứng dụng. */
class Main {
    main {
        Khởi chạy SpringBoot.
    }
}
```
Imports are project symbols or lib aliases, not Java package names by default. Examples assume the corresponding library contracts and User exist. Missing cache-miss or failure contract is an error, not an implicit null. `main` is unique per executable module; library modules may omit it. Parameters are explicit names; omission of parentheses means zero args; no implicit caller variable capture. Return type is mandatory (void included); -> with value exits function, bare -> exits void. Constructor optional later. Field visibility private and function visibility public by default (proposed; enforce target). Optional semicolons at unambiguous newline or before closing brace. UTF-8, case-sensitive names, Unicode prose.

## Grammar sketch (EBNF, not parser generator source)
```ebnf
file = [packageDecl], {importDecl}, {typeDecl} ;
typeDecl = purposeComment, {modifier}, 'class', identifier, [typeParams], '{', {member}, '}' ;
member = mainDecl | functionDecl | fieldDecl ;
mainDecl = 'main', block ;
functionDecl = {modifier}, type, identifier, [parameters], [throwsClause], block ;
parameters = '(', [parameter, {',', parameter}], ')' ;
parameter = [type], identifier ;
fieldDecl = {modifier}, (type, identifier, ['=', expression] | identifier, '=', expression), terminator ;
block = '{', {statement}, '}' ;
statement = returnStmt | ifStmt | whileStmt | forEachStmt | localDecl | assignStmt | callStmt | throwStmt | proseStmt | intentBlock | purposeStmt ;
returnStmt = '->', [expressionOrProse], terminator ;
ifStmt = 'if', '(', expression, ')', block, ['else', block] ;
whileStmt = 'while', '(', expression, ')', block ;
forEachStmt = 'for', '(', identifier, 'in', expression, ')', block ;
localDecl = ('let' | 'const' | type), identifier, '=', expression, terminator ;
intentBlock = 'intent', '{', proseText, '}' ;
type = identifier, ['<', type, {',', type}, '>'], { '[]' } ;
terminator = ';' | logicalNewline | beforeClosingBrace ;
```
Lexer must track strings, comments, escapes, delimiter depth and source offsets. URL `https://` in prose is not comment syntax. Structured expressions use precedence (unary, multiplicative, additive, comparison, equality, &&, ||); calls and member access; no JS truthiness or implicit coercion. Recognize explicit structured prefixes before prose; syntax failures of known code forms => SYN diagnostic; mixed ambiguous lines can use intent block. `->` accepts a structured expression or prose return intent, never both competing interpretations. Newlines in nested expression delimiters do not terminate. Multiline prose continuation indented or explicit intent block; preserve original spans. Full grammar requires golden parse tests before freezing.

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
`Kết nối HTTP đến Google.` without sufficient contract → SEM001 with missing destination/method/failure behavior. `-> HttpService.get("https://google.com")` may compile if real signature and effects known. No mandatory repetition of library contract. AI may choose temporary names, formatting and equivalent local implementation; not retries, security, side effects or external dependency changes. Distinguish explicit user policy from model assumption.
