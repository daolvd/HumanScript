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
  const edited = text.replace(/\}\s*$/, '    int times(int a) {\n        -> a\n    }\n}\n');
  c.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: edited }] });
  const res = await c.request('textDocument/completion', { textDocument: { uri }, position: posOf(hs, 'add(', 1) });
  assert.ok(res.result.items.some((i) => i.label === 'times'), 'new member from the buffer should be offered');
  assert.equal(fs.readFileSync(hs, 'utf8').includes('times'), false, 'disk must not change');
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

test('semantic tokens color keywords, types, comments, declarations and references, including prose', async (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'human', 'Calc.hs'), [
    '/** Máy tính nhỏ. */',
    'class Calc {',
    '    int add(int a, int b) {',
    '        Dùng Calc.add/2 để cộng, không dùng cụm từ "cộng" trần.',
    '        -> 1',
    '    }',
    '}',
    '',
  ].join('\n'));
  const c = await openClient(t, root);
  const hs = path.join(root, 'human', 'Calc.hs');
  const uri = open(c, hs);
  const res = await c.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  const types = ['keyword', 'type', 'class', 'method', 'property', 'comment', 'string', 'number', 'operator', 'decorator'];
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
    'Dùng:', 'Calc:class', 'add:method', '"cộng":string', '->:operator', '1:number']) {
    if (want.endsWith(':')) continue;
    assert.ok(out.includes(want), `missing ${want} in ${out.join(' | ')}`);
  }
  assert.ok(!out.some((x) => x.startsWith('cộng:')), 'plain prose words must not be colored');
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
