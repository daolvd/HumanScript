'use strict';

// HumanScript Kit Tools (VS Code client).
// - Starts the hs language server (`hs lsp`, over stdio) for human/*.hs and native src/** files (Java, JavaScript, TypeScript, Python, Rust).
// - Commands: Validate Kit and Build and Run Golden Fixture (no AI, no network, arguments as arrays).

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const { LanguageClient, TransportKind } = require('vscode-languageclient/node');

let output;
let client;
let clientStarted = Promise.resolve();
let hsCommand;

function activate(context) {
  output = vscode.window.createOutputChannel('HumanScript');
  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('humanscript.validateKit', validateKit),
    vscode.commands.registerCommand('humanscript.buildFixture', buildFixture),
    vscode.commands.registerCommand('humanscript.restartServer', restartServer),
    vscode.commands.registerCommand('humanscript.newFile', newHumanScriptFile),
    vscode.commands.registerCommand('humanscript.goToCounterpart', goToCounterpart),
    vscode.commands.registerCommand('humanscript.sync.apply', manualSync),
    vscode.commands.registerCommand('humanscript.sync.get', getSync),
    vscode.commands.registerCommand('humanscript.sync.set', setSync),
    vscode.commands.registerCommand('humanscript.sync.recommend', recommendSync),
  );
  watchSyncSaves(context);
  startServer(context);
  require('./debug').registerDebug(context, {
    rootForEditor: syncProjectRoot, settings: setting, cli: () => hsCommand, log: (message) => output.appendLine(message),
  });
}

async function deactivate() {
  if (client) await client.stop();
}

function setting(name, fallback) {
  return vscode.workspace.getConfiguration('humanscript').get(name, fallback);
}

function startServer(context) {
  hsCommand = resolveServerCommand(setting('server.command', 'hs'));
  const serverOptions = {
    command: hsCommand,
    args: setting('server.args', ['lsp']),
    transport: TransportKind.stdio,
  };
  const clientOptions = {
    // Select by path as well as by language: a human/*.hs file gets the server even when the
    // workspace has no files.associations entry (for example when a project folder is opened alone).
    documentSelector: [
      { language: 'humanscript' },
      { scheme: 'file', pattern: '**/human/**/*.hs' },
      { scheme: 'file', pattern: '**/src/**/*.{java,js,ts,py,rs,gd,cs,swift}' },
    ],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher('**/{human.manage,human/**/*.hs,src/**/*.{java,js,ts,py,rs,gd,cs,swift}}'),
    },
    outputChannel: output,
  };
  client = new LanguageClient('humanscript', 'HumanScript', serverOptions, clientOptions);
  clientStarted = client.start().catch((e) => {
    vscode.window.showErrorMessage(
      `HumanScript: could not start the language server (${serverOptions.command} ${serverOptions.args.join(' ')}). ` +
      'Install the hs CLI (tools/install.sh) or set humanscript.server.command. Details in the HumanScript output.',
    );
    output.appendLine(`language server failed to start: ${e && e.message ? e.message : e}`);
  });
  context.subscriptions.push({ dispose: () => client && client.stop() });
}

// VS Code started from the Dock may not inherit the shell PATH, so `hs` can be missing even when the
// terminal finds it. Try the configured command, then the usual install locations.
function resolveServerCommand(configured) {
  const candidates = [configured, '/opt/homebrew/bin/hs', '/usr/local/bin/hs', path.join(os.homedir(), '.npm-global', 'bin', 'hs')];
  for (const cmd of [...new Set(candidates)]) {
    if (cmd !== configured && !fs.existsSync(cmd)) continue;
    const probe = cp.spawnSync(cmd, ['help'], { encoding: 'utf8', timeout: 10000 });
    if (!probe.error && probe.status === 0) return cmd;
  }
  return configured;
}

// Option+F12: open the matching file on the other side (HumanScript <-> native). Cmd+click and F12 stay on the same side.
async function goToCounterpart() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !client) return;
  await clientStarted;
  const pos = editor.selection.active;
  const locs = await client.sendRequest('hs/goToCounterpart', {
    textDocument: { uri: editor.document.uri.toString() },
    position: { line: pos.line, character: pos.character },
  });
  if (!locs || locs.length === 0) {
    vscode.window.showInformationMessage('HumanScript: no counterpart found for this symbol.');
    return;
  }
  const loc = locs[0];
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(loc.uri));
  const shown = await vscode.window.showTextDocument(doc);
  const start = new vscode.Position(loc.range.start.line, loc.range.start.character);
  shown.selection = new vscode.Selection(start, start);
  shown.revealRange(new vscode.Range(start, start), vscode.TextEditorRevealType.InCenter);
}

