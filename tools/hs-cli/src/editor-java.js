'use strict';

const path = require('path');
const { scanSource } = require('./scan');

const ID = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const PRIMITIVE = /^(?:boolean|byte|char|double|float|int|long|short|void|var|let|const)$/;
const TYPE_NAME = /^[\p{Lu}_$][\p{L}\p{N}_$]*$/u;
const PAREN_CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized']);
const EXPRESSION_CONTROL = new Set(['return', 'throw', 'assert', 'yield', 'break', 'continue']);
const CONTROL = new Set([...PAREN_CONTROL, ...EXPRESSION_CONTROL, 'else', 'try', 'do', 'finally', 'case', 'default']);
const boundary = new Set([';', '{', '}', '\n']);

function tokensOf(text, includeComments = false) {
  const lex = /\/\*[\s\S]*?(?:\*\/|$)|(?<!:)\/\/[^\r\n]*|"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'|[\p{L}_$][\p{L}\p{N}_$]*|\d[\w.]*(?:[+-]\d+)?|->|::|\+\+|--|\n|[^\s]/gu;
  return Array.from(text.matchAll(lex), (m) => ({
    word: m[0], off: m.index, end: m.index + m[0].length,
  })).filter((t) => includeComments || (!t.word.startsWith('//') && !t.word.startsWith('/*')));
}

