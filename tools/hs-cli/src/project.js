'use strict';

// Project configuration: a dependency-free reader for the human.manage subset used by this kit
// (nested maps by indentation, scalars, inline {} and [a, b] lists), plus side readers.

const fs = require('fs');
const path = require('path');
const { Diag, exists, listFiles, posix, sha256 } = require('./util');
const { langFor } = require('./langs');
const { SWIFT_SDKS } = require('./langs/swift');
const { AGENT_PROVIDERS } = require('./providers');
const ASGI_ENTRY = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*:[A-Za-z_]\w*$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$/;

function parseProviders(rest, lineNo) {
  const where = `human.manage line ${lineNo}: provider`;
  const value = unquote(rest);
  const list = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  const providers = new Map();
  for (const entry of list.split(',')) {
    const [name, flag, model, ...extra] = unquote(entry).split(/ +/);
    if (!AGENT_PROVIDERS.includes(name) || providers.has(name)) {
      throw new Diag(2, `${where} must be an agent name or a list of distinct names: [${AGENT_PROVIDERS.join(', ')}]`);
    }
    if (flag === '--yolo' || extra.includes('--yolo')) {
      throw new Diag(5, `${where} ${name}: --yolo is blocked; agents must run with limited permissions`);
    }
    if (flag !== undefined && (!['--model', '--mode'].includes(flag) || !MODEL_ID.test(model ?? '') || extra.length)) {
      throw new Diag(2, `${where} ${name}: expected ${name} [--model MODEL_ID] (--mode is an alias)`);
    }
    providers.set(name, model);
  }
  return providers;
}

