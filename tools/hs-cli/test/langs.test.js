'use strict';

// Adapter tests for Java, JavaScript, TypeScript, Python, Rust, GDScript and Swift.
// Sync uses the mock provider. Build and run checks use the installed native toolchains.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { scanSource, scanTexts, alignHumanToNative } = require('../src/scan');
const { lowerElseArrows } = require('../src/langs/hs-branches');
const { renderSkeleton } = require('../src/init');
const { langFor, langForFile } = require('../src/langs');

const CLI_DIR = path.resolve(__dirname, '..');
const BIN = path.join(CLI_DIR, 'bin', 'hs.js');

function cli(args, env = {}) {
  const preview = args[0] === 'sync' && !args.includes('--apply') && !args.includes('--preview');
  const r = spawnSync(process.execPath, [BIN, ...args, ...(args[0] === 'init' ? ['--offline'] : []), ...(preview ? ['--preview'] : [])], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-lang-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function toolAvailable(cmd, args = ['--version']) {
  return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
}

/** Project with native files written, then hs init run. */
function project(t, files, extra = {}, options = []) {
  const root = path.join(tmp(t), 'app');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  for (const [rel, text] of Object.entries(extra)) fs.writeFileSync(path.join(root, rel), text);
  const r = cli(['init', '--dir', root, '--name', 'app', ...options]);
  assert.equal(r.code, 0, r.err || r.out);
  return root;
}

function mockMap(t, map) {
  const file = path.join(tmp(t), 'renders.json');
  fs.writeFileSync(file, JSON.stringify(map));
  return file;
}

/** Marks every purpose as reviewed, so a member counts as reviewed once its body is written too. */
const reviewed = (text) => text.replace(/purpose\("CHƯA XÁC NHẬN:[^"]*"\)/g, 'purpose("Reviewed.")');

const planId = (out) => /Plan ([0-9a-f]{16})/.exec(out)[1];

// ---------- scanning ----------

test('only arrows following braced HumanScript if branches lower to else', () => {
  const source = `class Calc {
    int choose(int value) {
        intent { Leave -> shorthand in this quoted instruction. }
        String label = "if (x) {} -> {}";
        java.util.function.IntUnaryOperator add = x -> x + 1;
        if (value > 0) {
            if (add.applyAsInt(value) > 2) {
                return 2;
            } /* fallback */ -> { return 1; }
        }
        -> {
            return switch (value) { case 0 -> 0; default -> -1; };
        }
    }
}`;
  const scan = scanSource(source, 'hs');
  assert.deepEqual(scan.errors ?? [], []);
  const [member] = scan.members;
  const offsets = member.elseArrows.map((offset) => member.start + offset);
  assert.deepEqual(offsets, [source.indexOf('-> { return 1; }'), source.indexOf('-> {\n            return switch')]);
  assert.equal(lowerElseArrows(member), member.text
    .replace('-> { return 1; }', 'else { return 1; }')
    .replace('-> {\n            return switch', 'else {\n            return switch'));
});

test('legacy returns and incomplete else arrows have source ranges', () => {
  for (const body of [
    '-> 1',
    'purpose("Return one.")\n-> 1',
    'if (true) {} -> 1',
    'if (true) -> { return 1; }',
    'while (true) {} -> {}',
  ]) {
    const source = `class A { int f() { ${body} } }`;
    const { errors } = scanSource(source, 'hs');
    assert.equal(errors?.length, 1, body);
    assert.equal(errors[0].code, 'SYN002');
    assert.equal(source.slice(errors[0].start, errors[0].end), '->');
  }
});

test('JavaScript: class methods and top-level functions, constructors and calls are native-only', () => {
  const r = scanSource('class Calc {\n  constructor(p) { this.p = p; }\n  add(a, b) {\n    return a + b;\n  }\n}\nfunction twice(n) {\n  return n * 2;\n}\nmain();\n', 'javascript', 'src/calc.js');
  assert.deepEqual(r.members.map((m) => m.key), ['Calc.add/2', 'calc.twice/1']);
  assert.equal(r.members[1].className, 'calc');
  assert.ok(r.unsupported.some((u) => /constructor/.test(u.text)));
  assert.ok(r.unsupported.some((u) => /main\(\);/.test(u.text)));
});

test('TypeScript: typed parameters, return types and the HumanScript header', () => {
  const r = scanSource('export class Calc {\n  add(a: number, b: number): number {\n    return a + b;\n  }\n}\n', 'typescript', 'src/calc.ts');
  assert.equal(r.members[0].key, 'Calc.add/2');
  assert.equal(r.members[0].hsHeader, 'number add(number a, number b)');
  assert.equal(r.members[0].paramsText, 'a: number, b: number');
});

test('Python: indentation defines methods; __init__ is native-only; def at top level belongs to the file', () => {
  const src = 'class Calc:\n    def __init__(self):\n        self.n = 0\n\n    def add(self, a, b):\n        return a + b\n\ndef twice(n):\n    return n * 2\n';
  const r = scanSource(src, 'python', 'src/calc.py');
  assert.deepEqual(r.members.map((m) => m.key), ['Calc.add/2', 'calc.twice/1']);
  assert.ok(r.unsupported.some((u) => /__init__/.test(u.text)));
  const cls = r.types.find((t) => t.name === 'Calc');
  assert.ok(cls.insertAt > src.indexOf('return a + b'), 'class insertion point is after its last method');
});

test('Python: adoption uses Java-style types while preserving native parameter text', () => {
  const source = 'def pick(text: str = "a,)b", count: int = 12 // 3) -> str:\n    return text * count\n\ndef stop() -> None:\n    pass\n';
  const { members } = scanSource(source, 'python', 'src/main.py');
  assert.equal(members[0].key, 'main.pick/2');
  assert.equal(members[0].hsHeader, 'str pick(str text, int count)');
  assert.equal(members[0].paramsText, 'text: str = "a,)b", count: int = 12 // 3');
  assert.equal(members[1].hsHeader, 'void stop()');
  assert.equal(members[1].returnType, 'None');
});

test('Rust: impl block methods; &self is not counted; use and attributes are skipped', () => {
  const src = 'use std::fmt;\n#[derive(Debug)]\npub struct Calc;\n\nimpl Calc {\n    pub fn add(&self, a: i32, b: i32) -> i32 {\n        a + b\n    }\n}\n\nfn twice(n: i32) -> i32 {\n    n * 2\n}\n';
  const r = scanSource(src, 'rust', 'src/calc.rs');
  assert.deepEqual(r.members.map((m) => m.key), ['Calc.add/2', 'calc.twice/1']);
  assert.equal(r.members[0].hsHeader, 'int add(int a, int b)');
  assert.equal(r.members[0].header, 'pub fn add(&self, a: i32, b: i32) -> i32');
  assert.equal(r.members[0].returnType, 'i32');
  const { members: [check, score] } = scanSource(
    'fn check(n: usize, state: &mut State, score: i64) -> bool {}\nfn score(weight: f32) -> f64 {}',
    'rust', 'src/calc.rs',
  );
  assert.equal(check.hsHeader, 'boolean check(usize n, &mut State state, long score)');
  assert.equal(score.hsHeader, 'double score(float weight)');
});

test('Java still scans as before: fields, methods, constructors native-only', () => {
  const r = scanSource('public class Calc {\n  private int x;\n  public Calc() {}\n  public int add(int a, int b) {\n    return a + b;\n  }\n}\n', 'java', 'Calc.java');
  assert.deepEqual(r.members.map((m) => m.key), ['Calc.#x', 'Calc.add/2']);
  assert.equal(r.unsupported.length, 1);
});

test('language is chosen from the manifest name and from the file extension', () => {
  assert.equal(langFor('Python').id, 'python');
  assert.equal(langFor('typescript').id, 'typescript');
  assert.equal(langForFile('src/x.rs').id, 'rust');
  assert.throws(() => langFor('Go'), /unsupported module language 'Go'/);
});

// ---------- init (skeleton) ----------

test('hs init writes a HumanScript skeleton with the native signature for each language', (t) => {
  const root = project(t, { 'src/calc.py': 'class Calc:\n    def add(self, a, b):\n        return a + b\n' });
  const sk = fs.readFileSync(path.join(root, 'human', 'calc.hs'), 'utf8');
  assert.match(sk, /class Calc \{/);
  assert.match(sk, /Any add\(a, b\) \{/);
  assert.match(fs.readFileSync(path.join(root, 'human.manage'), 'utf8'), /language: Python/);
  assert.match(fs.readFileSync(path.join(root, 'human.manage'), 'utf8'), /build: python3/);
});

test('a Rust skeleton writes containers as class and keeps the Rust signature in HumanScript form', () => {
  const sk = renderSkeleton('src/calc.rs', 'impl Calc {\n    pub fn add(&self, a: i32) -> i32 {\n        a\n    }\n}\n', 'rust');
  assert.match(sk, /^class Calc \{/m);
  assert.match(sk, /int add\(int a\) \{/);
});

test('Java: initial adoption keeps main, rejects changed declarations and preserves the native file', {
  skip: !toolAvailable('javac') && 'javac not installed',
}, (t) => {
  const header = 'public static void main(String[] args) throws Exception';
  const original = `public class Main {\n    public Main() {}\n    ${header} {\n        System.out.println(args.length);\n    }\n}\n`;
  const root = project(t, { 'src/Main.java': original }, {}, ['--doc-lang', 'en']);
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const skeleton = read('human/Main.hs');
  const baseline = read('.human/baseline.json');
  assert.ok(skeleton.includes(header));
  assert.match(skeleton, /UNREVIEWED: describe the observed behavior of Main\.main\/1/);
  assert.match(cli(['sync', 'b2a', '--dir', root]).out, /no changes/i);
  const preview = cli(['sync', 'b2a', '--adopt', '--dir', root]);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /render\s+b2a\s+Main\.main\/1/);
  assert.match(preview.out, /adoption scan: 1 source files, 1 recognized function bodies/);
  assert.match(preview.out, /native-only entries in src\/Main\.java: 1/);
  assert.match(preview.out, /hs sync b2a --adopt --apply/);
  assert.equal(read('human/Main.hs'), skeleton);

  const apply = (member, env = {}) => cli([
    'sync', 'b2a', '--adopt', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root,
  ], { HS_MOCK_RENDERS: mockMap(t, { 'b2a:Main.main/1': member }), ...env });
  const invalid = apply('public static void main(String[] args) {\n    Print the number of arguments.\n}');
  assert.equal(invalid.code, 2, invalid.err);
  assert.match(invalid.err, /GEN001.*preserve the existing HumanScript declaration/);
  const veto = apply(`${header} {\n    Print a message.\n}`, {
    HS_MOCK_VERIFY: mockMap(t, { 'b2a:Main.main/1': { match: false, issues: ['omits the number of arguments'] } }),
  });
  assert.equal(veto.code, 2, veto.err);
  assert.match(veto.err, /GEN002[\s\S]*omits the number of arguments/);
  assert.equal(read('human/Main.hs'), skeleton);
  assert.equal(read('src/Main.java'), original);
  assert.equal(read('.human/baseline.json'), baseline);

  const accepted = apply(`${header} {\n    Print the number of arguments.\n}`);
  assert.equal(accepted.code, 0, accepted.err);
  assert.match(read('human/Main.hs'), /Print the number of arguments/);
  assert.equal(read('src/Main.java'), original);
  assert.deepEqual(JSON.parse(read('.human/maps.json'))['Main.main/1'], { human: 'human/Main.hs', native: 'src/Main.java' });
  assert.match(cli(['sync', 'b2a', '--adopt', '--dir', root]).out, /no changes/i);
});

// ---------- sync both ways with the mock provider, and a real build and run ----------

test('Python: a HumanScript change becomes a method in the class, then the program runs', { skip: !toolAvailable('python3', ['--version']) && 'python3 not installed' }, (t) => {
  const root = project(t, {
    'src/calc.py': 'class Calc:\n    def add(self, a, b):\n        return a + b\n\n\nclass Other:\n    pass\n',
    'src/main.py': 'from calc import Calc\nassert Calc().add(2, 3) == 5\nprint("DEMO PASS")\n',
  });
  const human = path.join(root, 'human', 'calc.hs');
  fs.writeFileSync(human, reviewed(fs.readFileSync(human, 'utf8')).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Calc\.add\/2\./, 'return a + b\n        ') + '');
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Calc.add/2': 'def add(self, a, b):\n    return a + b\n' }) };
  const preview = cli(['sync', 'a2b', '--dir', root], env);
  assert.equal(preview.code, 0, preview.err);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  const run = cli(['run', '--dir', root], env);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /DEMO PASS/);
});

test('Python: a broken candidate is rejected by the native build and nothing is written', { skip: !toolAvailable('python3', ['--version']) && 'python3 not installed' }, (t) => {
  const root = project(t, {
    'src/calc.py': 'class Calc:\n    def add(self, a, b):\n        return a + b\n',
    'src/main.py': 'from calc import Calc\nprint("DEMO PASS")\n',
  });
  const human = path.join(root, 'human', 'calc.hs');
  fs.writeFileSync(human, reviewed(fs.readFileSync(human, 'utf8')).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Calc\.add\/2\./, 'return a - b'));
  const before = fs.readFileSync(path.join(root, 'src', 'calc.py'), 'utf8');
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Calc.add/2': 'def add(self, a, b):\nreturn a - b\n' }) };
  const preview = cli(['sync', 'a2b', '--dir', root], env);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 2, apply.out);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'calc.py'), 'utf8'), before);
});

