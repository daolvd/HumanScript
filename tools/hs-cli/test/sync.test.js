'use strict';

// End-to-end tests for `hs init` (from src/) and `hs sync`. The agent is replaced by the `mock`
// provider (HS_MOCK_RENDERS = JSON map "<dir>:<key>" -> member text). Real agents are not called.
// The native build (javac) and the project's main class run for real.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI_DIR = path.resolve(__dirname, '..');
const BIN = path.join(CLI_DIR, 'bin', 'hs.js');
const ROOT = path.resolve(CLI_DIR, '..', '..');
const FIXTURE_SRC = path.join(ROOT, 'examples', 'http-java', 'src');
const PLACEHOLDER_RE = /^ {8}CHƯA XÁC NHẬN:[^\n]*$/m;

function cli(args, env = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-sync-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockFile(t, map) {
  const file = path.join(tmp(t), 'renders.json');
  fs.writeFileSync(file, JSON.stringify(map));
  return file;
}

/** Fresh project with the fixture's src/ copied in and hs init already run. */
function setup(t) {
  const proj = path.join(tmp(t), 'http-java');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  for (const f of fs.readdirSync(FIXTURE_SRC)) fs.copyFileSync(path.join(FIXTURE_SRC, f), path.join(proj, 'src', f));
  const r = cli(['init', '--dir', proj]);
  assert.equal(r.code, 0, r.err);
  return proj;
}

const read = (proj, rel) => fs.readFileSync(path.join(proj, rel), 'utf8');
const write = (proj, rel, text) => fs.writeFileSync(path.join(proj, rel), text, 'utf8');
const planId = (out) => /Plan ([0-9a-f]{16})/.exec(out)[1];

function sync(proj, args, env) {
  return cli(['sync', ...args, '--dir', proj], env);
}

const CONNECT_JAVA = 'String connect() {\n    String body = http.get("https://google.com");\n    return body;\n}';

test('init from src/ mirrors signatures into human/ with unreviewed intent', (t) => {
  const proj = setup(t);
  const gs = read(proj, 'human/GoogleService.hs');
  assert.match(gs, /^class GoogleService \{$/m);
  assert.match(gs, /^    private final HttpService http;$/m);
  assert.match(gs, /^    String connect\(\) \{$/m);
  assert.match(gs, PLACEHOLDER_RE);
  assert.match(gs, /native-only \(chưa chuyển đổi\): GoogleService\(HttpService http\)/);
  assert.match(read(proj, 'human/HttpService.hs'), /^    String get\(String url\);$/m);
  const baseline = JSON.parse(read(proj, '.human/baseline.json'));
  assert.ok(baseline.H['GoogleService.connect/0'] && baseline.N['GoogleService.connect/0']);
  assert.equal(baseline.N['GoogleService.<init>/1'], undefined, 'constructors are native-only, not tracked');
});

test('sync both with no edits is a no-op', (t) => {
  const proj = setup(t);
  const r = sync(proj, ['both']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /no changes/);
});

test('a2b: human edit is rendered into Java, built, run, and the baseline is updated', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  const preview = sync(proj, ['a2b']);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /render\s+a2b\s+GoogleService\.connect\/0/);
  const id = planId(preview.out);
  const map = mockFile(t, { 'a2b:GoogleService.connect/0': CONNECT_JAVA });

  const applied = sync(proj, ['a2b', '--apply', '--plan', id, '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(applied.code, 0, applied.err);
  assert.match(read(proj, 'src/GoogleService.java'), /String body = http\.get/);
  assert.match(read(proj, 'src/GoogleService.java'), /^    String connect\(\) \{$/m, 'indentation of the replaced member is kept');
  assert.equal(sync(proj, ['both']).code, 0);
  assert.match(sync(proj, ['both']).out, /no changes/);
});

test('apply without a confirmed plan id writes nothing (exit 3)', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  const before = read(proj, 'src/GoogleService.java');
  const r = sync(proj, ['a2b', '--apply', '--provider', 'mock'], { HS_MOCK_RENDERS: mockFile(t, {}) });
  assert.equal(r.code, 3);
  assert.equal(read(proj, 'src/GoogleService.java'), before);
});

test('apply with a stale plan id is refused (exit 3)', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  const id = planId(sync(proj, ['a2b']).out);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace('-> http.get("https://google.com")', '-> http.get("https://google.com/")'));
  const r = sync(proj, ['a2b', '--apply', '--plan', id, '--provider', 'mock'], { HS_MOCK_RENDERS: mockFile(t, {}) });
  assert.equal(r.code, 3);
  assert.match(r.err, /plan is [0-9a-f]{16}, not/);
});

test('b2a: native edit is rendered into HumanScript', (t) => {
  const proj = setup(t);
  write(proj, 'src/GoogleService.java', read(proj, 'src/GoogleService.java').replace(
    'return http.get("https://google.com");',
    'String s = http.get("https://google.com");\n        return s;',
  ));
  const preview = sync(proj, ['b2a']);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /render\s+b2a\s+GoogleService\.connect\/0/);
  const id = planId(preview.out);
  const hsMember = 'String connect() {\n    Gọi HTTP GET tới Google và trả về nội dung trang.\n}';
  const map = mockFile(t, { 'b2a:GoogleService.connect/0': hsMember });
  const applied = sync(proj, ['b2a', '--apply', '--plan', id, '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(applied.code, 0, applied.err);
  assert.match(read(proj, 'human/GoogleService.hs'), /Gọi HTTP GET/);
  assert.match(sync(proj, ['both']).out, /no changes/);
});

test('a2b does not overwrite a native-only change (blocked, exit 5 on apply)', (t) => {
  const proj = setup(t);
  write(proj, 'src/GoogleService.java', read(proj, 'src/GoogleService.java').replace('return http.get("https://google.com");', 'return "ok";'));
  const preview = sync(proj, ['a2b']);
  assert.equal(preview.code, 0);
  assert.match(preview.out, /blocked\s+b2a\s+GoogleService\.connect\/0/);
  const r = sync(proj, ['a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock'], { HS_MOCK_RENDERS: mockFile(t, {}) });
  assert.equal(r.code, 5);
  assert.match(read(proj, 'src/GoogleService.java'), /return "ok";/);
});

test('changes on both sides are a conflict: preview exits 3 and nothing is written', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  write(proj, 'src/GoogleService.java', read(proj, 'src/GoogleService.java').replace('return http.get("https://google.com");', 'return "ok";'));
  const human = read(proj, 'human/GoogleService.hs');
  const native = read(proj, 'src/GoogleService.java');
  const preview = sync(proj, ['both']);
  assert.equal(preview.code, 3);
  assert.match(preview.out, /conflict\s+both\s+GoogleService\.connect\/0/);
  const r = sync(proj, ['both', '--apply', '--plan', planId(preview.out), '--provider', 'mock'], { HS_MOCK_RENDERS: mockFile(t, {}) });
  assert.equal(r.code, 3);
  assert.equal(read(proj, 'human/GoogleService.hs'), human);
  assert.equal(read(proj, 'src/GoogleService.java'), native);
});

test('native build failure leaves every accepted file unchanged (exit 4)', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  const before = read(proj, 'src/GoogleService.java');
  const id = planId(sync(proj, ['a2b']).out);
  const map = mockFile(t, { 'a2b:GoogleService.connect/0': 'String connect() {\n    return undefinedSymbol;\n}' });
  const r = sync(proj, ['a2b', '--apply', '--plan', id, '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(r.code, 4, r.err);
  assert.equal(read(proj, 'src/GoogleService.java'), before);
});

test('provider output for the wrong member is rejected (GEN001, exit 2)', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  const before = read(proj, 'src/GoogleService.java');
  const id = planId(sync(proj, ['a2b']).out);
  const map = mockFile(t, { 'a2b:GoogleService.connect/0': 'String other() {\n    return "x";\n}' });
  const r = sync(proj, ['a2b', '--apply', '--plan', id, '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(r.code, 2);
  assert.match(r.err, /GEN001 candidate is other\/0, expected connect\/0/);
  assert.equal(read(proj, 'src/GoogleService.java'), before);
});

test('adding then deleting a human method, deletion needs --allow-delete', (t) => {
  const proj = setup(t);
  const hs = read(proj, 'human/GoogleService.hs');
  write(proj, 'human/GoogleService.hs', hs.replace(/\}\s*$/, '    int answer() {\n        -> 42\n    }\n}\n'));
  const add = sync(proj, ['a2b']);
  assert.match(add.out, /render\s+a2b\s+GoogleService\.answer\/0/);
  const map = mockFile(t, { 'a2b:GoogleService.answer/0': 'int answer() {\n    return 42;\n}' });
  const applied = sync(proj, ['a2b', '--apply', '--plan', planId(add.out), '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(applied.code, 0, applied.err);
  assert.match(read(proj, 'src/GoogleService.java'), /^    int answer\(\) \{\n {8}return 42;\n {4}\}$/m);

  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(/\s*int answer\(\) \{[\s\S]*?\}\n/, '\n'));
  const del = sync(proj, ['a2b']);
  assert.match(del.out, /blocked\s+a2b\s+GoogleService\.answer\/0/);
  const blocked = sync(proj, ['a2b', '--apply', '--plan', planId(del.out)]);
  assert.equal(blocked.code, 5);
  const allowed = sync(proj, ['a2b', '--allow-delete']);
  assert.match(allowed.out, /delete\s+a2b\s+GoogleService\.answer\/0/);
  const done = sync(proj, ['a2b', '--allow-delete', '--apply', '--plan', planId(allowed.out)]);
  assert.equal(done.code, 0, done.err);
  assert.doesNotMatch(read(proj, 'src/GoogleService.java'), /answer/);
});

test('unknown direction, provider and missing agent are refused', (t) => {
  const proj = setup(t);
  assert.equal(sync(proj, ['sideways']).code, 64);
  assert.equal(cli(['sync', 'a2b', '--provider', 'nope', '--dir', proj]).code, 64);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '-> http.get("https://google.com")'));
  const id = planId(sync(proj, ['a2b']).out);
  assert.equal(sync(proj, ['a2b', '--apply', '--plan', id]).code, 6, 'rendering without an agent');
});

test('sync direction aliases a>b, b>a and a<>b are accepted', (t) => {
  const proj = setup(t);
  assert.equal(sync(proj, ['a>b']).code, 0);
  assert.equal(sync(proj, ['b>a']).code, 0);
  assert.equal(sync(proj, ['a<>b']).code, 0);
});

test('a2b: a new class in human/ creates its native file and gets its members', (t) => {
  const proj = setup(t);
  write(proj, 'human/Tally.hs', 'class Tally {\n    int total(int a) {\n        -> a\n    }\n}\n');
  const preview = sync(proj, ['a2b']);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /render\s+a2b\s+Tally\.total\/1\s+human\/Tally\.hs -> src\/Tally\.java \(new file\)/);
  const map = mockFile(t, { 'a2b:Tally.total/1': 'int total(int a) {\n    return a;\n}' });
  const r = sync(proj, ['a2b', '--apply', '--plan', planId(preview.out), '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(r.code, 0, r.err);
  const java = read(proj, 'src/Tally.java');
  assert.match(java, /^class Tally \{$/m);
  assert.match(java, /^    int total\(int a\) \{$/m);
  assert.match(sync(proj, ['both']).out, /no changes/);
});

test('b2a: a new Java class creates its HumanScript file and gets its members', (t) => {
  const proj = setup(t);
  write(proj, 'src/Extra.java', 'class Extra {\n    int one() {\n        return 1;\n    }\n}\n');
  const preview = sync(proj, ['b2a']);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /render\s+b2a\s+Extra\.one\/0/);
  const map = mockFile(t, { 'b2a:Extra.one/0': 'int one() {\n    -> 1\n}' });
  const r = sync(proj, ['b2a', '--apply', '--plan', planId(preview.out), '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(r.code, 0, r.err);
  const hs = read(proj, 'human/Extra.hs');
  assert.match(hs, /^class Extra \{$/m);
  assert.match(hs, /^    int one\(\) \{$/m);
  assert.match(sync(proj, ['both']).out, /no changes/);
});
