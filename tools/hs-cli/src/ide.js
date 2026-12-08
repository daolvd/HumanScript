'use strict';

const fs = require('fs');
const { pathToFileURL } = require('url');
const { safeProjectPath, checkRelPath, loadProject } = require('./project');
const { Diag, writeAtomic } = require('./util');
const { Server, projectRootFor, EDITOR_REFRESH_PATH } = require('./lsp');
const { readDebugSnapshot, checkDebugSnapshot } = require('./debug');

/** Local IDE commands. Positions are zero-based. */
function ideCommand(args, out) {
  const [action, dir, file, lineValue, columnValue] = args;
  if (action === 'refresh') {
    if (args.length > 2) throw new Diag(64, 'usage: hs ide refresh [ROOT]');
    const root = fs.realpathSync(dir ?? '.');
    loadProject(root);
    writeAtomic(safeProjectPath(root, EDITOR_REFRESH_PATH), '');
    out.write('Editor diagnostics refresh requested.\n');
    return 0;
  }
  if (action === 'editor') return editorCommand(args, out);
  if (!['counterpart', 'steps', 'frame'].includes(action) || args.length !== 5 ||
      ![lineValue, columnValue].every((value) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) {
    throw new Diag(64, 'usage: hs ide counterpart|steps|frame ROOT FILE LINE COLUMN (zero-based)');
  }
  const root = fs.realpathSync(dir);
  const relative = checkRelPath(file, 'editor file');
  const absolute = safeProjectPath(root, relative);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile() || projectRootFor(absolute) !== root) {
    throw new Diag(5, 'editor file must belong to this managed project');
  }
  const line = Number(lineValue);
  const column = Number(columnValue);
  let result;
  if (action === 'counterpart') {
    const server = new Server(() => {});
    result = server.counterpart(pathToFileURL(absolute).href, { line, character: column });
    if (server.lastIndexError) throw new Diag(2, server.lastIndexError);
  } else {
    const { cfg, entries, steps, sources } = readDebugSnapshot(root);
    const coversLine = (span) => span.path === relative && span.startLine <= line + 1 && line + 1 <= span.endLine;
    const atLine = ([file, entryLine]) => file === relative && entryLine === line + 1;
    if (action === 'frame') {
      if (!relative.startsWith(`${cfg.src}/`) || !relative.endsWith(cfg.ext)) {
        throw new Diag(6, 'Frame lookup requires a managed native source file');
      }
      const matches = steps.flatMap((step) => step.locations
        .filter((location) => location.native.some(coversLine))
        .map((location) => ({ step, location })));
      const functions = new Set(matches.map(({ step }) => step.functionId));
      const current = matches.length === 1 && matches[0].location.quality === 'exact' ? matches[0] : null;
      result = {
        currentStep: current?.step.id ?? null,
        currentSource: current?.location.semantic ?? null,
        sharedOrApproximate: matches.length > 0 && current === null,
        steps: steps.filter((step) => functions.has(step.functionId)),
        entries: matches.length === 0 ? entries.filter((entry) => atLine(entry.native)) : [],
      };
    } else {
      if (!relative.startsWith(`${cfg.human}/`) || !relative.endsWith('.hs')) {
        throw new Diag(6, 'Steps require a managed HumanScript file');
      }
      result = {
        language: cfg.language,
        entries: entries.filter((entry) => atLine(entry.human)),
        steps: steps.map((step) => ({ ...step, locations: step.locations.filter((location) => coversLine(location.semantic)) }))
          .filter((step) => step.locations.length > 0),
      };
    }
    checkDebugSnapshot(root, cfg, sources);
  }
  out.write(`${JSON.stringify(result)}\n`);
  return 0;
}

/** Bridge the local editor services for hosts without standard LSP support. */
function editorCommand(args, out) {
  const [, dir, file] = args;
  if (args.length !== 3) throw new Diag(64, 'usage: hs ide editor ROOT FILE (JSON request on stdin)');
  const root = fs.realpathSync(dir);
  const absolute = safeProjectPath(root, checkRelPath(file, 'editor file'));
  if (projectRootFor(absolute) !== root || !file.endsWith('.hs')) {
    throw new Diag(5, 'editor file must belong to this managed project');
  }
  const { text, operation, position, options } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (typeof text !== 'string' || !['highlights', 'completion', 'format', 'constructorImports'].includes(operation)) {
    throw new Diag(64, 'expected text and an editor operation');
  }
  const server = new Server(() => {});
  const uri = pathToFileURL(absolute).href;
  server.setDoc(uri, text);
  const ctx = server.context(uri);
  let result = [];
  if (ctx?.side === 'H' && ctx.index) {
    if (operation === 'highlights') result = [...server.editorSpans(ctx), ...server.importSuggestions(ctx)];
    if (operation === 'format') result = server.formatting(ctx, options);
    if (operation === 'completion') result = server.completion(uri, position, ctx).items;
    if (operation === 'constructorImports') result = server.constructorImports(ctx, position);
  }
  out.write(`${JSON.stringify(result)}\n`);
  return 0;
}

module.exports = { ideCommand };
