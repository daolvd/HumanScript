'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPrompt } = require('../src/providers');
const { readProjectContext, CONTEXT_LIMIT } = require('../src/project');
const { checks, doctorCommand } = require('../src/doctor');

const req = { dir: 'a2b', key: 'Calc.add/2', kind: 'method', sourceText: 'int add(int a, int b) {\n    -> a + b\n}', targetText: null };

test('the agent prompt carries project context as data, and omits it when absent', () => {
  const withCtx = buildPrompt({ ...req, context: 'Dự án máy tính đơn giản.' });
  assert.match(withCtx, /<<<PROJECT_CONTEXT[\s\S]*Dự án máy tính đơn giản\.[\s\S]*PROJECT_CONTEXT>>>/);
  assert.ok(withCtx.indexOf('PROJECT_CONTEXT') < withCtx.indexOf('<<<SOURCE'));
  const without = buildPrompt({ ...req, context: '' });
  assert.doesNotMatch(without, /PROJECT_CONTEXT/);
});

test('readProjectContext returns the file, empty when missing, and caps long text', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ctx2-'));
  try {
    assert.equal(readProjectContext(root), '');
    fs.writeFileSync(path.join(root, 'project.context.md'), 'x'.repeat(CONTEXT_LIMIT + 100));
    const text = readProjectContext(root);
    assert.ok(text.endsWith('[truncated]'));
    assert.ok(text.length <= CONTEXT_LIMIT + 20);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor lists the required tools and the project files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-doc-'));
  try {
    const names = checks(root).map((c) => c.name);
    assert.ok(names.includes('javac (JDK 21 recommended)'));
    assert.ok(names.includes('project.context.md in this folder'));
    let text = '';
    const code = doctorCommand(root, { write: (s) => { text += s; } });
    assert.match(text, /Node\.js 18\+/);
    assert.ok(code === 0 || code === 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const { scanSource } = require('../src/scan');
const { renderSkeleton } = require('../src/init');

test('purpose("...") and purpose { } are read for classes and function bodies, not as members', () => {
  const src = 'class Calc {\n  purpose("Tính tổng.")\n  int add(int a, int b) {\n    purpose {\n      Cộng hai số.\n    }\n    -> a + b\n  }\n}\n';
  const r = scanSource(src, 'hs');
  assert.equal(r.types[0].purpose.text, 'Tính tổng.');
  assert.equal(r.members.length, 1);
  assert.equal(r.members[0].purpose.text, 'Cộng hai số.');
  assert.equal(r.unsupported.length, 0);
});

test('a comment is never a purpose', () => {
  const r = scanSource('/** Mục đích: không phải purpose. */\nclass A {\n  int f() {\n    -> 1\n  }\n}\n', 'hs');
  assert.equal(r.types[0].purpose, null);
  assert.equal(r.members[0].purpose, null);
});

test('java source ignores purpose statements (native code is not HumanScript)', () => {
  const r = scanSource('class A {\n  int purpose(int x) {\n    return x;\n  }\n}\n', 'java');
  assert.equal(r.types[0].purpose, null);
  assert.equal(r.members[0].key, 'A.purpose/1');
});

test('hs init skeleton writes purpose placeholders for classes and bodies', () => {
  const sk = renderSkeleton('src/Calc.java', 'class Calc {\n  int add(int a, int b) {\n    return a + b;\n  }\n}\n');
  assert.match(sk, /purpose\("CHƯA XÁC NHẬN: mục đích của class Calc\."\)/);
  assert.match(sk, /purpose\("CHƯA XÁC NHẬN: mục đích của Calc\.add\/2\."\)/);
  const back = scanSource(sk, 'hs');
  assert.equal(back.types[0].purpose.text, 'CHƯA XÁC NHẬN: mục đích của class Calc.');
  assert.equal(back.members[0].purpose.text, 'CHƯA XÁC NHẬN: mục đích của Calc.add/2.');
});
