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

  await vscode.commands.executeCommand('humanscript.validateKit');
  log('TEST validateKit command resolved');
  await vscode.commands.executeCommand('humanscript.buildFixture');
  log('TEST buildFixture command resolved');
}
