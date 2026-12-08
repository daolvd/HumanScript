'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { HumanDebugAdapter, readMessages, sendMessage } = require('../debug-adapter');
const { prepareDebug } = require('../../hs-cli/src/debug');
const { makeFixture, acceptFixture, addJavaSteps } = require('./debug-fixture');

function fixture(t, language = 'javascript') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-debug-regression-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'project');
  const build = path.join(tmp, 'build');
  fs.mkdirSync(build);
  makeFixture(root, language);
  const run = () => spawnSync(process.execPath, [path.join(__dirname, '../../hs-cli/bin/hs.js'),
    'debug-prepare', root, build, '{}'], { encoding: 'utf8' });
  return { root, build, run };
}

test('debug prepare rejects unsynced or invalid input and preserves accepted files', (t) => {
  const { root, run } = fixture(t);
  const baseline = path.join(root, '.human/baseline.json');
  const human = path.join(root, 'human/main.hs');
  const native = path.join(root, 'src/main.js');
  const accepted = fs.readFileSync(baseline, 'utf8');
  const code = fs.readFileSync(native, 'utf8');
  const intent = fs.readFileSync(human, 'utf8');
  assert.equal(run().status, 0);
  fs.writeFileSync(human, intent.replace('+ 5', '+ 8'));
  const stale = run();
  assert.equal(stale.status, 3, stale.stderr);
  assert.match(stale.stderr, /MAP002/);
  fs.writeFileSync(human, `${intent}\nclass Truncated {\n`);
  const invalid = run();
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
  assert.equal(fs.readFileSync(native, 'utf8'), code);
});

test('real javac failure does not update the accepted baseline', (t) => {
  const { root, run } = fixture(t, 'java');
  const native = path.join(root, 'src/Main.java');
  const source = fs.readFileSync(native, 'utf8').replace('value + 4', 'missingSymbol + 4');
  fs.writeFileSync(native, source);
  acceptFixture(root);
  const baseline = path.join(root, '.human/baseline.json');
  const accepted = fs.readFileSync(baseline, 'utf8');
  const bad = run();
  assert.equal(bad.status, 4, bad.stderr);
  assert.match(bad.stderr, /cannot find symbol[\s\S]*missingSymbol/);
  assert.equal(fs.readFileSync(baseline, 'utf8'), accepted);
  assert.equal(fs.readFileSync(native, 'utf8'), source);
});

test('source-bound Steps reject stale hashes and dangling Step IDs', (t) => {
  const { root, run } = fixture(t, 'java');
  addJavaSteps(root);
  const ready = run();
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).steps.length, 3);
  const filename = path.join(root, '.human/maps/target.json');
  const saved = fs.readFileSync(filename, 'utf8');
  const map = JSON.parse(saved);
  map.records[0].stepIds = ['missing'];
  fs.writeFileSync(filename, JSON.stringify(map));
  const dangling = run();
  assert.equal(dangling.status, 3, dangling.stderr);
  assert.match(dangling.stderr, /invalid Step reference/);
  fs.writeFileSync(filename, saved);
  fs.appendFileSync(path.join(root, 'src/Main.java'), '\n// Source position data is stale.\n');
  const stale = run();
  assert.equal(stale.status, 3, stale.stderr);
  assert.match(stale.stderr, /stale source hash/);
});

test('the read-only IDE commands return counterpart and reviewed line Steps without building', (t) => {
  const { root, build } = fixture(t, 'java');
  addJavaSteps(root);
  const ide = (action, file, line, column = '0') => spawnSync(process.execPath,
    [path.join(__dirname, '../../hs-cli/bin/hs.js'), 'ide', action, root, file, line, column], { encoding: 'utf8' });
  const humanFile = 'human/Main.hs';
  const counterpart = ide('counterpart', humanFile, '1', '9');
  assert.equal(counterpart.status, 0, counterpart.stderr);
  assert.match(JSON.parse(counterpart.stdout)[0].uri, /\/src\/Main\.java$/);
  const line = ide('steps', humanFile, '2');
  assert.equal(line.status, 0, line.stderr);
  const { steps, entries } = JSON.parse(line.stdout);
  assert.deepEqual(steps.map((step) => step.id), ['call-normalize', 'check-value', 'adjust-value']);
  assert.equal(steps[1].locations[0].native[0].startLine, 10);
  assert.deepEqual(entries, []);
  assert.equal(JSON.parse(ide('steps', humanFile, '1').stdout).entries[0].id, 'Main.target/1');
  assert.equal(ide('steps', humanFile, '-1').status, 64);
  assert.equal(ide('counterpart', '../outside.hs', '1').status, 2);
  assert.equal(ide('steps', 'src/Main.java', '2').status, 6);
  fs.mkdirSync(path.join(root, 'nested'));
  fs.writeFileSync(path.join(root, 'nested/human.manage'), '');
  fs.writeFileSync(path.join(root, 'nested/X.hs'), '');
  assert.equal(ide('counterpart', 'nested/X.hs', '0').status, 5);
  fs.appendFileSync(path.join(root, 'src/Main.java'), '\n// Changed after the source map was accepted.\n');
  const stale = ide('steps', humanFile, '2');
  assert.equal(stale.status, 3, stale.stderr);
  assert.match(stale.stderr, /MAP002/);
  assert.deepEqual(fs.readdirSync(build), []);
});