test('FastAPI: sync retains the route decorator and rejects a changed async signature', {
  skip: !toolAvailable('python3') && 'python3 not installed',
}, (t) => {
  const native = 'app/main.py';
  const original = 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/health")\nasync def health() -> str:\n    return "ok"\n';
  const root = project(t, { [native]: original }, { 'pyproject.toml': '[project]\ndependencies = ["fastapi"]\n' });
  const human = path.join(root, 'human/main.hs');
  const prose = reviewed(fs.readFileSync(human, 'utf8'))
    .replace(/CHƯA XÁC NHẬN:[^\n]+/, 'Return the text "ready".');
  fs.writeFileSync(human, prose);
  const preview = cli(['sync', 'a2b', '--dir', root]);
  assert.equal(preview.code, 0, preview.err);
  const plan = planId(preview.out);
  const apply = (candidate) => cli(['sync', 'a2b', '--dir', root, '--provider', 'mock', '--apply', '--plan', plan],
    { HS_MOCK_RENDERS: mockMap(t, { 'a2b:main.health/0': candidate }) });
  const changed = apply('def health() -> str:\n    return "ready"');
  assert.equal(changed.code, 2, changed.err);
  assert.match(changed.err, /preserve the existing Python declaration/);
  const decorator = apply('@app.get("/new")\nasync def health() -> str:\n    return "ready"');
  assert.equal(decorator.code, 2, decorator.err);
  assert.equal(fs.readFileSync(path.join(root, native), 'utf8'), original);
  const valid = apply('async def health() -> str:\n    return "ready"');
  assert.equal(valid.code, 0, valid.err);
  assert.equal(fs.readFileSync(path.join(root, native), 'utf8'), original.replace('return "ok"', 'return "ready"'));
});

