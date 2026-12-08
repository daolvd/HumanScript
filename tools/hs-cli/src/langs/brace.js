'use strict';

// Generic brace-structured scanner. Used by every brace language (Java, JavaScript, C, C++, Rust, Go)
// and by HumanScript declarations. A language spec says what a container is, how a member header is
// read, which statements are skipped and how the text is preprocessed. The engine finds containers and
// members and records every statement it cannot classify as `unsupported` (native-only): nothing is
// dropped silently.
// Member key: `Class.name/arity` for methods and constructors, `Class.#name` for fields.

const { normalizeWs } = require('../util');

/** Same-length copy of text where comments and string/char literal contents are blanked (newlines kept). */
function mask(text, { slashComments = true } = {}) {
  const out = text.split('');
  const n = text.length;
  const blank = (a, b) => {
    for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (slashComments && c === '/' && d === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (slashComments && c === '/' && d === '*') {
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
    if (c === '"' || c === "'" || c === '`') {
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

/** Go-style automatic semicolons: a line that ends a statement gets ';' in the masked copy (same length). */
function insertSemicolons(m, continuation) {
  const arr = m.split('');
  let lineStart = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] !== '\n') continue;
    let k = i - 1;
    while (k >= 0 && (arr[k] === ' ' || arr[k] === '\t' || arr[k] === '\r')) k--;
    let nxt = i + 1;
    while (nxt < arr.length && /\s/.test(arr[nxt])) nxt++;
    if (k >= lineStart && (continuation ? /[\w)\]}"'`>?]/ : /[\w)\]}"'`]/).test(arr[k]) && arr[nxt] !== '{' && !continuation?.(m.slice(lineStart, i), m.slice(nxt, nxt + 10))) arr[i] = ';';
    lineStart = i + 1;
  }
  return arr.join('');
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

function matchParen(m, open, limit = m.length) {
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

const snippet = (text, a, b) => {
  const s = normalizeWs(text.slice(a, b));
  return s.length > 100 ? `${s.slice(0, 97)}...` : s;
};

/** Replaces every match of re with spaces (newlines kept), so offsets stay valid. */
function blankMatches(text, re) {
  return text.replace(re, (s) => s.replace(/[^\n]/g, ' '));
}

/**
 * Parses a HumanScript purpose statement at index k: purpose("...") or purpose { ... }.
 * Returns { text, start, end } or null. Only used for HumanScript text.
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

function makeMember(kind, cls, name, arity, header, paramsText, returnType, hsHeader = header) {
  const key = kind === 'field' ? `${cls}.#${name}` : `${cls}.${name}/${arity}`;
  return { kind, name, arity, key, header, hsHeader, paramsText, returnType };
}

/**
 * Scans brace-structured text with a language spec. The spec may define:
 *   preprocess(text)            same-length rewrite before masking (blank lines, keep offsets)
 *   insertSemicolons            true: newline ends a statement (Go, JavaScript)
 *   clean(header)               strip labels or attributes from a raw header
 *   skipStatement(header)       true: statement is an import/package/use line
 *   containerOf(header, cls)    {kind, name, eof?, indent?, before?, after?} | 'skip' | null
 *   parseMember(header, owner, ctx)  member info (with optional owner) or null when unsupported
 *   fileContainer(file)         name of the container for top-level functions, or null
 *   purposeStatements           true for HumanScript purpose(...) statements
 */
function scanBraces(text, spec, file = '') {
  const pre = spec.preprocess ? spec.preprocess(text) : text;
  let m = mask(pre);
  if (spec.insertSemicolons) m = insertSemicolons(m, spec.continuation);
  const out = { types: [], members: [], unsupported: [], purposes: [] };
  const fileName = spec.fileContainer ? spec.fileContainer(file) : null;
  const ctx = { text, m, spec, out, fileName };
  scanRegion(ctx, 0, text.length, null, 0);
  if (fileName && out.members.some((x) => x.className === fileName)) {
    out.types.push({
      kind: 'module', name: fileName, start: 0, end: text.length, bodyOpen: -1, bodyClose: text.length,
      insertAt: text.length, before: '\n', after: '\n', indent: '', purpose: null,
    });
  }
  for (const t of out.types) {
    const found = out.purposes.find((p) => p.cls === t.name);
    t.purpose = found ? { text: found.text, start: found.start, end: found.end } : null;
  }
  return out;
}

function addMember(ctx, headerRaw, start, end, hasBody, cls, purpose) {
  const { text, spec, out, fileName } = ctx;
  const owner0 = cls === null ? fileName : cls;
  const hdr = normalizeWs(spec.clean ? spec.clean(headerRaw) : headerRaw);
  const info = owner0 && hdr ? spec.parseMember(hdr, owner0, {
    topLevel: cls === null, hasBody, container: out.types.find((t) => t.name === cls),
    sourceHeader: text.slice(start, start + headerRaw.length),
  }) : null;
  if (!info) {
    out.unsupported.push({ cls, text: snippet(text, start, end) });
    return;
  }
  const owner = info.owner || owner0;
  out.members.push({ ...info, className: owner, start, end, hasBody, text: text.slice(start, end), purpose });
  if (hasBody && spec.scanBody) spec.scanBody(ctx, out.members.at(-1), start + headerRaw.length);
}

function scanRegion(ctx, from, to, cls, depth) {
  const { text, m, spec, out } = ctx;
  let i = from;
  while (i < to) {
    while (i < to && (/\s/.test(m[i]) || m[i] === ';')) i++;
    if (i >= to) break;
    const start = i;
    if (spec.purposeStatements && cls !== null) {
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
      if (spec.implicitStatementEnd) {
        const end = start + m.slice(start, to).trimEnd().length;
        addMember(ctx, m.slice(start, end), start, end, false, cls, null);
      } else {
        out.unsupported.push({ cls, text: snippet(text, start, to) });
      }
      break;
    }
    if (term === '}') {
      out.unsupported.push({ cls, text: snippet(text, start, j) });
      i = j + 1;
      continue;
    }
    const headerRaw = m.slice(start, j);
    if (term === ';') {
      if (!(spec.skipStatement && spec.skipStatement(normalizeWs(headerRaw)))) {
        addMember(ctx, headerRaw, start, j + 1, false, cls, null);
      }
      i = j + 1;
      continue;
    }
    // term === '{'
    const close = matchClose(m, j);
    if (close < 0 || close >= to) {
      out.unsupported.push({ cls, text: snippet(text, start, to) });
      break;
    }
    const hdr = normalizeWs(spec.clean ? spec.clean(headerRaw) : headerRaw);
    if (hdr.includes('=') && !spec.blockInitializersAreNativeOnly) {
      // Field initializer with a block (anonymous class, lambda, literal): the declaration ends at the next ';'.
      let k = close + 1;
      while (k < to && m[k] !== ';') k++;
      if (k >= to) {
        out.unsupported.push({ cls, text: snippet(text, start, to) });
        break;
      }
      addMember(ctx, headerRaw, start, k + 1, false, cls, null);
      i = k + 1;
      continue;
    }
    const container = spec.containerOf ? spec.containerOf(hdr, cls) : null;
    if (container === 'skip') {
      out.unsupported.push({ cls, text: snippet(text, start, close + 1) });
      i = close + 1;
      continue;
    }
    if (container === 'transparent') {
      scanRegion(ctx, j + 1, close, cls, depth + 1);
      i = close + 1;
      continue;
    }
    if (container) {
      if (!out.types.some((t) => t.name === container.name)) {
        out.types.push({
          ...container, start, end: close + 1, bodyOpen: j, bodyClose: close,
          insertAt: container.eof ? text.length : close,
          before: container.before ?? '\n', after: container.after ?? '\n', indent: container.indent ?? '    ',
          purpose: null,
        });
      }
      scanRegion(ctx, j + 1, close, container.name, depth + 1);
      i = close + 1;
      continue;
    }
    const purpose = spec.purposeStatements ? leadingPurpose(text, m, j, close) : null;
    addMember(ctx, headerRaw, start, close + 1, true, cls, purpose);
    i = close + 1;
  }
}

/** Brace balance of a text (masked: comments and literals do not count). */
function braceBalanced(text) {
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

module.exports = {
  mask, scanBraces, braceBalanced, makeMember, matchParen, matchClose, blankMatches, snippet,
  parsePurposeAt, leadingPurpose,
};
