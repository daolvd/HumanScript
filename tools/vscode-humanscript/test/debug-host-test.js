'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { addJavaSteps } = require('./debug-fixture');

const log = (line) => fs.appendFileSync(process.env.RESULTS_FILE, `${line}\n`);
const stack = (label, frames) => {
  log(`STACK ${label}`);
  for (const frame of frames) {
    const file = frame.source?.path && vscode.workspace.asRelativePath(frame.source.path, false);
    log(`  at ${frame.name}${file ? ` (${file}:${frame.line})` : ''}`);
  }
};
const wait = async (callback, message, timeout = 25000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = callback();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
};

async function testTarget(language, target) {
  const folder = vscode.workspace.workspaceFolders.find((item) => item.name === language);
  const owner = language === 'java' ? 'Main' : 'main';
  const uri = vscode.Uri.joinPath(folder.uri, 'human', `${owner}.hs`);
  const add = (line) => new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)));
  const breakpoints = [add(2), add(3)];
  vscode.debug.addBreakpoints(breakpoints);
  const events = [];
  const requests = [];
  const sessions = [];
  const tracker = vscode.debug.registerDebugAdapterTrackerFactory('humanscript', {
    createDebugAdapterTracker(session) {
      sessions.push(session);
      return {
        onWillReceiveMessage: (message) => requests.push(message),
        onDidSendMessage: (message) => {
          events.push({ session, message });
          if (message.event === 'terminated') log(`${language} terminated`);
          if (['stopped', 'exited', 'breakpoint'].includes(message.event)
              || (message.type === 'response' && !message.success)) log(`${language} ${JSON.stringify(message)}`);
        },
        onError: (error) => log(`${language} adapter error ${error.message}`),
      };
    },
  });
  try {
    const started = await vscode.debug.startDebugging(folder, {
      type: 'humanscript', name: `Debug ${language}`, request: 'launch',
      ...(language === 'gdscript' ? { adapter: { port: Number(process.env.HS_GODOT_DAP_PORT) } } : {}),
      ...(target ? { args: [`--debug-${target}`] } : {}),
    });
    assert.ok(started, `${language}: VS Code could not start debug session`);
    const agreed = await wait(() => events.find(({ message }) => message.command === 'setBreakpoints'
      && message.type === 'response' && message.body?.breakpoints?.length === 2), 'Missing breakpoint response');
    assert.equal(agreed.message.body.breakpoints[1].verified, false);
    assert.match(agreed.message.body.breakpoints[1].message, /function declaration/);
    const stopped = await wait(() => events.find(({ message }) => message.event === 'stopped' && message.body.reason === 'breakpoint'),
      `${language} did not stop at the mapped breakpoint`);
    const { session, message: { body } } = stopped;
    if (target) assert.ok(session.parentSession?.parentSession, `Expected a ${target} debug session`);
    const { threads } = await session.customRequest('threads');
    assert.ok(threads.some(({ id }) => id === body.threadId), JSON.stringify(threads));
    if (['java', 'rust', 'python'].includes(language)) {
      assert.ok(threads.length >= 2, `Expected real threads: ${JSON.stringify(threads)}`);
      assert.ok(threads.some(({ name }) => name.includes('human-worker')), JSON.stringify(threads));
    }
    const { stackFrames } = await session.customRequest('stackTrace', { threadId: body.threadId, levels: 5 });
    const top = stackFrames[0];
    assert.equal(top.line, 2, JSON.stringify(top));
    assert.equal(top.source.path, uri.fsPath, JSON.stringify(top));
    assert.ok(stackFrames.length > 1, `${language}: expected a real caller in the call stack`);
    stack(`${language}${target ? ` ${target}` : ''} breakpoint`, stackFrames);
    const { scopes } = await session.customRequest('scopes', { frameId: top.id });
    const variables = [];
    for (const scope of scopes.filter(({ name }) => /local|arg|parameter/i.test(name))) {
      const result = await session.customRequest('variables', { variablesReference: scope.variablesReference });
      variables.push(...result.variables);
    }
    assert.ok(variables.some(({ name, value }) => name === 'value' && /\b37\b/.test(value)), JSON.stringify({ scopes, variables }));
    log(`${language} variables ${JSON.stringify(variables.map(({ name, value }) => [name, value]))}`);
    await assert.rejects(session.customRequest('evaluate', { expression: 'value', frameId: top.id }), /read-only/);
    if (language === 'java') {
      for (const [command, functionName] of [['stepIn', 'normalize'], ['stepOut', 'target']]) {
        const from = events.length;
        await session.customRequest(command, { threadId: body.threadId });
        const step = await wait(() => events.slice(from).find(({ message }) => message.event === 'stopped'), `No stop after ${command}`);
        assert.equal(step.message.body.threadId, body.threadId);
        const result = await session.customRequest('stackTrace', { threadId: body.threadId, levels: 2 });
        assert.match(result.stackFrames[0].name, new RegExp(functionName));
        if (command === 'stepIn') assert.match(result.stackFrames[0].source.path, /Main\.java$/);
      }
    }
    const beforeStep = events.length;
    await session.customRequest('next', { threadId: body.threadId });
    const step = await wait(() => events.slice(beforeStep).find(({ message }) => message.event === 'stopped'), 'No stop after stepping');
    const stepped = await session.customRequest('stackTrace', { threadId: step.message.body.threadId, levels: 2 });
    assert.match(stepped.stackFrames[0].source.path, /[/\\]src[/\\]/, 'Unmapped steps should show native code');
    await session.customRequest('continue', { threadId: step.message.body.threadId });
    const exit = await wait(() => events.find((item) => ['exited', 'terminated'].includes(item.message.event)
      && item.session.id === session.id), 'Native debugger did not exit');
    if (exit.message.event === 'exited') assert.equal(exit.message.body.exitCode, 0);
    assert.ok(events.some(({ message }) => message.body?.breakpoints?.some((point) => point.verified && point.line === 2)
      || (message.event === 'breakpoint' && message.body.breakpoint.verified && message.body.breakpoint.line === 2)),
    `Debugger never verified HS entry. Requests: ${requests.length}`);
    log(`PASS ${language}${target ? ` ${target}` : ''} entry, invalid breakpoint, stack, locals, step, continue, exit, ${threads.length} thread(s)`);
  } finally {
    vscode.debug.removeBreakpoints(breakpoints);
    await Promise.allSettled(sessions.map((session) => vscode.debug.stopDebugging(session)));
    tracker.dispose();
  }
}