test('JavaScript: a new class created by sync is a new file that builds and runs', { skip: !toolAvailable('node') && 'node not installed' }, (t) => {
  const root = project(t, {
    'src/calc.js': 'class Calc {\n  add(a, b) {\n    return a + b;\n  }\n}\nmodule.exports = { Calc };\n',
    'src/main.js': 'const { Calc } = require("./calc");\nif (new Calc().add(2, 3) !== 5) throw new Error("add");\nconsole.log("DEMO PASS");\n',
  });
  fs.writeFileSync(path.join(root, 'human', 'extra.hs'), 'class Extra {\n    Any half(n) {\n        return n / 2\n    }\n}\n');
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Extra.half/1': 'half(n) {\n  return n / 2;\n}' }) };
  const preview = cli(['sync', 'a2b', '--dir', root], env);
  assert.match(preview.out, /src\/extra\.js \(new file\)/);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  assert.match(fs.readFileSync(path.join(root, 'src', 'extra.js'), 'utf8'), /class Extra \{/);
  const run = cli(['run', '--dir', root], env);
  assert.equal(run.code, 0, run.err || run.out);
});

test('TypeScript: a typed member synced from HumanScript builds (syntax at least) and runs', { skip: !toolAvailable('node') && 'node not installed' }, (t) => {
  const root = project(t, {
    'package.json': '{"type":"module"}\n',
    'src/calc.ts': 'export class Calc {\n  add(a: number, b: number): number {\n    return a + b;\n  }\n}\n',
    'src/main.ts': 'import { Calc } from "./calc.ts";\nif (new Calc().add(2, 3) !== 5) throw new Error("add");\nconsole.log("DEMO PASS");\n',
  });
  const human = path.join(root, 'human', 'calc.hs');
  fs.writeFileSync(human, reviewed(fs.readFileSync(human, 'utf8')).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Calc\.add\/2\./, 'return a + b'));
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Calc.add/2': 'add(a: number, b: number): number {\n    return a + b;\n  }' }) };
  const preview = cli(['sync', 'a2b', '--dir', root], env);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  const run = cli(['run', '--dir', root], env);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /DEMO PASS/);
});

