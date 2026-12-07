'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** Error with the CLI exit code it maps to (see spec/11-cli-and-api.md). */
class Diag extends Error {
  constructor(exitCode, message) {
    super(message);
    this.exitCode = exitCode;
  }
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hashFile = (abs) => sha256(fs.readFileSync(abs));
const normalizeWs = (s) => s.replace(/\s+/g, ' ').trim();
const posix = (p) => p.split(path.sep).join('/');

function exists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

/** Recursively lists files under absDir whose name ends with ext, as sorted posix paths relative to absDir. */
function listFiles(absDir, ext, { flat = false } = {}) {
  const out = [];
  if (!exists(absDir) || !fs.lstatSync(absDir).isDirectory()) return out;
  const walk = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const abs = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory() && !flat) walk(abs, r);
      else if (ent.isFile() && ent.name.endsWith(ext)) out.push(r);
    }
  };
  walk(absDir, '');
  return out;
}

/** Writes via a temp file in the same directory, then renames (atomic on one filesystem). */
function writeAtomic(abs, content) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.hs-tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, abs);
}

/** Creates a new file; fails with EEXIST instead of overwriting. */
function writeNew(abs, content) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, { encoding: 'utf8', flag: 'wx' });
}

// Placeholder text written by hs init for anything a person has not reviewed yet (Vietnamese or English).
const PLACEHOLDER_RE = /CHƯA XÁC NHẬN|UNREVIEWED/;

module.exports = { PLACEHOLDER_RE, Diag, sha256, hashFile, normalizeWs, posix, exists, listFiles, writeAtomic, writeNew };
