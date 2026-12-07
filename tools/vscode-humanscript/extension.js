'use strict';

// HumanScript Kit Tools (VS Code client).
// - Starts the hs language server (`hs lsp`, over stdio) for human/*.hs and src/**/*.java.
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

function activate(context) {
  output = vscode.window.createOutputChannel('HumanScript');
  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('humanscript.validateKit', validateKit),
    vscode.commands.registerCommand('humanscript.buildFixture', buildFixture),
    vscode.commands.registerCommand('humanscript.restartServer', restartServer),
    vscode.commands.registerCommand('humanscript.goToCounterpart', goToCounterpart),
  );
  startServer(context);
}

async function deactivate() {
  if (client) await client.stop();
}

function setting(name, fallback) {
  return vscode.workspace.getConfiguration('humanscript').get(name, fallback);
}

function startServer(context) {
  const serverOptions = {
    command: resolveServerCommand(setting('server.command', 'hs')),
    args: setting('server.args', ['lsp']),
    transport: TransportKind.stdio,
  };
  const clientOptions = {
    // Select by path as well as by language: a human/*.hs file gets the server even when the
    // workspace has no files.associations entry (for example when a project folder is opened alone).
    documentSelector: [
      { language: 'humanscript' },
      { scheme: 'file', pattern: '**/human/**/*.hs' },
      { scheme: 'file', pattern: '**/src/**/*.java' },
    ],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher('**/{human.manage,human/**/*.hs,src/**/*.java}'),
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
