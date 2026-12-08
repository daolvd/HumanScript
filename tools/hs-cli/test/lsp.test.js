'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const BIN = path.join(__dirname, '..', 'bin', 'hs.js');

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-lsp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Calc.java'), [
    'class Calc {',
    '    int add(int a, int b) {',
    '        return a + b;',
    '    }',
    '}',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'Helper.java'), 'class Helper {\n    int help() {\n        return 1;\n    }\n}\n');
  const init = spawnSync(process.execPath, [BIN, 'init'], { cwd: root, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  return root;
}

/** Starts hs lsp and returns a small JSON-RPC client. */
function startClient(t) {
  const proc = spawn(process.execPath, [BIN, 'lsp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => proc.kill());
  let buf = Buffer.alloc(0);
  let id = 0;
  const waiting = new Map();
  const diagnostics = new Map();
  proc.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const h = buf.indexOf('\r\n\r\n');
      if (h < 0) break;
      const m = /Content-Length: (\d+)/i.exec(buf.slice(0, h).toString('ascii'));
      const n = Number(m[1]);
      if (buf.length < h + 4 + n) break;
      const msg = JSON.parse(buf.slice(h + 4, h + 4 + n).toString('utf8'));
      buf = buf.slice(h + 4 + n);
      if (msg.id !== undefined && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      } else if (msg.method === 'textDocument/publishDiagnostics') {
        diagnostics.set(msg.params.uri, msg.params.diagnostics);
      }
    }
  });
  const write = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    proc.stdin.write(body);
  };
  return {
    request(method, params) {
      const i = ++id;
      return new Promise((resolve) => {
        waiting.set(i, resolve);
        write({ jsonrpc: '2.0', id: i, method, params });
      });
    },
    notify(method, params) {
      write({ jsonrpc: '2.0', method, params });
    },
    diagnostics,
    async diagnosticsFor(uri) {
      for (let i = 0; i < 50 && !diagnostics.has(uri); i++) await new Promise((r) => setTimeout(r, 40));
      return diagnostics.get(uri) || [];
    },
    close() {
      proc.stdin.end();
    },
  };
}

async function openClient(t, root) {
  const c = startClient(t);
  const init = await c.request('initialize', { rootUri: pathToFileURL(root).toString(), capabilities: {} });
  assert.equal(init.result.serverInfo.name, 'hs-lsp');
  c.notify('initialized', {});
  return c;
}

function open(c, file) {
  const uri = pathToFileURL(file).toString();
  c.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'humanscript', version: 1, text: fs.readFileSync(file, 'utf8') } });
  return uri;
}

/** LSP position of the first occurrence of `needle` plus `offset` characters. */
function posOf(file, needle, offset = 0) {
  const text = fs.readFileSync(file, 'utf8');
  const i = text.indexOf(needle) + offset;
  assert.ok(i >= offset, `missing ${needle}`);
  const before = text.slice(0, i).split('\n');
  return { line: before.length - 1, character: before[before.length - 1].length };
}

test('go-to-definition stays on the same side; counterpart goes to the other side', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const same = await c.request('textDocument/definition', { textDocument: { uri }, position: posOf(hs, 'add(', 1) });
  assert.equal(same.result.length, 1);
  assert.match(same.result[0].uri, /human\/Calc\.hs$/);
  const cp = await c.request('hs/goToCounterpart', { textDocument: { uri }, position: posOf(hs, 'add(', 1) });
  assert.equal(cp.result.length, 1);
  assert.match(cp.result[0].uri, /src\/Calc\.java$/);

  const nat = path.join(root, 'src', 'Calc.java');
  const nuri = open(c, nat);
  const back = await c.request('textDocument/definition', { textDocument: { uri: nuri }, position: posOf(nat, 'add(', 1) });
  assert.match(back.result[0].uri, /src\/Calc\.java$/);
  const backCp = await c.request('hs/goToCounterpart', { textDocument: { uri: nuri }, position: posOf(nat, 'add(', 1) });
  assert.match(backCp.result[0].uri, /human\/Calc\.hs$/);
  c.close();
});