test('Rust: a method with &self synced from HumanScript builds and the crate runs', { skip: !toolAvailable('cargo') && 'cargo not installed' }, (t) => {
  const root = project(t, {
    'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
    'src/calc.rs': 'pub struct Calc;\n\nimpl Calc {\n    pub fn add(&self, a: i32, b: i32) -> i32 {\n        a + b\n    }\n}\n',
    'src/main.rs': 'mod calc;\nfn main() {\n    assert_eq!(calc::Calc.add(2, 3), 5);\n    println!("DEMO PASS");\n}\n',
  });
  const human = path.join(root, 'human', 'calc.hs');
  fs.writeFileSync(human, reviewed(fs.readFileSync(human, 'utf8')).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Calc\.add\/2\./, 'return a + b'));
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Calc.add/2': 'pub fn add(&self, a: i32, b: i32) -> i32 {\n        a + b\n    }' }) };
  const preview = cli(['sync', 'a2b', '--dir', root], env);
  assert.equal(preview.code, 0, preview.err);
  const native = path.join(root, 'src/calc.rs');
  const baseline = path.join(root, '.human/baseline.json');
  const beforeNative = fs.readFileSync(native, 'utf8');
  const beforeBaseline = fs.readFileSync(baseline, 'utf8');
  const changed = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], {
    HS_MOCK_RENDERS: mockMap(t, { 'a2b:Calc.add/2': 'pub fn add(&self, a: i64, b: i32) -> i64 { a + i64::from(b) }' }),
  });
  assert.equal(changed.code, 2, changed.err);
  assert.match(changed.err, /GEN001.*preserve the existing Rust declaration/);
  assert.equal(fs.readFileSync(native, 'utf8'), beforeNative);
  assert.equal(fs.readFileSync(baseline, 'utf8'), beforeBaseline);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  const run = cli(['run', '--dir', root], env);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /DEMO PASS/);
});

test('Rust: a new class becomes a new file, its mod line is added to main.rs, and the crate builds', { skip: !toolAvailable('cargo') && 'cargo not installed' }, (t) => {
  const root = project(t, {
    'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/main.rs': 'mod calc;\n\nfn main() {\n    println!("{}", calc::Calc.add(1, 2));\n}\n',
    'src/calc.rs': 'pub struct Calc;\n\nimpl Calc {\n    pub fn add(&self, a: i32, b: i32) -> i32 {\n        a + b\n    }\n}\n',
  });
  fs.writeFileSync(path.join(root, 'human', 'extra.hs'), 'class Extra {\n    i32 half(i32 n) {\n        return n / 2\n    }\n}\n');
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Extra.half/1': 'pub fn half(&self, n: i32) -> i32 {\n        n / 2\n    }' }) };
  const preview = cli(['sync', 'a2b', '--dir', root], env);
  assert.match(preview.out, /src\/extra\.rs \(new file\)/);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  assert.match(fs.readFileSync(path.join(root, 'src', 'extra.rs'), 'utf8'), /impl Extra \{[\s\S]*pub fn half/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'main.rs'), 'utf8'), /^mod calc;\nmod extra;\n/);
});

