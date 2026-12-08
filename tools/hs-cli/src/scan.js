'use strict';

// Scanner glue. The language-specific rules live in src/langs (one adapter per native language, plus
// 'hs' for HumanScript). This module dispatches to them and builds the per-side index used by sync,
// init and the language server. Member key: `Class.name/arity` for methods, `Class.#name` for fields.

const { Diag, sha256, normalizeWs } = require('./util');
const { scanner } = require('./langs');

/** Scans one text. lang is 'hs' or a native language id (java, javascript, typescript, python, rust). */
function scanSource(text, lang, file = '') {
  return scanner(lang).scan(text, file);
}

/** True when the text is structurally complete for its language (brace balance, or always for Python). */
function isBalanced(text, lang = 'hs') {
  return scanner(lang).balanced(text);
}

/** Builds the per-side index: files, types, members (by key), unsupported statements and errors. */
function scanTexts(entries, lang, opts = {}) {
  const files = new Map();
  const types = new Map();
  const members = new Map();
  const unsupported = [];
  const errors = [];
  const fail = (code, message, file) => {
    if (!opts.collect) throw new Diag(2, `${code} ${message}`);
    errors.push({ file, code, message });
  };
  for (const { file, text } of entries) {
    const scan = scanSource(text, lang, file);
    files.set(file, { text, scan });
    for (const issue of scan.errors ?? []) {
      if (!opts.collect) {
        const before = text.slice(0, issue.start);
        const line = before.split('\n').length;
        const column = issue.start - before.lastIndexOf('\n');
        throw new Diag(2, `${issue.code} ${file}:${line}:${column} ${issue.message}`);
      }
      errors.push({ file, ...issue });
    }
    for (const t of scan.types) {
      if (types.has(t.name)) {
        fail('SEM002', `class ${t.name} is declared in more than one file (${types.get(t.name).file}, ${file})`, file);
        continue;
      }
      types.set(t.name, { ...t, file });
    }
    for (const mem of scan.members) {
      const prev = members.get(mem.key);
      if (prev) {
        fail('SEM002', `ambiguous member ${mem.key} in ${prev.file} and ${file} (overloads with the same arity are not supported yet)`, file);
        continue;
      }
      members.set(mem.key, { ...mem, file, hash: sha256(normalizeWs(mem.text)), logic: sha256(logicText(mem, lang)) });
    }
    for (const u of scan.unsupported) unsupported.push({ ...u, file });
  }
  if (lang === 'csharp' || lang === 'swift') {
    for (const t of types.values()) {
      const bases = (t.bases || []).map((name) => types.get(name));
      if (lang === 'csharp' && bases.some((b) => !b)) t.unsupportedHierarchy = true;
      t.parents = t.kind === 'interface' ? (lang === 'swift' ? bases.filter(Boolean).map((b) => b.name) : t.bases) : bases.filter((b) => b?.kind === 'class').map((b) => b.name);
      t.interfaces = t.kind === 'class' ? bases.filter((b) => b?.kind === 'interface').map((b) => b.name) : [];
      t.hsHeader = `${t.abstract ? 'abstract ' : ''}${t.kind} ${t.name}`
        + (t.parents.length ? ` extends ${t.parents.join(', ')}` : '')
        + (t.interfaces.length ? ` implements ${t.interfaces.join(', ')}` : '');
    }
  }
  if (lang === 'swift') {
    for (const m of members.values()) {
      if (!m.override) continue;
      const suffix = m.key.slice(m.key.indexOf('.') + 1);
      const seen = new Set([m.className]);
      let owner = types.get(m.className)?.parents[0];
      while (owner && !seen.has(owner) && !members.has(`${owner}.${suffix}`)) {
        seen.add(owner);
        owner = types.get(owner)?.parents[0];
      }
      m.override = Boolean(owner && !seen.has(owner));
      if (m.override) m.hsHeader = `override ${m.hsHeader}`;
    }
  }
  if (lang === 'gdscript') {
    for (const m of members.values()) {
      if (!m.hasBody || m.header.startsWith('static ')) continue;
      const suffix = m.key.slice(m.key.indexOf('.') + 1);
      const seen = new Set([m.className]);
      let owner = types.get(m.className)?.parents[0];
      while (owner && !seen.has(owner)) {
        seen.add(owner);
        if (members.has(`${owner}.${suffix}`)) {
          m.override = true;
          m.hsHeader = `override ${m.hsHeader}`;
          break;
        }
        owner = types.get(owner)?.parents[0];
      }
    }
  }
  return { files, types, members, unsupported, errors };
}

/**
 * Removes comments (outside string literals) from code. Python uses '#'; every other language,
 * HumanScript included, uses line comments and block comments. Single-line strings only, like the scanners.
 */
function stripComments(text, lang) {
  const py = lang === 'python' || lang === 'gdscript';
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (py ? c === '#' : c === '/' && d === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (!py && c === '/' && d === '*') {
      const j = text.indexOf('*/', i + 2);
      i = j < 0 ? n : j + 2;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== '\n' && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      if (j < n && text[j] === c) {
        out += text.slice(i, j + 1);
        i = j + 1;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/** The part of a member that decides behavior: no comments and, in HumanScript, no purpose statement. */
function logicText(mem, lang) {
  let t = mem.text;
  if (mem.purpose && mem.purpose.start >= mem.start && mem.purpose.end <= mem.end) {
    t = t.slice(0, mem.purpose.start - mem.start) + t.slice(mem.purpose.end - mem.start);
  }
  return normalizeWs(stripComments(t, lang));
}

module.exports = { scanSource, scanTexts, isBalanced, stripComments, logicText };
