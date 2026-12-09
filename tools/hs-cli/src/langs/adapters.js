'use strict';

// Language adapters for the native side. Each adapter says how to read its files (scan), how to wrap a
// single member for validation, how to create a new class file, and how to build and run the project.
// HumanScript itself is the 'hs' adapter.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Diag, normalizeWs } = require('../util');
const { scanBraces, braceBalanced, makeMember, matchParen, blankMatches, snippet } = require('./brace');
const { scanBranches } = require('./hs-branches');
const { scanPython, pythonWrap, pythonShell } = require('./python');
const { scanGDScript } = require('./gdscript');
const { swiftAdapter } = require('./swift');
const { checkJvmProject, jvmProjectFiles } = require('./jvm-project');

// ---------- shared helpers ----------

/** Counts top-level comma-separated parameters; empty and `void` mean zero. */
function countParams(p) {
  const t = (p || '').trim();
  if (!t || t === 'void') return 0;
  return splitTop(t).filter((x) => x.trim()).length;
}

/** Splits at commas that are not inside (), <>, [] or {}. */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if ('<([{'.includes(ch)) depth++;
    else if ('>)]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

const fileStem = (ext) => (file) => (file ? path.basename(file, ext) : null);

function runCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024, ...opts });
  if (r.error) return { status: 127, output: `${cmd} could not run: ${r.error.message}` };
  return { status: r.status === null ? 1 : r.status, output: `${r.stdout || ''}${r.stderr || ''}`.trim(), raw: r };
}

function listSrc(root, cfg, ext) {
  const { nativeFiles } = require('../project');
  return nativeFiles(root, cfg.src, ext).map((rel) => path.join(root, cfg.src, rel));
}

// ---------- HumanScript (the human side) ----------

const JAVA_MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized',
  'native', 'default', 'transient', 'volatile', 'strictfp', 'internal', 'virtual', 'sealed', 'new', 'extern',
]);
const stripAnnotations = (s) => s.replace(/@[A-Za-z_][\w.]*(\s*\([^)]*\))?/g, ' ');
const stripWords = (s, set) => s.split(/\s+/).filter((w) => w && !set.has(w)).join(' ');

/** Java-like header: `[modifiers] Type name(params)` or `Type name` for fields. Used for Java and HumanScript. */
function parseJavaLikeHeader(raw, cls, lang, ctx) {
  let h = stripAnnotations(raw);
  const eq = h.indexOf('=');
  if (eq >= 0) h = h.slice(0, eq);
  h = normalizeWs(h);
  if (!h) return null;
  const p = h.indexOf('(', h.startsWith('() ') ? 2 : 0);
  if (p < 0) {
    if (lang === 'hs' && h === 'main') return makeMember('method', cls, 'main', 1, h, '', 'void');
    const m = /^(.*?)([A-Za-z_]\w*)$/.exec(h);
    if (!m || !normalizeWs(stripWords(m[1], JAVA_MODIFIERS))) return null;
    return makeMember('field', cls, m[2], null, h, '', normalizeWs(stripWords(m[1], JAVA_MODIFIERS)));
  }
  const close = h.lastIndexOf(')');
  if (close < p) return null;
  const before = h.slice(0, p).trim();
  const paramsText = h.slice(p + 1, close).trim();
  const nm = /([A-Za-z_]\w*)$/.exec(before);
  if (!nm) return null;
  const name = nm[1];
  const prefix = before.slice(0, before.length - name.length).trim();
  const override = lang === 'java' ? /@(?:java\.lang\.)?Override\b/.test(raw) : prefix.split(/\s+/).includes('override');
  const typePart = normalizeWs(stripWords(lang === 'java' ? prefix : prefix.replace(/\boverride\s+/g, ''), JAVA_MODIFIERS));
  if (!typePart) return null; // constructor: native-only in this subset
  const abstract = prefix.split(/\s+/).includes('abstract') || (!ctx.hasBody && ctx.container?.kind === 'interface');
  const hsHeader = lang === 'java' && override ? `override ${h}` : h;
  return { ...makeMember('method', cls, name, countParams(paramsText), h, paramsText, typePart, hsHeader), abstract, override };
}

