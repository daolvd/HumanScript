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
const { Readable } = require('node:stream');
const { main } = require('../src/cli');

const CLI_DIR = path.resolve(__dirname, '..');
const BIN = path.join(CLI_DIR, 'bin', 'hs.js');
const ROOT = path.resolve(CLI_DIR, '..', '..');
const FIXTURE_SRC = path.join(ROOT, 'examples', 'http-java', 'src');
const PLACEHOLDER_RE = /^ {8}CHƯA XÁC NHẬN:[^\n]*$/m;

function cli(args, env = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, ...(args[0] === 'init' ? ['--offline'] : [])], { encoding: 'utf8', env: { ...process.env, HS_PROVIDER: '', HS_MODEL: '', CLAUDECODE: '', CODEX_THREAD_ID: '', ...env } });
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
/** Marks every purpose as reviewed, so a member counts as reviewed once its body is written too. */
const reviewed = (text) => text.replace(/purpose\("CHƯA XÁC NHẬN:[^"]*"\)/g, 'purpose("Reviewed.")');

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

test('sync reports an obsolete arrow return before creating an apply plan', (t) => {
  const proj = setup(t);
  const human = 'human/GoogleService.hs';
  const native = 'src/GoogleService.java';
  const before = read(proj, native);
  write(proj, human, read(proj, human).replace(PLACEHOLDER_RE, '        -> "old return"'));
  const line = read(proj, human).split('\n').findIndex((text) => text.includes('->')) + 1;
  const preview = sync(proj, ['a2b']);
  assert.equal(preview.code, 2, preview.out);
  assert.ok(preview.err.includes(`SYN002 ${human}:${line}:9`), preview.err);
  assert.equal(read(proj, native), before);
});

test('sync get and set use a top-level boolean and preserve manifest comments and line endings', (t) => {
  const proj = setup(t);
  const original = read(proj, 'human.manage');
  assert.equal(sync(proj, ['get']).out, 'autosync: false\n');
  const old = original.replace(/^autosync: false\n/m, '').replaceAll('\n', '\r\n');
  write(proj, 'human.manage', old);
  assert.equal(sync(proj, ['get']).out, 'autosync: false\n');
  assert.equal(sync(proj, ['set', 'true']).code, 0);
  assert.equal(read(proj, 'human.manage'), 'autosync: true\r\n' + old);
  write(proj, 'human.manage', 'autosync: true  # project preference\r\n' + old);
  assert.equal(sync(proj, ['set', 'false']).out, 'autosync: false\n');
  assert.equal(read(proj, 'human.manage'), 'autosync: false  # project preference\r\n' + old);
  assert.equal(sync(proj, ['set', 'auto']).code, 64);
  write(proj, 'human.manage', 'autosync: "true"\r\n' + old);
  const invalid = sync(proj, ['get']);
  assert.equal(invalid.code, 2);
  assert.match(invalid.err, /declare autosync once at the top level as true or false/);
});

test('save sync obeys autosync, accepts metadata and recommends material changes for review', (t) => {
  const proj = setup(t);
  const native = 'src/GoogleService.java';
  const baseline = '.human/baseline.json';
  const initial = read(proj, baseline);
  const original = read(proj, native);
  write(proj, native, original.replace('String connect() {', 'String connect() {\n        // Explain the request.'));
  assert.equal(sync(proj, ['set', 'false']).code, 0);
  assert.equal(sync(proj, ['recommend', '--on-save', native]).out, '');
  assert.equal(read(proj, baseline), initial);
  const manual = sync(proj, ['recommend']);
  assert.match(manual.out, /accept +b2a +GoogleService\.connect\/0/);
  assert.match(manual.out, /hs sync --config --apply --plan [0-9a-f]{16}\n/);
  assert.equal(read(proj, baseline), initial);
  const applied = sync(proj, ['both', '--apply', '--plan', planId(manual.out)]);
  assert.equal(applied.code, 0, applied.err);
  assert.notEqual(read(proj, baseline), initial);

  write(proj, native, original.replace('String connect() {', 'String connect() {\n        // New explanation.'));
  assert.equal(sync(proj, ['set', 'true']).code, 0);
  assert.equal(sync(proj, ['recommend', '--on-save', 'other/GoogleService.java']).out, '');
  const automatic = sync(proj, ['recommend', '--on-save', native]);
  assert.equal(automatic.code, 0, automatic.err);
  assert.match(automatic.out, /Auto sync recorded 1 comment or purpose change/);
  assert.match(sync(proj, []).out, /no changes/);

  const accepted = read(proj, baseline);
  write(proj, native, read(proj, native).replace('"https://google.com"', '"https://example.com"'));
  const material = sync(proj, ['recommend', '--on-save', native]);
  assert.equal(material.code, 0, material.err);
  assert.match(material.out, /render +b2a +GoogleService\.connect\/0/);
  assert.equal(read(proj, baseline), accepted);
});

test('recommend preserves manifest provider order and refuses invalid provider lists', (t) => {
  const proj = setup(t);
  const manifest = read(proj, 'human.manage').replace(/^provider:.*\n/m, '');
  write(proj, 'src/GoogleService.java', read(proj, 'src/GoogleService.java').replace('"https://google.com"', '"https://example.com"'));

  write(proj, 'human.manage', `provider: codex --mode test-model, claude, agy --model test/agy\n${manifest}`);
  const recommended = sync(proj, ['recommend']);
  assert.equal(recommended.code, 0, recommended.err);
  assert.match(recommended.out, /Provider order: codex \(test-model\), claude, agy \(test\/agy\)/);
  assert.match(recommended.out, /hs sync --config --apply --plan [0-9a-f]{16}\n/);

  for (const invalid of ['[]', '[codex, codex --model test-model]', '[codex, unknown]']) {
    write(proj, 'human.manage', `provider: ${invalid}\n${manifest}`);
    const rejected = sync(proj, ['recommend']);
    assert.equal(rejected.code, 2);
    assert.match(rejected.err, /provider must be an agent name or a list of distinct names/);
  }
  for (const invalid of ['codex --model', 'codex --model $(test)', 'agy --tools none']) {
    write(proj, 'human.manage', `provider: ${invalid}\n${manifest}`);
    assert.match(sync(proj, ['recommend']).err, /expected (codex|agy) \[--model MODEL_ID\]/);
  }
  for (const invalid of ['codex --yolo, claude', 'agy --model test-model --yolo']) {
    write(proj, 'human.manage', `provider: ${invalid}\n${manifest}`);
    const unrestricted = sync(proj, ['recommend']);
    assert.equal(unrestricted.code, 5, unrestricted.err);
    assert.match(unrestricted.err, /--yolo is blocked/);
  }
});

test('manual sync applies with the manifest providers in order and stops on a rejected translation', (t) => {
  const proj = setup(t);
  const bin = tmp(t);
  const log = path.join(bin, 'provider.log');
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
if (process.argv.includes('--model') || process.argv[process.argv.indexOf('--tools') + 1] !== '') process.exit(64);
require('node:fs').appendFileSync(process.env.HS_TEST_LOG, 'claude\\n');
process.exit(7);
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const checking = prompt.startsWith('Check a translation');
if (process.argv[process.argv.indexOf('--model') + 1] !== (process.env.HS_EXPECTED_MODEL || 'test-model')
    || process.argv[process.argv.indexOf('--sandbox') + 1] !== 'read-only') process.exit(7);
fs.appendFileSync(process.env.HS_TEST_LOG, (checking ? 'verify' : 'render') + '\\n');
const candidate = checking
  ? { match: !prompt.includes('wrong.example'), issues: ['wrong address'] }
  : { member: ${JSON.stringify(CONNECT_JAVA)}, notes: [] };
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], JSON.stringify(candidate));
`, { mode: 0o700 });
  const env = { PATH: bin + path.delimiter + process.env.PATH, HS_TEST_LOG: log, HS_CLAUDE_MODEL: '', HS_PROVIDER: 'codex', HS_MODEL: 'other-model', CODEX_THREAD_ID: 'test' };
  const manifest = read(proj, 'human.manage').replace(/^provider:.*\n/m, '');
  write(proj, 'human.manage', `provider: [claude, codex --mode test-model]\n${manifest}`);
  const human = 'human/GoogleService.hs';
  const baseline = '.human/baseline.json';
  const native = 'src/GoogleService.java';
  const edited = reviewed(read(proj, human)).replace(PLACEHOLDER_RE, '        Fetch the google.com homepage.');
  write(proj, human, edited);
  const preview = sync(proj, [], env);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /Provider order: claude, codex \(test-model\)/);
  assert.match(preview.out, /hs sync --apply --plan [0-9a-f]{16}\n/);
  assert.equal(fs.existsSync(log), false);
  const json = sync(proj, ['--config', '--preview', '--json'], env);
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out).providerOrder, ['claude', 'codex (test-model)']);
  assert.equal(JSON.parse(json.out).id, planId(preview.out));
  assert.equal(fs.existsSync(log), false);
  const terminal = sync(proj, ['--preview', '--json'], env);
  assert.equal(terminal.code, 0, terminal.err);
  assert.deepEqual(JSON.parse(terminal.out), JSON.parse(json.out));
  const sessionDefault = sync(proj, ['--provider', 'codex', '--preview', '--json'], env);
  assert.equal(sessionDefault.code, 0, sessionDefault.err);
  assert.deepEqual(JSON.parse(sessionDefault.out).providerOrder, ['codex']);
  assert.equal(sync(proj, ['--config', '--provider', 'codex'], env).code, 64);
  assert.equal(sync(proj, ['--model', 'session-model'], env).code, 64);
  const apply = sync(proj, ['--apply', '--plan', planId(preview.out)], env);
  assert.equal(apply.code, 0, apply.err);
  assert.match(apply.out, /Trying codex[\s\S]*Provider: codex/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'claude\nrender\nverify\n');
  assert.match(read(proj, native), /google\.com/);

  write(proj, 'human.manage', `provider: [codex --model test-model, claude]\n${manifest}`);
  write(proj, human, edited.replace('google.com', 'wrong.example'));
  const review = sync(proj, ['--config', '--preview'], env);
  const before = read(proj, baseline);
  const rejected = sync(proj, ['--config', '--apply', '--plan', planId(review.out)], env);
  assert.equal(rejected.code, 2, rejected.err);
  assert.match(rejected.err, /GEN002[\s\S]*wrong address/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'claude\nrender\nverify\nrender\nverify\n');
  assert.equal(read(proj, baseline), before);

  write(proj, human, edited.replace('Fetch the', 'Retrieve the'));
  const skillProvider = ['--provider', 'codex', '--model', 'session-model'];
  const skillPlan = sync(proj, [...skillProvider, '--preview'], env);
  assert.equal(skillPlan.code, 0, skillPlan.err);
  assert.match(skillPlan.out, /Provider order: codex \(session-model\)/);
  const skillApply = sync(proj, [...skillProvider, '--apply', '--plan', planId(skillPlan.out)], { ...env, HS_EXPECTED_MODEL: 'session-model' });
  assert.equal(skillApply.code, 0, skillApply.err);
  assert.match(skillApply.out, /Provider: codex \(session-model\)/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'claude\nrender\nverify\nrender\nverify\nrender\nverify\n');
});

test('bare terminal sync confirms the displayed plan and refuses a changed manifest', async (t) => {
  const proj = setup(t);
  const native = 'src/GoogleService.java';
  const manifest = read(proj, 'human.manage');
  const baseline = '.human/baseline.json';
  const before = read(proj, baseline);
  write(proj, native, read(proj, native).replace('String connect() {', 'String connect() {\n        // Explain the request.'));
  const terminal = async (answer, flags = [], onPrompt = () => {}) => {
    let output = '';
    let errors = '';
    const input = Object.assign(Readable.from([answer]), { isTTY: true });
    const code = await main(['sync', '--dir', proj, ...flags], {
      input,
      out: { isTTY: true, write(text) {
        output += text;
        if (text.startsWith('Apply this plan?')) onPrompt();
      } },
      err: { write(text) { errors += text; } },
    });
    return { code, output, errors };
  };

  const preview = await terminal('y\n', ['--preview']);
  assert.equal(preview.code, 0, preview.errors);
  assert.doesNotMatch(preview.output, /Apply this plan\?/);
  const cancelled = await terminal('\n');
  assert.equal(cancelled.code, 1, cancelled.errors);
  assert.match(cancelled.output, /Cancelled/);
  const stale = await terminal('yes\n', [], () => write(proj, 'human.manage',
    manifest.replace(/^provider:.*$/m, 'provider: codex --model new-model')));
  assert.equal(stale.code, 3, stale.errors);
  assert.match(stale.errors, /human.manage changed since preview/);
  assert.equal(read(proj, baseline), before);
  const applied = await terminal('y\n');
  assert.equal(applied.code, 0, applied.errors);
  assert.match(applied.output, /Applied 1 operation/);
  assert.notEqual(read(proj, baseline), before);
});

test('an unrecognized framework still supports native adoption and bidirectional sync', (t) => {
  const proj = tmp(t);
  fs.mkdirSync(path.join(proj, 'backend'));
  write(proj, 'package.json', '{"dependencies":{"custom-framework":"1.0.0"}}');
  write(proj, 'backend/service.js', 'function greet(name) { return name; }\n');
  const init = cli(['init', '--dir', proj, '--doc-lang', 'en']);
  assert.equal(init.code, 0, init.err);
  assert.match(init.out, /JavaScript, source backend.*1 member\(s\) mapped/);
  assert.match(init.out, /no framework detected; using the JavaScript adapter for normal sync/);

  const human = 'human/service.hs';
  const native = 'backend/service.js';
  const key = 'service.greet/1';
  const context = read(proj, 'project.context.md');
  assert.match(context, /`human\/service\.hs` ↔ `backend\/service\.js`/);
  assert.match(context, /`package\.json`/);
  assert.doesNotMatch(context, /custom-framework/);
  assert.deepEqual(JSON.parse(read(proj, '.human/maps.json'))[key], { human, native });

  write(proj, human, read(proj, human)
    .replace(/purpose\("UNREVIEWED:[^"]*"\)/g, 'purpose("Format a greeting.")')
    .replace(/^ {8}UNREVIEWED:.*$/m, '        Return the name in uppercase.'));
  const forward = sync(proj, ['a2b']);
  assert.equal(forward.code, 0, forward.err);
  assert.match(forward.out, /render\s+a2b\s+service\.greet\/1/);
  const upper = 'function greet(name) { return name.toUpperCase(); }';
  const applied = sync(proj, ['a2b', '--apply', '--plan', planId(forward.out), '--provider', 'mock'],
    { HS_MOCK_RENDERS: mockFile(t, { [`a2b:${key}`]: upper }) });
  assert.equal(applied.code, 0, applied.err);
  assert.equal(read(proj, native).trim(), upper);

  write(proj, native, 'function greet(name) { return name.toLowerCase(); }\n');
  const reverse = sync(proj, ['b2a']);
  assert.equal(reverse.code, 0, reverse.err);
  assert.match(reverse.out, /render\s+b2a\s+service\.greet\/1/);
  const reverseApplied = sync(proj, ['b2a', '--apply', '--plan', planId(reverse.out), '--provider', 'mock'], {
    HS_MOCK_RENDERS: mockFile(t, { [`b2a:${key}`]: 'Any greet(Any name) {\n    Return the name in lowercase.\n}' }),
  });
  assert.equal(reverseApplied.code, 0, reverseApplied.err);
  assert.match(read(proj, human), /Return the name in lowercase/);
  assert.match(sync(proj, ['both']).out, /no changes/);
});

test('a2b: human edit is rendered into Java, built, run, and the baseline is updated', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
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
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
  const before = read(proj, 'src/GoogleService.java');
  const r = sync(proj, ['a2b', '--apply', '--provider', 'mock'], { HS_MOCK_RENDERS: mockFile(t, {}) });
  assert.equal(r.code, 3);
  assert.equal(read(proj, 'src/GoogleService.java'), before);
});

test('apply with a stale plan id is refused (exit 3)', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
  const id = planId(sync(proj, ['a2b']).out);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace('return http.get("https://google.com")', 'return http.get("https://google.com/")'));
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
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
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
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
  const before = read(proj, 'src/GoogleService.java');
  const id = planId(sync(proj, ['a2b']).out);
  const map = mockFile(t, { 'a2b:GoogleService.connect/0': 'String connect() {\n    return undefinedSymbol;\n}' });
  const r = sync(proj, ['a2b', '--apply', '--plan', id, '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(r.code, 4, r.err);
  assert.equal(read(proj, 'src/GoogleService.java'), before);
});

test('provider output for the wrong member is rejected (GEN001, exit 2)', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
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
  write(proj, 'human/GoogleService.hs', hs.replace(/\}\s*$/, '    int answer() {\n        return 42\n    }\n}\n'));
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
  write(proj, 'human.manage', read(proj, 'human.manage').replace(/^provider:.*\n/m, ''));
  assert.equal(sync(proj, ['sideways']).code, 64);
  assert.equal(cli(['sync', 'a2b', '--provider', 'nope', '--dir', proj]).code, 64);
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, 'return http.get("https://google.com")'));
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
  write(proj, 'human/Tally.hs', 'class Tally {\n    int total(int a) {\n        return a\n    }\n}\n');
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
  const map = mockFile(t, { 'b2a:Extra.one/0': 'int one() {\n    return 1\n}' });
  const r = sync(proj, ['b2a', '--apply', '--plan', planId(preview.out), '--provider', 'mock'], { HS_MOCK_RENDERS: map });
  assert.equal(r.code, 0, r.err);
  const hs = read(proj, 'human/Extra.hs');
  assert.match(hs, /^class Extra \{$/m);
  assert.match(hs, /^    int one\(\) \{$/m);
  assert.match(sync(proj, ['both']).out, /no changes/);
});

// ---------- human.manage `sync:` decides the allowed directions ----------

function setManifestSync(proj, value) {
  const file = path.join(proj, 'human.manage');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^    sync: BIDIRECTIONAL$/m);
  fs.writeFileSync(file, text.replace(/^    sync: BIDIRECTIONAL$/m, `    sync: ${value}`));
}

test('sync FORWARD: a2b is allowed; b2a and both are refused with exit 6 and nothing is written', (t) => {
  const proj = setup(t);
  setManifestSync(proj, 'FORWARD');
  for (const mode of ['b2a', 'both']) {
    const r = cli(['sync', mode, '--dir', proj]);
    assert.equal(r.code, 6, r.out + r.err);
    assert.match(r.err, new RegExp(`hs sync ${mode} is not allowed: human.manage sync is FORWARD`));
  }
  const ok = cli(['sync', 'a2b', '--dir', proj]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /Plan [0-9a-f]{16} \(mode a2b\)/);
});

test('sync BIDIRECTIONAL: a2b, b2a and both are all allowed', (t) => {
  const proj = setup(t);
  for (const mode of ['a2b', 'b2a', 'both']) {
    const r = cli(['sync', mode, '--dir', proj]);
    assert.equal(r.code, 0, `${mode}: ${r.err}`);
  }
});

test('sync without a direction uses what the manifest allows: a2b for FORWARD, both for BIDIRECTIONAL', (t) => {
  const proj = setup(t);
  assert.match(cli(['sync', '--dir', proj]).out, /\(mode both\)/);
  setManifestSync(proj, 'FORWARD');
  assert.match(cli(['sync', '--dir', proj]).out, /\(mode a2b\)/);
});

test('sync: an unknown value in human.manage is refused (exit 2) and names the allowed values', (t) => {
  const proj = setup(t);
  setManifestSync(proj, 'B2A');
  const r = cli(['sync', 'both', '--dir', proj]);
  assert.equal(r.code, 2);
  assert.match(r.err, /module field 'sync' must be FORWARD or BIDIRECTIONAL/);
});

test('sync FORWARD: a Java native edit is not synced back by a2b, and is named in the plan as blocked', (t) => {
  const proj = setup(t);
  setManifestSync(proj, 'FORWARD');
  write(proj, 'src/Main.java', read(proj, 'src/Main.java').replace('return "ok";', 'return "ok!";'));
  const r = cli(['sync', 'a2b', '--dir', proj]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /blocked/);
  assert.match(r.out, /native-side change is not overwritten in a2b \(FORWARD\) mode/);
  assert.match(read(proj, 'src/Main.java'), /return "ok!";/, 'native file is left as the user wrote it');
});

// ---------- smarter sync: accept without agent, placeholders, --prefer, verify, plan hints ----------

/** A project whose GoogleService.connect member is reviewed and synced (baseline accepted). */
function reviewedProject(t) {
  const proj = setup(t);
  const env = { HS_MOCK_RENDERS: mockFile(t, { 'a2b:GoogleService.connect/0': 'public String connect() {\n        return http.get("https://google.com");\n    }' }) };
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, '        return http.get("https://google.com")'));
  const p = cli(['sync', 'a2b', '--dir', proj], env);
  const a = cli(['sync', 'a2b', '--apply', '--plan', planId(p.out), '--provider', 'mock', '--dir', proj], env);
  assert.equal(a.code, 0, a.err || a.out);
  return { proj, env };
}

test('purpose-only edit in HumanScript is accepted without an agent (no --provider needed)', (t) => {
  const { proj } = reviewedProject(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(/purpose\("Reviewed\."\)\n(\s*return http)/, 'purpose("Opens the Google page.")\n$1'));
  const p = cli(['sync', 'both', '--dir', proj]);
  assert.match(p.out, /accept\s+a2b\s+GoogleService\.connect\/0/);
  const a = cli(['sync', 'both', '--apply', '--plan', planId(p.out), '--dir', proj]);
  assert.equal(a.code, 0, a.err || a.out);
  assert.match(a.out, /Baseline updated; no file was written/);
  assert.match(cli(['sync', 'both', '--dir', proj]).out, /no changes/);
});

test('comment-only edit in native code is accepted without an agent', (t) => {
  const { proj } = reviewedProject(t);
  write(proj, 'src/GoogleService.java', read(proj, 'src/GoogleService.java').replace('return http.get("https://google.com");', 'return http.get("https://google.com"); // the page'));
  const p = cli(['sync', 'both', '--dir', proj]);
  assert.match(p.out, /accept\s+b2a\s+GoogleService\.connect\/0/);
  assert.doesNotMatch(p.out, /render/);
});

test('a HumanScript member with an unreviewed purpose is blocked and never sent to the agent', (t) => {
  const proj = setup(t);
  // Body written, purpose still unreviewed.
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace(PLACEHOLDER_RE, '        return http.get("https://google.com")'));
  const p = cli(['sync', 'a2b', '--dir', proj]);
  assert.match(p.out, /blocked\s+a2b\s+GoogleService\.connect\/0/);
  assert.match(p.out, /unreviewed/);
});

test('--prefer human resolves a conflict by rendering the human side; --prefer native the other way', (t) => {
  const { proj, env } = reviewedProject(t);
  write(proj, 'human/GoogleService.hs', read(proj, 'human/GoogleService.hs').replace('return http.get("https://google.com")', 'return http.get("https://google.com/a")'));
  write(proj, 'src/GoogleService.java', read(proj, 'src/GoogleService.java').replace('"https://google.com"', '"https://google.com/b"'));
  assert.equal(cli(['sync', 'both', '--dir', proj]).code, 3);
  const h = cli(['sync', 'both', '--prefer', 'human', '--dir', proj]);
  assert.equal(h.code, 0, h.err);
  assert.match(h.out, /render\s+a2b\s+GoogleService\.connect\/0/);
  assert.match(h.out, /--prefer human keeps the human side/);
  assert.match(h.out, /--apply --plan [0-9a-f]{16} --prefer human/);
  const n = cli(['sync', 'both', '--prefer', 'native', '--dir', proj]);
  assert.match(n.out, /render\s+b2a\s+GoogleService\.connect\/0/);
  assert.ok(env);
});

test('the second check rejects a translation that drops part of its source (GEN002) and writes nothing', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, '        return http.get("https://google.com")'));
  const before = read(proj, 'src/GoogleService.java');
  const env = {
    HS_MOCK_RENDERS: mockFile(t, { 'a2b:GoogleService.connect/0': 'public String connect() {\n        return "x";\n    }' }),
    HS_MOCK_VERIFY: mockFile(t, { 'a2b:GoogleService.connect/0': { match: false, issues: ['does not call http.get'] } }),
  };
  const p = cli(['sync', 'a2b', '--dir', proj], env);
  const a = cli(['sync', 'a2b', '--apply', '--plan', planId(p.out), '--provider', 'mock', '--dir', proj], env);
  assert.equal(a.code, 2, a.out);
  assert.match(a.err, /GEN002[\s\S]*does not call http\.get/);
  assert.equal(read(proj, 'src/GoogleService.java'), before);
  // --no-verify skips the check; the native build and Main still run (a wrong render would fail there, exit 4).
  const env2 = {
    HS_MOCK_RENDERS: mockFile(t, { 'a2b:GoogleService.connect/0': 'public String connect() {\n        return http.get("https://google.com");\n    }' }),
    HS_MOCK_VERIFY: env.HS_MOCK_VERIFY,
  };
  const b = cli(['sync', 'a2b', '--apply', '--plan', planId(p.out), '--provider', 'mock', '--no-verify', '--dir', proj], env2);
  assert.equal(b.code, 0, b.err || b.out);
  assert.match(b.out, /--- written src\/GoogleService\.java \(GoogleService\.connect\/0, a2b\)/);
});

test('applying with the plan id of another mode names the right command', (t) => {
  const proj = setup(t);
  write(proj, 'human/GoogleService.hs', reviewed(read(proj, 'human/GoogleService.hs')).replace(PLACEHOLDER_RE, '        return http.get("https://google.com")'));
  const p = cli(['sync', 'both', '--dir', proj]);
  const a = cli(['sync', 'a2b', '--apply', '--plan', planId(p.out), '--provider', 'mock', '--dir', proj]);
  assert.equal(a.code, 3);
  assert.match(a.err, new RegExp(`That id is the plan of mode both: run hs sync both --apply --plan ${planId(p.out)}`));
});

test('batched render and verify preserve ordering and per-member verdicts', (t) => {
  const { renderMany, verifyMany } = require('../src/providers');
  const map = mockFile(t, { 'a2b:A.f/0': 'int f() { return 1; }', 'a2b:A.g/0': 'int g() { return 2; }', 'a2b:A.h/0': null });
  const verify = mockFile(t, { 'a2b:A.g/0': { match: false, issues: ['wrong'] } });
  const old = { r: process.env.HS_MOCK_RENDERS, v: process.env.HS_MOCK_VERIFY };
  process.env.HS_MOCK_RENDERS = map;
  process.env.HS_MOCK_VERIFY = verify;
  t.after(() => {
    process.env.HS_MOCK_RENDERS = old.r || '';
    process.env.HS_MOCK_VERIFY = old.v || '';
  });
  const reqs = ['f', 'g', 'h'].map((n) => ({ dir: 'a2b', key: `A.${n}/0`, sourceText: n, candidate: n }));
  const r = renderMany('mock', reqs);
  assert.deepEqual(r.map((x) => x.member), ['int f() { return 1; }', 'int g() { return 2; }', null]);
  const v = verifyMany('mock', reqs);
  assert.deepEqual(v.map((x) => x.match), [true, false, true]);
  assert.deepEqual(v[1].issues, ['wrong']);
});

test('agent workers overlap, stay within the limit, and retain failures in input order', (t) => {
  const { renderMany } = require('../src/providers');
  const dir = tmp(t);
  const trace = path.join(dir, 'trace');
  fs.writeFileSync(trace, '');
  fs.writeFileSync(path.join(dir, 'claude'), String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const trace = process.env.HS_TEST_WORKER_TRACE;
const input = fs.readFileSync(0, 'utf8');
const id = /Member id: (A\.\w+\/0)/.exec(input)[1];
const log = (event) => fs.appendFileSync(trace, event + ':' + id + '\n');
log('start');
async function finish() {
  const awaitedEvent = {
    'A.first/0': 'end:A.second/0',
    'A.second/0': 'start:A.first/0',
  }[id];
  if (awaitedEvent) {
    const deadline = Date.now() + 5000;
    while (!fs.readFileSync(trace, 'utf8').includes(awaitedEvent)) {
      if (Date.now() > deadline) process.exit(99);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  log('end');
  if (id === 'A.fail/0') process.exit(9);
  console.log(JSON.stringify({ member: id, notes: [] }));
}
finish();
`, { mode: 0o700 });
  const changes = { PATH: `${dir}${path.delimiter}${process.env.PATH}`, HS_CONCURRENCY: '2', HS_TEST_WORKER_TRACE: trace };
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, changes);
  const reqs = ['first', 'second', 'fail', 'last'].map((name) => ({ dir: 'a2b', key: `A.${name}/0`, sourceText: name }));
  const results = renderMany('claude', reqs);
  assert.deepEqual(results.map(({ member, error }) => member || error?.code), ['A.first/0', 'A.second/0', 7, 'A.last/0'], JSON.stringify(results));
  assert.match(results[2].error.message, /exit 9/);
  let active = 0;
  let peak = 0;
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n');
  for (const event of events) {
    active += event.startsWith('start:') ? 1 : -1;
    peak = Math.max(peak, active);
  }
  assert.equal(events.length, 8);
  assert.equal(active, 0);
  assert.equal(peak, 2);
  assert.ok(events.indexOf('end:A.second/0') < events.indexOf('end:A.first/0'));
  for (const limit of ['0', '-1', '1.5', 'NaN', '33', '']) {
    process.env.HS_CONCURRENCY = limit;
    assert.throws(() => renderMany('claude', reqs), { exitCode: 64, message: /1 to 32/ });
  }
  assert.deepEqual(renderMany('claude', []), []);
});