async function testJavaException(withSteps = false) {
  const folder = vscode.workspace.workspaceFolders.find((item) => item.name === 'java');
  const uri = vscode.Uri.joinPath(folder.uri, 'human', 'Main.hs');
  if (withSteps) addJavaSteps(folder.uri.fsPath);
  const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(withSteps ? 2 : 1, 0)));
  const events = [];
  let session;
  const tracker = vscode.debug.registerDebugAdapterTrackerFactory('humanscript', {
    createDebugAdapterTracker(active) {
      session = active;
      return { onDidSendMessage: (message) => events.push(message) };
    },
  });
  vscode.debug.addBreakpoints([breakpoint]);
  try {
    assert.ok(await vscode.debug.startDebugging(folder, { type: 'humanscript', name: 'Java exception', request: 'launch',
      args: ['fail with spaces', 'a"b'] }));
    const entry = await wait(() => events.find((event) => event.event === 'stopped' && event.body.reason === 'breakpoint'), 'Missing entry before exception');
    const inspect = (threadId) => session.customRequest('human/steps', {
      threadId, source: { path: uri.fsPath }, line: 3,
    });
    if (withSteps) {
      const { steps } = await inspect(entry.body.threadId);
      assert.deepEqual(steps.map(({ status }) => status), ['paused-before-or-at', 'unobserved', 'unobserved']);
      assert.deepEqual(steps[0].values.map(({ name, value }) => [name, value]), [['value', '-1']]);
      await vscode.window.showTextDocument(uri, { selection: new vscode.Range(2, 0, 2, 0) });
      let popupClosed = false;
      const popup = vscode.commands.executeCommand('humanscript.showSteps').then(() => { popupClosed = true; });
      try {
        const deadline = Date.now() + 5000;
        while (!popupClosed && Date.now() < deadline) {
          await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(popupClosed, 'HumanScript Steps popup did not accept a Step');
        assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, uri.fsPath);
        assert.deepEqual(vscode.window.activeTextEditor.selection.active, new vscode.Position(2, 8));
        log('PASS java Steps popup selected the mapped HumanScript source at Main.hs:3:9');
      } finally {
        await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
        await popup;
      }
    }
    await session.customRequest('setExceptionBreakpoints', { filters: ['uncaught'] });
    await session.customRequest('continue', { threadId: entry.body.threadId });
    const failure = await wait(() => events.find((event) => event.event === 'stopped' && event.body.reason === 'exception'), 'Missing real Java exception stop');
    const { threadId } = failure.body;
    const details = await session.customRequest('exceptionInfo', { threadId });
    assert.match(JSON.stringify(details), /IllegalArgumentException/);
    assert.match(JSON.stringify(details), /HS_DEBUG_EXPECTED_FAILURE/);
    const { stackFrames } = await session.customRequest('stackTrace', { threadId, levels: 20 });
    assert.match(stackFrames[0].name, /normalize/);
    assert.match(stackFrames[0].source.path, withSteps ? /Main\.hs$/ : /Main\.java$/);
    assert.match(stackFrames[1].name, /target/);
    assert.match(stackFrames[2].name, /main/);
    log(`EXCEPTION ${details.exceptionId}: ${details.description}`);
    stack('java uncaught exception', stackFrames);
    if (withSteps) {
      const { steps, failure: native } = await inspect(threadId);
      assert.deepEqual(steps.map(({ status }) => status), ['unobserved', 'failed', 'unobserved']);
      assert.deepEqual(steps[1].values.map(({ name, value }) => [name, value]), [['value', '-1']]);
      assert.match(native.path, /src[/\\]Main\.java$/);
      assert.equal(native.line, 10);
      assert.deepEqual(steps.map(({ locations }) => locations[0].native[0].startLine), [3, 10, 4]);
      log(`STEPS java human/Main.hs:3 ${JSON.stringify(steps.map(({ id, status, values, locations }) =>
        ({ id, status, values, native: locations[0].native[0] })))}`);
    }
    await session.customRequest('continue', { threadId });
    await wait(() => events.find(({ event }) => event === 'terminated'), 'Exception session did not terminate');
    log('PASS java uncaught IllegalArgumentException, exceptionInfo and native failure frame');
  } finally {
    vscode.debug.removeBreakpoints([breakpoint]);
    if (session) await vscode.debug.stopDebugging(session).catch(() => {});
    tracker.dispose();
    if (withSteps) {
      for (const folderName of ['maps', 'steps']) {
        fs.rmSync(path.join(folder.uri.fsPath, '.human', folderName, 'target.json'), { force: true });
      }
    }
  }
}

module.exports.run = async () => {
  const failures = [];
  try {
    await vscode.extensions.getExtension('local.humanscript-kit-tools').activate();
    for (const language of process.env.HS_DEBUG_TARGETS.split(',')) {
      try { await testTarget(language); }
      catch (error) { failures.push(language); log(`FAIL ${language} ${error.stack}`); }
      const extras = language === 'java' ? [testJavaException, () => testJavaException(true)] : ['javascript', 'typescript'].includes(language)
        ? [() => testTarget(language, 'child'), () => testTarget(language, 'worker')] : [];
      for (const extra of extras) {
        try { await extra(); }
        catch (error) { failures.push(`${language} extra`); log(`FAIL ${language} extra ${error.stack}`); }
      }
    }
    log(failures.length ? `RESULT FAIL ${failures.join(',')}` : 'RESULT PASS');
  } catch (error) {
    log(`RESULT FAIL ${error.stack}`);
  }
};