test('offline Rust debug build accepts an empty dependency table and requires a lockfile', (t) => {
  const { root, run } = fixture(t, 'rust');
  fs.appendFileSync(path.join(root, 'Cargo.toml'), '\n[dependencies]\n# Empty\n');
  const ready = run();
  assert.equal(ready.status, 0, ready.stderr);
  const snapshot = JSON.parse(ready.stdout);
  assert.equal(snapshot.artifacts.length, 1);
  assert.ok(fs.existsSync(snapshot.launch.program));
  fs.unlinkSync(path.join(root, 'Cargo.lock'));
  const refused = run();
  assert.equal(refused.status, 5, refused.stderr);
  assert.match(refused.stderr, /requires Cargo.lock/);
  assert.equal(fs.existsSync(path.join(root, 'Cargo.lock')), false);
});

function session(t, snapshot, respond, options = {}) {
  const outgoing = new PassThrough();
  const incoming = new PassThrough();
  const requests = [];
  const messages = [];
  const logs = [];
  readMessages(outgoing, (request) => {
    requests.push(request);
    const result = respond(request);
    if (result) sendMessage(incoming, { type: 'response', request_seq: request.seq, success: true, ...result });
  }, assert.fail);
  const adapter = new HumanDebugAdapter(snapshot, {
    readable: incoming, writable: outgoing, close: () => { incoming.destroy(); outgoing.destroy(); },
  }, { emit: (msg) => messages.push(msg), log: (msg) => logs.push(msg), ...options });
  t.after(() => adapter.close());
  return { adapter, requests, incoming, messages, logs };
}

test('DAP preserves native breakpoints, refuses conditions and maps only resolved locations', async (t) => {
  const { root, build } = fixture(t);
  const snapshot = prepareDebug(root, build);
  const human = path.join(snapshot.root, 'human/main.hs');
  const native = path.join(snapshot.root, 'src/main.js');
  let relocate = false;
  const { adapter, requests } = session(t, snapshot, ({ arguments: args }) => ({
    body: { breakpoints: args.breakpoints.map(({ line }) => ({ verified: true, line: line + Number(relocate) })) },
  }));
  const set = (file, breakpoints) => adapter.forward({ command: 'setBreakpoints', arguments: { source: { path: file }, breakpoints } });
  await set(native, [{ line: 3 }]);
  const accepted = await set(human, [{ line: 2 }, { line: 3 }, { line: 2, condition: 'sideEffect()' }]);
  assert.deepEqual(accepted.body.breakpoints.map(({ verified }) => verified), [true, false, false]);
  assert.deepEqual(requests.at(-1).arguments.breakpoints, [{ line: 3 }, { line: 2 }]);
  await set(human, []);
  assert.deepEqual(requests.at(-1).arguments.breakpoints, [{ line: 3 }]);
  relocate = true;
  const pending = await set(human, [{ line: 2 }]);
  assert.equal(pending.body.breakpoints[0].verified, false);
});

test('DAP refuses dirty sources and changed build artifacts before launch', async (t) => {
  const { root, build } = fixture(t, 'java');
  const snapshot = prepareDebug(root, build);
  let dirty = true;
  const { adapter, requests } = session(t, snapshot, () => ({}), {
    dirty: (file) => dirty && file.endsWith('Main.hs'),
  });
  const launch = () => adapter.forward({ command: 'launch' });
  assert.match((await launch()).message, /MAP002/);
  dirty = false;
  assert.equal((await launch()).success, true);
  assert.equal(requests.length, 1);
  fs.appendFileSync(snapshot.artifacts[0][0], 'tampered');
  assert.match((await launch()).message, /MAP002/);
  assert.equal(requests.length, 1);
});

