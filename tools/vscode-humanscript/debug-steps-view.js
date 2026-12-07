'use strict';

const path = require('path');
const vscode = require('vscode');

const LABELS = {
  'paused-before-or-at': 'Paused at this location',
  failed: 'Exception at this location',
  'exception-in-callee': 'Exception in called code',
  'shared-or-approximate': 'Shared or approximate location',
  unobservable: 'Unobservable',
  unobserved: 'No runtime observation',
};

function registerStepsView(context) {
  const changed = new vscode.EventEmitter();
  let data;
  let message = 'Start a HumanScript debug session or select a mapped .hs line.';
  let revision = 0;
  const item = (label, children = [], options = {}) => ({
    label, children, ...options,
    collapsibleState: children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
  });
  const location = (root, file, line, column = 1) => {
    const uri = vscode.Uri.file(path.resolve(root, file));
    const selection = new vscode.Range(line - 1, column - 1, line - 1, column - 1);
    return item(`${file}:${line}`, [], { command: { command: 'vscode.open', title: 'Open native location',
      arguments: [uri, { selection, preview: true }] }, iconPath: new vscode.ThemeIcon('go-to-file') });
  };
  const rows = () => {
    if (!data?.steps.length) {
      return [...(data?.failure ? [location(data.root, data.failure.path, data.failure.line)] : []), item(message)];
    }
    const { root, failure, steps } = data;
    const result = steps.map((step) => {
      const values = new Map(step.values.map(({ name, value, type }) => [name, { value, type }]));
      const variables = (names) => names.map((name) => {
        const current = values.get(name);
        return item(name, [], { description: current ? current.value : 'Unavailable at this stop',
          tooltip: current ? [current.type, current.value].filter(Boolean).join(' ') : name });
      });
      return item(step.description, [
        item('Operation', [], { description: step.operation }),
        item('Inputs', variables(step.inputs)),
        item('Outputs', variables(step.outputs)),
        ...(step.effects.length ? [item('Effects', step.effects.map((value) => item(value)))] : []),
        ...(step.callTarget ? [item('Call target', [], { description: step.callTarget })] : []),
        ...(step.onError ? [item('Error policy', [], { description: step.onError })] : []),
        ...(step.next.length ? [item('Next Steps', step.next.map((id) => item(id)))] : []),
        ...step.locations.flatMap(({ native, quality, reason }) => [item(quality,
          native.map((span) => location(root, span.path, span.startLine, span.startColumn)), { tooltip: reason || quality })]),
      ], { description: LABELS[step.status], tooltip: step.id });
    });
    if (failure) result.unshift(item('Native exception location', [location(root, failure.path, failure.line)]));
    return result;
  };
  const view = vscode.window.createTreeView('humanscript.steps', {
    treeDataProvider: { onDidChangeTreeData: changed.event, getChildren: (parent) => parent?.children || rows(),
      getTreeItem: (element) => element },
  });
  const refresh = async (session = vscode.debug.activeDebugSession, selection, reveal = false) => {
    const request = ++revision;
    if (session?.type !== 'humanscript') {
      data = undefined;
      message = 'Start a HumanScript debug session.';
    } else {
      try {
        const next = await session.customRequest('human/steps', selection);
        if (request !== revision) return;
        data = next;
        message = next.file ? 'No reviewed Steps are mapped to this line.' : 'Select a mapped .hs line or stop on a mapped Step.';
      } catch (error) {
        if (request !== revision) return;
        data = undefined;
        message = error.message;
      }
    }
    view.description = data?.file ? `${data.file}:${data.line}` : '';
    changed.fire();
    if (reveal) await vscode.commands.executeCommand('humanscript.steps.focus');
  };
  const selectedLine = (editor) => editor?.document.languageId === 'humanscript'
    ? { source: { path: editor.document.uri.fsPath }, line: editor.selection.active.line + 1 } : undefined;
  context.subscriptions.push(view, changed,
    vscode.commands.registerCommand('humanscript.showSteps', () =>
      refresh(vscode.debug.activeDebugSession, selectedLine(vscode.window.activeTextEditor), true)),
    vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
      if (view.visible && selectedLine(textEditor)) void refresh(vscode.debug.activeDebugSession, selectedLine(textEditor));
    }),
    vscode.debug.onDidTerminateDebugSession((session) => {
      if (session.type === 'humanscript') void refresh();
    }),
  );
  return (session, event) => {
    if (!view.visible) return;
    if (event.event === 'stopped') void refresh(session, { threadId: event.body.threadId });
    if (event.event === 'continued') void refresh(session, selectedLine(vscode.window.activeTextEditor));
  };
}

module.exports = { registerStepsView };