test('go-to-definition on a class name stays on the same side', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const def = await c.request('textDocument/definition', { textDocument: { uri }, position: posOf(hs, 'Calc', 1) });
  const files = def.result.map((l) => path.basename(new URL(l.uri).pathname));
  assert.deepEqual(files, ['Calc.hs'], JSON.stringify(files));
  c.close();
});

test('hover shows the counterpart and sync status', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const hov = await c.request('textDocument/hover', { textDocument: { uri }, position: posOf(hs, 'add(', 1) });
  assert.match(hov.result.contents.value, /Calc\.add\/2/);
  assert.match(hov.result.contents.value, /src\/Calc\.java/);
  assert.match(hov.result.contents.value, /đã đồng bộ/);
  c.close();
});

test('an external IDE refresh republishes diagnostics from disk and preserves unsaved buffers', { timeout: 10000 }, async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const human = path.join(root, 'human', 'Calc.hs');
  const native = path.join(root, 'src', 'Calc.java');
  const uri = open(c, human);
  const otherUri = open(c, path.join(root, 'human', 'Helper.hs'));
  await c.diagnosticsFor(uri);
  await c.diagnosticsFor(otherUri);

  const text = fs.readFileSync(human, 'utf8');
  c.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: text + '{' }] });
  await c.request('textDocument/hover', { textDocument: { uri }, position: posOf(human, 'add(', 1) });
  assert.ok(c.diagnostics.get(uri).some(({ code }) => code === 'SYN001'));
  const original = fs.readFileSync(native, 'utf8');
  fs.writeFileSync(native, original.replace('a + b', 'a - b'));

  function requestRefresh() {
    c.diagnostics.delete(uri);
    c.diagnostics.delete(otherUri);
    const result = spawnSync(process.execPath, [BIN, 'ide', 'refresh', root], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /refresh requested/);
  }

  requestRefresh();
  const warnings = await c.diagnosticsFor(uri);
  assert.ok(warnings.some(({ code }) => code === 'SYNC003'));
  assert.ok(warnings.some(({ code }) => code === 'SYN001'));
  assert.equal(fs.readFileSync(human, 'utf8'), text);
  await c.diagnosticsFor(otherUri);
  assert.ok(c.diagnostics.has(otherUri));

  fs.writeFileSync(native, original);
  requestRefresh();
  const refreshed = await c.diagnosticsFor(uri);
  assert.ok(refreshed.some(({ code }) => code === 'SYN001'));
  assert.ok(!refreshed.some(({ code }) => code === 'SYNC003'));
  c.close();
});

test('an accepted CLI sync clears published drift without an editor event', { timeout: 10000 }, async (t) => {
  const root = makeProject(t);
  const native = path.join(root, 'src', 'Calc.java');
  const original = fs.readFileSync(native, 'utf8');
  fs.writeFileSync(native, original.replace('return a + b;', 'return a + b; // Add both values.'));
  const c = await openClient(t, root);
  const uri = open(c, path.join(root, 'human', 'Calc.hs'));
  assert.ok((await c.diagnosticsFor(uri)).some(({ code }) => code === 'SYNC003'));

  c.diagnostics.delete(uri);
  const synced = spawnSync(process.execPath, [BIN, 'sync'], { cwd: root, encoding: 'utf8' });
  assert.equal(synced.status, 0, synced.stderr);
  assert.match(synced.stdout, /Baseline updated/);
  const refreshed = await c.diagnosticsFor(uri);
  assert.ok(c.diagnostics.has(uri));
  assert.ok(!refreshed.some(({ code }) => code === 'SYNC003'));
  c.close();
});

test('completion offers classes and members from both sides', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const res = await c.request('textDocument/completion', { textDocument: { uri }, position: posOf(hs, 'add(', 1) });
  const labels = res.result.items.map((i) => i.label);
  assert.ok(labels.includes('Calc') && labels.includes('Helper') && labels.includes('add') && labels.includes('help'));
  c.close();
});

