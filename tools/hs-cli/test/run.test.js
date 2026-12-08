'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const BIN = path.join(__dirname, '..', 'bin', 'hs.js');
const hs = (cwd, args) => spawnSync(process.execPath, [BIN, ...args, ...(args[0] === 'init' ? ['--offline'] : [])], { cwd, encoding: 'utf8' });

function project(t, { main = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Main.java'), `public class Main {\n    public static void main(String[] args) {\n        System.out.println("RUN OK " + new Tool().one());\n    }\n}\n`);
  fs.writeFileSync(path.join(root, 'src', 'Tool.java'), 'class Tool {\n    int one() {\n        return 1;\n    }\n}\n');
  if (!main) fs.writeFileSync(path.join(root, 'src', 'Main.java'), 'public class Main {\n    int x() { return 1; }\n}\n');
  assert.equal(hs(root, ['init']).status, 0);
  return root;
}

test('hs run with no file runs the manifest main class', (t) => {
  const root = project(t);
  const r = hs(root, ['run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /RUN OK/);
});

test('hs run only synchronizes before execution when autosync is true', (t) => {
  const root = project(t);
  const native = path.join(root, 'src', 'Tool.java');
  const baseline = path.join(root, '.human', 'baseline.json');
  const accepted = fs.readFileSync(baseline, 'utf8');
  const source = fs.readFileSync(native, 'utf8');
  assert.equal(hs(root, ['sync', 'set', 'false']).status, 0);
  fs.writeFileSync(path.join(root, 'human', 'Tool.hs'), 'class Tool {\n    int one() {\n        return 2\n    }\n}\n');
  const off = hs(root, ['run']);
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /autosync is off.*hs sync/);
  assert.match(off.stdout, /RUN OK/);
  const requireCurrent = hs(root, ['run', 'human/Main.hs', '--require-current']);
  assert.equal(requireCurrent.status, 3, requireCurrent.stderr);
  assert.match(requireCurrent.stderr, /Sync HumanScript before running[\s\S]*Tool.one\/0/);
  assert.doesNotMatch(requireCurrent.stdout, /RUN OK/);
  assert.equal(fs.readFileSync(native, 'utf8'), source);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
  assert.match(hs(root, ['sync', '--preview']).stdout, /render +a2b +Tool\.one\/0/);
  assert.equal(hs(root, ['sync', 'set', 'true']).status, 0);
  const on = hs(root, ['run']);
  assert.equal(on.status, 6, on.stderr);
  assert.match(on.stderr, /needs an agent/);
});

test('autosync opts in locally, tries providers in manifest order, and writes native code before running', (t) => {
  const root = project(t);
  const secondProject = project(t);
  const hsPath = path.join(root, 'test-bin');
  const invocationLog = path.join(root, 'invoked.txt');
  fs.mkdirSync(hsPath);
  for (const name of ['claude', 'agy']) {
    fs.writeFileSync(path.join(hsPath, name), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(invocationLog)}, '${name}\\n');
process.exit(7);
`, { mode: 0o700 });
  }
  fs.writeFileSync(path.join(hsPath, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(invocationLog)}, 'codex\\n');
const value = /return ([2-5])/.exec(prompt)?.[1];
const result = prompt.startsWith('Check a translation')
  ? { match: value !== '4', issues: ['the translation changes the result'] }
  : { member: 'int one() { return ' + value + '; }', notes: [] };
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], JSON.stringify(result));
`, { mode: 0o700 });
  const env = { ...process.env, PATH: hsPath + path.delimiter + process.env.PATH, HS_CONFIG_DIR: path.join(root, 'test-config') };
  const cli = (args, cwd = root) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env });
  const configure = (cwd, names) => {
    const manifest = path.join(cwd, 'human.manage');
    const before = fs.readFileSync(manifest, 'utf8').replace(/^provider:.*\n/m, '');
    fs.writeFileSync(manifest, `provider: [${names}]\n${before}`);
  };
  const edit = (cwd, value) => fs.writeFileSync(path.join(cwd, 'human/Tool.hs'), `class Tool {\n    int one() {\n        return ${value}\n    }\n}\n`);
  configure(root, 'claude, codex, agy');
  configure(secondProject, 'codex');
  assert.equal(cli(['sync', 'set', 'true']).status, 0);
  assert.equal(cli(['sync', 'set', 'true'], secondProject).status, 0);
  edit(root, 2);
  edit(secondProject, 2);
  assert.equal(cli(['run']).status, 6);
  assert.equal(fs.existsSync(invocationLog), false);
  const enabled = cli(['autosync', '--true']);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /claude could not complete the request\. Trying codex/);
  assert.match(enabled.stdout, /synced: applied 1 operation/);
  assert.doesNotMatch(enabled.stdout, /RUN OK/);
  assert.match(fs.readFileSync(path.join(root, 'src/Tool.java'), 'utf8'), /return 2;/);
  assert.equal(cli(['run'], secondProject).status, 6, 'the opt-in applies only to this project');

  edit(root, 3);
  assert.equal(cli(['sync', 'set', 'false']).status, 0);
  assert.match(cli(['run']).stdout, /^RUN OK 2$/m);
  assert.equal(fs.readFileSync(invocationLog, 'utf8'), 'claude\ncodex\ncodex\n');
  assert.equal(cli(['sync', 'set', 'true']).status, 0);
  configure(root, 'codex, agy, claude');
  const ran = cli(['run']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /synced: applied 1 operation[\s\S]*^RUN OK 3$/m);
  assert.equal(fs.readFileSync(invocationLog, 'utf8'), 'claude\n' + 'codex\n'.repeat(4));

  edit(root, 4);
  const baseline = path.join(root, '.human/baseline.json');
  const before = fs.readFileSync(baseline, 'utf8');
  const rejected = cli(['run']);
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.match(rejected.stderr, /GEN002/);
  assert.doesNotMatch(rejected.stdout, /RUN OK|Trying agy/);
  assert.equal(fs.readFileSync(baseline, 'utf8'), before);
  assert.match(fs.readFileSync(path.join(root, 'src/Tool.java'), 'utf8'), /return 3;/);

  assert.equal(cli(['autosync', '--false']).status, 0);
  assert.match(cli(['run']).stdout, /^RUN OK 3$/m);
  assert.equal(cli(['sync', 'set', 'true']).status, 0);
  assert.equal(cli(['run']).status, 6);
  assert.equal(fs.readFileSync(invocationLog, 'utf8'), 'claude\n' + 'codex\n'.repeat(6));

  configure(root, 'agy, claude, codex');
  edit(root, 5);
  fs.writeFileSync(invocationLog, '');
  const reenabled = cli(['autosync', '--true']);
  assert.equal(reenabled.status, 0, reenabled.stderr);
  assert.match(reenabled.stdout, /Trying claude[\s\S]*Trying codex[\s\S]*synced: applied 1 operation/);
  assert.equal(fs.readFileSync(invocationLog, 'utf8'), 'agy\nclaude\ncodex\ncodex\n');
  assert.match(cli(['run']).stdout, /^RUN OK 5$/m);
  assert.equal(fs.readFileSync(invocationLog, 'utf8'), 'agy\nclaude\ncodex\ncodex\n');
});