async function restartServer() {
  if (client) await client.restart();
  vscode.window.showInformationMessage('HumanScript: language server restarted.');
}

async function newHumanScriptFile(resource) {
  if (resource && resource.scheme !== 'file') return;
  const doc = vscode.window.activeTextEditor?.document;
  const root = resource ? undefined : syncProjectRoot(doc);
  const humanRoot = root && path.join(root, 'human');
  let directory = resource?.fsPath || humanRoot;
  if (humanRoot && doc?.uri.scheme === 'file' && doc.uri.fsPath.startsWith(humanRoot + path.sep)) {
    directory = path.dirname(doc.uri.fsPath);
  }

  try {
    let managed = false;
    for (let dir = directory; dir && dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (path.basename(dir) === 'human' && fs.existsSync(path.join(path.dirname(dir), 'human.manage'))) {
        managed = true;
        break;
      }
    }
    if (!managed || !(await fs.promises.stat(directory)).isDirectory()) {
      vscode.window.showInformationMessage('Select a folder in a managed HumanScript source tree.');
      return;
    }

    const kind = await vscode.window.showQuickPick([
      { label: 'Class', declaration: 'class' },
      { label: 'Interface', declaration: 'interface' },
      { label: 'Empty File', declaration: '' },
    ], { placeHolder: 'Choose a HumanScript file template' });
    if (!kind) return;

    const name = await vscode.window.showInputBox({
      title: 'New HumanScript File',
      prompt: 'Enter a name. The .hs extension is added automatically.',
      validateInput(value) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.hs)?$/.test(value)) {
          return 'Use letters, digits and underscores, starting with a letter or underscore.';
        }
        const file = value.endsWith('.hs') ? value : value + '.hs';
        if (fs.existsSync(path.join(directory, file))) return 'A file with this name already exists.';
      },
    });
    if (!name) return;

    const base = name.endsWith('.hs') ? name.slice(0, -3) : name;
    const file = path.join(directory, base + '.hs');
    const text = kind.declaration ? `${kind.declaration} ${base} {\n}\n` : '';
    await fs.promises.writeFile(file, text, { flag: 'wx' });
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  } catch (error) {
    vscode.window.showErrorMessage(error.code === 'EEXIST'
      ? 'A file with this name already exists.'
      : `Could not create HumanScript file: ${error.message}`);
  }
}

function syncProjectRoot(doc = vscode.window.activeTextEditor?.document) {
  if (doc?.uri.scheme === 'file') {
    let dir = path.dirname(doc.uri.fsPath);
    const boundary = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    while (!fs.existsSync(path.join(dir, 'human.manage'))) {
      const parent = path.dirname(dir);
      if (dir === boundary || dir === parent) return undefined;
      dir = parent;
    }
    return dir;
  }
  const roots = (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath)
    .filter((root) => fs.existsSync(path.join(root, 'human.manage')));
  return roots.length === 1 ? roots[0] : undefined;
}

async function syncCommand(action, args = [], { root = syncProjectRoot(), automatic = false } = {}) {
  if (!vscode.workspace.isTrusted) {
    if (!automatic) vscode.window.showWarningMessage('HumanScript sync commands require a trusted workspace.');
    return undefined;
  }
  if (!root) {
    vscode.window.showInformationMessage('Open a file in a HumanScript project to use sync commands.');
    return undefined;
  }
  const result = await run(hsCommand, ['sync', action, ...args], root);
  const message = (result.stdout + result.stderr).trim();
  if (message) output.appendLine(`[${path.basename(root)}] ${message}`);
  if (result.code !== 0) {
    if (!automatic) vscode.window.showErrorMessage(`HumanScript sync exited ${result.code}. See the HumanScript output.`);
    return undefined;
  }
  return message;
}

async function getSync() {
  const value = await syncCommand('get');
  if (value) vscode.window.showInformationMessage(`HumanScript ${value}`);
  return value;
}