const simpleName = '[A-Za-z_]\\w*';
const names = `${simpleName}(?:\\s*,\\s*${simpleName})*`;
const javaRelation = new RegExp(`^(?:\\s+extends\\s+(${names}))?(?:\\s+implements\\s+(${names}))?$`);
const splitNames = (text) => text ? text.split(',').map((n) => n.trim()) : [];
const rsTrait = new RegExp(`^(?:pub(?:\\([^)]*\\))?\\s+)?trait\\s+(${simpleName})(?:\\s*:\\s*(${simpleName}(?:\\s*\\+\\s*${simpleName})*))?$`);
const rsTraitImpl = new RegExp(`^impl\\s+(${simpleName})\\s+for\\s+(${simpleName})$`);
const rsInherentImpl = new RegExp(`^impl\\s+(${simpleName})$`);

function traitImpl(trait, implementor) {
  return { kind: 'trait-impl', name: `${implementor}@${trait}`, trait, implementor, hsHeader: `impl ${trait} for ${implementor}` };
}

/** `class`/`interface` at top level are containers; nested or other kinds are native-only. */
function javaLikeContainer(hdr, cls) {
  const tm = /\b(class|interface|enum|record)\s+([A-Za-z_]\w*)/.exec(hdr);
  if (!tm) return null;
  if (cls !== null || !['class', 'interface'].includes(tm[1])) return 'skip';
  const [, kind, name] = tm;
  let suffix = hdr.slice(tm.index + tm[0].length);
  if (suffix.trimStart().startsWith('<')) {
    let depth = 0;
    for (let i = suffix.indexOf('<'); i < suffix.length; i++) {
      if (suffix[i] === '<') depth++;
      if (suffix[i] === '>' && --depth === 0) {
        suffix = suffix.slice(i + 1);
        break;
      }
    }
  }
  const relations = javaRelation.exec(suffix);
  const abstract = /\babstract\b/.test(stripAnnotations(hdr.slice(0, tm.index)));
  if (!relations) return 'skip';
  const parents = splitNames(relations[1]);
  const interfaces = splitNames(relations[2]);
  if ((kind === 'class' && parents.length > 1) || (kind === 'interface' && (abstract || interfaces.length))) return 'skip';
  const hsHeader = `${abstract ? 'abstract ' : ''}${kind} ${name}`
    + (parents.length ? ` extends ${parents.join(', ')}` : '')
    + (interfaces.length ? ` implements ${interfaces.join(', ')}` : '');
  return { kind, name, abstract, parents, interfaces, hsHeader };
}

const HS_SPEC = {
  purposeStatements: true,
  scanBody: scanBranches,
  containerOf(h, cls) {
    const m = rsTraitImpl.exec(h);
    if (m) return cls === null ? traitImpl(m[1], m[2]) : 'skip';
    if (/^impl\b/.test(h)) return 'skip';
    return javaLikeContainer(h, cls);
  },
  parseMember: (h, owner, ctx) => parseJavaLikeHeader(h, owner, 'hs', ctx),
  skipStatement: (h) => /^(import|package)\b/.test(h),
};

const hsAdapter = {
  id: 'hs',
  label: 'HumanScript',
  ext: '.hs',
  scan: (text, file) => scanBraces(text, HS_SPEC, file),
  balanced: braceBalanced,
  wrap: (member) => `class __HsWrap {\n${member}\n}`,
};

// ---------- Java ----------

const JAVA_SPEC = {
  containerOf: (h, cls) => javaLikeContainer(h.replace(/\babstract\s+interface\b/, 'interface'), cls),
  parseMember: (h, owner, ctx) => parseJavaLikeHeader(h, owner, 'java', ctx),
  skipStatement: (h) => /^(import|package)\b/.test(h),
};