test('sync builds and publishes native code; only run launches the entry point', (t) => {
  const root = project(t);
  const message = 'launched only by run';
  const renders = path.join(root, 'renders.json');
  const member = `int one() { throw new IllegalStateException("${message}"); }`;
  fs.writeFileSync(renders, JSON.stringify({ 'a2b:Tool.one/0': member }));
  fs.writeFileSync(path.join(root, 'human/Tool.hs'), `class Tool {\n    int one() {\n        Throw an error saying "${message}".\n    }\n}\n`);
  const synced = spawnSync(process.execPath, [BIN, 'sync', 'a2b', '--provider', 'mock'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HS_MOCK_RENDERS: renders },
  });
  assert.equal(synced.status, 0, synced.stderr);
  assert.ok(fs.readFileSync(path.join(root, 'src/Tool.java'), 'utf8').includes(member));
  const ran = hs(root, ['run', '--require-current']);
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /IllegalStateException: launched only by run/);
});

test('hs run human/X.hs runs the native class of that file', (t) => {
  const root = project(t);
  const r = hs(root, ['run', 'human/Main.hs']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /RUN OK/);
});

test('hs run on a class without main compiles only and says so', (t) => {
  const root = project(t, { main: false });
  const r = hs(root, ['run', 'human/Tool.hs']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /class Tool has no main method; compile only/);
});