function unquote(s) {
  const t = s.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t); } catch { return t.slice(1, -1); }
  }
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
  text.split(/\r?\n/).forEach((raw, idx) => {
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
    if (parent === root && key === 'autosync') {
      if (indent || Object.hasOwn(root, key) || !['true', 'false'].includes(rest)) {
        throw new Diag(2, `human.manage line ${lineNo}: declare autosync once at the top level as true or false`);
      }
      root.autosync = rest === 'true';
      return;
    }
    if (parent === root && key === 'provider') {
      if (indent || Object.hasOwn(root, key)) {
        throw new Diag(2, `human.manage line ${lineNo}: declare provider once at the top level`);
      }
      root.provider = parseProviders(rest, lineNo);
      return;
    }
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

// human.manage `sync:` decides which directions `hs sync` and `hs run` may use. The spec (spec/04-sync.md)
// defines FORWARD (human is authoritative: a2b only) and BIDIRECTIONAL (both sides editable: a2b, b2a, both).
const SYNC_MODES = {
  FORWARD: ['a2b'],
  BIDIRECTIONAL: ['a2b', 'b2a', 'both'],
};

function checkRelPath(value, field) {
  if (typeof value !== 'string' || !value) throw new Diag(2, `module field '${field}' is required`);
  if (path.isAbsolute(value) || /[\r\n\t#]/.test(value) || value.split(/[\\/]/).includes('..')) {
    throw new Diag(2, `module field '${field}' must be a relative path inside the project`);
  }
  return posix(path.normalize(value));
}

/** Reject symlinks along configured paths before reading or writing project files. */
function safeProjectPath(root, rel) {
  let abs = root;
  for (const part of checkRelPath(rel, 'project path').split('/')) {
    abs = path.join(abs, part);
    if (exists(abs) && fs.lstatSync(abs).isSymbolicLink()) {
      throw new Diag(5, `project path is a symlink: ${rel}`);
    }
  }
  return abs;
}

function nativeFiles(root, src, ext) {
  return listFiles(safeProjectPath(root, src), ext, { flat: src === '.' });
}

/** Loads the single native module this version syncs. More than one module is refused rather than picked silently. */
function loadProject(root) {
  const file = safeProjectPath(root, 'human.manage');
  if (!exists(file)) throw new Diag(2, `human.manage not found in ${root}: run hs init first`);
  const manifestSource = fs.readFileSync(file);
  const manifest = parseManifest(manifestSource.toString('utf8'));
  const names = Object.keys(manifest.modules || {});
  if (names.length !== 1) throw new Diag(6, `this version syncs exactly one module; human.manage declares ${names.length}`);
  const mod = manifest.modules[names[0]];
  for (const field of ['autosync', 'provider']) {
    if (Object.hasOwn(mod, field)) throw new Diag(2, `human.manage: declare ${field} at the top level, outside modules`);
  }
  const lang = langFor(mod.language);
  const build = mod.build || lang.defaultBuild;
  const swiftSdk = mod.config?.swift_sdk || '';
  const asgiEntry = mod.config?.asgi_entry || '';
  if (asgiEntry && (lang.id !== 'python' || typeof asgiEntry !== 'string' || !ASGI_ENTRY.test(asgiEntry))) {
    throw new Diag(6, 'config.asgi_entry requires a Python module:attribute entry point');
  }
  if (swiftSdk && (lang.id !== 'swift' || !SWIFT_SDKS.includes(swiftSdk))) {
    throw new Diag(6, `config.swift_sdk requires the Swift target and one of: ${SWIFT_SDKS.join(', ')}`);
  }
  if (!lang.buildNames.includes(build)) {
    throw new Diag(6, `build '${build}' does not fit ${lang.label}: use one of ${lang.buildNames.join(', ')}`);
  }
  if (!Object.prototype.hasOwnProperty.call(SYNC_MODES, mod.sync)) {
    throw new Diag(2, `human.manage: module field 'sync' must be ${Object.keys(SYNC_MODES).join(' or ')} (got '${mod.sync || ''}')`);
  }
  return {
    module: names[0],
    autosync: manifest.autosync ?? false,
    providers: manifest.provider ? [...manifest.provider.keys()] : [],
    providerModels: Object.fromEntries(manifest.provider ?? []),
    manifestHash: sha256(manifestSource),
    sync: mod.sync,
    allowedModes: SYNC_MODES[mod.sync],
    // Language of HumanScript prose: the first entry of semantic_language (vi or en).
    proseLanguage: ({ vi: 'Vietnamese', en: 'English' })[[].concat(manifest.semantic_language || ['vi'])[0]] || String([].concat(manifest.semantic_language || ['vi'])[0]),
    docLang: [].concat(manifest.semantic_language || ['vi'])[0] === 'en' ? 'en' : 'vi',
    // With no direction given, `hs sync` does the full set the manifest allows.
    defaultMode: mod.sync === 'FORWARD' ? 'a2b' : 'both',
    language: lang.id,
    ext: lang.ext,
    src: checkRelPath(mod.src, 'src'),
    human: checkRelPath(mod.human, 'human'),
    build,
    swiftSdk,
    asgiEntry,
    main: mod.main || '',
    framework: typeof mod.config?.framework === 'string' && /^[\w@ ,/.-]{1,160}$/.test(mod.config.framework) ? mod.config.framework : '',
  };
}

/** Reads every file with the given extension under relDir as [{file, text}] with posix paths relative to the root. */
function readSide(root, relDir, ext) {
  const absDir = safeProjectPath(root, relDir);
  return nativeFiles(root, relDir, ext).map((rel) => ({
    file: posix(path.join(relDir, rel)),
    text: fs.readFileSync(path.join(absDir, rel), 'utf8'),
  }));
}

/** Mirror file of a source file on the other side: human/a/B.hs <-> src/a/B.java. */
function mirrorFile(cfg, file, fromSide) {
  if (fromSide === 'H') {
    const inner = file.slice(cfg.human.length + 1).replace(/\.hs$/, cfg.ext);
    return posix(path.join(cfg.src, inner));
  }
  const inner = (cfg.src === '.' ? file : file.slice(cfg.src.length + 1)).replace(new RegExp(`${cfg.ext.replace('.', '\\.')}$`), '.hs');
  return posix(path.join(cfg.human, inner));
}

/**
 * Text of a new file that declares class `name` on `toSide` ('H' = HumanScript, 'N' = native language).
 * The native shell comes from the language adapter (package line, file layout).
 */
function classShellText(cfg, targetFile, toSide, kind, name) {
  if (toSide === 'H') return `${kind === 'interface' ? 'interface' : 'class'} ${name} {\n}\n`;
  const adapter = langFor(cfg.language);
  return adapter.shell(name, kind, { relDir: posix(path.dirname(path.relative(cfg.src, targetFile))) });
}

/** Project context for agents: project.context.md at the project root. Empty when absent. Capped to keep prompts small. */
const CONTEXT_LIMIT = 8000;
function readProjectContext(root) {
  const file = safeProjectPath(root, 'project.context.md');
  if (!exists(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  return text.length > CONTEXT_LIMIT ? `${text.slice(0, CONTEXT_LIMIT)}\n[truncated]` : text;
}

module.exports = { checkRelPath, safeProjectPath, nativeFiles, parseManifest, loadProject, readSide, mirrorFile, classShellText, readProjectContext, CONTEXT_LIMIT, MODEL_ID };