test('hs status says where the project stands; hs skill update refreshes the skill copy', (t) => {
  const proj = setup(t);
  const s = cli(['status', '--dir', proj]);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /sync BIDIRECTIONAL/);
  assert.match(s.out, /unreviewed \(CHƯA XÁC NHẬN \/ UNREVIEWED\): \d+/);
  const skill = path.join(proj, '.claude', 'skills', 'hs', 'SKILL.md');
  assert.match(cli(['skill', 'update', '--dir', proj]).out, /up to date/);
  fs.writeFileSync(skill, 'old\n');
  assert.match(cli(['skill', 'update', '--dir', proj]).out, /updated .*\.bak/);
  assert.equal(fs.readFileSync(`${skill}.bak`, 'utf8'), 'old\n');
  assert.match(fs.readFileSync(skill, 'utf8'), /^name: hs$/m);
});

test('a member removed on both sides still requires native validation before acceptance', (t) => {
  const { proj } = reviewedProject(t);
  write(proj, 'human/GoogleService.hs', 'class GoogleService {\n}\n');
  write(proj, 'src/GoogleService.java', 'class GoogleService {\n}\n');
  const p = cli(['sync', 'both', '--dir', proj]);
  assert.match(p.out, /accept\s+both\s+GoogleService\.connect\/0/);
  assert.doesNotMatch(p.out, /conflict\s+both\s+GoogleService\.connect/);
  assert.ok(JSON.parse(read(proj, '.human/baseline.json')).H['GoogleService.connect/0']);

  const failed = cli(['sync', 'both', '--apply', '--plan', planId(p.out), '--dir', proj]);
  assert.equal(failed.code, 4, failed.err || failed.out);
  assert.ok(JSON.parse(read(proj, '.human/baseline.json')).N['GoogleService.connect/0']);
});

