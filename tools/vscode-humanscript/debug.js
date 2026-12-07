'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { HumanDebugAdapter } = require('./debug-adapter');
const { registerStepsView } = require('./debug-steps-view');
const exec = promisify(execFile);

async function connect(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Use a local DAP port between 1 and 65535.');
  const socket = net.createConnection({ host: '127.0.0.1', port });
  await new Promise((resolve, reject) => {
    const fail = (error) => { socket.destroy(); reject(error); };
    socket.once('error', fail);
    socket.setTimeout(5000, () => fail(new Error(`Timed out connecting to local DAP port ${port}.`)));
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.off('error', fail);
      resolve();
    });
  });
  return { readable: socket, writable: socket, close: () => socket.destroy() };
}

function stdio(command, args, root, log) {
  const child = spawn(command, args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stderr.on('data', (data) => log(data.toString().trim()));
  child.once('error', (error) => child.stdout.destroy(error));
  return { readable: child.stdout, writable: child.stdin, close: () => child.kill() };
}

function javaArgs(args) {
  // Java DAP consumes a single argument string and parses it without a shell.
  const replace = process.platform === 'win32' ? /(\\*)("|$)/g : /[\\"]/g;
  return args.map((arg) => `"${arg.replace(replace, (match, slashes, end) => {
    if (process.platform !== 'win32') return `\\${match}`;
    return `${slashes.repeat(2)}${end === '"' ? '\\"' : ''}`;
  })}"`).join(' ');
}

async function jsPort(script, root, log) {
  const child = spawn('node', [script, '0', '127.0.0.1'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (data) => log(data.toString().trim()));
  try {
    const port = await new Promise((resolve, reject) => {
      let output = '';
      const fail = (error) => { clearTimeout(timer); reject(error); };
      const timer = setTimeout(() => fail(new Error('Standalone js-debug did not announce its localhost port.')), 10000);
      child.once('error', fail);
      child.once('exit', (code) => fail(new Error(`Standalone js-debug exited (${code}).`)));
      child.stdout.on('data', (data) => {
        output = (output + data.toString()).slice(-2048);
        const match = /listening at 127\.0\.0\.1:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    return { port, stop: () => child.kill() };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function javaPort() {
  const language = vscode.extensions.getExtension('redhat.java');
  const debuggerExtension = vscode.extensions.getExtension('vscjava.vscode-java-debug');
  if (!language || !debuggerExtension) throw new Error('Install Language Support for Java and Debugger for Java, then reopen the project.');
  await language.activate();
  await debuggerExtension.activate();
  const run = (command, ...args) => vscode.commands.executeCommand('java.execute.workspaceCommand', command, ...args);
  await run('vscode.java.updateDebugSettings', JSON.stringify({
    logLevel: 'warn', showToString: false, showLogicalStructure: false,
  }));
  const port = await run('vscode.java.startDebugSession');
  if (!Number.isInteger(port)) throw new Error('Java Debug returned no DAP port. Wait for the Java workspace to finish loading.');
  return port;
}

async function openBackend(snapshot, config, settings, log) {
  const { root, language } = snapshot;
  const adapter = config.adapter || {};
  if (adapter.port !== undefined) return { transport: await connect(adapter.port), port: adapter.port };
  if (adapter.command) return { transport: stdio(adapter.command, adapter.args || [], root, log) };
  if (language === 'java' || language === 'gdscript') {
    const port = language === 'java' ? await javaPort() : 6006;
    return { transport: await connect(port), port };
  }
  if (language === 'rust') {
    let binary = settings('debug.lldbPath') || 'lldb-dap';
    if (binary === 'lldb-dap' && process.platform === 'darwin') {
      try { binary = (await exec('xcrun', ['--find', 'lldb-dap'])).stdout.trim(); } catch { /* try PATH */ }
    }
    return { transport: stdio(binary, [], root, log) };
  }
  if (language === 'python') {
    const interpreter = config.python || settings('pythonPath') || 'python3';
    const debugpy = vscode.extensions.getExtension('ms-python.debugpy');
    const adapterPath = debugpy && path.join(debugpy.extensionPath, 'bundled', 'libs', 'debugpy', 'adapter');
    const args = adapterPath && fs.existsSync(adapterPath) ? [adapterPath] : ['-m', 'debugpy.adapter'];
    snapshot.launch.python = [interpreter];
    return { transport: stdio(interpreter, args, root, log) };
  }
  const script = config.jsDebugServer || settings('debug.jsDebugServer');
  if (!script) throw new Error('Set humanscript.debug.jsDebugServer to the standalone js-debug dapDebugServer.js, or set adapter.port in launch.json.');
  const backend = await jsPort(script, root, log);
  try {
    return { ...backend, transport: await connect(backend.port) };
  } catch (error) {
    backend.stop();
    throw error;
  }
}

function registerDebug(context, { rootForEditor, settings, cli, log }) {
  const sessions = new Map();
  const refreshSteps = registerStepsView(context);
  const dirty = (file) => vscode.workspace.textDocuments.some((doc) => doc.isDirty
    && doc.uri.scheme === 'file' && doc.uri.fsPath === file);
  context.subscriptions.push(
    vscode.commands.registerCommand('humanscript.debug', () => {
      const root = rootForEditor();
      if (!root) return vscode.window.showErrorMessage('Open a HumanScript project with human.manage.');
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
      return vscode.debug.startDebugging(folder, { type: 'humanscript', name: 'Debug HumanScript', request: 'launch', projectRoot: root });
    }),
    vscode.debug.registerDebugAdapterDescriptorFactory('humanscript', {
      async createDebugAdapterDescriptor(session) {
        if (!vscode.workspace.isTrusted) throw new Error('Trust the workspace before launching a debugger.');
        const config = session.configuration;
        const parent = config.__humanChild && sessions.get(session.parentSession?.id);
        if (config.__humanChild && !parent?.backend.port) throw new Error('Missing parent native debugger.');
        if (!parent && config.request !== 'launch') throw new Error('HumanScript debug requires launching a build with a verified source map.');
        const root = config.projectRoot || session.workspaceFolder?.uri.fsPath || rootForEditor();
        if (!parent && !root) throw new Error('No HumanScript project directory.');
        const temp = parent ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'hs-debug-'));
        let backend;
        try {
          const snapshot = parent ? { ...parent.snapshot, launch: config.__humanChild } : JSON.parse((await exec(cli(),
            ['debug-prepare', root, temp, JSON.stringify({ javac: settings('javacPath'), allowProjectBuild: config.allowProjectBuild, rustBin: config.rustBin })],
            { encoding: 'utf8', timeout: 130000, maxBuffer: 16 * 1024 * 1024 })).stdout);
          if (!parent) {
            if (config.args) {
              const args = [...(snapshot.launch.args || []), ...config.args];
              snapshot.launch.args = snapshot.language === 'java' ? javaArgs(args) : args;
            }
            if (config.stopOnEntry) snapshot.launch.stopOnEntry = true;
            if (config.python) snapshot.launch.python = [config.python];
          }
          backend = parent ? { transport: await connect(parent.backend.port), port: parent.backend.port }
            : await openBackend(snapshot, config, settings, log);
          const emitter = new vscode.EventEmitter();
          const adapter = new HumanDebugAdapter(snapshot, backend.transport, { emit: (msg) => {
            emitter.fire(msg);
            if (msg.type === 'event') refreshSteps(session, msg);
          }, log, dirty });
          sessions.set(session.id, { snapshot, backend });
          return new vscode.DebugAdapterInlineImplementation({
            onDidSendMessage: emitter.event,
            handleMessage: (message) => adapter.handle(message),
            dispose() {
              adapter.close();
              backend.stop?.();
              sessions.delete(session.id);
              emitter.dispose();
              if (temp) fs.rmSync(temp, { recursive: true, force: true });
            },
          });
        } catch (error) {
          backend?.transport.close();
          backend?.stop?.();
          if (temp) fs.rmSync(temp, { recursive: true, force: true });
          throw new Error(error.stderr?.trim() || error.message);
        }
      },
    }),
  );
}

module.exports = { registerDebug };
