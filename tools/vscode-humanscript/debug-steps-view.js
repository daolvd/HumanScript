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
  let message = 'Start a HumanScript debug session.';
  let revision = 0;
  let tree = [];
  let revealedSession;
  const paused = new Map();
  const parents = new WeakMap();
  const item = (label, children = [], options = {}) => ({
    label, children, ...options,
    collapsibleState: children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
  });
  const openSource = (root, file, line, column = 1, title = 'Open HumanScript source') => {
    const uri = vscode.Uri.file(path.resolve(root, file));
    const selection = new vscode.Range(line - 1, column - 1, line - 1, column - 1);
    return { command: 'vscode.open', title, arguments: [uri, { selection, preview: true }] };
  };
  const nativeSource = (root, file, line, column = 1) => {
    const source = file.endsWith('.java') ? 'Java' : 'Native';
    return item(`Open ${source} Source`, [], {
      description: `${path.basename(file)}:${line}`,
      command: openSource(root, file, line, column, `Open ${source} Source`),
      iconPath: new vscode.ThemeIcon('go-to-file'),
    });
  };
  const rows = () => {
    if (!data?.steps.length) {
      return [...(data?.failure ? [nativeSource(data.root, data.failure.path, data.failure.line)] : []), item(message)];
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
        ...step.locations.flatMap(({ native }) =>
          native.map((span) => nativeSource(root, span.path, span.startLine, span.startColumn))),
      ], {
        id: `${step.functionId || step.provenance.path}:${step.id}`,
        description: LABELS[step.status],
        tooltip: step.id,
        command: openSource(root, step.provenance.path, step.provenance.startLine, step.provenance.startColumn),
        iconPath: ['paused-before-or-at', 'failed'].includes(step.status)
          ? new vscode.ThemeIcon(step.status === 'failed' ? 'error' : 'debug-stackframe') : undefined,
        status: step.status,
      });
    });
    if (failure) result.push(item('Exception source', [nativeSource(root, failure.path, failure.line)]));
    return result;
  };
  const view = vscode.window.createTreeView('humanscript.steps', {
    treeDataProvider: { onDidChangeTreeData: changed.event, getChildren: (parent) => parent?.children || tree,
      getTreeItem: (element) => element, getParent: (element) => parents.get(element) },
  });
  const refresh = async (session, selection, { autoReveal = true } = {}) => {
    const request = ++revision;
    if (session?.type !== 'humanscript') {
      data = undefined;
      message = 'Start a HumanScript debug session.';
    } else {
      try {
        const next = await session.customRequest('human/steps', selection);
        if (request !== revision) return;
        data = next;
        message = next.file ? 'No reviewed Steps are mapped to this line.'
          : next.threadId ? 'No reviewed Steps for this frame.' : 'Pause at a mapped Step to see its runtime state.';
      } catch (error) {
        if (request !== revision) return;
        data = undefined;
        message = error.message;
      }
    }
    view.description = data?.file ? `${data.file}:${data.line}` : '';
    tree = rows();
    const indexChildren = (parent) => {
      for (const child of parent.children) {
        parents.set(child, parent);
        indexChildren(child);
      }
    };
    tree.forEach(indexChildren);
    changed.fire();
    if (autoReveal && session && data?.threadId && data.steps.length && revealedSession !== session.id) {
      revealedSession = session.id;
      const current = tree.find(({ status }) => ['paused-before-or-at', 'failed'].includes(status)) || tree[0];
      await view.reveal(current, { focus: false, select: false }).catch(() => {});
    }
  };
  const selectedLine = (editor) => editor?.document.languageId === 'humanscript'
    ? { source: { path: editor.document.uri.fsPath }, line: editor.selection.active.line + 1 } : undefined;
  const activeFrame = (session) => {
    const frame = vscode.debug.activeStackItem;
    return frame && frame.session.id === session?.id
      ? { threadId: frame.threadId, frameId: frame.frameId } : paused.get(session?.id);
  };
  const refreshActive = (session = vscode.debug.activeDebugSession) => refresh(session, activeFrame(session));
  context.subscriptions.push(view, changed,
    vscode.commands.registerCommand('humanscript.showSteps', async () => {
      const session = vscode.debug.activeDebugSession;
      await refresh(session, activeFrame(session) || selectedLine(vscode.window.activeTextEditor), { autoReveal: false });
      if (!data?.steps.length) {
        await vscode.window.showInformationMessage(message);
        return;
      }
      const { root, steps } = data;
      const choice = await vscode.window.showQuickPick(steps.map((step) => ({
        label: step.description, description: step.id, detail: LABELS[step.status], step,
      })), { title: 'HumanScript Steps', placeHolder: 'Select a Step to open its HumanScript source' });
      if (!choice) return;
      const source = choice.step.provenance;
      const action = openSource(root, source.path, source.startLine, source.startColumn);
      await vscode.commands.executeCommand(action.command, ...action.arguments);
    }),
    vscode.debug.onDidChangeActiveDebugSession((session) => void refreshActive(session)),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (view.visible && contentChanges.length && document.languageId === 'humanscript') void refreshActive();
    }),
    vscode.debug.onDidTerminateDebugSession((session) => {
      paused.delete(session.id);
      if (revealedSession === session.id) revealedSession = undefined;
      if (session.type === 'humanscript') void refreshActive();
    }),
  );
  if (vscode.debug.onDidChangeActiveStackItem) {
    context.subscriptions.push(vscode.debug.onDidChangeActiveStackItem((frame) => void refreshActive(frame?.session)));
  }
  return (session, event) => {
    if (event.event === 'stopped') {
      const stop = { threadId: event.body.threadId };
      paused.set(session.id, stop);
      if (vscode.debug.activeDebugSession?.id === session.id) void refresh(session, stop);
    }
    if (['continued', 'terminated', 'exited'].includes(event.event)) {
      paused.delete(session.id);
      if (vscode.debug.activeDebugSession?.id === session.id) void refresh(session);
    }
  };
}

module.exports = { registerStepsView };
