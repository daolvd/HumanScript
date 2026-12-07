const vscode = require('vscode');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const RESULTS = process.env.RESULTS_FILE;
const log = (m) => fs.appendFileSync(RESULTS, m + '\n');

exports.run = async () => {
  try {
    await body();
    log('RESULT PASS');
  } catch (e) {
    log('RESULT FAIL: ' + (e && e.stack || e));
    throw e;
  }
};
async function body() {
  const kit = process.env.KIT_ROOT;
  const cfg = vscode.workspace.getConfiguration('humanscript');
  await cfg.update('pythonPath', process.env.PY_BIN, vscode.ConfigurationTarget.Global);
  await cfg.update('javacPath', process.env.JAVAC_BIN, vscode.ConfigurationTarget.Global);
  await cfg.update('javaPath', process.env.JAVA_BIN, vscode.ConfigurationTarget.Global);

  const ext = vscode.extensions.getExtension('local.humanscript-kit-tools');
  assert.ok(ext, 'extension local.humanscript-kit-tools is not loaded');
  await ext.activate();
  log('TEST activated');

  const cmds = await vscode.commands.getCommands(true);
  assert.ok(cmds.includes('humanscript.validateKit'), 'validateKit not registered');
  assert.ok(cmds.includes('humanscript.buildFixture'), 'buildFixture not registered');
  for (const action of ['get', 'set', 'recommend']) {
    assert.ok(cmds.includes('humanscript.sync.' + action), `sync ${action} not registered`);
  }
  log('TEST commands registered');

  const langs = await vscode.languages.getLanguages();
  assert.ok(langs.includes('humanscript'), 'language humanscript not registered');
  log('TEST language registered');

  const hsFile = path.join(kit, 'examples/http-java/human/Main.hs');
  const doc = await vscode.workspace.openTextDocument(hsFile);
  assert.strictEqual(doc.languageId, 'humanscript', `expected humanscript, got ${doc.languageId}`);
  log('TEST human/*.hs -> languageId humanscript');

  const haskellLike = path.join(kit, 'examples/negative/GoogleService.hs');
  const neg = await vscode.workspace.openTextDocument(haskellLike);
  assert.notStrictEqual(neg.languageId, 'humanscript', 'non-human .hs must not be claimed by humanscript');
  log('TEST non-human .hs keeps languageId ' + neg.languageId);

  // Language server (hs lsp): wait until it answers definition requests for the fixture.
  const svc = path.join(kit, 'examples/http-java/human/GoogleService.hs');
  const svcDoc = await vscode.workspace.openTextDocument(svc);
  await vscode.window.showTextDocument(svcDoc);
  const at = svcDoc.getText().indexOf('connect()');
  const pos = svcDoc.positionAt(at + 2);
  let defs = [];
  for (let i = 0; i < 100 && defs.length === 0; i++) {
    defs = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', svcDoc.uri, pos);
    if (defs.length === 0) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(defs.length > 0, 'definition provider returned nothing: language server did not start');
  const targets = defs.map((d) => path.basename((d.uri || d.targetUri).fsPath));
  assert.deepStrictEqual(targets, ['GoogleService.hs'], `definition must stay on the human side, got ${targets.join(',')}`);
  log('TEST definition stays on human side: ' + targets.join(','));

  // Option+F12 command: opens the native counterpart and places the cursor there.
  const ed = await vscode.window.showTextDocument(svcDoc);
  ed.selection = new vscode.Selection(pos, pos);
  await vscode.commands.executeCommand('humanscript.goToCounterpart');
  const active = vscode.window.activeTextEditor;
  assert.ok(active && active.document.fileName.endsWith(path.join('src', 'GoogleService.java')), `counterpart should open the Java file, got ${active && active.document.fileName}`);
  log('TEST goToCounterpart opened ' + path.basename(active.document.fileName));
  await vscode.window.showTextDocument(svcDoc);

  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', svcDoc.uri, pos);
  const hoverText = hovers.map((h) => h.contents.map((c) => (typeof c === 'string' ? c : c.value)).join('\n')).join('\n');
  assert.ok(/GoogleService\.connect\/0/.test(hoverText), 'hover should show the member key');
  log('TEST hover shows member key');

  const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', svcDoc.uri, pos);
  const labels = list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
  assert.ok(labels.includes('connect') && labels.includes('GoogleService'), 'completion should offer known symbols');
  log('TEST completion offers known symbols');

  // Build an independent project fixture so edits in a playground never break navigation tests.
  const fixture = process.env.HOST_FIXTURES;
  fs.mkdirSync(path.join(fixture, 'src'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'src', 'base.rs'), 'pub trait Base { fn greet(&self) -> i32 { 7 } }\n');
  fs.writeFileSync(path.join(fixture, 'src', 'child.rs'), 'use crate::base::Base;\npub struct Child;\nimpl Base for Child {}\n');
  fs.writeFileSync(path.join(fixture, 'src', 'main.rs'), 'fn main() {}\n');
  const cli = path.join(kit, 'tools/hs-cli/bin/hs.js');
  execFileSync(cli, ['init', '--dir', fixture, '--target', 'rust', '--offline']);
  const demo = path.join(fixture, 'human', 'main.hs');
  fs.writeFileSync(demo, 'class main { void main() { Use Child.greet/0 for the default result.\n } }\n');
  const demoDoc = await vscode.workspace.openTextDocument(demo);
  await vscode.window.showTextDocument(demoDoc);
  const reference = demoDoc.getText().indexOf('Child.greet/0');
  assert.ok(reference >= 0, 'fixture should contain a reference to the inherited Rust trait method');
  const gAt = reference + 'Child.'.length + 2;
  const gPos = demoDoc.positionAt(gAt);
  let gDefs = [];
  for (let i = 0; i < 100 && gDefs.length === 0; i++) {
    gDefs = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', demoDoc.uri, gPos);
    if (gDefs.length === 0) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(gDefs.length > 0, 'Child.greet in prose should be navigable from a project folder');
  const gTargets = gDefs.map((d) => path.basename((d.uri || d.targetUri).fsPath));
  assert.deepStrictEqual(gTargets, ['base.hs'], `trait default definition should resolve to base.hs, got ${gTargets.join(',')}`);
  log('TEST prose Child.greet -> ' + gTargets.join(','));

  const inheritedHover = await vscode.commands.executeCommand('vscode.executeHoverProvider', demoDoc.uri, gPos);
  assert.match(inheritedHover.map((h) => h.contents.map((c) => c.value ?? c).join('\n')).join('\n'), /Base\.greet\/0/);
  const inheritedCompletion = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', demoDoc.uri,
    demoDoc.positionAt(reference + 'Child.'.length));
  assert.ok(inheritedCompletion.items.some((i) => i.label === 'greet' && /Base/.test(i.detail)));
  log('TEST inherited method hover and completion');

  const demoEd = await vscode.window.showTextDocument(demoDoc);
  demoEd.selection = new vscode.Selection(gPos, gPos);
  await vscode.commands.executeCommand('humanscript.goToCounterpart');
  assert.equal(path.basename(vscode.window.activeTextEditor.document.fileName), 'base.rs');
  log('TEST inherited trait counterpart -> base.rs');

  const tokens = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', demoDoc.uri);
  assert.ok(tokens && tokens.data && tokens.data.length > 0, 'semantic tokens should be provided for prose references');
  log('TEST semantic tokens provided: ' + (tokens.data.length / 5) + ' token(s)');

  const jsProject = path.join(path.dirname(fixture), 'js');
  const native = path.join(jsProject, 'src', 'main.js');
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, 'function amount() {\n    return 7;\n}\n');
  execFileSync(cli, ['init', '--dir', jsProject, '--target', 'javascript', '--offline']);
  const baselineFile = path.join(jsProject, '.human', 'baseline.json');
  const baseline = fs.readFileSync(baselineFile, 'utf8');
  const settingsFile = path.join(jsProject, 'human.manage');
  const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(native));
  const command = (action, ...args) => vscode.commands.executeCommand('humanscript.sync.' + action, ...args);
  const saveComment = async (comment) => {
    assert.ok(await editor.edit((b) => b.insert(new vscode.Position(1, 0), `    // ${comment}\n`)));
    assert.ok(await editor.document.save());
  };
  assert.equal(await command('get'), 'autosync: true');
  assert.equal(await command('set', false), 'autosync: false');
  assert.match(fs.readFileSync(settingsFile, 'utf8'), /^autosync: false$/m);
  await saveComment('Manual sync');
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(fs.readFileSync(baselineFile, 'utf8'), baseline, 'save should do nothing with autosync off');
  assert.match(await command('recommend'), /accept.*main\.amount\/0|main\.amount\/0.*accept/);
  assert.equal(fs.readFileSync(baselineFile, 'utf8'), baseline, 'recommend should leave the baseline unchanged');
  assert.equal(await command('set', true), 'autosync: true');
  await saveComment('Automatic sync');
  for (let i = 0; i < 80 && fs.readFileSync(baselineFile, 'utf8') === baseline; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.notEqual(fs.readFileSync(baselineFile, 'utf8'), baseline, 'save should auto-sync a comment edit');
  assert.match(execFileSync(cli, ['sync', '--dir', jsProject], { encoding: 'utf8' }), /no changes/);
  log('TEST get/set/recommend and auto sync on save');

  await vscode.commands.executeCommand('humanscript.validateKit');
  log('TEST validateKit command resolved');
  await vscode.commands.executeCommand('humanscript.buildFixture');
  log('TEST buildFixture command resolved');
}