test('hs run on a missing counterpart fails with exit 2 and runs nothing', (t) => {
  const root = project(t);
  const r = hs(root, ['run', 'human/Missing.hs']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /does not exist/);
});

test('hs run stops with exit 4 when the native build fails', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'src', 'Broken.java'), 'class Broken { int x( { }\n');
  const r = hs(root, ['run']);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /native build failed/);
});

test('hs run passes program arguments after --', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'src', 'Main.java'), 'public class Main {\n    public static void main(String[] args) {\n        System.out.println("ARGS " + args.length);\n    }\n}\n');
  const r = hs(root, ['run', '--', 'a', 'b']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ARGS 2/);
});

function mockMap(root, map) {
  const file = path.join(root, '..', `renders-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(map));
  return file;
}

test('hs run with no changes runs directly and says no tokens were used', (t) => {
  const root = project(t);
  assert.equal(hs(root, ['sync', 'set', 'true']).status, 0);
  const r = hs(root, ['run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no HumanScript changes: running the native code directly/);
  assert.match(r.stdout, /RUN OK/);
});

test('hs run with a HumanScript change and no provider stops before running', (t) => {
  const root = project(t);
  assert.equal(hs(root, ['sync', 'set', 'true']).status, 0);
  fs.writeFileSync(path.join(root, 'human', 'Tool.hs'), 'class Tool {\n    int one() {\n        return 2\n    }\n}\n');
  const before = fs.readFileSync(path.join(root, 'src', 'Tool.java'), 'utf8');
  const r = hs(root, ['run', 'human/Tool.hs']);
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stderr, /Syncing needs an agent/);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'Tool.java'), 'utf8'), before, 'native must not change');
});

test('hs run --provider syncs once with the plan gate when autosync is off', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'human', 'Tool.hs'), 'class Tool {\n    int one() {\n        return 2\n    }\n}\n');
  const renders = mockMap(root, { 'a2b:Tool.one/0': 'int one() {\n    return 2;\n}' });
  const r = spawnSync(process.execPath, [BIN, 'run', 'human/Tool.hs', '--provider', 'mock'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HS_MOCK_RENDERS: renders },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /syncing 1 HumanScript change\(s\) to native with mock/);
  assert.match(r.stdout, /synced: applied 1 operation/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'Tool.java'), 'utf8'), /return 2;/);
  const again = hs(root, ['run']);
  assert.match(again.stdout, /autosync is off/);
});

test('hs run stops with exit 3 on a conflict', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'human', 'Tool.hs'), 'class Tool {\n    int one() {\n        return 2\n    }\n}\n');
  fs.writeFileSync(path.join(root, 'src', 'Tool.java'), 'class Tool {\n    int one() {\n        return 3;\n    }\n}\n');
  const r = hs(root, ['run', 'human/Tool.hs', '--provider', 'mock']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /conflict on Tool\.one\/0/);
});

test('hs run warns when only native changed, then runs the native code', (t) => {
  const root = project(t);
  assert.equal(hs(root, ['sync', 'set', 'true']).status, 0);
  fs.writeFileSync(path.join(root, 'src', 'Tool.java'), 'class Tool {\n    int one() {\n        return 5;\n    }\n}\n');
  const r = hs(root, ['run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /warning: native changed since the last sync on Tool\.one\/0/);
  assert.match(r.stdout, /RUN OK/);
});

test('hs run --no-sync skips the change check', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'human', 'Tool.hs'), 'class Tool {\n    int one() {\n        return 2\n    }\n}\n');
  const r = hs(root, ['run', '--no-sync']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /HumanScript change/);
});