function readDeclaration(row, knownTypes) {
  const declaration = row.filter((t) => t.word !== '\n' && t.word !== 'final');
  const name = declaration.at(-1);
  const types = declaration.slice(0, -1);
  const raw = types.map((t) => t.word).join('');
  const base = raw.split(/[<\[]/)[0].split('.').at(-1);
  if (!name || !ID.test(name.word) || !base
      || !(PRIMITIVE.test(base) || TYPE_NAME.test(base) || knownTypes.has(base))
      || !/^[\p{L}\p{N}_$.,?<>&\[\]]+$/u.test(raw)) return null;
  // Adjacent bare words are prose unless they are the Java wildcard bounds.
  if (types.some((t, i) => i && ID.test(t.word) && ID.test(types[i - 1].word)
      && !['extends', 'super'].includes(t.word) && !['extends', 'super'].includes(types[i - 1].word))) return null;
  return { name, types, base };
}

function splitParameters(tokens) {
  const parameters = [];
  let start = 0;
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    if ('<(['.includes(token.word)) depth++;
    if ('>)]'.includes(token.word)) depth--;
    if (token.word === ',' && depth === 0) {
      parameters.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  return [...parameters, tokens.slice(start)];
}

function analyzeJavaEditor(text, file, knownTypes = new Set()) {
  const tokens = tokensOf(text);
  const roles = new Map();
  const bindings = [];
  const scopes = [];
  const codeOffsets = new Set();
  const importReferences = new Map();
  const prose = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.word === '{') depth++;
    if (t.word === '}') depth--;
  }
  // Recover body ranges while the user has yet to type some closing braces.
  const scan = scanSource(text + '\n' + '}'.repeat(Math.max(0, depth)), 'hs', file);
  const elseArrows = new Set();
  function mark(token, type, mods = 0) {
    if (token && token.off < text.length) roles.set(token.off, { off: token.off, len: token.word.length, type, mods });
  }
  function bind(token, kind, type, start, end) {
    if (!token) return;
    bindings.push({ name: token.word, kind, type, start, end });
    mark(token, kind, 1);
  }
  function markTypes(types) {
    for (const [i, t] of types.entries()) {
      if (!TYPE_NAME.test(t.word) && !knownTypes.has(t.word)) continue;
      mark(t, 'class');
      if (types[i - 1]?.word !== '.') importReferences.set(t.off, t.word);
    }
  }
  function recordConstructors(row) {
    for (const [i, token] of row.entries()) {
      if (row[i - 1]?.word === 'new' && ID.test(token.word) && row[i + 1]?.word !== '.') {
        importReferences.set(token.off, token.word);
      }
    }
  }

  for (const type of scan.types) {
    const header = tokens.filter((t) => t.off >= type.start && t.off < type.bodyOpen);
    const name = header.find((t) => t.word === type.name);
    markTypes(header);
    mark(name, 'class', 1);
    if (name) importReferences.delete(name.off);
  }
  for (const member of scan.members) {
    for (const offset of member.elseArrows ?? []) elseArrows.add(member.start + offset);
    const owner = scan.types.find((t) => t.name === member.className);
    const rows = tokens.filter((t) => t.off >= member.start && t.off < member.end);
    if (member.kind === 'field') {
      const end = rows.findIndex((t) => t.word === '=' || t.word === ';');
      const declaration = readDeclaration(end < 0 ? rows : rows.slice(0, end)
        .filter((t) => !['public', 'private', 'protected', 'static', 'volatile', 'transient'].includes(t.word)), knownTypes);
      if (declaration && owner) {
        for (const token of rows) codeOffsets.add(token.off);
        bind(declaration.name, 'property', declaration.base, owner.bodyOpen, owner.bodyClose);
        markTypes(declaration.types);
        recordConstructors(rows);
      }
      continue;
    }
    const nameIndex = rows.findIndex((t, i) => t.word === member.name && ['(', '{', ';'].includes(rows[i + 1]?.word));
    if (nameIndex < 0) continue;
    mark(rows[nameIndex], 'method', 1);
    markTypes(rows.slice(0, nameIndex));
    let bodyIndex = nameIndex + 1;
    if (rows[bodyIndex]?.word === '(') {
      let level = 1;
      let end = ++bodyIndex;
      for (; end < rows.length && level; end++) {
        if (rows[end].word === '(') level++;
        if (rows[end].word === ')') level--;
      }
      for (const param of splitParameters(rows.slice(bodyIndex, end - 1))) {
        const decl = readDeclaration(param, knownTypes);
        if (decl) markTypes(decl.types);
        const name = decl?.name || (param.length === 1 && ID.test(param[0].word) ? param[0] : null);
        bind(name, 'parameter', decl?.base, name?.end, member.end);
      }
      bodyIndex = end;
    }
    const body = rows.findIndex((t, i) => i >= bodyIndex && t.word === '{');
    if (body >= 0) scopes.push({ start: rows[body].off, end: member.end });
    for (const t of rows.slice(0, body < 0 ? rows.length : body)) codeOffsets.add(t.off);
  }

  const available = (off) => bindings.filter((b) => b.start <= off && off < b.end)
    .sort((a, b) => b.start - a.start);
  for (const scope of scopes) {
    const rows = tokens.filter((t) => scope.start <= t.off && t.off < scope.end);
    const ends = new Map();
    const stack = [];
    for (const t of rows) {
      if (t.word === '{') stack.push(t.off);
      if (t.word === '}') ends.set(stack.pop(), t.off);
    }
    let row = [];
    let enclosing = [scope.start];
    let inPurpose = null;
    let delimiters = 0;
    const resolveRow = (end) => {
      if (!row.length) return;
      const first = row[0].word;
      const assign = row.findIndex((t) => ['=', ':', 'in'].includes(t.word));
      const header = ['for', 'catch', 'try'].includes(first) && row[1]?.word === '(' ? 2 : 0;
      const declEnd = assign >= 0 ? assign : header ? row.findIndex((t) => t.word === ')') : row.length;
      const decl = first === 'return' || declEnd < header ? null : readDeclaration(row.slice(header, declEnd), knownTypes);
      const locals = available(row[0].off);
      const proseReturn = first === 'return' && row.slice(1).some((t, i) =>
        i && ID.test(t.word) && ID.test(row[i].word)
        && !['new', 'instanceof'].includes(row[i].word) && t.word !== 'instanceof');
      const callOrAccess = ['(', '::', '=', '++', '--', '['].includes(row[1]?.word)
        || (row[1]?.word === '.' && ID.test(row[2]?.word ?? ''));
      const blockHead = elseArrows.has(row[0].off)
        || (end.word === '{' && ['else', 'try', 'do', 'finally', 'intent', 'purpose'].includes(first));
      const flow = (PAREN_CONTROL.has(first) && row[1]?.word === '(') || EXPRESSION_CONTROL.has(first)
        || first === 'case' || (first === 'default' && row[1]?.word === ':');
      if (inPurpose !== null || proseReturn || !(decl || blockHead || flow || first === 'new'
          || (callOrAccess && !CONTROL.has(first)) || (row.length === 1 && ID.test(first)))) {
        const start = row[proseReturn && inPurpose === null ? 1 : 0].off;
        let offset = start;
        for (const line of text.slice(start, row.at(-1).end).split('\n')) {
          const content = line.trim();
          if (content) prose.push({ off: offset + line.indexOf(content), len: content.length, type: 'humanProse', mods: 0 });
          offset += line.length + 1;
        }
        return;
      }
      if (decl) {
        const block = header && end.word === '{' ? end.off : enclosing.at(-1);
        bind(decl.name, 'variable', decl.base, decl.name.end, ends.get(block) ?? scope.end);
        markTypes(decl.types);
      }
      recordConstructors(row);
      for (const [i, token] of row.entries()) {
        codeOffsets.add(token.off);
        if (!ID.test(token.word) || roles.has(token.off) || CONTROL.has(token.word)) continue;
        const afterDot = ['.', '::'].includes(row[i - 1]?.word);
        const fromThis = row[i - 2]?.word === 'this';
        const binding = locals.find((b) => b.name === token.word && (!afterDot || (fromThis && b.kind === 'property')));
        if (row[i + 1]?.word === '(' && row[i - 1]?.word !== 'new') mark(token, 'method');
        else if (binding) mark(token, binding.kind);
        else if (knownTypes.has(token.word) || (row[i - 1]?.word === 'new' && TYPE_NAME.test(token.word))) mark(token, 'class');
      }
    };
    for (const token of rows) {
      const word = token.word;
      if (word === '(' || word === '[') delimiters++;
      if (word === ')' || word === ']') delimiters = Math.max(0, delimiters - 1);
      if (!boundary.has(word) || (delimiters && (word === '\n' || word === ';'))) {
        if (word !== '\n') row.push(token);
        continue;
      }
      resolveRow(token);
      if (word === '{') {
        if (['intent', 'purpose'].includes(row[0]?.word) && inPurpose === null) inPurpose = token.off;
        enclosing.push(token.off);
      }
      if (word === '}' && enclosing.pop() === inPurpose) inPurpose = null;
      row = [];
    }
    resolveRow({ word: '' });
  }
  return { roles, available, codeOffsets, importReferences, prose, elseArrows };
}

