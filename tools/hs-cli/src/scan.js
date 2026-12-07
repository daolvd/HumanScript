'use strict';

// Deterministic structural scanner for the Java subset and for HumanScript declarations.
// It finds top-level class/interface declarations and their members (method, constructor, field).
// Anything it cannot classify is returned as `unsupported` (native-only), never silently dropped.
// Member key: `Class.name/arity` for methods and constructors, `Class.#name` for fields.

const { Diag, sha256, normalizeWs } = require('./util');

const MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized',
  'native', 'default', 'transient', 'volatile', 'strictfp',
]);

/** Same-length copy of text where comments and string/char literal contents are blanked (newlines kept). */
function mask(text) {
  const out = text.split('');
  const n = text.length;
  const blank = (a, b) => {
    for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = text.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' && text.startsWith('"""', i)) {
      let j = text.indexOf('"""', i + 3);
      j = j < 0 ? n : j + 3;
      blank(i + 3, Math.max(i + 3, j - 3));
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      // Single-line literals only: an unmatched quote in prose must not blank the rest of the file.
      let j = i + 1;
      let closed = -1;
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === c) {
          closed = j;
          break;
        }
        j++;
      }
      if (closed >= 0) {
        blank(i + 1, closed);
        i = closed + 1;
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

function matchClose(m, open) {
  let depth = 0;
  for (let i = open; i < m.length; i++) {
    if (m[i] === '{') depth++;
    else if (m[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const stripAnnotations = (s) => s.replace(/@[A-Za-z_][\w.]*(\s*\([^)]*\))?/g, ' ');
const stripModifiers = (s) => s.split(/\s+/).filter((w) => w && !MODIFIERS.has(w)).join(' ');
const snippet = (text, a, b) => {
  const s = normalizeWs(text.slice(a, b));
  return s.length > 100 ? `${s.slice(0, 97)}...` : s;
};

function countParams(p) {
  if (!p.trim()) return 0;
  let depth = 0;
  let count = 1;
  for (const ch of p) {
    if ('<([{'.includes(ch)) depth++;
    else if ('>)]}'.includes(ch)) depth--;
    else if (ch === ',' && depth === 0) count++;
  }
  return count;
}

function makeMember(kind, cls, name, arity, header, paramsText, returnType) {
  const key = kind === 'field' ? `${cls}.#${name}` : `${cls}.${name}/${arity}`;
  return { kind, name, arity, key, header, paramsText, returnType };
}

/** Parses a member header (text before the body or the terminating ';'). Returns null when unsupported. */
function parseHeader(raw, cls, lang) {
  let h = stripAnnotations(raw);
  const eq = h.indexOf('=');
  if (eq >= 0) h = h.slice(0, eq); // field initializer: keep only the declaration
  h = normalizeWs(h);
  if (!h) return null;
  const p = h.indexOf('(');
  if (p < 0) {
    if (lang === 'hs' && h === 'main') return makeMember('method', cls, 'main', 1, h, '', 'void');
    const m = /^(.*?)([A-Za-z_]\w*)$/.exec(h);
    if (!m || !normalizeWs(stripModifiers(m[1]))) return null;
    return makeMember('field', cls, m[2], null, h, '', normalizeWs(stripModifiers(m[1])));
  }
  const close = h.lastIndexOf(')');
  if (close < p) return null;
  const before = h.slice(0, p).trim();
  const paramsText = h.slice(p + 1, close).trim();
  const nm = /([A-Za-z_]\w*)$/.exec(before);
  if (!nm) return null;
  const name = nm[1];
  const typePart = normalizeWs(stripModifiers(before.slice(0, before.length - name.length)));
  const arity = countParams(paramsText);
  if (!typePart) {
    if (name !== cls) return null; // not a constructor of this class
    return makeMember('ctor', cls, '<init>', arity, h, paramsText, '');
  }
  return makeMember('method', cls, name, arity, h, paramsText, typePart);
}

function addMember(out, text, cls, lang, headerRaw, start, end, hasBody, purpose = null) {
  // Constructors are native-only in this subset (HumanScript constructors are optional and later).
  const info = cls === null ? null : parseHeader(headerRaw, cls, lang);
  if (!info || info.kind === 'ctor') {
    out.unsupported.push({ cls, text: snippet(text, start, end) });
    return;
  }
  out.members.push({ ...info, className: cls, start, end, hasBody, text: text.slice(start, end), purpose });
}

/** Index of the ')' matching the '(' at open, in masked text; -1 when unbalanced before limit. */
function matchParen(m, open, limit) {
  let depth = 0;
  for (let k = open; k < limit; k++) {
    if (m[k] === '(') depth++;
    else if (m[k] === ')') {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/**
 * Parses a purpose statement at index k (HumanScript only). Returns { text, start, end } or null.
 * purpose("...") and purpose { ... } both carry the text as written; the quotes are removed.
 */
function parsePurposeAt(text, m, k, limit) {
  const head = /^purpose\s*([({])/.exec(m.slice(k, Math.min(limit, k + 40)));
  if (!head) return null;
  const open = k + head[0].length - 1;
  if (head[1] === '(') {
    const close = matchParen(m, open, limit);
    if (close < 0) return null;
    let body = text.slice(open + 1, close).trim();
    if (body.length >= 2 && body[0] === '"' && body[body.length - 1] === '"') body = body.slice(1, -1);
    let end = close + 1;
    if (m[end] === ';') end++;
    return { text: normalizeWs(body), start: k, end };
  }
  const close = matchClose(m, open);
  if (close < 0 || close >= limit) return null;
  return { text: normalizeWs(text.slice(open + 1, close)), start: k, end: close + 1 };
}

/** Purpose that is the first statement of a function body (HumanScript only). */
function leadingPurpose(text, m, open, close) {
  let k = open + 1;
  while (k < close && /\s/.test(m[k])) k++;
  return parsePurposeAt(text, m, k, close);
}

function scanRegion(text, m, from, to, cls, depth, lang, out) {
  let i = from;
  while (i < to) {
    while (i < to && (/\s/.test(m[i]) || m[i] === ';')) i++;
    if (i >= to) break;
    const start = i;
    if (lang === 'hs' && cls !== null) {
      const pur = parsePurposeAt(text, m, start, to);
      if (pur) {
        out.purposes.push({ cls, ...pur });
        i = pur.end;
        continue;
      }
    }
    let paren = 0;
    let j = i;
    let term = null;
    while (j < to) {
      const ch = m[j];
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (paren <= 0 && (ch === ';' || ch === '{' || ch === '}')) {
        term = ch;
        break;
      }
      j++;
    }
    if (term === null) {
      out.unsupported.push({ cls, text: snippet(text, start, to) });
      break;
    }
    if (term === '}') {
      out.unsupported.push({ cls, text: snippet(text, start, j) });
      i = j + 1;
      continue;
    }
    const headerRaw = m.slice(start, j);
    if (term === ';') {
      if (!/^\s*(import|package)\b/.test(headerRaw)) addMember(out, text, cls, lang, headerRaw, start, j + 1, false);
      i = j + 1;
      continue;
    }
    // term === '{'
    const close = matchClose(m, j);
    if (close < 0 || close >= to) {
      out.unsupported.push({ cls, text: snippet(text, start, to) });
      break;
    }
    const hdr = normalizeWs(stripAnnotations(headerRaw));
    if (hdr.includes('=')) {
      // Field initializer with a block (e.g. anonymous class or lambda): the declaration ends at the next ';'.
      let k = close + 1;
      while (k < to && m[k] !== ';') k++;
      if (k >= to) {
        out.unsupported.push({ cls, text: snippet(text, start, to) });
        break;
      }
      addMember(out, text, cls, lang, headerRaw, start, k + 1, false);
      i = k + 1;
      continue;
    }
    const typeMatch = /\b(class|interface|enum|record)\s+([A-Za-z_]\w*)/.exec(hdr);
    if (typeMatch) {
      if (cls !== null || !['class', 'interface'].includes(typeMatch[1])) {
        // Nested types and enums/records are native-only in this subset.
        out.unsupported.push({ cls, text: snippet(text, start, close + 1) });
      } else {
        out.types.push({ kind: typeMatch[1], name: typeMatch[2], start, end: close + 1, bodyOpen: j, bodyClose: close });
        scanRegion(text, m, j + 1, close, typeMatch[2], depth + 1, lang, out);
      }
      i = close + 1;
      continue;
    }
    const bodyPurpose = lang === 'hs' ? leadingPurpose(text, m, j, close) : null;
    addMember(out, text, cls, lang, headerRaw, start, close + 1, true, bodyPurpose);
    i = close + 1;
  }
}

/** Scans one source text. lang is 'java' or 'hs'. */
function scanSource(text, lang) {
  const m = mask(text);
  const out = { types: [], members: [], unsupported: [], purposes: [] };
  scanRegion(text, m, 0, text.length, null, 0, lang, out);
  for (const t of out.types) {
    const found = out.purposes.find((p) => p.cls === t.name);
    t.purpose = found ? { text: found.text, start: found.start, end: found.end } : null;
  }
  return out;
}

/**
 * Scans [{file, text}] entries into a side index: files, types (by class name), members (by key).
 * opts.collect=true records duplicate declarations in `errors` instead of throwing (used by the language server).
 */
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
    const scan = scanSource(text, lang);
    files.set(file, { text, scan });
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
      members.set(mem.key, { ...mem, file, hash: sha256(normalizeWs(mem.text)) });
    }
    for (const u of scan.unsupported) unsupported.push({ ...u, file });
  }
  return { files, types, members, unsupported, errors };
}

/** True when braces balance (comments and literals ignored). */
function isBalanced(text) {
  let depth = 0;
  for (const ch of mask(text)) {
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

module.exports = { mask, matchClose, scanSource, scanTexts, isBalanced, stripAnnotations, stripModifiers, countParams };
