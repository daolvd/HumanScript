'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPrompt } = require('../src/providers');
const { readProjectContext, CONTEXT_LIMIT } = require('../src/project');
const { checks, doctorCommand } = require('../src/doctor');

const req = { dir: 'a2b', key: 'Calc.add/2', kind: 'method', sourceText: 'int add(int a, int b) {\n    return a + b\n}', targetText: null };

test('the agent prompt carries project context as data, and omits it when absent', () => {
  const withCtx = buildPrompt({ ...req, context: 'Dự án máy tính đơn giản.' });
  assert.match(withCtx, /<<<PROJECT_CONTEXT[\s\S]*Dự án máy tính đơn giản\.[\s\S]*PROJECT_CONTEXT>>>/);
  assert.ok(withCtx.indexOf('PROJECT_CONTEXT') < withCtx.indexOf('<<<SOURCE'));
  const without = buildPrompt({ ...req, context: '' });
  assert.doesNotMatch(without, /PROJECT_CONTEXT/);
});

test('Java translation prompts preserve mixed control flow and explain prose steps', () => {
  const sourceText = 'int pick(int n) {\n    if (n < 0) { return 0; }\n    return số kết quả\n}';
  const forward = buildPrompt({ ...req, sourceText });
  assert.match(forward, /Preserve exact conditions, loops, branch order and returns/);
  assert.ok(forward.includes(`<<<SOURCE\n${sourceText}\nSOURCE>>>`));

  const reverse = buildPrompt({ ...req, dir: 'b2a', sourceText: 'int pick(int n) { return Math.max(0, n); }' });
  assert.match(reverse, /Java-style `if`, `for` or `while` with braces in the same body/);
  assert.match(reverse, /Describe what each step does and put any function name after the description/);
});

test('translation prompts use compiler guidance for native code and writer guidance for HumanScript', () => {
  const compilerRule = 'Preserve comparison boundaries, iteration and branch order';
  const writerRule = 'Write each step in execution order';
  const forward = buildPrompt(req);
  const reverse = buildPrompt({ ...req, dir: 'b2a' });
  assert.ok(forward.includes(compilerRule));
  assert.ok(!forward.includes(writerRule));
  assert.ok(reverse.includes(writerRule));
  assert.ok(!reverse.includes(compilerRule));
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

const { scanSource, scanTexts } = require('../src/scan');
const { renderSkeleton } = require('../src/init');
const { nativeContext } = require('../src/native-context');
const { codeGraphLookup } = require('../src/codegraph');

test('optional CodeGraph context uses current managed Java signatures for actual calls', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-codegraph-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const snapshot = path.join(root, '.codegraph');
  fs.mkdirSync(snapshot);
  fs.writeFileSync(path.join(snapshot, 'codegraph.db'), '');
  const bin = path.join(root, 'codegraph');
  const node = { kind: 'method', qualifiedName: 'com.example::GoogleService::connect', filePath: 'src/GoogleService.java', startLine: 4 };
  const callees = [
    { name: 'get', kind: 'method', filePath: 'src/HttpService.java', startLine: 2, signature: 'RAW GRAPH DATA' },
    { name: 'reset', kind: 'method', filePath: 'src/HttpService.java', startLine: 3 },
    { name: 'hidden', kind: 'method', filePath: 'src/HttpService.java', startLine: 4 },
    { name: 'get', kind: 'method', filePath: 'src/HttpService.java', startLine: 7 },
    { name: 'get', kind: 'method', filePath: '../external.java', startLine: 2 },
  ];
  fs.writeFileSync(bin, `#!${process.execPath}\nconst command = process.argv[2];\n`
    + `if (process.argv.at(-1) !== ${JSON.stringify(node.qualifiedName)}) process.exit(1);\n`
    + `const hits = ${JSON.stringify([{ node }])};\n`
    + `const result = ${JSON.stringify({ callees })};\n`
    + `console.log(JSON.stringify(command === 'query' ? hits : result));\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  const previousOptIn = process.env.HS_CODEGRAPH;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousOptIn === undefined) delete process.env.HS_CODEGRAPH;
    else process.env.HS_CODEGRAPH = previousOptIn;
  });
  process.env.PATH = `${root}${path.delimiter}${previousPath}`;
  const entries = [
    { file: 'src/GoogleService.java', text: 'package com.example;\nclass GoogleService {\n    HttpService http;\n    String connect() { /* reset(); */ String note = "reset()"; hidden(); return http.get("url"); }\n}' },
    { file: 'src/HttpService.java', text: 'interface HttpService {\n    String get(String url);\n    void reset();\n    private void hidden() {}\n}' },
  ];
  const cfg = { language: 'java' };
  const scan = scanTexts(entries, 'java');
  const op = { ...req, key: 'GoogleService.connect/0', className: 'GoogleService', sourceFile: 'human/GoogleService.hs', targetFile: entries[0].file };
  const plain = nativeContext(cfg, scan, op);
  assert.ok(!plain.symbols.some((symbol) => symbol.key === 'HttpService.get/1'));
  delete process.env.HS_CODEGRAPH;
  assert.equal(codeGraphLookup(root, cfg, scan), undefined);

  process.env.HS_CODEGRAPH = '1';
  const lookup = codeGraphLookup(root, cfg, scan);
  const context = nativeContext(cfg, scan, op, lookup(op));
  assert.deepEqual(context.symbols[0], { key: 'HttpService.get/1', signature: 'String get(String url)' });
  assert.deepEqual(context.symbols.slice(1), plain.symbols);
  assert.doesNotMatch(buildPrompt({ ...op, native: context }), /RAW GRAPH DATA/);

  const shifted = scanTexts([{ ...entries[0], text: '\n' + entries[0].text }, entries[1]], 'java');
  assert.deepEqual(codeGraphLookup(root, cfg, shifted)(op), []);
  fs.writeFileSync(bin, `#!${process.execPath}\nconsole.log('invalid JSON');\n`);
  assert.deepEqual(codeGraphLookup(root, cfg, scan)(op), []);
});

test('purpose("...") and purpose { } are read for classes and function bodies, not as members', () => {
  const src = 'class Calc {\n  purpose("Tính tổng.")\n  int add(int a, int b) {\n    purpose {\n      Cộng hai số.\n    }\n    return a + b\n  }\n}\n';
  const r = scanSource(src, 'hs');
  assert.equal(r.types[0].purpose.text, 'Tính tổng.');
  assert.equal(r.members.length, 1);
  assert.equal(r.members[0].purpose.text, 'Cộng hai số.');
  assert.equal(r.unsupported.length, 0);
});

test('a comment is never a purpose', () => {
  const r = scanSource('/** Mục đích: không phải purpose. */\nclass A {\n  int f() {\n    return 1\n  }\n}\n', 'hs');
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