test('a member removed on both sides is dropped from the baseline without an agent after validation', (t) => {
  const proj = tmp(t);
  fs.mkdirSync(path.join(proj, 'src'));
  write(proj, 'src/Main.java', 'class Main {\n    public static void main(String[] args) {}\n}\n');
  write(proj, 'src/Unused.java', 'class Unused {\n    int value() { return 42; }\n}\n');
  const init = cli(['init', '--dir', proj]);
  assert.equal(init.code, 0, init.err || init.out);
  write(proj, 'human/Unused.hs', 'class Unused {\n}\n');
  write(proj, 'src/Unused.java', 'class Unused {\n}\n');
  const p = cli(['sync', 'both', '--dir', proj]);
  assert.match(p.out, /accept\s+both\s+Unused\.value\/0/);
  const applied = cli(['sync', 'both', '--apply', '--plan', planId(p.out), '--dir', proj]);
  assert.equal(applied.code, 0, applied.err || applied.out);
  const baseline = JSON.parse(read(proj, '.human/baseline.json'));
  assert.equal(baseline.H['Unused.value/0'], undefined);
  assert.equal(baseline.N['Unused.value/0'], undefined);
});

test('--prefer human writes back a member that was removed from native code', (t) => {
  const { proj } = reviewedProject(t);
  write(proj, 'src/GoogleService.java', 'class GoogleService {\n}\n');
  assert.match(cli(['sync', 'a2b', '--dir', proj]).out, /blocked\s+b2a\s+GoogleService\.connect\/0/);
  const p = cli(['sync', 'a2b', '--prefer', 'human', '--dir', proj]);
  assert.match(p.out, /render\s+a2b\s+GoogleService\.connect\/0/);
  assert.match(p.out, /writes it back/);
});
