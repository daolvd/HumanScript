'use strict';

// Tests for `hs init`, using node:test (built in, no dependencies). Only throwaway directories are touched.
// Set PYTHON to a Python with PyYAML and jsonschema to also validate the generated manifest
// against contracts/manager.schema.json; otherwise that check is skipped.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI_DIR = path.resolve(__dirname, '..');
const BIN = path.join(CLI_DIR, 'bin', 'hs.js');
const ROOT = path.resolve(CLI_DIR, '..', '..');
const EXAMPLE_RULES = path.join(ROOT, 'examples', 'http-java', 'human.rules');

function hs(args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-init-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listAll(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort();
}

test('fresh project: creates the four targets and nothing else', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'shop-api');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });

  const r = hs(['init', '--dir', proj]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(proj, 'human.manage')));
  assert.ok(fs.existsSync(path.join(proj, 'human.rules')));
  assert.ok(fs.existsSync(path.join(proj, 'project.context.md')));
  assert.ok(fs.existsSync(path.join(proj, 'human', '.gitkeep')));
  assert.match(fs.readFileSync(path.join(proj, 'human.manage'), 'utf8'), /^project: shop-api$/m);
  assert.deepEqual(fs.readdirSync(path.join(proj, 'src')), [], 'must not create native source');
  assert.deepEqual(
    listAll(proj).sort(),
    ['.human', '.human/baseline.json', '.human/maps.json', 'human', 'human.manage', 'human.rules', 'project.context.md', 'human/.gitkeep', 'src'].sort()
  );
});

test('human.rules matches the example policy (ignoring the generated header comment)', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'p');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj]).code, 0);
  const generated = fs.readFileSync(path.join(proj, 'human.rules'), 'utf8').split('\n').filter((l) => !l.startsWith('#'));
  const example = fs.readFileSync(EXAMPLE_RULES, 'utf8').split('\n');
  assert.deepEqual(generated.map((l) => l.trim()).filter(Boolean), example.map((l) => l.trim()).filter(Boolean));
});

test('--name overrides the directory name', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'folder');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj, '--name', 'MeowFarm']).code, 0);
  assert.match(fs.readFileSync(path.join(proj, 'human.manage'), 'utf8'), /^project: MeowFarm$/m);
});

test('re-running init never overwrites: exit 3 and manifest unchanged', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'p');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj]).code, 0);
  const before = fs.readFileSync(path.join(proj, 'human.manage'), 'utf8');
  fs.writeFileSync(path.join(proj, 'human.manage'), before + '# user edit\n');
  const r = hs(['init', '--dir', proj]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /exists: human\.manage/);
  assert.equal(fs.readFileSync(path.join(proj, 'human.manage'), 'utf8'), before + '# user edit\n');
});

test('partial conflict: one existing file blocks everything, nothing new is written', (t) => {
  const base = tmpDir(t);
  fs.writeFileSync(path.join(base, 'human.rules'), 'keep\n');
  const r = hs(['init', '--dir', base]);
  assert.equal(r.code, 3);
  assert.equal(fs.readFileSync(path.join(base, 'human.rules'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(path.join(base, 'human.manage')), false);
  assert.equal(fs.existsSync(path.join(base, 'human')), false);
});

test('--dry-run exits 0 and writes nothing', (t) => {
  const base = tmpDir(t);
  const r = hs(['init', '--dir', base, '--dry-run']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /would create/);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('invalid --name is rejected (exit 64) and writes nothing', (t) => {
  const base = tmpDir(t);
  assert.equal(hs(['init', '--dir', base, '--name', 'bad name']).code, 64);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('unsupported target is rejected (exit 6) and writes nothing', (t) => {
  const base = tmpDir(t);
  assert.equal(hs(['init', '--dir', base, '--target', 'go']).code, 6);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('usage errors exit 64', () => {
  assert.equal(hs(['bogus']).code, 64);
  assert.equal(hs(['init', '--dir']).code, 64);
  assert.equal(hs(['init', '--nope']).code, 64);
});

test('help exits 0', () => {
  const r = hs(['help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: hs <command>/);
});

test('generated human.manage validates against contracts/manager.schema.json', (t) => {
  const py = process.env.PYTHON;
  if (!py) {
    t.skip('set PYTHON to a Python with PyYAML and jsonschema');
    return;
  }
  const base = tmpDir(t);
  const proj = path.join(base, 'p');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj]).code, 0);
  const script = [
    'import json, sys, yaml, jsonschema',
    'm = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))',
    'jsonschema.validate(m, json.load(open(sys.argv[2], encoding="utf-8")))',
  ].join('\n');
  const r = spawnSync(py, ['-c', script, path.join(proj, 'human.manage'), path.join(ROOT, 'contracts', 'manager.schema.json')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('hs init derives a valid project name from a directory with dots', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-init-name.'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  fs.writeFileSync(path.join(base, 'src', 'A.java'), 'class A {\n}\n');
  const r = spawnSync(process.execPath, [BIN, 'init'], { cwd: base, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Initialized HumanScript project 'hs-init-name-/);
});

test('hs init creates project.context.md for agents and never overwrites it', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ctx-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  fs.writeFileSync(path.join(base, 'src', 'A.java'), 'class A {\n}\n');
  assert.equal(spawnSync(process.execPath, [BIN, 'init'], { cwd: base, encoding: 'utf8' }).status, 0);
  const ctx = fs.readFileSync(path.join(base, 'project.context.md'), 'utf8');
  assert.match(ctx, /## Dự án này làm gì/);
  assert.match(ctx, /## Đang xây dựng gì/);
  assert.match(ctx, /Không để bí mật/);
});
