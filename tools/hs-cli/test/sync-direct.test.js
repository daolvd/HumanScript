'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bin = path.resolve(__dirname, '../bin/hs.js');

test('sync applies a metadata change without an approval prompt; preview stays read-only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/main.js'), 'function main() { return 1; }\n');
  const run = (...args) => spawnSync(process.execPath, [bin, ...args, '--dir', dir], { encoding: 'utf8' });
  assert.equal(run('init', '--offline').status, 0);
  const native = path.join(dir, 'src/main.js');
  fs.writeFileSync(native, 'function main() { /* explanation */ return 1; }\n');
  const baseline = path.join(dir, '.human/baseline.json');
  const before = fs.readFileSync(baseline, 'utf8');
  assert.equal(run('sync', 'both', '--preview').status, 0);
  assert.equal(fs.readFileSync(baseline, 'utf8'), before);
  const result = run('sync', 'both');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Applied 1 operation/);
  assert.notEqual(fs.readFileSync(baseline, 'utf8'), before);
});

test('an explicitly reviewed plan is rejected after the manifest changes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/main.js'), 'function main() { return 1; }\n');
  const run = (...args) => spawnSync(process.execPath, [bin, ...args, '--dir', dir], { encoding: 'utf8' });
  assert.equal(run('init', '--offline').status, 0);
  fs.writeFileSync(path.join(dir, 'src/main.js'), 'function main() { /* note */ return 1; }\n');
  const plan = JSON.parse(run('sync', '--preview', '--json').stdout);
  const manifest = path.join(dir, 'human.manage');
  fs.appendFileSync(manifest, '\n# changed\n');
  const result = run('sync', '--apply', '--plan', plan.id);
  assert.equal(result.status, 3, result.stderr);
});
