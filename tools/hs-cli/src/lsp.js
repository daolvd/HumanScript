'use strict';

// hs-lsp: Language Server Protocol server for HumanScript and the native side.
// Transport: JSON-RPC 2.0 over stdio with Content-Length framing. No dependencies.
// Features: go-to-definition (class and member, both directions), completion of known symbols,
// hover (signature, counterpart, sync status), diagnostics (syntax, unreviewed intent, missing
// counterparts, sync drift, duplicate symbols), and a quick fix that creates a missing class file.
// Unsaved editor buffers are used as they are typed (full-text sync).

const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const { buildIndex, memberStatus } = require('./index');
const { PLACEHOLDER_RE, exists, posix } = require('./util');
const { mirrorFile, classShellText } = require('./project');
const { isBalanced } = require('./scan');
const { hierarchyIssues, visibleMembers, knownReceiver, hasHierarchy } = require('./hierarchy');
const { analyzeJavaEditor, importEdit, importHeader, projectImportNames, tokensOf } = require('./editor-java');
const { formatIndentation } = require('./editor-format');
const { proseStyles } = require('./prose-verbs');
const KEYWORDS = require('./editor-keywords.json');

const VERSION = '0.1.0';
const EDITOR_REFRESH_PATH = '.human/run/editor-refresh';
const SYNC_BASELINE_PATH = '.human/baseline.json';
const SEVERITY = { error: 1, warning: 2, info: 3, hint: 4 };
const COMPLETION_KIND = { method: 2, field: 5, variable: 6, class: 7, keyword: 14 };
const STATUS_TEXT = {
  synced: 'đã đồng bộ',
  'changed-human': 'human đã sửa, chưa sync (hs sync a2b)',
  'changed-native': 'native đã sửa, chưa sync (hs sync b2a)',
  'changed-both': 'cả hai bên đã đổi: xung đột (chọn một bên rồi sync)',
  new: 'mới, chưa sync',
  removed: 'đã xóa ở một phía',
  'no-baseline': 'chưa có baseline (hs init)',
};
const LABEL = { H: 'human', N: 'native' };
// Use the IDE's Java roles for structured code and two styles for HumanScript prose.
const SEMANTIC_TYPES = ['keyword', 'type', 'class', 'method', 'property', 'comment', 'string', 'number', 'operator', 'decorator', 'parameter', 'variable', 'humanProse', 'humanProseVerb'];
const SEMANTIC_MODIFIERS = ['declaration', 'documentation'];
const TYPE_INDEX = Object.fromEntries(SEMANTIC_TYPES.map((t, i) => [t, i]));
const MOD_BIT = { declaration: 1, documentation: 2 };
// Full Java 21 reserved words and contextual keywords, plus HumanScript declaration words.
const JAVA_KEYWORDS = ['abstract', 'assert', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'do', 'else',
  'enum', 'extends', 'final', 'finally', 'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'interface', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'static', 'strictfp', 'super', 'switch', 'synchronized',
  'this', 'throw', 'throws', 'transient', 'try', 'while', 'var', 'record', 'yield', 'sealed', 'permits', 'non-sealed',
  'module', 'requires', 'exports', 'opens', 'uses', 'provides', 'with', 'to', 'when', 'open', 'transitive',
  'true', 'false', 'null'];
const HS_KEYWORDS = new Set([...JAVA_KEYWORDS, 'override', 'impl', 'main', 'intent', 'let', 'func', 'function', 'purpose']);
const HS_TYPES = new Set(['boolean', 'byte', 'char', 'double', 'float', 'int', 'long', 'short', 'void', 'String', 'Object',
  'Optional', 'List', 'Map', 'Set']);
const UNREVIEWED_WORDS = ['CHƯA XÁC NHẬN', 'UNREVIEWED'];
const isIdChar = (c) => /[A-Za-z0-9_]/.test(c);

function offsetAt(text, pos) {
  let line = 0;
  let i = 0;
  while (line < pos.line && i < text.length) {
    const nl = text.indexOf('\n', i);
    if (nl < 0) return text.length;
    i = nl + 1;
    line++;
  }
  return Math.min(i + pos.character, text.length);
}

function posAt(text, off) {
  let line = 0;
  let last = 0;
  for (let i = 0; i < off && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      last = i + 1;
    }
  }
  return { line, character: off - last };
}

const rangeOf = (text, a, b) => ({ start: posAt(text, a), end: posAt(text, b) });