test('unsaved buffer edits are used before the file is saved', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const text = fs.readFileSync(hs, 'utf8') + '\n';
  const edited = text.replace(/\}\s*$/, '    int times(int a) {\n        return a\n    }\n}\n');
  c.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: edited }] });
  const res = await c.request('textDocument/completion', { textDocument: { uri }, position: posOf(hs, 'add(', 1) });
  assert.ok(res.result.items.some((i) => i.label === 'times'), 'new member from the buffer should be offered');
  assert.equal(fs.readFileSync(hs, 'utf8').includes('times'), false, 'disk must not change');
  c.close();
});

test('completion offers void in an unfinished class under a nested HumanScript folder', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const file = path.join(root, 'human', 'data', 'Cat.hs');
  const uri = pathToFileURL(file).toString();
  c.notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'humanscript', version: 1, text: 'class Cat {\n    int height\n\n    voi\n}\n' },
  });
  const res = await c.request('textDocument/completion', {
    textDocument: { uri }, position: { line: 3, character: 7 },
  });
  assert.ok(res.result.items.some(({ label, kind }) => label === 'void' && kind === 14));
  c.close();
});

test('diagnostics flag unreviewed intent and a class missing on the human side', async (t) => {
  const root = makeProject(t);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const d1 = await c.diagnosticsFor(uri);
  assert.ok(d1.some((d) => d.code === 'SEM001'), JSON.stringify(d1.map((d) => d.code)));

  fs.rmSync(path.join(root, 'human', 'Helper.hs'));
  const nat = path.join(root, 'src', 'Helper.java');
  const nuri = open(c, nat);
  const d2 = await c.diagnosticsFor(nuri);
  const missing = d2.find((d) => d.code === 'SYNC005');
  assert.ok(missing, JSON.stringify(d2.map((d) => d.code)));
  assert.equal(missing.data.toSide, 'H');
  assert.equal(missing.data.targetFile, 'human/Helper.hs');
  c.close();
});

test('code action creates the missing class file on the other side', async (t) => {
  const root = makeProject(t);
  fs.rmSync(path.join(root, 'human', 'Helper.hs'));
  const c = await openClient(t, root);
  const nat = path.join(root, 'src', 'Helper.java');
  const nuri = open(c, nat);
  const diags = await c.diagnosticsFor(nuri);
  const d = diags.find((x) => x.code === 'SYNC005');
  const actions = await c.request('textDocument/codeAction', {
    textDocument: { uri: nuri }, range: d.range, context: { diagnostics: [d] },
  });
  const action = actions.result.find((a) => a.kind === 'quickfix');
  assert.ok(action, 'quick fix expected');
  assert.match(action.title, /Tạo class Helper/);
  const shell = action.edit.documentChanges[1].edits[0].newText;
  assert.match(shell, /^class Helper \{\n\}\n$/);
  c.close();
});

test('files outside any hs project get no diagnostics', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-lsp-none-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'A.java'), 'class A {\n}\n');
  const c = await openClient(t, root);
  const uri = open(c, path.join(root, 'src', 'A.java'));
  const d = await c.diagnosticsFor(uri);
  assert.equal(d.length, 0);
  c.close();
});

test('a broken human.manage is reported as PROJ001 on open files', async (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'human.manage'), 'this is not a manifest\n');
  const c = await openClient(t, root);
  const nat = path.join(root, 'src', 'Calc.java');
  const uri = open(c, nat);
  const d = await c.diagnosticsFor(uri);
  assert.equal(d.length, 1);
  assert.equal(d[0].code, 'PROJ001');
  c.close();
});

test('semantic tokens color Java syntax and keep prose in dedicated spans', async (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'human', 'Calc.hs'), [
    '/** Máy tính nhỏ. */',
    'class Calc {',
    '    int add(int a, int b) {',
    '        Dùng Calc.add/2 để cộng, không dùng cụm từ "cộng" trần.',
    '        if (a > 0) { return a; } -> { return 1; }',
    '    }',
    '}',
    '',
  ].join('\n'));
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const res = await c.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  const { result: { capabilities } } = await c.request('initialize', {});
  const types = capabilities.semanticTokensProvider.legend.tokenTypes;
  const lines = fs.readFileSync(hs, 'utf8').split('\n');
  const out = [];
  let line = 0;
  let ch = 0;
  const d = res.result.data;
  for (let i = 0; i < d.length; i += 5) {
    line += d[i];
    ch = d[i] === 0 ? ch + d[i + 1] : d[i + 1];
    out.push(`${lines[line].substr(ch, d[i + 2])}:${types[d[i + 3]]}`);
  }
  for (const want of ['/** Máy tính nhỏ. */:comment', 'class:keyword', 'Calc:class', 'int:type', 'add:method',
    '->:keyword', 'return:keyword', '1:number']) {
    assert.ok(out.includes(want), `missing ${want} in ${out.join(' | ')}`);
  }
  assert.equal(out.filter((x) => /:humanProse(?:Verb)?$/.test(x)).map((x) => x.split(':')[0]).join(''),
    'Dùng Calc.add/2 để cộng, không dùng cụm từ "cộng" trần.');
  c.close();
});

