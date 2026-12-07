'use strict';

// Registry of native-language adapters. Manifest `language:` values map to an adapter by name or alias.

const path = require('path');
const { Diag } = require('../util');
const { ADAPTERS, hsAdapter } = require('./adapters');

const BY_NAME = new Map();
for (const a of ADAPTERS) {
  for (const n of a.names) BY_NAME.set(n.toLowerCase(), a);
  BY_NAME.set(a.id, a);
}

/** Adapter for a manifest language name (case-insensitive). Throws Diag for unsupported languages. */
function langFor(name) {
  const a = BY_NAME.get(String(name || '').toLowerCase());
  if (!a) {
    throw new Diag(6, `unsupported module language '${name}': supported: ${supportedNames().join(', ')}`);
  }
  return a;
}

/** Adapter that owns a native file (by extension), or null. */
function langForFile(file) {
  const ext = path.extname(file);
  return ADAPTERS.find((a) => a.ext === ext) || null;
}

/** Adapter for a scan mode: 'hs' is HumanScript itself; anything else is a native language id. */
function scanner(mode) {
  if (mode === 'hs') return hsAdapter;
  const a = ADAPTERS.find((x) => x.id === mode);
  if (!a) throw new Diag(6, `no scanner for '${mode}'`);
  return a;
}

function supportedNames() {
  return ADAPTERS.map((a) => a.label);
}

module.exports = { ADAPTERS, langFor, langForFile, scanner, supportedNames, hsAdapter };
