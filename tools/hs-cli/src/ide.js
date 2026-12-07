'use strict';

const fs = require('fs');
const { pathToFileURL } = require('url');
const { safeProjectPath, checkRelPath } = require('./project');
const { Diag } = require('./util');
const { Server, projectRootFor } = require('./lsp');
const { readDebugSnapshot, checkDebugSnapshot } = require('./debug');

/** Read-only JSON for IDEs which do not expose custom LSP requests. Positions are zero-based. */
function ideCommand(args, out) {
  const [action, dir, file, lineValue, columnValue] = args;
  if (!['counterpart', 'steps'].includes(action) || args.length !== 5 ||
      ![lineValue, columnValue].every((value) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) {
    throw new Diag(64, 'usage: hs ide counterpart|steps ROOT FILE LINE COLUMN (zero-based)');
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
    if (!relative.startsWith(`${cfg.human}/`) || !relative.endsWith('.hs')) {
      throw new Diag(6, 'Steps require a managed HumanScript file');
    }
    const humanLine = line + 1;
    const coversLine = (span) => span.path === relative && span.startLine <= humanLine && humanLine <= span.endLine;
    result = {
      language: cfg.language,
      entries: entries.filter((entry) => entry.human[0] === relative && entry.human[1] === humanLine),
      steps: steps.map((step) => ({ ...step, locations: step.locations.filter((location) => coversLine(location.semantic)) }))
        .filter((step) => step.locations.length > 0),
    };
    checkDebugSnapshot(root, cfg, sources);
  }
  out.write(`${JSON.stringify(result)}\n`);
  return 0;
}

module.exports = { ideCommand };