test('Java adoption keeps abstract methods, extends, implements, and override', () => {
  const java = [
    'interface Meter { int value(); }',
    'abstract class Base { abstract int value(); int scale() { return 2; } }',
    'class Child extends Base implements Meter { @Override public int value() { return scale(); } }',
  ].join('\n');
  const hs = renderSkeleton('src/Meter.java', java, 'java');
  assert.match(hs, /abstract class Base/);
  assert.match(hs, /abstract int value\(\);/);
  assert.match(hs, /class Child extends Base implements Meter/);
  assert.match(hs, /override public int value\(\)/);
  assert.deepEqual(scanSource(hs, 'hs').members.filter((m) => m.className === 'Child').map((m) => m.name), ['value']);
});

test('Rust traits round-trip, inherit defaults and validate overrides with Cargo', { skip: !toolAvailable('cargo') && 'cargo not installed' }, (t) => {
  const root = project(t, {
    'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/rates.rs': [
      'pub trait Price {',
      '    fn base(&self) -> i32;',
      '    fn fee(&self) -> i32 { 10 }',
      '}',
      'pub trait Total: Price {',
      '    fn total(&self) -> i32 { self.base() + self.fee() }',
      '}',
      'pub trait Alternate { fn fee(&self) -> i32 { 99 } }',
      'pub struct Standard;',
      'impl Price for Standard { fn base(&self) -> i32 { 20 } }',
      'impl Total for Standard {}',
      'pub struct Special;',
      'impl Price for Special {',
      '    fn base(&self) -> i32 { 20 }',
      '    fn fee(&self) -> i32 { 3 }',
      '}',
      'impl Total for Special {}',
      'impl Alternate for Special { fn fee(&self) -> i32 { 90 } }',
    ].join('\n'),
    'src/main.rs': [
      'mod rates;',
      'use rates::{Alternate, Special, Standard, Total};',
      'fn main() {',
      '    assert_eq!(Standard.total(), 30);',
      '    assert!([23, 25, 26].contains(&Special.total()));',
      '    assert_eq!(Alternate::fee(&Special), 90);',
      '    println!("STANDARD={} SPECIAL={}", Standard.total(), Special.total());',
      '}',
      '#[test]',
      'fn inherits_price_default() { assert_eq!(Standard.total(), 30); }',
    ].join('\n'),
  });
  const native = path.join(root, 'src/rates.rs');
  const human = path.join(root, 'human/rates.hs');
  const baseline = path.join(root, '.human/baseline.json');
  const initial = fs.readFileSync(human, 'utf8');
  const unchanged = cli(['sync', 'both', '--dir', root]);
  assert.equal(unchanged.code, 0, unchanged.err);
  assert.match(unchanged.out, /no changes/i);
  assert.match(initial, /interface Total extends Price/);
  assert.match(initial, /abstract int base\(\);/);
  assert.match(initial, /impl Price for Special \{[\s\S]*override int fee\(\)/);
  const maps = JSON.parse(fs.readFileSync(path.join(root, '.human/maps.json'), 'utf8'));
  assert.ok(maps['Price.fee/0'] && maps['Special@Price.fee/0'] && maps['Special@Alternate.fee/0']);
  assert.ok(!maps['Standard@Price.fee/0'] && !maps['Standard@Total.total/0']);
  const firstRun = cli(['run', '--no-sync', '--dir', root]);
  assert.equal(firstRun.code, 0, firstRun.err || firstRun.out);
  assert.match(firstRun.out, /STANDARD=30 SPECIAL=23/);

  const originalNative = fs.readFileSync(native, 'utf8');
  const originalBaseline = fs.readFileSync(baseline, 'utf8');
  fs.writeFileSync(human, initial.replace('interface Total extends Price', 'interface Total extends Alternate'));
  let preview = cli(['sync', 'both', '--dir', root]);
  assert.match(preview.out, /TGT001 hierarchy of Total differs/);
  const blockedRun = cli(['run', '--provider', 'mock', '--dir', root]);
  assert.equal(blockedRun.code, 5, blockedRun.err || blockedRun.out);
  assert.match(blockedRun.err, /TGT001 hierarchy of Total differs/);
  let apply = cli(['sync', 'both', '--apply', '--plan', planId(preview.out), '--dir', root]);
  assert.equal(apply.code, 5, apply.err || apply.out);
  assert.equal(fs.readFileSync(baseline, 'utf8'), originalBaseline);
  assert.equal(fs.readFileSync(native, 'utf8'), originalNative);

  const review = reviewed(initial).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Special@Price\.fee\/0\./, 'return 5');
  fs.writeFileSync(human, review);
  const env = { HS_MOCK_RENDERS: mockMap(t, {
    'a2b:Special@Price.fee/0': 'fn fee(&self) -> i32 { 5 }',
    'b2a:Special@Price.fee/0': 'override int fee() { return 6 }',
  }) };
  preview = cli(['sync', 'a2b', '--dir', root]);
  apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  assert.match(cli(['run', '--no-sync', '--dir', root]).out, /STANDARD=30 SPECIAL=25/);

  fs.writeFileSync(native, fs.readFileSync(native, 'utf8').replace('fn fee(&self) -> i32 { 5 }', 'fn fee(&self) -> i32 { 6 }'));
  preview = cli(['sync', 'b2a', '--dir', root]);
  apply = cli(['sync', 'b2a', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  assert.match(fs.readFileSync(human, 'utf8'), /override int fee\(\) \{ return 6 \}/);
  assert.match(cli(['run', '--no-sync', '--dir', root]).out, /STANDARD=30 SPECIAL=26/);
  const rustTest = spawnSync('cargo', ['test', '--offline', '--quiet'], { cwd: root, encoding: 'utf8' });
  assert.equal(rustTest.status, 0, rustTest.stderr);
  assert.match(rustTest.stdout, /1 passed/);

  // Matching topology alone is not sufficient: Cargo rejects the broken supertrait declaration.
  const accepted = fs.readFileSync(baseline, 'utf8');
  fs.writeFileSync(human, fs.readFileSync(human, 'utf8').replace('extends Price', 'extends Price, Alternate'));
  fs.writeFileSync(native, fs.readFileSync(native, 'utf8').replace('Total: Price', 'Total: Price + Alternate'));
  preview = cli(['sync', 'both', '--dir', root]);
  assert.match(preview.out, /matching declarations on both sides/);
  apply = cli(['sync', 'both', '--apply', '--plan', planId(preview.out), '--dir', root]);
  assert.equal(apply.code, 4, apply.err || apply.out);
  assert.match(apply.err, /native build failed.*Rust/);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
});

test('Godot runs a GDScript subclass with an inherited method and abstract override', {
  skip: !toolAvailable(process.env.HS_GODOT_BIN || 'godot') && 'Godot is not installed',
}, (t) => {
  const root = project(t, {
    'project.godot': 'config_version=5\n\n[application]\nconfig/name="Fixture"\n',
    'src/base.gd': [
      '@abstract class_name Base',
      'extends RefCounted',
      '@abstract func value() -> int',
      'func bonus() -> int:',
      '    return 2',
    ].join('\n'),
    'src/child.gd': [
      'class_name Child',
      'extends Base',
      'func value() -> int:',
      '    return 9',
    ].join('\n'),
    'src/main.gd': [
      'extends SceneTree',
      'func _initialize() -> void:',
      '    var actual := Child.new()',
      '    if actual.bonus() != 2 or actual.value() not in [9, 11]:',
      '        quit(1)',
      '        return',
      '    print("GDSCRIPT PASS ", actual.value())',
      '    quit()',
    ].join('\n'),
  });
  const human = path.join(root, 'human/child.hs');
  const base = fs.readFileSync(path.join(root, 'human/base.hs'), 'utf8');
  const child = fs.readFileSync(human, 'utf8');
  assert.match(base, /abstract class Base extends RefCounted/);
  assert.match(base, /abstract int value\(\);/);
  assert.match(child, /class Child extends Base/);
  assert.match(child, /override int value\(\)/);
  assert.doesNotMatch(child, /\bbonus\b/);
  let run = cli(['run', '--no-sync', '--dir', root]);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /GDSCRIPT PASS 9/);

  fs.writeFileSync(human, reviewed(child).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Child\.value\/0\./, 'return 11'));
  const env = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Child.value/0': 'func value() -> int:\n    return 11' }) };
  const preview = cli(['sync', 'a2b', '--dir', root]);
  const apply = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(apply.code, 0, apply.err || apply.out);
  run = cli(['run', '--no-sync', '--dir', root]);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /GDSCRIPT PASS 11/);

  const native = path.join(root, 'src/child.gd');
  const baseline = path.join(root, '.human/baseline.json');
  const accepted = fs.readFileSync(baseline, 'utf8');
  const original = fs.readFileSync(native, 'utf8');
  fs.writeFileSync(human, fs.readFileSync(human, 'utf8').replace('return 11', 'return 12'));
  const badEnv = { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Child.value/0': 'func value() -> int:\n    return "invalid"' }) };
  const badPreview = cli(['sync', 'a2b', '--dir', root]);
  const badApply = cli(['sync', 'a2b', '--apply', '--plan', planId(badPreview.out), '--provider', 'mock', '--dir', root], badEnv);
  assert.equal(badApply.code, 4, badApply.err || badApply.out);
  assert.match(badApply.err, /native build failed \(GDScript\)/);
  assert.equal(fs.readFileSync(native, 'utf8'), original);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
});