const javaAdapter = {
  id: 'java',
  label: 'Java',
  names: ['java'],
  ext: '.java',
  buildNames: ['javac', 'maven', 'gradle'],
  defaultBuild: 'javac',
  canCreateFile: true,
  tools: [
    { name: 'javac (JDK 21 recommended)', cmd: 'javac', args: ['-version'], required: true, hint: 'install a JDK 21; Claude Code can do this for you' },
    { name: 'java (runs the program)', cmd: 'java', args: ['-version'], required: true, hint: 'install a JDK 21; Claude Code can do this for you' },
  ],
  styleHint: () => 'Write plain Java. Keep the same signature and behavior as the source.',
  scan: (text, file) => scanBraces(text, JAVA_SPEC, file),
  balanced: braceBalanced,
  wrap: (member) => `class __HsWrap {\n${member}\n}`,
  shell(name, kind, ctx) {
    const word = kind === 'interface' ? 'interface' : 'class';
    const dir = ctx.relDir === '.' || !ctx.relDir ? '' : ctx.relDir;
    const pkg = dir ? `package ${dir.split('/').join('.')};\n\n` : '';
    return `${pkg}${word} ${name} {\n}\n`;
  },
  checkBuild: checkJvmProject,
  nativeProjectFiles: jvmProjectFiles,
  build(root, cfg, outDir) {
    if (cfg.build === 'maven') return runCmd('mvn', ['-o', '-B', 'test'], { cwd: root });
    if (cfg.build === 'gradle') return runCmd('gradle', ['--offline', '--no-daemon', 'test'], { cwd: root });
    const files = listSrc(root, cfg, '.java');
    fs.mkdirSync(outDir, { recursive: true });
    return runCmd('javac', ['-g', '-d', outDir, ...files], { cwd: root });
  },
  runMain: (root, cfg, outDir, args = []) => runCmd('java', ['-cp', outDir, cfg.main, ...args], { cwd: root }),
  runFile: (root, cfg, outDir, rel, args = []) =>
    runCmd('java', ['-cp', outDir, path.relative(cfg.src, rel).slice(0, -5).split(path.sep).join('.'), ...args], { cwd: root }),
  projectFiles: [],
};

// ---------- JavaScript and TypeScript (brace classes, functions per file) ----------

const JS_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'else', 'do', 'try', 'new', 'typeof', 'await', 'yield', 'throw', 'super', 'delete', 'void', 'in', 'of']);
const JS_MODIFIERS = /^((export|default|declare|static|async|public|private|protected|readonly|override|abstract)\s+)/;

function cleanJsHeader(h) {
  let out = h;
  for (let k = 0; k < 6 && JS_MODIFIERS.test(out); k++) out = out.replace(JS_MODIFIERS, '');
  return out.trim();
}

function parseJsHeader(raw, owner, ctx, typed) {
  let h = cleanJsHeader(normalizeWs(raw));
  const fn = /^function\s*\*?\s*/.exec(h);
  if (fn) h = h.slice(fn[0].length);
  if (ctx.topLevel && !fn) return null; // top-level calls like main(); are not declarations
  if (/^(get|set)\s+[\w$]/.test(h)) return null;
  const p = h.indexOf('(');
  if (p < 0) return null;
  let before = h.slice(0, p).trim();
  if (before.includes('=')) return null;
  before = before.replace(/<[^]*>$/, '').trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(before) || JS_KEYWORDS.has(before) || before === 'constructor') return null;
  const close = matchParen(h, p);
  if (close < 0) return null;
  const paramsText = h.slice(p + 1, close).trim();
  let ret = 'Any';
  let hsParams = paramsText;
  if (typed) {
    const after = h.slice(close + 1).trim();
    if (after.startsWith(':')) ret = after.slice(1).trim() || 'Any';
    hsParams = splitTop(paramsText).map((param) => {
      const named = /^([A-Za-z_$][\w$]*)\s*:\s*([^=]+)$/.exec(param.trim());
      return named ? `${named[2].trim()} ${named[1]}` : param.trim();
    }).join(', ');
  }
  return makeMember('method', owner, before, countParams(paramsText), h, paramsText, ret, `${ret} ${before}(${hsParams})`);
}