async function setSync(enabled) {
  if (!vscode.workspace.isTrusted) return syncCommand('get');
  const root = syncProjectRoot();
  if (!root) return syncCommand('get');
  const choices = [
    { label: 'On', description: 'Sync before hs run and check changes on save', enabled: true },
    { label: 'Off', description: 'Sync only when requested', enabled: false },
  ];
  const selected = typeof enabled === 'boolean' ? enabled : (await vscode.window.showQuickPick(choices, { placeHolder: 'Set autosync in human.manage' }))?.enabled;
  if (selected === undefined) return undefined;
  if (vscode.workspace.textDocuments.some((doc) => doc.fileName === path.join(root, 'human.manage') && doc.isDirty)) {
    vscode.window.showWarningMessage('Save human.manage before changing autosync.');
    return undefined;
  }
  const value = await syncCommand('set', [String(selected)], { root });
  if (value) vscode.window.showInformationMessage(`Saved ${value} in human.manage`);
  return value;
}

async function recommendSync() {
  const message = await syncCommand('recommend');
  if (message) output.show(true);
  return message;
}

async function manualSync() {
  if (!vscode.workspace.isTrusted) return syncCommand('get');
  const root = syncProjectRoot();
  if (!root) return syncCommand('get');
  const hasUnsavedFiles = () => vscode.workspace.textDocuments.some((doc) =>
    doc.isDirty && doc.uri.scheme === 'file' && syncProjectRoot(doc) === root);
  if (hasUnsavedFiles()) {
    vscode.window.showWarningMessage('Save the project files before previewing HumanScript sync.');
    return;
  }

  const preview = await run(hsCommand, ['sync', '--config', '--preview', '--json'], root);
  let plan;
  try {
    if (preview.code !== 0 && preview.code !== 3) throw new Error(preview.stderr);
    plan = JSON.parse(preview.stdout);
    if (!Array.isArray(plan.providerOrder) || !plan.id) throw new Error('Invalid sync plan.');
  } catch (error) {
    output.appendLine(`HumanScript sync preview exited ${preview.code}\n${preview.stderr || error.message}`);
    vscode.window.showErrorMessage('Could not preview HumanScript sync. See the HumanScript output.');
    return;
  }
  const details = [plan.summary];
  if (plan.providerOrder.length) details.push(`Providers in human.manage: ${plan.providerOrder.join(', ')}.`);
  if (plan.missingProvider) details.push('Add a provider in human.manage and preview again.');
  if (plan.projectBuild) details.push(`Apply authorizes offline ${plan.projectBuild} build and tests.`);
  const options = { modal: true, detail: details.join('\n\n') };
  if (!plan.count || plan.conflicts || plan.blocked || plan.missingProvider) {
    await vscode.window.showInformationMessage('HumanScript sync plan', options);
    return;
  }
  const apply = 'Apply';
  if (await vscode.window.showInformationMessage('Review HumanScript sync', options, apply) !== apply) return;
  if (hasUnsavedFiles()) {
    vscode.window.showWarningMessage('Project files changed. Save and preview again.');
    return;
  }
  const args = ['--config', '--apply', '--plan', plan.id];
  if (plan.projectBuild) args.push('--allow-project-build');
  const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Syncing HumanScript' },
    () => syncCommand(plan.mode, args, { root }));
  if (result) {
    output.show(true);
    vscode.window.showInformationMessage('HumanScript sync applied.');
  }
}

function watchSyncSaves(context) {
  const pending = new Map();
  const active = new Set();
  context.subscriptions.push({
    dispose: () => {
      for (const item of pending.values()) clearTimeout(item.timer);
      pending.clear();
    },
  });
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((doc) => {
    if (!vscode.workspace.isTrusted || doc.uri.scheme !== 'file' || !/\.(?:hs|java|[jt]s|py|rs|gd|cs|swift)$/.test(doc.fileName)) return;
    const root = syncProjectRoot(doc);
    if (!root) return;
    const item = pending.get(root) ?? { files: new Set() };
    clearTimeout(item.timer);
    item.files.add(path.relative(root, doc.uri.fsPath));
    item.timer = setTimeout(async () => {
      if (active.has(root)) return;
      active.add(root);
      try {
        while (pending.has(root)) {
          const next = pending.get(root);
          pending.delete(root);
          clearTimeout(next.timer);
          if (vscode.workspace.textDocuments.some((open) => open.isDirty && open.uri.scheme === 'file' && syncProjectRoot(open) === root)) break;
          for (const file of next.files) {
            const result = await syncCommand('recommend', ['--on-save', file], { root, automatic: true });
            if (!result) continue;
            vscode.window.setStatusBarMessage(result.startsWith('Auto sync') ? `HumanScript: ${result}` : 'HumanScript: review the sync plan in HumanScript output', 6000);
            break;
          }
        }
      } catch (error) {
        output.appendLine(`Auto sync failed: ${error.message}`);
      } finally {
        active.delete(root);
      }
    }, 400);
    pending.set(root, item);
  }));
}