test('semantic tokens cover full Java syntax and the func/function declaration words', async (t) => {
  const root = makeProject(t);
  const src = '@Override\npublic final int add(int a) {\n    if (a == 0 && a != 1L) { return 0xFF; }\n    func greet(String x) { return a + 1e3f; }\n}\n';
  fs.writeFileSync(path.join(root, 'human', 'Sample.hs'), src);
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Sample.hs');
  const uri = open(c, hs);
  const res = await c.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  const types = ['keyword', 'type', 'class', 'method', 'property', 'comment', 'string', 'number', 'operator', 'decorator'];
  const lines = src.split('\n');
  const out = [];
  let line = 0;
  let ch = 0;
  const d = res.result.data;
  for (let i = 0; i < d.length; i += 5) {
    line += d[i];
    ch = d[i] === 0 ? ch + d[i + 1] : d[i + 1];
    out.push(`${lines[line].substr(ch, d[i + 2])}:${types[d[i + 3]]}`);
  }
  for (const want of ['@Override:decorator', 'public:keyword', 'final:keyword', 'int:type', 'add:method',
    '==:operator', '&&:operator', '1L:number', '0xFF:number', 'func:keyword', 'greet:method', 'String:type', '1e3f:number']) {
    assert.ok(out.includes(want), `missing ${want} in ${out.join(' | ')}`);
  }
  c.close();
});

test('semantic tokens use the same prose style with contextual emphasis for Vietnamese verbs', async (t) => {
  const root = makeProject(t);
  const sentence = 'Tính tổng rồi kiểm tra kết quả.';
  const noun = 'Tính năng mới đã có sẵn.';
  const file = path.join(root, 'human', 'Menu.hs');
  fs.writeFileSync(file, [
    'class Menu {',
    '    int pick(int a) {',
    '        if (a > 0) { return a; }',
    `        ${sentence}`,
    `        ${noun}`,
    '        // Kiểm tra không được tô như động từ ở đây.',
    '        return a',
    '    }',
    '}',
  ].join('\n'));
  const c = await openClient(t, root);
  const uri = open(c, file);
  const { result: { capabilities } } = await c.request('initialize', {});
  const { result: { data } } = await c.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  const types = capabilities.semanticTokensProvider.legend.tokenTypes;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let line = 0;
  let col = 0;
  const tokens = [];
  for (let i = 0; i < data.length; i += 5) {
    const [delta, offset, width, type] = data.slice(i, i + 4);
    line += delta;
    col = delta ? offset : col + offset;
    tokens.push({ line, type: types[type], text: lines[line].slice(col, col + width) });
  }
  assert.deepEqual(tokens.filter((t) => t.line === 3).map(({ type, text }) => [type, text]), [
    ['humanProseVerb', 'Tính'], ['humanProse', ' tổng rồi '],
    ['humanProseVerb', 'kiểm tra'], ['humanProse', ' kết quả.'],
  ]);
  assert.equal(tokens.filter((t) => t.line === 4).map((t) => t.text).join(''), noun);
  assert.equal(tokens.find((t) => t.line === 4 && t.text.startsWith('Tính')).type, 'humanProse');
  assert.deepEqual(tokens.filter((t) => t.line === 2 && t.type === 'keyword').map((t) => t.text), ['if', 'return']);
  assert.deepEqual(tokens.filter((t) => t.line === 5).map((t) => t.type), ['comment']);
  c.close();
});