test('Rust: staged Cargo build rejects a use after move and accepts a borrow', {
  skip: !toolAvailable('cargo') && 'Cargo is not installed',
}, (t) => {
  const root = project(t, {
    'Cargo.toml': '[package]\nname = "ownership_fixture"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/main.rs': 'fn length(value: String) -> usize { value.len() }\nfn main() { assert_eq!(length(String::from("abc")), 3); println!("OWNERSHIP PASS"); }\n',
  });
  const human = path.join(root, 'human/main.hs');
  const native = path.join(root, 'src/main.rs');
  const baseline = path.join(root, '.human/baseline.json');
  const original = fs.readFileSync(native, 'utf8');
  const accepted = fs.readFileSync(baseline, 'utf8');
  fs.writeFileSync(human, reviewed(fs.readFileSync(human, 'utf8')).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của main\.length\/1\./, 'Borrow the string within the function.\n        return its byte length'));
  const preview = cli(['sync', 'a2b', '--dir', root]);
  assert.equal(preview.code, 0, preview.err);
  const args = ['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root];
  const bad = cli(args, { HS_MOCK_RENDERS: mockMap(t, {
    'a2b:main.length/1': 'fn length(value: String) -> usize { let moved = value; moved.len() + value.len() }',
  }) });
  assert.equal(bad.code, 4, bad.err || bad.out);
  assert.match(bad.err, /E0382|borrow of moved value/);
  assert.equal(fs.readFileSync(native, 'utf8'), original);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
  const applied = cli(args, { HS_MOCK_RENDERS: mockMap(t, {
    'a2b:main.length/1': 'fn length(value: String) -> usize { let borrowed = &value; borrowed.len() }',
  }) });
  assert.equal(applied.code, 0, applied.err || applied.out);
  const run = cli(['run', '--dir', root]);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /OWNERSHIP PASS/);
});

