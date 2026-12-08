'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const { performance } = require('perf_hooks');
const { safeProjectPath } = require('./project');
const { mask } = require('./langs/brace');

const RESULT_LIMIT = 24;
const APPLY_BUDGET_MS = 2000;
const declarationLine = (text, member) => text.slice(0, member.start).split('\n').length;
const packageOf = (text) => /^\s*package\s+([\w$.]+)\s*;/m.exec(mask(text))?.[1] || '';

/** Resolve optional graph hints back to the current managed Java scan. */
function codeGraphLookup(root, cfg, scan) {
  if (cfg.language !== 'java' || process.env.HS_CODEGRAPH !== '1') return undefined;
  try {
    if (!fs.statSync(safeProjectPath(root, '.codegraph/codegraph.db')).isFile()) return undefined;
  } catch {
    return undefined;
  }

  const deadline = performance.now() + APPLY_BUDGET_MS;
  let available = true;
  const read = (command, symbol) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (!available || remaining <= 0) return null;
    try {
      const result = spawnSync('codegraph', [command, '--json', '--path', root, '--limit', String(RESULT_LIMIT), '--', symbol], {
        encoding: 'utf8', timeout: remaining, maxBuffer: 256 * 1024, killSignal: 'SIGKILL',
      });
      if (result.error || result.status !== 0) {
        available = false;
        return null;
      }
      return JSON.parse(result.stdout);
    } catch {
      available = false;
      return null;
    }
  };

  return (op) => {
    if (!available || performance.now() >= deadline) return [];
    const caller = scan.members.get(op.key);
    if (!caller?.hasBody || caller.kind !== 'method') return [];
    const file = scan.files.get(caller.file);
    const code = mask(caller.text);
    const body = code.slice(code.indexOf('{') + 1);
    const callNames = new Set(Array.from(body.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g), (match) => match[1]));
    if (!callNames.size) return [];

    const callerPackage = packageOf(file.text);
    const symbol = [callerPackage, caller.className, caller.name].filter(Boolean).join('::');
    const hits = read('query', symbol);
    if (!Array.isArray(hits)) return [];
    const exact = hits.filter((hit) => hit?.node?.qualifiedName === symbol);
    const node = exact[0]?.node;
    if (exact.length !== 1 || hits[0] !== exact[0] || node.kind !== 'method'
      || node.filePath !== caller.file || node.startLine !== declarationLine(file.text, caller)) return [];
    const result = read('callees', symbol);
    if (!Array.isArray(result?.callees)) return [];

    const keys = new Set();
    for (const link of result.callees.slice(0, RESULT_LIMIT)) {
      if (link?.kind !== 'method' || !callNames.has(link.name)) continue;
      const target = scan.files.get(link.filePath);
      if (!target) continue;
      const matches = target.scan.members.filter((member) => member.kind === 'method' && member.name === link.name
        && declarationLine(target.text, member) === link.startLine);
      if (matches.length !== 1) continue;
      const [member] = matches;
      if (member.className !== caller.className) {
        if (/\bprivate\b/.test(member.header)) continue;
        const isPublic = /\bpublic\b/.test(member.header) || scan.types.get(member.className)?.kind === 'interface';
        if (!isPublic && packageOf(target.text) !== callerPackage) continue;
      }
      keys.add(member.key);
    }
    return [...keys].sort();
  };
}

module.exports = { codeGraphLookup };
