'use strict';

// HumanScript Kit Tools: thin VS Code client for scripts that already exist in the kit.
// No AI calls, no network, no shell: every external process runs with an argument array.

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');

let output;

function activate(context) {
  output = vscode.window.createOutputChannel('HumanScript');
  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('humanscript.validateKit', validateKit),
    vscode.commands.registerCommand('humanscript.buildFixture', buildFixture)
  );
}

function deactivate() {}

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

function setting(name, fallback) {
  return vscode.workspace.getConfiguration('humanscript').get(name, fallback);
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
