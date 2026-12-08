'use strict';

const { visibleMembers } = require('./hierarchy');
const { stripComments } = require('./scan');

const MAX_SYMBOLS = 24;
const MAX_IMPORTS = 24;

function importsFor(text, language) {
  const code = stripComments(text, language);
  const patterns = {
    java: /^\s*(?:package|import(?:\s+static)?)\s+([\w.*]+)\s*;/gm,
    javascript: /^\s*import\s+(?:(?:[\w\s{},*]+)\s+from\s+)?['"]([@\w./-]+)['"]/gm,
    typescript: /^\s*import\s+(?:(?:[\w\s{},*]+)\s+from\s+)?['"]([@\w./-]+)['"]/gm,
    python: /^\s*(?:from|import)\s+([\w.]+)/gm,
    rust: /^\s*use\s+([\w:]+)\s*;/gm,
    swift: /^\s*import\s+([\w.]+)/gm,
    csharp: /^\s*using\s+([\w.]+)\s*;/gm,
  };
  if (!patterns[language]) return [];
  return [...new Set(Array.from(code.matchAll(patterns[language]), (m) => m[1]))].slice(0, MAX_IMPORTS);
}

/** A bounded projection from the native scan. Only the requested member carries its implementation. */
function nativeContext(cfg, scan, op, relatedKeys = []) {
  const nativeFile = op.dir === 'a2b' ? op.targetFile : op.sourceFile;
  const humanFile = op.dir === 'a2b' ? op.sourceFile : op.targetFile;
  const imports = importsFor(scan.files.get(nativeFile)?.text || '', cfg.language);
  const words = new Set(`${op.sourceText}\n${op.targetText || ''}`.match(/[A-Za-z_][\w]*/g) || []);
  const owners = new Set([op.className]);
  for (const name of scan.types.keys()) {
    if (words.has(name) || imports.some((item) => item.endsWith(`.${name}`))) owners.add(name);
  }
  const symbols = [];
  for (const name of [null, ...owners]) {
    if (symbols.length === MAX_SYMBOLS) break;
    const members = name === null ? relatedKeys.map((key) => scan.members.get(key)) : visibleMembers(scan, name);
    for (const member of members) {
      if (symbols.length === MAX_SYMBOLS) break;
      if (!member || member.key === op.key || symbols.some((item) => item.key === member.key)) continue;
      if (member.className !== op.className && /\bprivate\b/.test(member.header)) continue;
      const signature = String(member.hsHeader || member.header).split('=')[0].trim();
      if (signature.length <= 240 && /^[\w .&*<>,:()\[\]?!+-]+$/.test(signature)) symbols.push({ key: member.key, signature });
    }
  }
  return {
    module: cfg.module, language: cfg.language, build: cfg.build, framework: cfg.framework || undefined,
    sourceRoot: cfg.src, main: cfg.main || undefined, asgiEntry: cfg.asgiEntry || undefined, swiftSdk: cfg.swiftSdk || undefined,
    humanFile, nativeFile, imports, symbols,
  };
}

module.exports = { nativeContext };