test('document formatting indents code while preserving prose steps and multiline literal contents', async (t) => {
  const root = makeProject(t);
  const file = path.join(root, 'human', 'Calc.hs');
  const lines = [
    'class Calc {', 'int count(int a) {', 'if (a > 0) {',
    '    Khi giá trị hợp lệ:', '        Kiểm tra liên kết.',
    '    Lưu kết quả.', 'String label = """', ' } inside a literal', '  """;',
    '/*', '  } inside a comment', ' */', 'return format(', 'a,', '1);',
    '}', 'return 0;', '}', '}', '',
  ];
  fs.writeFileSync(file, lines.join('\r\n'));
  const c = await openClient(t, root);
  const uri = open(c, file);
  const request = () => c.request('textDocument/formatting', {
    textDocument: { uri }, options: { tabSize: 2, insertSpaces: false },
  });
  const { result } = await request();
  for (const { range, newText } of result) {
    const { start, end } = range;
    assert.equal(start.line, end.line);
    assert.equal(start.character, 0);
    lines[start.line] = newText + lines[end.line].slice(end.character);
  }
  assert.deepEqual(lines, [
    'class Calc {', '\tint count(int a) {', '\t\tif (a > 0) {',
    '\t\t\tKhi giá trị hợp lệ:', '\t\t\t\t\tKiểm tra liên kết.',
    '\t\t\tLưu kết quả.', '\t\t\tString label = """', ' } inside a literal', '  """;',
    '\t\t\t/*', '  } inside a comment', ' */', '\t\t\treturn format(', '\t\t\t\ta,', '\t\t\t\t1);',
    '\t\t}', '\t\treturn 0;', '\t}', '}', '',
  ]);
  c.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: lines.join('\r\n') }] });
  assert.deepEqual((await request()).result, []);
  c.close();
});

test('editor bridge identifies Java roles in a mixed unsaved method and offers a unique project import', (t) => {
  const root = makeProject(t);
  const file = 'human/Calc.hs';
  const original = fs.readFileSync(path.join(root, file), 'utf8');
  const text = [
    'class Calc {',
    '  int bias = 5;',
    '  int target(int value) {',
    '    int total = value + bias;',
    '    Tính tổng rồi kiểm tra value.',
    '    if (total > 0) { int nested = total; }',
    '    Helper helper = new Helper();',
    '    Hel',
    '    return target(total);',
    '  }',
    '}',
  ].join('\n');
  function editor(operation, snapshot, position) {
    const query = spawnSync(process.execPath, [BIN, 'ide', 'editor', root, file], {
      input: JSON.stringify({ operation, text: snapshot, position }),
      encoding: 'utf8',
    });
    assert.equal(query.status, 0, query.stderr);
    return JSON.parse(query.stdout);
  }

  const spans = editor('highlights', text);
  const words = (kind) => spans.filter(({ type }) => type === kind)
    .map(({ off, len, mods }) => [text.slice(off, off + len), mods & 1]);
  assert.deepEqual(words('method').sort(), [['target', 0], ['target', 1]]);
  assert.deepEqual(words('parameter').sort(), [['value', 0], ['value', 1]]);
  assert.deepEqual(words('property'), [['bias', 1], ['bias', 0]]);
  assert.deepEqual(words('variable').sort(), [
    ['helper', 1], ['nested', 1], ['total', 0], ['total', 0], ['total', 0], ['total', 1],
  ]);

  const caret = { line: 7, character: 7 };
  const items = editor('completion', text, caret);
  assert.ok(items.find(({ label, detail }) => label === 'total' && detail === 'int'));
  assert.ok(!items.some(({ label }) => label === 'nested'));
  assert.deepEqual(items.find(({ label }) => label === 'Helper').additionalTextEdits, [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    newText: 'import Helper;\n',
  }]);
  assert.equal(editor('completion', 'import Helper;\n' + text, { ...caret, line: caret.line + 1 })
    .find(({ label }) => label === 'Helper').additionalTextEdits, undefined);
  assert.equal(editor('completion', text.replace('value.', 'Hel.'), { line: 4, character: 33 })
    .find(({ label }) => label === 'Helper').additionalTextEdits, undefined);
  fs.mkdirSync(path.join(root, 'src', 'ambiguous'));
  fs.writeFileSync(path.join(root, 'src', 'ambiguous', 'Helper.java'), 'class Helper {}\n');
  assert.equal(editor('completion', text, caret).find(({ label }) => label === 'Helper').additionalTextEdits, undefined);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), original);
});