function importHeader(text) {
  // The header starts after an optional package declaration, before the first class purpose/doc.
  // Work on tokens so that declarations in comments or strings are ignored.
  const tokens = tokensOf(text).filter((t) => t.word !== '\n');
  let i = 0;
  let anchor = 0;
  const imported = new Set();
  while (['package', 'import'].includes(tokens[i]?.word)) {
    const keyword = tokens[i++];
    const first = i;
    while (tokens[i] && !/[\r\n]/.test(text.slice(tokens[i - 1].end, tokens[i].off)) && tokens[i].word !== ';') i++;
    if (keyword.word === 'import' && i === first + 1) imported.add(tokens[first].word);
    const end = tokens[i]?.word === ';' ? tokens[i++].end : tokens[i - 1].end;
    const newline = text.indexOf('\n', end);
    anchor = newline >= 0 && (!tokens[i] || tokens[i].off > newline) ? newline + 1 : end;
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const prefix = anchor && text[anchor - 1] !== '\n' ? eol : '';
  return { edit: (name) => imported.has(name) ? null : { offset: anchor, newText: `${prefix}import ${name};${eol}` } };
}

function importEdit(text, name) {
  return importHeader(text).edit(name);
}

function projectImportNames(index, rel) {
  const identities = new Map();
  for (const [side, dir] of [[index.H, index.cfg.human], [index.N, index.cfg.src]]) {
    for (const [file, { scan }] of side.files) {
      for (const type of scan.types) {
        if (!['class', 'interface'].includes(type.kind)) continue;
        const found = identities.get(type.name) ?? [];
        found.push({ file, id: path.relative(dir, file).replace(/\.[^.]+$/, '') });
        identities.set(type.name, found);
      }
    }
  }
  return new Set([...identities].filter(([, found]) => found.length <= 2 && new Set(found.map((f) => f.id)).size === 1
    && !found.some((f) => f.file === rel)).map(([name]) => name));
}

module.exports = { analyzeJavaEditor, importEdit, importHeader, projectImportNames, tokensOf };
