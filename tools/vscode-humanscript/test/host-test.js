const vscode = require('vscode');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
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

  // A project folder other than the kit root: the server must still run (selected by path).
  const demo = path.join(kit, 'playground/demo-app/human/Main.hs');
  const demoDoc = await vscode.workspace.openTextDocument(demo);
  await vscode.window.showTextDocument(demoDoc);
  const gAt = demoDoc.getText().indexOf('Greeter.greet/1') + 'Greeter.'.length + 2;
  const gPos = demoDoc.positionAt(gAt);
  let gDefs = [];
  for (let i = 0; i < 100 && gDefs.length === 0; i++) {
    gDefs = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', demoDoc.uri, gPos);
    if (gDefs.length === 0) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(gDefs.length > 0, 'Greeter.greet in prose should be navigable from a project folder');
  const gTargets = gDefs.map((d) => path.basename((d.uri || d.targetUri).fsPath));
  assert.deepStrictEqual(gTargets, ['Greeter.hs'], `prose definition must stay on the human side, got ${gTargets.join(',')}`);
  log('TEST prose Greeter.greet -> ' + gTargets.join(','));

  const tokens = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', demoDoc.uri);
  assert.ok(tokens && tokens.data && tokens.data.length > 0, 'semantic tokens should be provided for prose references');
  log('TEST semantic tokens provided: ' + (tokens.data.length / 5) + ' token(s)');

  await vscode.commands.executeCommand('humanscript.validateKit');
  log('TEST validateKit command resolved');
  await vscode.commands.executeCommand('humanscript.buildFixture');
  log('TEST buildFixture command resolved');
}