test('Swift: sync preserves protocol conformance, override and argument labels', {
  skip: !toolAvailable('swiftc') && 'Swift is not installed',
}, (t) => {
  const root = project(t, {
    'src/Score.swift': 'protocol Scoring {\n    func value(_ n: Int) -> Int\n}\nclass Score {\n    func value(_ n: Int) -> Int { n }\n}\nclass Counter: Score, Scoring {\n    override func value(_ n: Int) -> Int { n * 2 }\n}\n',
    'src/main.swift': 'let value = Counter().value(4)\nprecondition(value == 8 || value == 12)\nprint("SWIFT PASS", value)\n',
  });
  const human = path.join(root, 'human/Score.hs');
  const native = path.join(root, 'src/Score.swift');
  const baseline = path.join(root, '.human/baseline.json');
  const original = fs.readFileSync(native, 'utf8');
  const accepted = fs.readFileSync(baseline, 'utf8');
  const mirror = fs.readFileSync(human, 'utf8');
  assert.match(mirror, /interface Scoring/);
  assert.match(mirror, /class Counter extends Score implements Scoring/);
  assert.match(mirror, /override Int value\(Int n\)/);
  fs.writeFileSync(human, reviewed(mirror).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của Counter\.value\/1\./, 'return n * 3'));
  const preview = cli(['sync', 'a2b', '--dir', root]);
  assert.equal(preview.code, 0, preview.err);
  const args = ['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root];
  const render = (body) => cli(args, { HS_MOCK_RENDERS: mockMap(t, { 'a2b:Counter.value/1': body }) });
  const changedLabel = render('override func value(number n: Int) -> Int { n * 3 }');
  assert.equal(changedLabel.code, 2, changedLabel.err || changedLabel.out);
  assert.match(changedLabel.err, /preserve the existing Swift declaration/);
  const invalid = render('override func value(_ n: Int) -> Int { return "invalid" }');
  assert.equal(invalid.code, 4, invalid.err || invalid.out);
  assert.match(invalid.err, /native build failed \(Swift\)/);
  assert.equal(fs.readFileSync(native, 'utf8'), original);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
  const applied = render('override func value(_ n: Int) -> Int { n * 3 }');
  assert.equal(applied.code, 0, applied.err || applied.out);
  const run = cli(['run', '--dir', root]);
  assert.equal(run.code, 0, run.err || run.out);
  assert.match(run.out, /SWIFT PASS 12/);
});