// The kit root is a workspace folder containing AGENTS.md and tools/validate_kit.py.
function findKitRoot() {
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const root = folder.uri.fsPath;
    if (fs.existsSync(path.join(root, 'AGENTS.md')) && fs.existsSync(path.join(root, 'tools', 'validate_kit.py'))) {
      return root;
    }
  }
  return undefined;
}

// Runs a program with an argument array (no shell). Resolves with the exit code and captured output.
function run(command, args, cwd) {
  return new Promise((resolve) => {
    cp.execFile(command, args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ code: 0, stdout, stderr });
        return;
      }
      const code = typeof err.code === 'number' ? err.code : 1;
      const missing = err.code === 'ENOENT' ? `\nCommand not found: ${command}` : '';
      resolve({ code, stdout: stdout || '', stderr: (stderr || '') + missing || String(err.message) });
    });
  });
}

async function validateKit() {
  const root = findKitRoot();
  if (!root) {
    vscode.window.showErrorMessage('HumanScript: open the kit root folder (it must contain AGENTS.md and tools/validate_kit.py).');
    return;
  }
  const python = setting('pythonPath', 'python3');
  output.show(true);
  output.appendLine(`> ${python} tools/validate_kit.py`);
  const result = await run(python, [path.join('tools', 'validate_kit.py')], root);
  output.appendLine(result.stdout.trimEnd());
  if (result.stderr.trim()) output.appendLine(result.stderr.trimEnd());
  output.appendLine(`exit=${result.code}`);
  if (result.code === 0) {
    vscode.window.showInformationMessage('HumanScript: kit validation passed.');
  } else {
    vscode.window.showErrorMessage(`HumanScript: kit validation failed (exit ${result.code}). See the HumanScript output.`);
  }
}

async function buildFixture() {
  const root = findKitRoot();
  if (!root) {
    vscode.window.showErrorMessage('HumanScript: open the kit root folder (it must contain AGENTS.md and tools/validate_kit.py).');
    return;
  }
  const fixture = path.join(root, 'examples', 'http-java');
  const src = path.join(fixture, 'src');
  const sources = fs.readdirSync(src).filter((f) => f.endsWith('.java')).map((f) => path.join(src, f));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'humanscript-fixture-'));
  output.show(true);
  try {
    output.appendLine(`> ${setting('javacPath', 'javac')} -g -d <tmp> ${sources.length} source files`);
    const compile = await run(setting('javacPath', 'javac'), ['-g', '-d', outDir, ...sources], fixture);
    output.appendLine((compile.stdout + compile.stderr).trimEnd());
    if (compile.code !== 0) {
      output.appendLine(`exit=${compile.code} (compile failed)`);
      vscode.window.showErrorMessage('HumanScript: fixture compile failed. See the HumanScript output.');
      return;
    }
    output.appendLine(`> ${setting('javaPath', 'java')} -cp <tmp> Main`);
    const runResult = await run(setting('javaPath', 'java'), ['-cp', outDir, 'Main'], fixture);
    output.appendLine((runResult.stdout + runResult.stderr).trimEnd());
    output.appendLine(`exit=${runResult.code}`);
    const pass = runResult.code === 0 && runResult.stdout.includes('HTTP fixture PASS');
    if (pass) {
      vscode.window.showInformationMessage('HumanScript: golden fixture passed.');
    } else {
      vscode.window.showErrorMessage('HumanScript: golden fixture did not print "HTTP fixture PASS". See the HumanScript output.');
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

module.exports = { activate, deactivate };
