'use strict';

// Project index shared by the CLI and the language server: both sides scanned from disk, with
// optional in-memory overrides (unsaved editor buffers) keyed by project-relative posix path.

const fs = require('fs');
const path = require('path');
const { exists, posix } = require('./util');
const { loadProject, readSide } = require('./project');
const { scanTexts, alignHumanToNative } = require('./scan');

function withOverrides(entries, relDir, overrides) {
  const out = entries.map((e) => (overrides.has(e.file) ? { file: e.file, text: overrides.get(e.file) } : e));
  const seen = new Set(out.map((e) => e.file));
  for (const [file, text] of overrides) {
    if (file.startsWith(`${relDir}/`) && !seen.has(file)) out.push({ file, text });
  }
  return out;
}

/** Scans both sides. Throws Diag when the manifest is missing or unsupported. */
function buildIndex(root, overrides = new Map()) {
  const cfg = loadProject(root);
  const N = scanTexts(withOverrides(readSide(root, cfg.src, cfg.ext), cfg.src, overrides), cfg.language, { collect: true });
  const H = alignHumanToNative(scanTexts(withOverrides(readSide(root, cfg.human, '.hs'), cfg.human, overrides), 'hs', { collect: true }), N, cfg.language, { collect: true });
  const baselinePath = path.join(root, '.human', 'baseline.json');
  const baseline = exists(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : null;
  return { root, cfg, H, N, baseline };
}

/**
 * Sync status of one member compared with the accepted baseline.
 * Returns 'no-baseline' | 'synced' | 'changed-human' | 'changed-native' | 'changed-both' | 'new' | 'removed'.
 */
function memberStatus(index, key) {
  if (!index.baseline) return 'no-baseline';
  const hm = index.H.members.get(key);
  const nm = index.N.members.get(key);
  const hb = index.baseline.H[key] ? index.baseline.H[key].hash : null;
  const nb = index.baseline.N[key] ? index.baseline.N[key].hash : null;
  const hCh = (hm ? hm.hash : null) !== hb;
  const nCh = (nm ? nm.hash : null) !== nb;
  if (!hCh && !nCh) return 'synced';
  if (hCh && nCh) return 'changed-both';
  if (hCh) return hm && !nm && !hb ? 'new' : hm ? 'changed-human' : 'removed';
  return nm && !hm && !nb ? 'new' : nm ? 'changed-native' : 'removed';
}

module.exports = { buildIndex, memberStatus, posix };