for (const [sdk, xcodeSdk] of [['iphonesimulator', 'iphoneos'], ['macosx', 'macosx']]) {
  test(`SwiftUI: init adopts the Xcode source tree and type-checks with ${sdk}`, {
    skip: !toolAvailable('xcrun', ['--sdk', sdk, '--show-sdk-version']) && `${sdk} is not installed`,
  }, (t) => {
    const root = project(t, {
      'Tiny App.xcodeproj/project.pbxproj': `SDKROOT = ${xcodeSdk};\n`,
      'Tiny App/App.swift': 'import SwiftUI\n\n@main\nstruct TinyApp: App {\n    var body: some Scene {\n        WindowGroup { Text(String(total(3))) }\n    }\n    func total(_ n: Int) -> Int { n * 2 }\n}\n',
    });
    const manifest = fs.readFileSync(path.join(root, 'human.manage'), 'utf8');
    assert.match(manifest, /src: "Tiny App"/);
    assert.match(manifest, /framework: SwiftUI/);
    assert.ok(manifest.includes(`swift_sdk: ${sdk}`));
    const human = path.join(root, 'human/App.hs');
    const original = fs.readFileSync(human, 'utf8');
    assert.match(original, /Int total\(Int n\)/);
    assert.match(original, /native-only.*var body: some Scene/);
    const run = cli(['run', '--dir', root]);
    assert.equal(run.code, 0, run.err || run.out);
    assert.ok(run.out.includes(`Swift type check passed (${sdk})`));
    fs.writeFileSync(human, reviewed(original).replace(/CHƯA XÁC NHẬN: mô tả hành vi quan sát được của TinyApp\.total\/1\./, 'return n * 3'));
    const preview = cli(['sync', 'a2b', '--dir', root]);
    assert.equal(preview.code, 0, preview.err);
    const applied = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], {
      HS_MOCK_RENDERS: mockMap(t, { 'a2b:TinyApp.total/1': 'func total(_ n: Int) -> Int { n * 3 }' }),
    });
    assert.equal(applied.code, 0, applied.err || applied.out);
    const native = fs.readFileSync(path.join(root, 'Tiny App/App.swift'), 'utf8');
    assert.match(native, /func total\(_ n: Int\) -> Int \{ n \* 3 \}/);
    assert.match(native, /WindowGroup \{ Text\(String\(total\(3\)\)\) \}/);
  });
}

test('Rust: alignHumanToNative maps Java camelCase methods and UpperCamelCase module containers', () => {
  const N = scanTexts([{
    file: 'src/cli_controller.rs',
    text: 'pub struct Builder;\nimpl Builder {\n    pub fn build_single_part(&self, part_type: i32) -> i32 { part_type }\n}\nfn run_cli() -> i32 { 0 }\n',
  }], 'rust');
  const rawH = scanTexts([{
    file: 'human/cli_controller.hs',
    text: 'class Builder {\n    int buildSinglePart(int partType) { return partType; }\n}\nclass CliController {\n    int runCli() { return 0; }\n}\n',
  }], 'hs');
  const H = alignHumanToNative(rawH, N, 'rust');
  assert.deepEqual([...H.members.keys()].sort(), ['Builder.build_single_part/1', 'cli_controller.run_cli/0']);
  assert.equal(H.members.get('Builder.build_single_part/1').humanName, 'buildSinglePart');
  assert.equal(H.types.has('cli_controller'), true);
  assert.equal(H.types.has('CliController'), false);
});

test('Rust: alignHumanToNative reports SEM002 when snake_case and camelCase claim the same native member', () => {
  const N = scanTexts([{
    file: 'src/calc.rs',
    text: 'pub struct Calc;\nimpl Calc {\n    pub fn add_one(x: i32) -> i32 { x + 1 }\n}\n',
  }], 'rust');
  const rawH = scanTexts([{
    file: 'human/calc.hs',
    text: 'class Calc {\n    int add_one(int x) { return x + 1; }\n    int addOne(int x) { return x + 1; }\n}\n',
  }], 'hs', { collect: true });
  const H = alignHumanToNative(rawH, N, 'rust', { collect: true });
  assert.equal(H.errors.length, 1);
  assert.equal(H.errors[0].code, 'SEM002');
});

test('Rust: camelCase HumanScript method syncs to existing snake_case Rust method', { skip: !toolAvailable('cargo') && 'cargo not installed' }, (t) => {
  const root = project(t, {
    'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
    'src/calc.rs': 'pub struct Calc;\n\nimpl Calc {\n    pub fn add_pair(&self, left_val: i32, right_val: i32) -> i32 {\n        left_val + right_val\n    }\n}\n',
    'src/main.rs': 'mod calc;\nfn main() {\n    assert_eq!(calc::Calc.add_pair(2, 5), 7);\n}\n',
  });
  const human = path.join(root, 'human', 'calc.hs');
  fs.writeFileSync(human, 'class Calc {\n    int addPair(int leftVal, int rightVal) {\n        return leftVal + rightVal;\n    }\n}\n');
  const env = {
    HS_MOCK_RENDERS: mockMap(t, {
      'a2b:Calc.add_pair/2': 'pub fn add_pair(&self, left_val: i32, right_val: i32) -> i32 {\n        left_val + right_val\n    }',
    }),
  };
  const preview = cli(['sync', 'a2b', '--preview', '--dir', root], env);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /render\s+a2b\s+Calc\.add_pair\/2/);
  const applied = cli(['sync', 'a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock', '--dir', root], env);
  assert.equal(applied.code, 0, applied.err || applied.out);
  const status = cli(['status', '--dir', root]);
  assert.equal(status.code, 0, status.err);
  assert.doesNotMatch(status.out, /render|blocked|conflict/);
});