function wordAt(text, off) {
  let a = off;
  let b = off;
  while (a > 0 && isIdChar(text[a - 1])) a--;
  while (b < text.length && isIdChar(text[b])) b++;
  const word = text.slice(a, b);
  return a === b || !/^[A-Za-z_]/.test(word) ? null : { word, start: a, end: b };
}

/** Length of a member's declaration header (text before its body or ';'). */
function headerLen(member) {
  if (member.declarationEnd !== undefined) return member.declarationEnd - member.start;
  const i = member.text.search(/[{;]/);
  return i < 0 ? member.text.length : i;
}

/** Nearest directory upwards that contains human.manage. */
function projectRootFor(absFile) {
  let dir = path.dirname(absFile);
  for (;;) {
    if (exists(path.join(dir, 'human.manage'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The baseline is replaced last on sync. The refresh marker also covers no-op syncs. */
function diagnosticRevision(root) {
  return [SYNC_BASELINE_PATH, EDITOR_REFRESH_PATH].map((rel) => {
    try {
      const stat = fs.statSync(path.join(root, rel), { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}` : '';
    } catch (e) {
      return '';
    }
  }).join('|');
}

/**
 * Lexes HumanScript or Java text into colored spans. Comments, strings, numbers, keywords, types,
 * `->`, the unreviewed marker, class names and member references (both sides of the baseline) are
 * recognized. The editor layers Java name roles and whole prose spans over these tokens.
 */
function lexHumanScript(text, names) {
  const out = [];
  const n = text.length;
  const push = (off, len, type, mods = 0) => {
    if (len > 0) out.push({ off, len, type, mods });
  };
  const pushLines = (start, stop, type, mods) => {
    let a = start;
    while (a < stop) {
      let b = text.indexOf('\n', a);
      if (b < 0 || b > stop) b = stop;
      let e = b;
      if (e > a && text[e - 1] === '\r') e--;
      push(a, e - a, type, mods);
      a = b + 1;
    }
  };
  const isStart = (c) => /[\p{L}_]/u.test(c);
  const isPart = (c) => /[\p{L}\p{N}_]/u.test(c);
  const skipBlank = (j) => {
    while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
    return j;
  };
  let i = 0;
  let prevWord = null;
  while (i < n) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      pushLines(i, stop, 'comment', text[i + 2] === '*' ? MOD_BIT.documentation : 0);
      i = stop;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      const stop = nl < 0 ? n : nl;
      push(i, stop - i, 'comment');
      i = stop;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"' && text[j] !== '\n') {
        if (text[j] === '\\') j++;
        j++;
      }
      const stop = text[j] === '"' ? j + 1 : j;
      push(i, stop - i, 'string');
      i = stop;
      continue;
    }
    const word = UNREVIEWED_WORDS.find((w) => text.startsWith(w, i));
    if (word) {
      push(i, word.length, 'decorator');
      i += word.length;
      continue;
    }
    if (c === '-' && text[i + 1] === '>') {
      push(i, 2, names.elseArrows?.has(i) ? 'keyword' : 'operator');
      i += 2;
      continue;
    }
    if (c >= '0' && c <= '9' && !(i > 0 && isPart(text[i - 1]))) {
      const m = /^(0[xX][0-9a-fA-F_]+|0[bB][01_]+|[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?)[lLfFdD]?/.exec(text.slice(i, i + 80));
      push(i, m[0].length, 'number');
      i += m[0].length;
      continue;
    }
    if (c === '@' && i + 1 < n && isStart(text[i + 1])) {
      let j = i + 2;
      while (j < n && isPart(text[j])) j++;
      push(i, j - i, 'decorator');
      i = j;
      continue;
    }
    if ('+-*/%=<>!&|^~?:'.includes(c)) {
      let j = i + 1;
      while (j < n && '+-*/%=<>!&|^~?:'.includes(text[j]) && j - i < 3) j++;
      push(i, j - i, 'operator');
      i = j;
      continue;
    }
    if (isStart(c) && !(i > 0 && isPart(text[i - 1]))) {
      let j = i + 1;
      while (j < n && isPart(text[j])) j++;
      const w = text.slice(i, j);
      const after = skipBlank(j);
      const nextCh = text[after];
      if (w === 'class' || w === 'interface') {
        push(i, w.length, 'keyword');
        prevWord = w;
        i = j;
        continue;
      }
      if (prevWord === 'class' || prevWord === 'interface') {
        push(i, w.length, 'class', MOD_BIT.declaration);
        prevWord = w;
        i = j;
        continue;
      }
      if (HS_TYPES.has(w)) {
        push(i, w.length, 'type');
      } else if (w === 'main' && nextCh === '(') {
        push(i, w.length, 'method', MOD_BIT.declaration);
      } else if (HS_KEYWORDS.has(w)) {
        push(i, w.length, 'keyword');
      } else if (names.classes.has(w)) {
        push(i, w.length, 'class');
        if (text[j] === '.') {
          let k = j + 1;
          while (k < n && isPart(text[k])) k++;
          const m = text.slice(j + 1, k);
          if (m && names.memberKeys.has(`${w}.${m}`)) {
            push(j + 1, m.length, names.members.get(m) || 'method');
            i = k;
            prevWord = m;
            continue;
          }
        }
      } else if ((prevWord === 'func' || prevWord === 'function') && !HS_KEYWORDS.has(w)) {
        push(i, w.length, 'method', MOD_BIT.declaration);
      } else if (nextCh === '(' && !HS_KEYWORDS.has(w) && (HS_TYPES.has(prevWord) || names.classes.has(prevWord))) {
        push(i, w.length, 'method', MOD_BIT.declaration);
      } else if (nextCh === '(' && names.members.get(w) === 'method') {
        push(i, w.length, 'method');
      } else if ((nextCh === ';' || nextCh === '=') && names.members.get(w) === 'property') {
        push(i, w.length, 'property');
      }
      prevWord = w;
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

/** Converts absolute spans to the LSP delta encoding: [deltaLine, deltaStart, length, type, modifiers]. */
function encodeTokens(text, spans) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const at = (off) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, character: off - lineStarts[lo] };
  };
  spans.sort((a, b) => a.off - b.off);
  const data = [];
  let prevLine = 0;
  let prevChar = 0;
  for (const sp of spans) {
    const p = at(sp.off);
    const dl = p.line - prevLine;
    const dc = dl === 0 ? p.character - prevChar : p.character;
    data.push(dl, dc, sp.len, TYPE_INDEX[sp.type], sp.mods);
    prevLine = p.line;
    prevChar = p.character;
  }
  return data;
}

class Server {
  constructor(send) {
    this.send = send;
    this.docs = new Map(); // absolute path -> client buffer
    this.diagnosticRevisions = new Map();
    this.shutdownRequested = false;
    this.lastIndexError = null;
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  handle(msg) {
    if (msg.method === undefined) return; // a response to a request we did not send
    const isRequest = msg.id !== undefined;
    try {
      const result = this.dispatch(msg.method, msg.params || {});
      if (isRequest) this.send({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? null : result });
    } catch (e) {
      process.stderr.write(`hs-lsp: ${msg.method}: ${e && e.stack ? e.stack : e}\n`);
      if (isRequest) this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e && e.message ? e.message : e) } });
    }
  }

  dispatch(method, p) {
    switch (method) {
      case 'initialize':
        return {
          capabilities: {
            textDocumentSync: { openClose: true, change: 1, save: { includeText: false } },
            definitionProvider: true,
            hoverProvider: true,
            completionProvider: { triggerCharacters: ['.'] },
            codeActionProvider: true,
            documentFormattingProvider: true,
            semanticTokensProvider: {
              legend: { tokenTypes: SEMANTIC_TYPES, tokenModifiers: SEMANTIC_MODIFIERS },
              full: true,
            },
          },
          serverInfo: { name: 'hs-lsp', version: VERSION },
        };
      case 'initialized':
        return undefined;
      case 'shutdown':
        this.shutdownRequested = true;
        return null;
      case 'exit':
        process.exit(this.shutdownRequested ? 0 : 1);
        return undefined;
      case 'textDocument/didOpen':
        this.setDoc(p.textDocument.uri, p.textDocument.text);
        this.publish(p.textDocument.uri);
        return undefined;
      case 'textDocument/didChange':
        this.setDoc(p.textDocument.uri, p.contentChanges[p.contentChanges.length - 1].text);
        this.publish(p.textDocument.uri);
        return undefined;
      case 'textDocument/didSave':
        this.publish(p.textDocument.uri);
        return undefined;
      case 'textDocument/didClose':
        this.closeDoc(p.textDocument.uri);
        this.notify('textDocument/publishDiagnostics', { uri: p.textDocument.uri, diagnostics: [] });
        return undefined;
      case 'textDocument/definition':
        return this.definition(p.textDocument.uri, p.position);
      case 'hs/goToCounterpart':
        return this.counterpart(p.textDocument.uri, p.position);
      case 'textDocument/hover':
        return this.hover(p.textDocument.uri, p.position);
      case 'textDocument/completion':
        return this.completion(p.textDocument.uri, p.position);
      case 'textDocument/codeAction':
        return this.codeAction(p.textDocument.uri, p.context || {});
      case 'textDocument/formatting': {
        const ctx = this.context(p.textDocument.uri);
        return this.formatting(ctx, p.options).map(({ off, len, newText }) => ({
          range: rangeOf(ctx.text, off, off + len), newText,
        }));
      }
      case 'textDocument/semanticTokens/full':
        return { data: this.semanticTokens(p.textDocument.uri) };
      default:
        return null;
    }
  }

  setDoc(uri, text) {
    const abs = fileURLToPath(uri);
    const root = this.docs.get(abs)?.root ?? projectRootFor(abs);
    if (root && !this.diagnosticRevisions.has(root)) {
      this.diagnosticRevisions.set(root, diagnosticRevision(root));
    }
    this.docs.set(abs, { uri, root, text });
  }

  closeDoc(uri) {
    const abs = fileURLToPath(uri);
    const doc = this.docs.get(abs);
    this.docs.delete(abs);
    if (doc?.root && ![...this.docs.values()].some(({ root }) => root === doc.root)) {
      this.diagnosticRevisions.delete(doc.root);
    }
  }

  refreshDiagnostics() {
    for (const [root, previous] of this.diagnosticRevisions) {
      const revision = diagnosticRevision(root);
      if (revision === previous) continue;
      this.diagnosticRevisions.set(root, revision);
      const project = this.diagnosticProject(root);
      for (const doc of this.docs.values()) {
        if (doc.root === root) this.publish(doc.uri, project);
      }
    }
  }

  /** Project context for a document: root, project-relative path, index and text. Null outside a project. */
  context(uri, project) {
    let abs;
    try {
      abs = fileURLToPath(uri);
    } catch (e) {
      return null;
    }
    const root = project?.root ?? projectRootFor(abs);
    if (!root) return null;
    const rel = posix(path.relative(root, abs));
    if (rel.startsWith('..')) return null;
    const { index, overrides } = project ?? this.diagnosticProject(root);
    const text = overrides.has(rel) ? overrides.get(rel) : exists(abs) ? fs.readFileSync(abs, 'utf8') : null;
    const src = index?.cfg.src;
    const side = index && index.cfg.human && rel.startsWith(`${index.cfg.human}/`) ? 'H'
      : src && (src === '.' ? !rel.includes('/') && rel.endsWith(index.cfg.ext) : rel.startsWith(`${src}/`)) ? 'N' : null;
    return { root, rel, index, text, side, abs };
  }

  diagnosticProject(root) {
    const overrides = new Map();
    for (const [abs, doc] of this.docs) {
      if (doc.root === root) overrides.set(posix(path.relative(root, abs)), doc.text);
    }
    try {
      const index = buildIndex(root, overrides);
      this.lastIndexError = null;
      return { root, overrides, index };
    } catch (e) {
      this.lastIndexError = e.message;
      return { root, overrides, index: null };
    }
  }

  uriFor(root, rel) {
    return pathToFileURL(path.join(root, rel)).toString();
  }

  locate(ctx, side, file, a, b) {
    const text = ctx.index[side].files.get(file).text;
    return { uri: this.uriFor(ctx.root, file), range: rangeOf(text, a, b) };
  }

  memberLocation(ctx, side, m) {
    return this.locate(ctx, side, m.file, m.start, m.start + headerLen(m));
  }

  /** Member whose declaration header contains the offset and whose name is `word`. */
  memberAt(side, ctx, off, word) {
    if (!side) return null;
    for (const m of ctx.index[side].members.values()) {
      if (m.file === ctx.rel && m.name === word && off >= m.start && off < m.start + headerLen(m)) return m;
    }
    return null;
  }

  scopedMembers(ctx, offset) {
    const match = /\b([A-Za-z_]\w*)\s*\.\s*$/.exec(ctx.text.slice(0, offset));
    if (!match || !ctx.side) return null;
    const scan = ctx.index[ctx.side];
    let owner = ctx.java?.available(offset).find((b) => b.name === match[1])?.type ?? match[1];
    if (owner === 'this' || owner === 'self' || owner === 'super') {
      const type = [...scan.types.values()].find((t) => t.file === ctx.rel && offset >= t.start && offset < t.end);
      owner = owner === 'super' ? type?.parents?.[0] : type?.name;
    }
    return knownReceiver(scan, owner) ? visibleMembers(scan, owner) : null;
  }

  /** Go to definition (Cmd+click, F12): stays on the same side as the cursor. */
  definition(uri, position) {
    return this.resolveTargets(uri, position, 'same');
  }

  /** Go to counterpart (Option+F12): the matching file on the other side. */
  counterpart(uri, position) {
    return this.resolveTargets(uri, position, 'other');
  }

  resolveTargets(uri, position, mode) {
    const ctx = this.context(uri);
    if (!ctx || !ctx.index || ctx.text === null || !ctx.side) return [];
    const off = offsetAt(ctx.text, position);
    const w = wordAt(ctx.text, off);
    if (!w) return [];
    const target = mode === 'same' ? ctx.side : (ctx.side === 'H' ? 'N' : 'H');
    const out = [];
    const seen = new Set();
    const add = (loc) => {
      const k = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(loc);
      }
    };
    const mine = this.memberAt(ctx.side, ctx, off, w.word);
    if (mine) {
      if (mode === 'same') {
        add(this.memberLocation(ctx, ctx.side, mine));
      } else {
        const cp = ctx.index[target].members.get(mine.key);
        if (cp) add(this.memberLocation(ctx, target, cp));
      }
      return out;
    }
    const scoped = this.scopedMembers(ctx, w.start);
    if (scoped) {
      for (const m of scoped.filter((cand) => cand.name === w.word)) {
        const t = ctx.index[target].members.get(m.key);
        if (t) add(this.memberLocation(ctx, target, t));
      }
      return out;
    }
    const t = ctx.index[target].types.get(w.word);
    if (t) add(this.locate(ctx, target, t.file, t.start, t.bodyOpen));
    for (const m of ctx.index[target].members.values()) {
      if (m.name === w.word) add(this.memberLocation(ctx, target, m));
    }
    return out;
  }

  hover(uri, position) {
    const ctx = this.context(uri);
    if (!ctx || !ctx.index || ctx.text === null) return null;
    const off = offsetAt(ctx.text, position);
    const w = wordAt(ctx.text, off);
    if (!w) return null;
    let m = ctx.side ? this.memberAt(ctx.side, ctx, off, w.word) : null;
    const scoped = !m && this.scopedMembers(ctx, w.start);
    if (scoped) {
      const matches = scoped.filter((cand) => cand.name === w.word);
      if (matches.length !== 1) return null;
      [m] = matches;
    } else if (!m) {
      for (const s of ['H', 'N']) {
        for (const cand of ctx.index[s].members.values()) if (cand.name === w.word && !m) m = cand;
      }
    }
    if (m) {
      const side = ctx.index.H.files.has(m.file) ? 'H' : 'N';
      const other = side === 'H' ? 'N' : 'H';
      const cp = ctx.index[other].members.get(m.key);
      const status = memberStatus(ctx.index, m.key);
      const purpose = (m.purpose || (cp && cp.purpose) || {}).text;
      const lines = [
        `**${m.key}**`,
        '',
        '```',
        m.header,
        '```',
        ...(purpose ? [`Mục đích: ${purpose}`, ''] : []),
        `${LABEL[side]}: \`${m.file}\``,
        cp ? `${LABEL[other]}: \`${cp.file}\`` : `${LABEL[other]}: _chưa có_`,
        '',
        `Trạng thái: ${STATUS_TEXT[status] || status}`,
      ];
      return { contents: { kind: 'markdown', value: lines.join('\n') } };
    }
    for (const s of ['H', 'N']) {
      const t = ctx.index[s].types.get(w.word);
      if (t) {
        const other = ctx.index[s === 'H' ? 'N' : 'H'].types.get(t.name);
        const purpose = (t.purpose || (other && other.purpose) || {}).text;
        const value = [`**${t.hsHeader || `class ${t.name}`}** (${LABEL[s]}) — \`${t.file}\``, ...(purpose ? ['', `Mục đích: ${purpose}`] : [])].join('\n');
        return { contents: { kind: 'markdown', value } };
      }
    }
    return null;
  }

  completion(uri, position, ctx = this.context(uri)) {
    if (!ctx || !ctx.index) return { isIncomplete: false, items: [] };
    const items = [];
    const seen = new Set();
    const push = (label, kind, detail, options) => {
      if (seen.has(label)) return;
      seen.add(label);
      items.push({ label, kind, detail, ...options });
    };
    const offset = position && ctx.text !== null ? offsetAt(ctx.text, position) : 0;
    const before = (ctx.text || '').slice(0, offset);
    const prefix = /[\p{L}_$][\p{L}\p{N}_$]*$/u.exec(before)?.[0] || '';
    const prefixStart = offset - prefix.length;
    ctx.java = this.humanEditor(ctx);
    const lineStart = before.lastIndexOf('\n', prefixStart - 1) + 1;
    const lineBefore = before.slice(lineStart, prefixStart);
    const headerTokens = ctx.side === 'H' && /^[ \t]*import[ \t]+$/.test(lineBefore) ? tokensOf(before) : [];
    const inImport = headerTokens.some(({ word, off }) => word === 'import' && off >= lineStart)
      && !headerTokens.some(({ word }) => ['{', '}', 'class', 'interface'].includes(word));
    const newWord = /\bnew\s+$/.exec(before.slice(0, prefixStart));
    const inConstructor = newWord && ctx.java?.codeOffsets.has(newWord.index);
    const scoped = !inImport && !inConstructor && offset && this.scopedMembers(ctx, prefixStart);
    if (scoped) {
      for (const m of scoped) push(m.name, m.kind === 'field' ? COMPLETION_KIND.field : COMPLETION_KIND.method, `${m.className} · ${m.header}`);
      return { isIncomplete: false, items };
    }
    const typeOnly = inImport || inConstructor;
    for (const binding of typeOnly ? [] : ctx.java?.available(offset) ?? []) {
      push(binding.name, binding.kind === 'property' ? COMPLETION_KIND.field : COMPLETION_KIND.variable,
        binding.type || binding.kind, { sortText: `0:${binding.name}` });
    }
    const imports = typeOnly || ctx.java?.codeOffsets.has(prefixStart) || ctx.java?.importReferences.has(prefixStart)
      ? projectImportNames(ctx.index, ctx.rel) : null;
    const suffix = ctx.text?.slice(offset).replace(/^[\p{L}\p{N}_$]+/u, '') ?? '';
    const importSource = inImport
      ? ctx.text.slice(0, lineStart) + ctx.text.slice(offset).replace(/^[^\n]*\n?/, '') : ctx.text;
    const header = imports && importHeader(importSource);
    for (const s of ['H', 'N']) {
      for (const t of ctx.index[s].types.values()) {
        if (t.kind === 'trait-impl') continue;
        if (inConstructor && t.kind === 'interface') continue;
        const edit = imports?.has(t.name) && header.edit(t.name);
        if (inImport && !edit) continue;
        const options = {};
        if (edit && !inImport && edit.offset <= prefixStart) {
          options.additionalTextEdits = [{ range: rangeOf(ctx.text, edit.offset, edit.offset), newText: edit.newText }];
        }
        if (inConstructor && !/^\s*\(/.test(suffix)) options.insertText = `${t.name}()`;
        if (inImport && !/^[ \t]*;/.test(suffix)) options.insertText = `${t.name};`;
        const detail = `${t.kind} (${LABEL[s]}) · ${t.file}`;
        push(t.name, COMPLETION_KIND.class, options.additionalTextEdits ? `${detail} · import ${t.name}` : detail, options);
      }
      if (typeOnly) continue;
      for (const m of ctx.index[s].members.values()) {
        push(m.name, m.kind === 'field' ? COMPLETION_KIND.field : COMPLETION_KIND.method, m.header);
      }
    }
    if (ctx.side === 'H' && !typeOnly) for (const k of KEYWORDS) push(k, COMPLETION_KIND.keyword, 'HumanScript');
    return { isIncomplete: false, items };
  }

  javaEditor(ctx) {
    return ctx.index.cfg.language === 'java' ? this.humanEditor(ctx) : null;
  }

  humanEditor(ctx) {
    if (ctx.side !== 'H' || ctx.text === null) return null;
    const types = new Set([...ctx.index.H.types.keys(), ...ctx.index.N.types.keys()]);
    return analyzeJavaEditor(ctx.text, ctx.rel, types);
  }

  importSuggestions(ctx) {
    const references = this.humanEditor(ctx)?.importReferences;
    if (!references?.size) return [];
    const names = projectImportNames(ctx.index, ctx.rel);
    const header = importHeader(ctx.text);
    const suggestions = [];
    for (const [off, name] of references) {
      if (!names.has(name)) continue;
      const edit = header.edit(name);
      if (edit && edit.offset < off) suggestions.push({ type: 'missingImport', off, len: name.length, name, edit });
    }
    return suggestions;
  }

  constructorImports(ctx, position) {
    if (!position) return [];
    const offset = offsetAt(ctx.text, position);
    const before = ctx.text.lastIndexOf('\n', offset - 1) + 1;
    const line = ctx.text.slice(before, offset);
    if (!line.endsWith(';')) return [];
    const analysis = this.humanEditor(ctx);
    const imports = projectImportNames(ctx.index, ctx.rel);
    const missing = new Set();
    let anchor = 0;
    for (const match of line.matchAll(/\bnew\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/dgu)) {
      const name = match[1];
      const start = before + match.indices[1][0];
      const role = analysis.roles.get(start);
      if (role?.type !== 'class' || role.len !== name.length || !imports.has(name)) continue;
      const edit = importEdit(ctx.text, name);
      if (edit && edit.offset < start) {
        anchor = edit.offset;
        missing.add(edit.newText);
      }
    }
    return missing.size ? [{ range: rangeOf(ctx.text, anchor, anchor), newText: [...missing].join('') }] : [];
  }

  editorSpans(ctx) {
    const { text } = ctx;
    ctx.java = this.javaEditor(ctx);
    const classes = new Set();
    const members = new Map(); // member name -> 'method' | 'property'
    const memberKeys = new Set(); // `${Class}.${name}`
    for (const side of ['H', 'N']) {
      for (const t of ctx.index[side].types.values()) classes.add(t.name);
      for (const m of ctx.index[side].members.values()) {
        memberKeys.add(`${m.key.split('.')[0]}.${m.name}`);
        members.set(m.name, m.kind === 'field' ? 'property' : 'method');
      }
    }
    for (const match of text.matchAll(/\b([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)/g)) {
      const [, receiver, name] = match;
      const key = `${receiver}.${name}`;
      if (memberKeys.has(key)) continue;
      const offset = match.index + match[0].lastIndexOf(name);
      if (this.scopedMembers(ctx, offset)?.some((m) => m.name === name)) memberKeys.add(key);
    }
    const elseArrows = ctx.java?.elseArrows ?? new Set(
      (ctx.side === 'H' ? ctx.index.H.files.get(ctx.rel)?.scan.members ?? [] : [])
        .flatMap((member) => (member.elseArrows ?? []).map((offset) => member.start + offset)),
    );
    const spans = new Map(lexHumanScript(text, { classes, members, memberKeys, elseArrows }).map((span) => [span.off, span]));
    for (const [offset, role] of ctx.java?.roles ?? []) {
      if (!spans.has(offset) || spans.get(offset).len === role.len) spans.set(offset, role);
    }
    const prose = (ctx.java?.prose ?? []).sort((a, b) => a.off - b.off);
    const syntax = [...spans.values()].sort((a, b) => a.off - b.off);
    let next = 0;
    return [...syntax.filter(({ off, len }) => {
      while (next < prose.length && prose[next].off + prose[next].len <= off) next++;
      return next === prose.length || off + len <= prose[next].off;
    }), ...prose.flatMap((span) => proseStyles(text, span))];
  }

  formatting(ctx, options) {
    if (ctx?.side !== 'H' || !ctx.index || ctx.text === null) return [];
    return formatIndentation(ctx.text, options, this.javaEditor(ctx)?.prose ?? []);
  }

  /** Encoded semantic tokens (LSP delta format) for the whole document, both sides. */
  semanticTokens(uri) {
    const ctx = this.context(uri);
    return ctx?.index && ctx.text !== null ? encodeTokens(ctx.text, this.editorSpans(ctx)) : [];
  }

  codeAction(uri, context) {
    const ctx = this.context(uri);
    if (!ctx || !ctx.index) return [];
    const actions = [];
    for (const d of context.diagnostics || []) {
      const data = d.data;
      if (!data || data.kind !== 'missing-class') continue;
      if (exists(path.join(ctx.root, data.targetFile))) continue;
      const shell = classShellText(ctx.index.cfg, data.targetFile, data.toSide, data.classKind, data.className);
      const targetUri = this.uriFor(ctx.root, data.targetFile);
      actions.push({
        title: `Tạo class ${data.className} bên ${LABEL[data.toSide]} (${data.targetFile})`,
        kind: 'quickfix',
        diagnostics: [d],
        isPreferred: true,
        edit: {
          documentChanges: [
            { kind: 'create', uri: targetUri, options: { ignoreIfExists: true } },
            {
              textDocument: { uri: targetUri, version: null },
              edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: shell }],
            },
          ],
        },
      });
    }
    return actions;
  }

  diagnostics(uri, project) {
    const ctx = this.context(uri, project);
    if (!ctx) return [];
    if (!ctx.index) {
      return [{
        range: rangeOf(ctx.text || '', 0, 0),
        severity: SEVERITY.warning,
        source: 'hs',
        code: 'PROJ001',
        message: `Không đọc được project: ${this.lastIndexError || 'thiếu human.manage (chạy hs init)'}`,
      }];
    }
    if (!ctx.side) return [];
    const { index, text, side } = ctx;
    const other = side === 'H' ? 'N' : 'H';
    const diags = [];
    const add = (a, b, severity, code, message, data) => {
      const d = { range: rangeOf(text, a, b), severity, source: 'hs', code, message };
      if (data) d.data = data;
      diags.push(d);
    };

    if (!isBalanced(text)) add(0, 0, SEVERITY.error, 'SYN001', 'Dấu { } không cân bằng.');
    for (const e of [...index.H.errors, ...index.N.errors]) {
      if (e.file === ctx.rel) add(e.start ?? 0, e.end ?? 0, SEVERITY.error, e.code, e.message);
    }
    if (!index.baseline) add(0, 0, SEVERITY.info, 'SYNC000', 'Chưa có baseline: chạy hs init để bắt đầu đồng bộ.');

    for (const issue of hierarchyIssues(index.H, index.N, index.cfg.language)) {
      const item = side === 'H' ? issue.h : issue.n;
      if (item?.file === ctx.rel) {
        const code = issue.reason.slice(0, 6);
        add(item.start, item.bodyOpen ?? item.start + headerLen(item), SEVERITY.error, code, issue.reason.slice(7));
      }
    }

    for (const m of index[side].members.values()) {
      if (m.file !== ctx.rel) continue;
      const a = m.start;
      const b = m.start + headerLen(m);
      if (side === 'H' && PLACEHOLDER_RE.test(m.text)) {
        add(a, b, SEVERITY.info, 'SEM001', 'Mô tả chưa được duyệt (CHƯA XÁC NHẬN / UNREVIEWED): viết hành vi và purpose thật, rồi đồng bộ (hs sync a2b). Member còn dòng này sẽ không được gửi cho agent.');
      }
      const st = memberStatus(index, m.key);
      if (st === 'changed-both') add(a, b, SEVERITY.error, 'SYNC010', 'Xung đột: cả hai bên đã đổi member này. Chọn một bên rồi sync.');
      else if (st === 'changed-human' || (st === 'new' && side === 'H')) {
        add(a, b, SEVERITY.warning, 'SYNC002', 'Đã sửa trong HumanScript, native chưa cập nhật: chạy hs sync a2b.');
      } else if (st === 'changed-native' || (st === 'new' && side === 'N')) {
        add(a, b, SEVERITY.warning, 'SYNC003', 'Chưa đồng bộ sang human: chạy hs sync b2a.');
      } else if (st === 'removed') {
        add(a, b, SEVERITY.info, 'SYNC004', 'Member này đã bị xóa ở phía kia: chạy hs sync (kèm --allow-delete để xóa).');
      }
    }

    for (const t of index[side].types.values()) {
      if (t.file !== ctx.rel || index[other].types.has(t.name) || hasHierarchy(t)) continue;
      add(t.start, t.bodyOpen, SEVERITY.warning, 'SYNC005', `Class ${t.name} chưa có bên ${LABEL[other]}. Dùng quick fix để tạo, hoặc chạy hs sync.`, {
        kind: 'missing-class',
        className: t.name,
        classKind: t.kind,
        toSide: other,
        targetFile: mirrorFile(index.cfg, ctx.rel, side),
      });
    }
    return diags;
  }

  publish(uri, project) {
    this.notify('textDocument/publishDiagnostics', { uri, diagnostics: this.diagnostics(uri, project) });
  }
}

/** Starts the server on stdin/stdout. Nothing else may be written to stdout. */
function serve(input = process.stdin, output = process.stdout) {
  const send = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    output.write(`Content-Length: ${body.length}\r\n\r\n`);
    output.write(body);
  };
  const server = new Server(send);
  // Poll only local metadata. Atomic file replacement works across IDEs and platforms.
  setInterval(() => server.refreshDiagnostics(), 500).unref();
  let buf = Buffer.alloc(0);
  input.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const header = buf.slice(0, headerEnd).toString('ascii');
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        buf = buf.slice(headerEnd + 4);
        continue;
      }
      const start = headerEnd + 4;
      const len = Number(m[1]);
      if (buf.length < start + len) break;
      const body = buf.slice(start, start + len).toString('utf8');
      buf = buf.slice(start + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch (e) {
        process.stderr.write('hs-lsp: invalid JSON message ignored\n');
        continue;
      }
      server.handle(msg);
    }
  });
  input.on('end', () => process.exit(server.shutdownRequested ? 0 : 1));
  return server;
}

module.exports = { serve, Server, offsetAt, posAt, wordAt, projectRootFor, EDITOR_REFRESH_PATH };
