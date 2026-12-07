'use strict';

const path = require('path');
const { makeMember, mask, matchParen, snippet } = require('./brace');

/** Script classes with named bases, and single-line func declarations. */
function scanGDScript(text, file, splitParams) {
  const lines = mask(text).split('\n');
  const original = text.split('\n');
  const out = { types: [], members: [], unsupported: [], purposes: [] };
  const owner = path.basename(file, '.gd');
  const offsets = [];
  let off = 0;
  for (const line of lines) {
    offsets.push(off);
    off += line.length + 1;
  }
  const clean = lines.map((line) => line.replace(/#.*$/, '').trimEnd());
  const type = { kind: 'class', name: owner, parents: [], abstract: false, start: 0,
    end: text.length, bodyOpen: 0, bodyClose: text.length, insertAt: text.length,
    before: '\n\n', after: '\n', indent: '', purpose: null };
  let pendingAbstract = -1;
  for (let i = 0; i < clean.length; i++) {
    let header = clean[i];
    if (!header || /^\s/.test(header)) continue;
    const nativeOnly = () => out.unsupported.push({ cls: type.name, text: snippet(text, offsets[i], offsets[i] + lines[i].length) });
    if (header === '@abstract') {
      pendingAbstract = i;
      continue;
    }
    const abstract = pendingAbstract >= 0 || header.startsWith('@abstract ');
    const from = pendingAbstract >= 0 ? pendingAbstract : i;
    pendingAbstract = -1;
    header = header.replace(/^@abstract\s+/, '');
    const name = /^class_name\s+(\w+)(?:\s+extends\s+(\w+))?$/.exec(header);
    const base = /^extends\s+(\w+)$/.exec(header);
    if (name || base) {
      if (name) type.name = name[1];
      const parent = base?.[1] || name?.[2];
      if (parent) type.parents = [parent];
      type.abstract ||= abstract;
      type.bodyOpen = offsets[i] + original[i].length;
      continue;
    }
    if (/^(class_name|extends)\b/.test(header)) type.unsupportedHierarchy = true;
    const method = /^(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/.exec(header);
    if (!method || method[1] === '_init') {
      nativeOnly();
      continue;
    }
    const open = header.indexOf('(');
    const close = matchParen(header, open);
    const suffix = close >= 0 && /^(?:\s*->\s*([\w.\[\], ]+?))?\s*([:;])?$/.exec(header.slice(close + 1));
    if (!suffix || (suffix[2] === ':') === abstract) {
      nativeOnly();
      continue;
    }
    const params = header.slice(open + 1, close);
    const parsed = splitParams(params).map((p) => /^\s*(\w+)(?:\s*:\s*([^=]+?))?\s*(?:=[\s\S]*)?$/.exec(p));
    if (parsed.some((p) => !p)) {
      nativeOnly();
      continue;
    }
    const hsParams = parsed.map((p) => `${p[2]?.trim() || 'Any'} ${p[1]}`).join(', ');
    const ret = suffix[1] || 'Any';
    const hsHeader = `${abstract ? 'abstract ' : ''}${ret} ${method[1]}(${hsParams})`;
    const info = makeMember('method', type.name, method[1], parsed.length, header.replace(/[:;]$/, ''), params, ret, hsHeader);
    let last = i;
    if (!abstract) {
      for (let j = i + 1; j < lines.length; j++) {
        if (!clean[j]) continue;
        if (!/^\s/.test(clean[j])) break;
        last = j;
      }
    }
    const start = offsets[from];
    const end = offsets[last] + original[last].length;
    out.members.push({ ...info, className: type.name, abstract, start, end, declarationEnd: offsets[i] + clean[i].length,
      hasBody: !abstract, text: text.slice(start, end), purpose: null });
    i = last;
  }
  type.hsHeader = `${type.abstract ? 'abstract ' : ''}class ${type.name}` + (type.parents.length ? ` extends ${type.parents[0]}` : '');
  out.types.push(type);
  return out;
}

module.exports = { scanGDScript };