const JS_SPEC = {
  insertSemicolons: true,
  preprocess: (text) => blankMatches(text, /^[ \t]*import\b[^\n]*/gm),
  containerOf: (hdr, cls) => {
    const m = /^class\s+([A-Za-z_$][\w$]*)/.exec(cleanJsHeader(hdr));
    if (!m) return null;
    return cls !== null ? 'skip' : { kind: 'class', name: m[1] };
  },
  parseMember: (h, owner, ctx) => parseJsHeader(h, owner, ctx, false),
  skipStatement: (h) => /^(import|export\s*\{|export\s+\*)/.test(h),
  fileContainer: fileStem('.js'),
};

const TS_SPEC = {
  insertSemicolons: true,
  preprocess: (text) => blankMatches(text, /^[ \t]*import\b[^\n]*/gm),
  containerOf: (hdr, cls) => {
    const clean = cleanJsHeader(hdr).replace(/^abstract\s+/, '');
    const m = /^class\s+([A-Za-z_$][\w$]*)/.exec(clean);
    if (m) return cls !== null ? 'skip' : { kind: 'class', name: m[1] };
    if (/^(interface|enum|namespace|module|type)\b/.test(clean)) return 'skip';
    return null;
  },
  parseMember: (h, owner, ctx) => parseJsHeader(h, owner, ctx, true),
  skipStatement: (h) => /^(import|export\s*\{|export\s+\*|export\s+type\b)/.test(h),
  fileContainer: fileStem('.ts'),
};

function jsLikeAdapter({ id, label, ext, spec, styleHint, check }) {
  return {
    id,
    label,
    names: [id === 'javascript' ? 'javascript' : 'typescript', id === 'javascript' ? 'js' : 'ts'],
    ext,
    buildNames: ['node'],
    defaultBuild: 'node',
    canCreateFile: true,
    tools: [{ name: 'node (runs the program, Node 22.6+ for .ts)', cmd: 'node', args: ['--version'], required: true, hint: 'install Node 22.6 or newer' }],
    styleHint,
    scan: (text, file) => scanBraces(text, spec, file),
    balanced: braceBalanced,
    wrap: (member) => `class __HsWrap {\n${member}\n}`,
    shell(name, kind) {
      return `class ${name} {\n}\n`;
    },
    build(root, cfg, outDir) {
      const files = listSrc(root, cfg, ext);
      for (const f of files) {
        const r = check(f, root);
        if (r.status !== 0) return r;
      }
      return { status: 0, output: '' };
    },
    runMain: (root, cfg, outDir, args = []) => runCmd('node', [path.join(root, cfg.src, `${cfg.main}${ext}`), ...args], { cwd: root }),
    runFile: (root, cfg, outDir, rel, args = []) => runCmd('node', [path.join(root, rel), ...args], { cwd: root }),
    projectFiles: [],
  };
}

const javascriptAdapter = jsLikeAdapter({
  id: 'javascript',
  label: 'JavaScript',
  ext: '.js',
  spec: JS_SPEC,
  styleHint: () => 'Write one plain JavaScript class method or top-level function (no export, no require). Keep the same name and parameter count.',
  check: (file) => runCmd('node', ['--check', file]),
});

const typescriptAdapter = jsLikeAdapter({
  id: 'typescript',
  label: 'TypeScript',
  ext: '.ts',
  spec: TS_SPEC,
  styleHint: () => 'Write one TypeScript class method or top-level function with type annotations. No import or export lines. Keep the same name and parameter count.',
  check: (file) => runCmd('node', ['--experimental-strip-types', '--check', file]),
});
typescriptAdapter.names = ['typescript', 'ts'];
javascriptAdapter.names = ['javascript', 'js'];
// TypeScript: type-check with tsc when it is installed; otherwise Node checks the syntax only (and says so).
typescriptAdapter.build = (root, cfg) => {
  const files = listSrc(root, cfg, '.ts');
  if (runCmd('tsc', ['--version']).status !== 0) {
    const syntax = files.map((f) => runCmd('node', ['--experimental-strip-types', '--check', f]))
      .find((r) => r.status !== 0);
    return syntax ? { ...syntax, note: '(syntax check only: install tsc for type checking)' }
      : { status: 0, output: '', note: '(syntax check only: install tsc for type checking)' };
  }
  const r = runCmd('tsc', ['--noEmit', '--strict', '--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--allowImportingTsExtensions', ...files], { cwd: root });
  return { ...r, note: '(type checked with tsc)' };
};

// ---------- Python ----------

const pythonAdapter = {
  id: 'python',
  label: 'Python',
  names: ['python', 'py'],
  ext: '.py',
  buildNames: ['python3'],
  defaultBuild: 'python3',
  canCreateFile: true,
  tools: [{ name: 'python3 (runs the program)', cmd: 'python3', args: ['--version'], required: true, hint: 'install Python 3.10 or newer' }],
  styleHint: () => 'Write one Python method or top-level function. Keep its async modifier, parameters, defaults and type annotations. Leave existing decorators and imports in the surrounding file.',
  preserveSignature: (cfg) => /\b(?:fastapi|langchain(?:-core)?|langgraph)\b/.test(cfg.framework),
  validateOnly: (cfg) => Boolean(cfg.asgiEntry) || /\b(?:fastapi|langchain(?:-core)?|langgraph)\b/.test(cfg.framework),
  scan: (text, file) => scanPython(text, file),
  balanced: () => true,
  wrap: pythonWrap,
  shell: (name) => pythonShell(name),
  build(root, cfg) {
    const files = listSrc(root, cfg, '.py');
    const code = 'import ast, sys\nfor f in sys.argv[1:]:\n    ast.parse(open(f, encoding="utf-8").read(), f)\n';
    return runCmd('python3', ['-c', code, ...files], { cwd: root });
  },
  runMain: (root, cfg, outDir, args = []) => runCmd('python3', [path.join(root, cfg.src, `${cfg.main}.py`), ...args], { cwd: root }),
  runFile: (root, cfg, outDir, rel, args = []) => runCmd('python3', [path.join(root, rel), ...args], { cwd: root }),
  projectFiles: [],
};

// ---------- Rust (cargo project; impl blocks hold methods) ----------

const rustHumanTypes = new Map([
  ['bool', 'boolean'], ['i32', 'int'], ['i64', 'long'], ['f32', 'float'], ['f64', 'double'],
]);

const RUST_SPEC = {
  preprocess: (text) => blankMatches(text, /^[ \t]*#[^\n]*/gm),
  containerOf: (hdr, cls) => {
    if (cls !== null) return null;
    const impl = rsTraitImpl.exec(hdr);
    if (impl) return traitImpl(impl[1], impl[2]);
    const inherent = rsInherentImpl.exec(hdr);
    if (inherent) return { kind: 'impl', name: inherent[1] };
    const trait = rsTrait.exec(hdr);
    if (trait) {
      const parents = trait[2] ? trait[2].split('+').map((n) => n.trim()) : [];
      const hsHeader = `interface ${trait[1]}` + (parents.length ? ` extends ${parents.join(', ')}` : '');
      return { kind: 'interface', name: trait[1], parents, hsHeader };
    }
    return /\b(?:impl|trait)\b/.test(hdr) ? 'skip' : null;
  },
  parseMember(hdr, owner, ctx) {
    let h = hdr.replace(/^pub(\([^)]*\))?\s+/, '');
    h = h.replace(/^((async|unsafe|const|extern(\s+"[^"]*")?)\s+)+/, '');
    if (!/^fn\s+/.test(h)) return null;
    const rest = h.replace(/^fn\s+/, '');
    const p = rest.indexOf('(');
    if (p < 0) return null;
    const name = rest.slice(0, p).replace(/<.*$/, '').trim();
    if (!/^[A-Za-z_]\w*$/.test(name)) return null;
    const close = matchParen(rest, p);
    if (close < 0) return null;
    const paramsText = rest.slice(p + 1, close).trim();
    const after = rest.slice(close + 1).trim();
    const ret = after.startsWith('->') ? after.slice(2).replace(/\bwhere\b[\s\S]*$/, '').trim() || '()' : '()';
    const parts = splitTop(paramsText).map((x) => x.trim()).filter(Boolean);
    if (parts.length && /^(&\s*('\w+\s+)?)?(mut\s+)?self(\s*:[\s\S]*)?$/.test(parts[0])) parts.shift();
    const hsParams = parts
      .map((x) => {
        const m = /^([\s\S]*?):\s*([\s\S]*)$/.exec(x);
        if (!m) return x;
        const type = m[2].trim();
        return `${rustHumanTypes.get(type) || type} ${m[1].trim()}`;
      })
      .join(', ');
    const abstract = ctx.container?.kind === 'interface' && !ctx.hasBody;
    const override = ctx.container?.kind === 'trait-impl';
    const modifier = abstract ? 'abstract ' : override ? 'override ' : '';
    const hsRet = ret === '()' ? 'void' : rustHumanTypes.get(ret) || ret;
    const header = normalizeWs(ctx.sourceHeader);
    return { ...makeMember('method', owner, name, parts.length, header, paramsText, ret, `${modifier}${hsRet} ${name}(${hsParams})`), abstract, override };
  },
  skipStatement: (h) => /^(use|extern|mod)\b/.test(h),
  fileContainer: fileStem('.rs'),
};

const rustAdapter = {
  id: 'rust',
  label: 'Rust',
  names: ['rust', 'rs'],
  ext: '.rs',
  buildNames: ['cargo'],
  defaultBuild: 'cargo',
  // A new Rust file needs a `mod` line in the crate root (src/main.rs or src/lib.rs); moduleDecl adds it.
  canCreateFile: true,
  tools: [
    { name: 'cargo (builds the crate)', cmd: 'cargo', args: ['--version'], required: true, hint: 'install Rust with rustup or Homebrew' },
  ],
  styleHint: () => 'Write one Rust fn item. Do not write impl, use or mod lines. HumanScript boolean, int, long, float and double correspond to Rust bool, i32, i64, f32 and f64. For body-only changes, copy the existing native declaration including visibility, qualifiers, receiver, ownership and lifetimes. When a HumanScript method or local uses Java lowerCamelCase (such as buildSinglePart), match the existing Rust snake_case declaration (such as build_single_part) or convert new names to idiomatic Rust snake_case. Preserve the arithmetic and borrowing behavior. Add no unsafe code. Keep the same mapped member name and parameter count (receiver not counted).',
  scan: (text, file) => scanBraces(text, RUST_SPEC, file),
  balanced: braceBalanced,
  wrap: (member) => `impl __HsWrap {\n${member}\n}`,
  shell: (name) => `pub struct ${name};\n\nimpl ${name} {\n}\n`,
  /** Edit that declares a new top-level file in the crate root, after its last `mod` line. */
  moduleDecl(cfg, newFile, files) {
    const rel = newFile.slice(cfg.src.length + 1);
    if (rel.includes('/')) return { blocked: `${newFile} is in a subfolder; Rust needs a mod.rs there. Create it yourself, then re-run` };
    const stem = rel.replace(/\.rs$/, '');
    const root = [`${cfg.src}/main.rs`, `${cfg.src}/lib.rs`].find((f) => files.has(f));
    if (!root) return { blocked: `no ${cfg.src}/main.rs or ${cfg.src}/lib.rs to declare mod ${stem} in` };
    const text = files.get(root).text;
    if (new RegExp(`^\\s*(pub\\s+)?mod\\s+${stem}\\s*;`, 'm').test(text)) return null;
    let at = 0;
    const re = /^\s*(pub\s+)?mod\s+\w+\s*;[^\n]*\n/gm;
    for (let m = re.exec(text); m; m = re.exec(text)) at = m.index + m[0].length;
    return { file: root, at, text: `mod ${stem};\n` };
  },
  build(root, cfg, outDir) {
    return runCmd('cargo', ['build', '--quiet', '--target-dir', outDir], { cwd: root });
  },
  runMain: (root, cfg, outDir, args = []) =>
    runCmd('cargo', ['run', '--quiet', '--target-dir', outDir, '--', ...args], { cwd: root }),
  runFile: (root, cfg, outDir, rel, args = []) =>
    runCmd('cargo', ['run', '--quiet', '--target-dir', outDir, '--', ...args], { cwd: root }),
  projectFiles: ['Cargo.toml', 'Cargo.lock'],
};

const gdscriptCommand = () => process.env.HS_GODOT_BIN || 'godot';
function runGodot(root, args) {
  const result = runCmd(gdscriptCommand(), ['--headless', '--path', root, ...args], { cwd: root, timeout: 30000 });
  if (/^(?:SCRIPT ERROR|ERROR):/m.test(result.output)) result.status ||= 1;
  return result;
}

const gdscriptAdapter = {
  id: 'gdscript', label: 'GDScript', names: ['gdscript', 'godot', 'gd'], ext: '.gd',
  buildNames: ['godot'], defaultBuild: 'godot', canCreateFile: false,
  tools: [{ name: 'godot (Godot 4.5 or newer)', get cmd() { return gdscriptCommand(); }, args: ['--version'], required: true,
    hint: 'install Godot or set HS_GODOT_BIN to the engine binary' }],
  styleHint: () => 'Write one GDScript 4 func with return and parameter types. Use an indented body or @abstract for a bodyless signature. Keep class headers out of the result.',
  scan: (source, file) => scanGDScript(source, file, splitTop),
  wrap: (member) => `class_name __HsWrap\n${member}\n`,
  balanced: () => true,
  build(root, cfg) {
    const imported = runGodot(root, ['--import']);
    if (imported.status !== 0) return imported;
    const sources = listSrc(root, cfg, '.gd').map((f) => `res://${path.relative(root, f).split(path.sep).join('/')}`);
    return runGodot(root, ['--script', path.join(__dirname, 'check-gdscript.gd'), '--', ...sources]);
  },
  runMain: (root, cfg, outDir, args = []) => runGodot(root, ['--script', `${cfg.src}/${cfg.main}.gd`, '--', ...args]),
  runFile: (root, cfg, outDir, rel, args = []) => runGodot(root, ['--script', rel, '--', ...args]),
  projectFiles: ['project.godot'],
};

const csType = new RegExp(`\\b(class|interface)\\s+(${simpleName})(?:\\s*:\\s*(${names}))?$`);
const CS_SPEC = {
  containerOf(h, cls) {
    if (cls === null && /^namespace\s+[\w.]+$/.test(h)) return 'transparent';
    if (!/\b(class|interface)\s+\w+/.test(h)) return null;
    const m = csType.exec(h);
    if (!m || cls !== null || /\bpartial\b/.test(h)) return 'skip';
    return { kind: m[1], name: m[2], abstract: m[1] === 'class' && /\babstract\b/.test(h), bases: splitNames(m[3]) };
  },
  parseMember(h, owner, ctx) {
    if (h.includes('=>') || /(?:^|\s)\w+\.\w+\s*\(/.test(h)) return null;
    return parseJavaLikeHeader(h, owner, 'csharp', ctx);
  },
  skipStatement: (h) => /^(?:(?:global\s+)?using|namespace)\b/.test(h),
};

function csProject(root) {
  const projects = fs.readdirSync(root, { withFileTypes: true }).filter((p) => p.isFile() && p.name.endsWith('.csproj'));
  return projects.length === 1 ? projects[0].name : null;
}

// Stage only SDK projects with ordinary, dependency-free properties. No restore sources or
// repository-level MSBuild imports are needed to build this subset.
const simpleCsProject = /^\s*<Project\s+Sdk=(["'])Microsoft\.NET\.Sdk\1\s*>\s*<PropertyGroup>\s*((?:<[A-Za-z]+>[^<>]*<\/[A-Za-z]+>\s*)+)<\/PropertyGroup>\s*<\/Project>\s*$/;
const csProperties = {
  TargetFramework: /^net[0-9]+\.[0-9]+$/,
  OutputType: /^(Exe|Library)$/,
  ImplicitUsings: /^(enable|disable)$/,
  Nullable: /^(enable|disable|warnings|annotations)$/,
  LangVersion: /^(default|latest|preview|[0-9]+(?:\.[0-9]+)?)$/,
  TreatWarningsAsErrors: /^(true|false)$/,
};
const csNoImports = ['-p:ImportDirectoryBuildProps=false', '-p:ImportDirectoryBuildTargets=false', '-p:ImportDirectoryPackagesProps=false'];

function checkStagedCsProject(root) {
  const project = csProject(root);
  const file = project && simpleCsProject.exec(fs.readFileSync(path.join(root, project), 'utf8'));
  const properties = file ? [...file[2].matchAll(/<([A-Za-z]+)>([^<>]*)<\/([A-Za-z]+)>/g)] : [];
  if (!properties.some(([, name]) => name === 'TargetFramework')
    || !properties.every(([, name, value, closing]) => name === closing && Object.hasOwn(csProperties, name) && csProperties[name].test(value.trim()))) {
    throw new Diag(4, 'C# staged builds require one dependency-free Microsoft.NET.Sdk .csproj with standard properties; accepted files unchanged');
  }
  return project;
}

const csharpAdapter = {
  id: 'csharp', label: 'C#', names: ['csharp', 'c#', 'cs'], ext: '.cs',
  buildNames: ['dotnet'], defaultBuild: 'dotnet', canCreateFile: false,
  tools: [{ name: 'dotnet SDK', cmd: 'dotnet', args: ['--version'], required: true, hint: 'install the .NET SDK' }],
  styleHint: () => 'Write one C# method or field. Keep the access and virtual, abstract, or override modifiers from the matching declaration.',
  scan: (source, file) => scanBraces(source, CS_SPEC, file),
  wrap: (member) => `class __HsWrap {\n${member}\n}`,
  balanced: braceBalanced,
  build(root, cfg, outDir, { staged = false } = {}) {
    const project = csProject(root);
    if (!project) return { status: 1, output: 'Expected one .csproj in the workspace root.' };
    if (staged) {
      const settings = path.join(outDir, 'NuGet.Config');
      fs.writeFileSync(settings, '<?xml version="1.0"?>\n<configuration><packageSources><clear /></packageSources></configuration>\n');
      const restored = runCmd('dotnet', ['restore', project, '--configfile', settings, '-p:NuGetAudit=false', ...csNoImports], { cwd: root });
      if (restored.status !== 0) return restored;
    }
    return runCmd('dotnet', ['build', project, '--no-restore', '--output', outDir, ...(staged ? csNoImports : [])], { cwd: root });
  },
  runMain(root, cfg, outDir, args = [], { staged = false } = {}) {
    const project = csProject(root);
    if (!project) return { status: 1, output: 'Expected one .csproj in the workspace root.' };
    if (staged) return runCmd('dotnet', [path.join(outDir, path.basename(project, '.csproj') + '.dll'), ...args], { cwd: root });
    return runCmd('dotnet', ['run', '--project', project, '--no-build', '--no-restore', `-p:OutputPath=${outDir}`, '-p:AppendTargetFrameworkToOutputPath=false', '--', ...args], { cwd: root });
  },
  runFile(root, cfg, outDir, rel, args) {
    return this.runMain(root, cfg, outDir, args);
  },
  nativeProjectFiles(root) {
    const project = csProject(root);
    return project ? [project] : [];
  },
  checkStage: checkStagedCsProject,
  projectFiles: [],
};

const ADAPTERS = [javaAdapter, javascriptAdapter, typescriptAdapter, pythonAdapter, rustAdapter, gdscriptAdapter, csharpAdapter, swiftAdapter({ listSrc, runCmd, splitTop })];

module.exports = { ADAPTERS, hsAdapter, countParams, splitTop };
