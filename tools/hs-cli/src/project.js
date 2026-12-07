'use strict';

// Project configuration: a dependency-free reader for the human.manage subset used by this kit
// (nested maps by indentation, scalars, inline {} and [a, b] lists), plus side readers.

const fs = require('fs');
const path = require('path');
const { Diag, exists, listFiles, posix } = require('./util');

function unquote(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseScalar(rest, lineNo) {
  if (rest === '{}') return {};
  if (rest === '[]') return [];
  if (rest.startsWith('[') && rest.endsWith(']')) {
    return rest.slice(1, -1).split(',').map((s) => unquote(s)).filter((s) => s !== '');
  }
  if (rest.startsWith('{')) throw new Diag(2, `human.manage line ${lineNo}: inline maps other than {} are not supported`);
  return unquote(rest);
}

function parseManifest(text) {
  const root = {};
  const stack = [{ indent: -1, obj: root }];
  text.split('\n').forEach((raw, idx) => {
    const lineNo = idx + 1;
    const body = raw.replace(/(^|\s)#.*$/, '');
    if (!body.trim()) return;
    if (raw.includes('\t')) throw new Diag(2, `human.manage line ${lineNo}: tabs are not allowed`);
    const indent = /^ */.exec(body)[0].length;
    const m = /^\s*([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(body);
    if (!m) throw new Diag(2, `human.manage line ${lineNo}: unsupported YAML syntax`);
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].obj;
    const key = m[1];
    const rest = (m[2] || '').trim();
    if (rest === '') {
      const child = {};
      parent[key] = child;
      stack.push({ indent, obj: child });
    } else {
      parent[key] = parseScalar(rest, lineNo);
    }
  });
  return root;
}

function checkRelPath(value, field) {
  if (typeof value !== 'string' || !value) throw new Diag(2, `module field '${field}' is required`);
  if (path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) {
    throw new Diag(2, `module field '${field}' must be a relative path inside the project`);
  }
  return posix(path.normalize(value));
}

/** Loads the single Java module this MVP syncs. More than one module is refused rather than picked silently. */
function loadProject(root) {
  const file = path.join(root, 'human.manage');
  if (!exists(file)) throw new Diag(2, `human.manage not found in ${root}: run hs init first`);
  const manifest = parseManifest(fs.readFileSync(file, 'utf8'));
  const names = Object.keys(manifest.modules || {});
  if (names.length !== 1) throw new Diag(6, `this version syncs exactly one module; human.manage declares ${names.length}`);
  const mod = manifest.modules[names[0]];
  if (mod.language !== 'Java') throw new Diag(6, `unsupported module language '${mod.language}': only Java is supported`);
  return {
    module: names[0],
    src: checkRelPath(mod.src, 'src'),
    human: checkRelPath(mod.human, 'human'),
    build: mod.build || '',
    main: mod.main || '',
  };
}

/** Reads every file with the given extension under relDir as [{file, text}] with posix paths relative to the root. */
function readSide(root, relDir, ext) {
  const absDir = path.join(root, relDir);
  return listFiles(absDir, ext).map((rel) => ({
    file: posix(path.join(relDir, rel)),
    text: fs.readFileSync(path.join(absDir, rel), 'utf8'),
  }));
}

/** Mirror file of a source file on the other side: human/a/B.hs <-> src/a/B.java. */
function mirrorFile(cfg, file, fromSide) {
  if (fromSide === 'H') {
    const inner = file.slice(cfg.human.length + 1).replace(/\.hs$/, '.java');
    return posix(path.join(cfg.src, inner));
  }
  const inner = file.slice(cfg.src.length + 1).replace(/\.java$/, '.hs');
  return posix(path.join(cfg.human, inner));
}

/** Shell text for a class created on the target side. Java gets a package line derived from the directory. */
function shellText(cfg, targetFile, toSide, kind, name) {
  const word = kind === 'interface' ? 'interface' : 'class';
  if (toSide === 'H') return `${word} ${name} {\n}\n`;
  const dir = posix(path.dirname(path.relative(cfg.src, targetFile)));
  const pkg = dir === '.' || dir === '' ? '' : `package ${dir.split('/').join('.')};\n\n`;
  return `${pkg}${word} ${name} {\n}\n`;
}

/** Project context for agents: project.context.md at the project root. Empty when absent. Capped to keep prompts small. */
const CONTEXT_LIMIT = 8000;
function readProjectContext(root) {
  const file = path.join(root, 'project.context.md');
  if (!exists(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  return text.length > CONTEXT_LIMIT ? `${text.slice(0, CONTEXT_LIMIT)}\n[truncated]` : text;
}

module.exports = { parseManifest, loadProject, readSide, mirrorFile, shellText, readProjectContext, CONTEXT_LIMIT };