test('Rust-backed HumanScript imports a unique constructor from another HumanScript file', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-lsp-rust-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'human', 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'human.manage'), [
    'project: pets', 'modules:', '  app:', '    language: Rust', '    build: cargo',
    '    human: human', '    src: src', '    main: main', '    sync: BIDIRECTIONAL', '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'main.rs'), 'fn main() {}\n');
  fs.writeFileSync(path.join(root, 'human', 'data', 'Cat.hs'), '/** Pet. */\nclass Cat {}\n');
  const file = 'human/main.hs';
  const saved = '/** Entry. */\nclass main {\n  void main() {}\n}\n';
  fs.writeFileSync(path.join(root, file), saved);
  const source = (line) => `/** Entry. */\nclass main {\n  void main() {\n    ${line}\n  }\n}\n`;
  const edit = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    newText: 'import Cat;\n',
  };
  const statement = 'Cat c = new Cat();';
  const position = { line: 3, character: 4 + statement.length };
  function editor(operation, text, caret) {
    const query = spawnSync(process.execPath, [BIN, 'ide', 'editor', root, file], {
      input: JSON.stringify({ operation, text, position: caret }), encoding: 'utf8',
    });
    assert.equal(query.status, 0, query.stderr);
    return JSON.parse(query.stdout);
  }

  const items = editor('completion', source('Cat c = new Ca'), { line: 3, character: 18 });
  assert.deepEqual(items.find(({ label }) => label === 'Cat').additionalTextEdits, [edit]);
  assert.ok(items.every(({ kind }) => kind === 7), 'constructor popup offers types only');
  const incomplete = 'cat = new Cat';
  const fullName = editor('completion', source(incomplete), { line: 3, character: 4 + incomplete.length });
  assert.deepEqual(fullName.find(({ label }) => label === 'Cat'), {
    label: 'Cat', kind: 7, detail: 'class (human) · human/data/Cat.hs · import Cat',
    insertText: 'Cat()', additionalTextEdits: [edit],
  });
  const header = (line) => `${line}\n${saved}`;
  for (const line of ['import ', 'import Ca', 'import Cat']) {
    const candidates = editor('completion', header(line), { line: 0, character: line.length });
    assert.deepEqual(candidates.map(({ label, insertText, additionalTextEdits }) =>
      [label, insertText, additionalTextEdits]), [['Cat', 'Cat;', undefined]]);
  }
  const suggestions = (text) => editor('highlights', text).filter(({ type }) => type === 'missingImport');
  const unfinished = source(incomplete);
  assert.deepEqual(suggestions(unfinished), [{
    type: 'missingImport', off: unfinished.indexOf('Cat'), len: 3, name: 'Cat',
    edit: { offset: 0, newText: edit.newText },
  }]);
  assert.equal(suggestions(source(statement)).length, 2);
  assert.deepEqual(suggestions(edit.newText + unfinished), []);
  assert.deepEqual(suggestions(source(`// ${incomplete}`)), []);
  assert.deepEqual(suggestions(source(`String s = "${incomplete}";`)), []);
  assert.deepEqual(editor('constructorImports', source(statement), position), [edit]);
  assert.deepEqual(editor('constructorImports', edit.newText + source(statement), { ...position, line: 4 }), []);
  const comment = '// ' + statement;
  assert.deepEqual(editor('constructorImports', source(comment), { ...position, character: 4 + comment.length }), []);
  fs.writeFileSync(path.join(root, 'human', 'Cat.hs'), '/** Another pet. */\nclass Cat {}\n');
  assert.deepEqual(editor('constructorImports', source(statement), position), []);
  assert.deepEqual(suggestions(unfinished), []);
  assert.deepEqual(editor('completion', header('import Ca'), { line: 0, character: 9 }), []);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), saved);
});