test('DAP forwards only read-only inspection and redacts sensitive variables', async (t) => {
  const { root, build } = fixture(t);
  const { adapter, requests, incoming, messages } = session(t, prepareDebug(root, build), (request) => {
    if (request.command === 'initialize') return { body: { supportsSetVariable: true, supportsStepInTargetsRequest: true } };
    return { body: { variables: [
      { name: 'value', value: '37', variablesReference: 0, evaluateName: 'value' },
      { name: 'apiToken', value: 'private', variablesReference: 12, memoryReference: '0x1' },
    ] } };
  });
  const init = await adapter.forward({ command: 'initialize' });
  assert.equal(init.body.supportsStepInTargetsRequest, true);
  assert.equal(init.body.supportsSetVariable, false);
  sendMessage(incoming, { type: 'event', event: 'capabilities', body: { capabilities: { supportsSetVariable: true } } });
  assert.equal(messages.at(-1).body.capabilities.supportsSetVariable, false);
  for (const command of ['evaluate', 'setVariable', 'writeMemory', 'restartFrame', 'customRuntimeEval']) {
    assert.match((await adapter.forward({ command })).message, /read-only/);
  }
  const variables = await adapter.forward({ command: 'variables' });
  assert.deepEqual(variables.body.variables, [
    { name: 'value', value: '37', variablesReference: 0 },
    { name: 'apiToken', value: '[redacted]', variablesReference: 0 },
  ]);
  assert.deepEqual(requests.map(({ command }) => command), ['initialize', 'variables']);
});

test('Steps at a shared line show observed inputs without assigning a failed Step', async (t) => {
  const { root, build } = fixture(t, 'java');
  addJavaSteps(root);
  const snapshot = prepareDebug(root, build);
  const [call, check, adjust] = snapshot.steps;
  check.locations[0].native = call.locations[0].native;
  const { adapter, incoming, requests } = session(t, snapshot, ({ command }) => {
    if (command === 'stackTrace') return { body: { stackFrames: [
      { id: 14, source: { path: path.join(snapshot.root, 'src/Main.java') }, line: 3 },
    ] } };
    if (command === 'scopes') return { body: { scopes: [{ name: 'Locals', variablesReference: 15 }] } };
    if (command === 'variables') return { body: { variables: [{ name: 'value', value: '-1', type: 'int' }] } };
    return {};
  });
  const inspect = () => adapter.forward({ command: 'human/steps', arguments: {
    source: { path: path.join(snapshot.root, 'human/Main.hs') }, line: 3, threadId: 9,
  } });
  sendMessage(incoming, { type: 'event', event: 'stopped', body: { reason: 'exception', threadId: 9 } });
  const stopped = (await inspect()).body;
  assert.deepEqual(stopped.steps.map(({ id, status }) => [id, status]), [
    [call.id, 'shared-or-approximate'], [check.id, 'shared-or-approximate'], [adjust.id, 'unobserved'],
  ]);
  assert.deepEqual(stopped.steps[0].values, [{ name: 'value', value: '-1', type: 'int' }]);
  assert.equal(stopped.failure.line, 3);
  await adapter.forward({ command: 'continue', arguments: { threadId: 9 } });
  const count = requests.length;
  const resumed = (await inspect()).body;
  assert.equal(requests.length, count);
  assert.equal(resumed.failure, undefined);
  assert.ok(resumed.steps.every(({ values }) => values.length === 0));
});

test('DAP ends pending requests after a disconnect, malformed frame, or timeout', async (t) => {
  const { root, build } = fixture(t);
  const snapshot = prepareDebug(root, build);
  for (const [label, interrupt, error] of [
    ['disconnect', (stream) => stream.end(), /disconnected/],
    ['bad frame', (stream) => stream.write('Content-Length: nope\r\n\r\n'), /Invalid debugger frame/],
    ['timeout', () => {}, /timed out on threads/],
  ]) {
    const { adapter, incoming, messages, logs } = session(t, snapshot, () => null, { requestTimeout: 80 });
    const waiting = adapter.forward({ command: 'threads' });
    interrupt(incoming);
    assert.equal((await waiting).success, false, label);
    assert.match(logs.at(-1), error);
    assert.equal(messages.filter(({ event }) => event === 'terminated').length, 1, label);
  }
});
