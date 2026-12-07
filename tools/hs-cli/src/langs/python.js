'use strict';

// Python scanner. Python blocks are indentation-based, so this scanner works on lines instead of braces.
// Classes are containers (members are `def` methods at the class body level). Top-level `def`
// functions belong to the file container (named after the file stem). Anything else is unsupported.

const path = require('path');
const { normalizeWs } = require('../util');
const { makeMember, snippet } = require('./brace');

const PY_KEYWORD_STARTS = /^(import|from)\b/;

/** Splits at commas outside brackets. */
function splitParams(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Header of a def line: text before the colon that ends it (the colon after the parameter list). */
function defHeader(line) {
  const t = line.trim();
  const close = t.lastIndexOf(')');
  const colon = t.indexOf(':', Math.max(close, 0));
  return normalizeWs(colon >= 0 ? t.slice(0, colon) : t);
}

/** Reads `def name(params) -> ret` into a member. Constructors (__init__) are native-only. */
function parseDef(line, owner, inClass) {
  const h = defHeader(line);
  const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(h);
  if (!m) return null;
  const name = m[1];
  if (name === '__init__') return null;
  const p = h.indexOf('(');
  const close = h.lastIndexOf(')');
  if (close < p) return null;
  const paramsText = h.slice(p + 1, close).trim();
  const parts = splitParams(paramsText);
  if (inClass && parts.length && /^(self|cls)\b/.test(parts[0])) parts.shift();
  const after = h.slice(close + 1).trim();
  const ret = after.startsWith('->') ? after.slice(2).trim() || 'Any' : 'Any';
  const hsParams = parts.map((x) => x.replace(/\s*=.*$/, '').trim()).join(', ');
  return makeMember('method', owner, name, parts.length, h, paramsText, ret, `${ret} ${name}(${hsParams})`);
}

function scanPython(text, file = '') {
  const lines = text.split('\n');
  const starts = [];
  let off = 0;
  for (const l of lines) {
    starts.push(off);
    off += l.length + 1;
  }
  const indentOf = (l) => /^[ \t]*/.exec(l)[0].length;
  const skipLine = (l) => l.trim() === '' || l.trim().startsWith('#');
  const endOf = (j) => starts[j] + lines[j].length;
  /** Index of the last non-blank line of the block that starts at line i (same or deeper indentation). */
  const blockLast = (i) => {
    const ind = indentOf(lines[i]);
    let last = i;
    for (let j = i + 1; j < lines.length; j++) {
      if (skipLine(lines[j])) continue;
      if (indentOf(lines[j]) > ind) last = j;
      else break;
    }
    return last;
  };

  const out = { types: [], members: [], unsupported: [], purposes: [] };
  const stem = file ? path.basename(file, '.py') : null;
  let hasTopLevelMember = false;

  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (skipLine(l) || indentOf(l) > 0) {
      i++;
      continue;
    }
    const t = l.trim();
    if (PY_KEYWORD_STARTS.test(t) || t === 'pass' || t.startsWith('@')) {
      i++;
      continue;
    }
    const cm = /^class\s+([A-Za-z_]\w*)\s*(\([^)]*\))?\s*:/.exec(t);
    if (cm) {
      const name = cm[1];
      const last = blockLast(i);
      const insertAt = endOf(last);
      if (!out.types.some((x) => x.name === name)) {
        out.types.push({
          kind: 'class', name, start: starts[i], end: insertAt, bodyOpen: -1, bodyClose: insertAt,
          insertAt, before: '\n\n', after: '\n', indent: '    ', purpose: null,
        });
      }
      let k = i + 1;
      let bodyIndent = null;
      while (k <= last) {
        if (skipLine(lines[k])) {
          k++;
          continue;
        }
        const bi = indentOf(lines[k]);
        if (bodyIndent === null) bodyIndent = bi;
        const bt = lines[k].trim();
        if (bi !== bodyIndent || bt.startsWith('@') || bt === 'pass') {
          k++;
          continue;
        }
        const bl = blockLast(k);
        const memberStart = starts[k] + bi;
        if (/^(async\s+)?def\s/.test(bt)) {
          const member = parseDef(bt, name, true);
          if (member) {
            out.members.push({
              ...member, className: name, start: memberStart, end: endOf(bl), hasBody: true,
              text: text.slice(memberStart, endOf(bl)), purpose: null,
            });
          } else {
            out.unsupported.push({ cls: name, text: snippet(text, memberStart, endOf(bl)) });
          }
        } else {
          out.unsupported.push({ cls: name, text: snippet(text, memberStart, endOf(bl)) });
        }
        k = bl + 1;
      }
      i = last + 1;
      continue;
    }
    const last = blockLast(i);
    if (/^(async\s+)?def\s/.test(t)) {
      const member = stem ? parseDef(t, stem, false) : null;
      if (member) {
        hasTopLevelMember = true;
        out.members.push({
          ...member, className: stem, start: starts[i], end: endOf(last), hasBody: true,
          text: text.slice(starts[i], endOf(last)), purpose: null,
        });
      } else {
        out.unsupported.push({ cls: null, text: snippet(text, starts[i], endOf(last)) });
      }
      i = last + 1;
      continue;
    }
    out.unsupported.push({ cls: null, text: snippet(text, starts[i], endOf(last)) });
    i = last + 1;
  }

  if (stem && hasTopLevelMember) {
    out.types.push({
      kind: 'module', name: stem, start: 0, end: text.length, bodyOpen: -1, bodyClose: text.length,
      insertAt: text.length, before: '\n\n', after: '\n', indent: '', purpose: null,
    });
  }
  return out;
}

/** Wraps one member in a class so it can be scanned on its own. */
function pythonWrap(member) {
  const body = member.split('\n').map((l) => (l.trim() ? `    ${l}` : l)).join('\n');
  return `class __HsWrap:\n${body}\n`;
}

/** New class file on the native side: a class with a body placeholder that members are inserted into. */
function pythonShell(name) {
  return `class ${name}:\n    pass\n`;
}

module.exports = { scanPython, pythonWrap, pythonShell };
