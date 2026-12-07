'use strict';

// Three-way synchronization between the HumanScript side (a, human/) and the native side (b, src/).
// Baseline = accepted hash per member on each side (.human/baseline.json).
//   changed side  | other side | result
//   none          | none       | no-op
//   human only    |            | a2b: render into native
//   native only   |            | b2a: render into HumanScript
//   both          |            | conflict, publication stops
// Preview writes nothing. Apply requires the plan id shown by preview, recomputes and compares the
// plan, checks the native build on a staged copy, verifies file hashes (CAS), journals, then writes.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Diag, sha256, hashFile, exists, writeAtomic, listFiles } = require('./util');
const { scanTexts, scanSource, isBalanced } = require('./scan');
const { readSide, mirrorFile, shellText, readProjectContext } = require('./project');
const { renderMember } = require('./providers');

const MODE_ALIASES = {
  a2b: 'a2b', 'a->b': 'a2b', 'a>b': 'a2b',
  b2a: 'b2a', 'b->a': 'b2a', 'b>a': 'b2a',
  both: 'both', 'a<>b': 'both', 'a<->b': 'both', 'a><b': 'both', 'a<=>b': 'both',
};

function parseMode(text) {
  const mode = MODE_ALIASES[String(text || '').toLowerCase()];
  if (!mode) throw new Diag(64, `unknown sync direction '${text}': use a2b (a->b), b2a (b->a) or both (a<>b). Quote a>b in the shell.`);
  return mode;
}

const baselinePath = (root) => path.join(root, '.human', 'baseline.json');

function loadBaseline(root) {
  const p = baselinePath(root);
  if (!exists(p)) throw new Diag(3, 'no accepted baseline (.human/baseline.json): run hs init first');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function saveBaseline(root, baseline) {
  writeAtomic(baselinePath(root), `${JSON.stringify(baseline, null, 2)}\n`);
}

function scanBoth(root, cfg) {
  return {
    H: scanTexts(readSide(root, cfg.human, '.hs'), 'hs'),
    N: scanTexts(readSide(root, cfg.src, '.java'), 'java'),
  };
}

/** Compares the current scans with the baseline and returns the plan. */
function computePlan(root, cfg, mode, allowDelete) {
  const base = loadBaseline(root);
  const scans = scanBoth(root, cfg);
  const { H, N } = scans;
  const keys = [...new Set([...Object.keys(base.H), ...Object.keys(base.N), ...H.members.keys(), ...N.members.keys()])].sort();

  const ops = [];
  for (const key of keys) {
    const hm = H.members.get(key) || null;
    const nm = N.members.get(key) || null;
    const hb = base.H[key] ? base.H[key].hash : null;
    const nb = base.N[key] ? base.N[key].hash : null;
    const hCh = (hm ? hm.hash : null) !== hb;
    const nCh = (nm ? nm.hash : null) !== nb;
    if (!hCh && !nCh) continue;
    if (hCh && nCh) {
      ops.push({
        key, dir: 'both', action: 'conflict',
        reason: 'changed on both sides since the accepted baseline; choose one side and re-run',
        sourceFile: null, targetFile: null,
        human: (hm && hm.file) || (base.H[key] && base.H[key].file) || null,
        native: (nm && nm.file) || (base.N[key] && base.N[key].file) || null,
      });
      continue;
    }
    const op = planChange(hCh ? 'H' : 'N', key, { H, N, allowDelete, cfg });
    if (op) ops.push(op);
  }

  for (const op of ops) {
    if (op.action === 'conflict') continue;
    if (mode === 'a2b' && op.dir === 'b2a') {
      op.action = 'blocked';
      op.reason = 'native-side change is not overwritten in a2b (FORWARD) mode; use b2a or both to take it';
    }
    if (mode === 'b2a' && op.dir === 'a2b') {
      op.action = 'blocked';
      op.reason = 'human-side change is not applied in b2a mode; use a2b or both to apply it';
    }
  }

  const fileSet = new Set();
  for (const op of ops) {
    for (const f of [op.sourceFile, op.targetFile, op.human, op.native]) if (f) fileSet.add(f);
  }
  const fileHashes = {};
  for (const f of [...fileSet].sort()) {
    const abs = path.join(root, f);
    fileHashes[f] = exists(abs) ? hashFile(abs) : null;
  }
  const id = sha256(JSON.stringify({ mode, ops, fileHashes })).slice(0, 16);
  return { id, mode, ops, fileHashes, scans, base };
}

/** Plans one change. changed is 'H' (human side changed) or 'N' (native side changed). */
function planChange(changed, key, ctx) {
  const { H, N, allowDelete, cfg } = ctx;
  const S = changed === 'H' ? H : N;
  const D = changed === 'H' ? N : H;
  const dir = changed === 'H' ? 'a2b' : 'b2a';
  const sourceLang = changed === 'H' ? 'hs' : 'java';
  const targetLang = changed === 'H' ? 'java' : 'hs';
  const sideName = changed === 'H' ? 'human' : 'native';
  const sm = S.members.get(key) || null;
  const dm = D.members.get(key) || null;

  if (!sm) {
    if (!dm) return null;
    return {
      key, dir, sourceLang, targetLang,
      action: allowDelete ? 'delete' : 'blocked',
      reason: allowDelete
        ? `${sideName} side removed this member; the other side will drop it`
        : `${sideName} side removed this member; re-run with --allow-delete to delete it on the other side`,
      sourceFile: null, targetFile: dm.file, targetKind: dm.kind,
      targetStart: dm.start, targetEnd: dm.end, targetText: dm.text,
      human: changed === 'H' ? null : dm.file, native: changed === 'H' ? dm.file : null,
    };
  }

  const base = {
    key, dir, sourceLang, targetLang,
    sourceFile: sm.file, sourceKind: sm.kind, sourceText: sm.text, className: sm.className,
    purpose: sm.purpose ? sm.purpose.text : null,
    human: changed === 'H' ? sm.file : (dm ? dm.file : null),
    native: changed === 'H' ? (dm ? dm.file : null) : sm.file,
  };
  if (dm) {
    return {
      ...base, action: 'render',
      targetFile: dm.file, targetKind: dm.kind, targetText: dm.text,
      targetStart: dm.start, targetEnd: dm.end, insertAt: null,
    };
  }
  const cls = D.types.get(sm.className);
  if (cls) {
    return {
      ...base, action: 'render',
      targetFile: cls.file, targetKind: null, targetText: null,
      targetStart: null, targetEnd: null, insertAt: cls.bodyClose,
    };
  }
  // The class does not exist on the other side: create its file with an empty shell, then add the member.
  const newFile = mirrorFile(cfg, sm.file, changed);
  if (D.files.has(newFile)) {
    return {
      ...base, action: 'blocked', targetFile: newFile, targetText: null,
      reason: `${newFile} exists but does not declare class ${sm.className}; add the class there first`,
    };
  }
  const srcType = S.types.get(sm.className);
  const createText = shellText(cfg, newFile, changed === 'H' ? 'N' : 'H', srcType ? srcType.kind : 'class', sm.className);
  return {
    ...base, action: 'render',
    targetFile: newFile, targetKind: null, targetText: null,
    targetStart: null, targetEnd: null, insertAt: createText.lastIndexOf('}'),
    createFile: true, createText,
  };
}

function formatPlan(plan, includeTexts) {
  const lines = [`Plan ${plan.id} (mode ${plan.mode})`];
  if (plan.ops.length === 0) {
    lines.push('  no changes: human and native match the accepted baseline');
    return lines.join('\n');
  }
  for (const op of plan.ops) {
    const where = op.dir === 'both' ? `${op.human || '-'} | ${op.native || '-'}` : `${op.sourceFile || '-'} -> ${op.targetFile || '-'}${op.createFile ? ' (new file)' : ''}`;
    lines.push(`  ${op.action.padEnd(8)} ${op.dir.padEnd(4)} ${op.key}  ${where}`);
    if (op.reason) lines.push(`           ${op.reason}`);
    if (includeTexts && op.action === 'render' && op.sourceText) {
      lines.push(`           source: ${op.sourceText.split('\n')[0].trim()}`);
    }
  }
  const counts = {};
  for (const op of plan.ops) counts[op.action] = (counts[op.action] || 0) + 1;
  lines.push(`  summary: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  return lines.join('\n');
}

/** Checks that the candidate is exactly one member with the expected key and kind, in the target language. */
function validateCandidate(member, key, kind, lang) {
  const wrapped = `class __HsWrap {\n${member}\n}`;
  const scan = scanSource(wrapped, lang);
  if (scan.unsupported.length || scan.members.length !== 1) {
    throw new Diag(2, 'GEN001 candidate must contain exactly one supported member');
  }
  const got = scan.members[0];
  const tail = (k) => k.slice(k.indexOf('.') + 1);
  if (tail(got.key) !== tail(key)) throw new Diag(2, `GEN001 candidate is ${tail(got.key)}, expected ${tail(key)}`);
  if (got.kind !== kind) throw new Diag(2, `GEN001 candidate is a ${got.kind}, expected a ${kind}`);
  return member.trim();
}

/**
 * Re-indents a member to `indent`. Continuation lines are dedented by their common indentation first.
 * With prefixFirst=false (replacing an existing member) the first line keeps the original indentation.
 */
function reindent(member, indent, prefixFirst = false) {
  const lines = member.trim().split('\n');
  const rest = lines.slice(1).filter((l) => l.trim());
  const common = rest.length ? Math.min(...rest.map((l) => /^ */.exec(l)[0].length)) : 0;
  const first = prefixFirst ? `${indent}${lines[0].trim()}` : lines[0];
  return [first, ...lines.slice(1).map((l) => (l.trim() ? `${indent}${l.slice(common)}` : ''))].join('\n');
}

/** Indentation of the line where a member starts (leading whitespace only). */
function indentAt(text, start) {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, start))[0];
}

function verifyNativeBuild(root, cfg, planId, newTexts) {
  if (cfg.build !== 'javac') throw new Diag(6, `native validation for build '${cfg.build}' is not supported yet (only javac)`);
  const stage = path.join(root, '.human', 'stage', planId);
  fs.rmSync(stage, { recursive: true, force: true });
  for (const rel of listFiles(path.join(root, cfg.src), '.java')) {
    const to = path.join(stage, cfg.src, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, cfg.src, rel), to);
  }
  for (const [file, text] of newTexts) {
    if (!file.endsWith('.java')) continue;
    writeAtomic(path.join(stage, file), text);
  }
  const classes = path.join(stage, 'classes');
  fs.mkdirSync(classes, { recursive: true });
  const sources = listFiles(path.join(stage, cfg.src), '.java').map((r) => path.join(stage, cfg.src, r));
  const compile = spawnSync('javac', ['-g', '-d', classes, ...sources], { encoding: 'utf8' });
  if (compile.error) throw new Diag(7, `javac could not run: ${compile.error.message}`);
  if (compile.status !== 0) {
    throw new Diag(4, `native build failed; accepted files unchanged\n${compile.stderr.trim()}`);
  }
  if (cfg.main) {
    const run = spawnSync('java', ['-cp', classes, cfg.main], { encoding: 'utf8', timeout: 120000 });
    if (run.status !== 0) {
      throw new Diag(4, `native test (java ${cfg.main}) failed; accepted files unchanged\n${(run.stderr || run.stdout).trim()}`);
    }
  }
  fs.rmSync(stage, { recursive: true, force: true });
}

function writeMaps(root, H, N) {
  const maps = {};
  for (const [key, h] of H.members) {
    const n = N.members.get(key);
    if (n) maps[key] = { human: h.file, native: n.file };
  }
  writeAtomic(path.join(root, '.human', 'maps.json'), `${JSON.stringify(maps, null, 2)}\n`);
}

/** Applies a confirmed plan. Throws Diag with the CLI exit code on any refusal. */
function applyPlan(root, cfg, mode, opts) {
  const plan = computePlan(root, cfg, mode, opts.allowDelete);
  if (!opts.planId || opts.planId !== plan.id) {
    throw new Diag(3, `plan is ${plan.id}, not ${opts.planId || '(none)'}: the plan changed since preview, or it was not confirmed. Run preview again and apply with --plan ${plan.id}`);
  }
  if (plan.ops.some((o) => o.action === 'conflict')) throw new Diag(3, 'conflicts present: resolve them before applying (no last-write-wins)');
  if (plan.ops.some((o) => o.action === 'blocked')) throw new Diag(5, 'blocked operations present; nothing was written (see preview)');
  const work = plan.ops.filter((o) => o.action === 'render' || o.action === 'delete');
  if (work.length === 0) return { plan, applied: 0 };
  if (work.some((o) => o.action === 'render') && !opts.provider) {
    throw new Diag(6, 'rendering needs an agent: pass --provider claude|codex|agy');
  }

  // Current text of every file in the plan scan (positions in ops refer to these texts).
  const projectContext = readProjectContext(root);
  const texts = new Map();
  for (const side of [plan.scans.H, plan.scans.N]) for (const [f, v] of side.files) texts.set(f, v.text);

  // New class files start from their shell text, so insertions land inside the class body.
  for (const op of work) {
    if (op.createFile && !texts.has(op.targetFile)) texts.set(op.targetFile, op.createText);
  }

  // 1. Render candidates and collect edits per file (positions come from the plan scan).
  const edits = new Map();
  const addEdit = (file, e) => {
    if (!edits.has(file)) edits.set(file, []);
    edits.get(file).push(e);
  };
  for (const op of work) {
    if (op.action === 'delete') {
      addEdit(op.targetFile, { start: op.targetStart, end: op.targetEnd, text: '' });
      continue;
    }
    const req = {
      dir: op.dir, key: op.key, kind: op.sourceKind, sourceText: op.sourceText,
      targetText: op.targetText, context: projectContext, purpose: op.purpose,
    };
    const result = renderMember(opts.provider, req);
    if (result.member === null) throw new Diag(2, `GEN001 provider declined ${op.key}: ${result.notes.join('; ') || 'no reason given'}`);
    const member = validateCandidate(result.member, op.key, op.sourceKind, op.targetLang);
    if (op.targetText !== null) {
      const fileText = texts.get(op.targetFile);
      const indent = indentAt(fileText, op.targetStart);
      addEdit(op.targetFile, { start: op.targetStart, end: op.targetEnd, text: reindent(member, indent) });
    } else {
      addEdit(op.targetFile, { start: op.insertAt, end: op.insertAt, text: `\n${reindent(member, '    ', true)}\n` });
    }
  }

  // 2. Build the new text of every touched file; overlapping edits are refused.
  const newTexts = new Map();
  for (const [file, list] of edits) {
    // Merge insertions at the same position in the order they were produced.
    const merged = [];
    for (const e of list) {
      const same = merged.find((x) => x.start === e.start && x.end === e.end);
      if (same) same.text += e.text;
      else merged.push({ ...e });
    }
    merged.sort((a, b) => b.start - a.start);
    let text = texts.get(file);
    let limit = Infinity;
    for (const e of merged) {
      if (e.end > limit) throw new Diag(2, `GEN001 overlapping edits in ${file}; nothing written`);
      text = text.slice(0, e.start) + e.text + text.slice(e.end);
      limit = e.start;
    }
    if (!isBalanced(text)) throw new Diag(2, `GEN001 ${file}: candidate breaks brace balance; nothing written`);
    newTexts.set(file, text);
  }

  // 3. Native build and tests on a staged copy before anything is written.
  if ([...newTexts.keys()].some((f) => f.endsWith('.java'))) {
    verifyNativeBuild(root, cfg, plan.id, newTexts);
  }

  // 4. Compare-and-swap: every file must still match the hash recorded at preview.
  for (const [file, before] of Object.entries(plan.fileHashes)) {
    const abs = path.join(root, file);
    const now = exists(abs) ? hashFile(abs) : null;
    if (now !== before) throw new Diag(3, `stale: ${file} changed since preview; nothing written. Run preview again`);
  }

  // 5. Journal with backups, then write each file atomically; roll back on failure.
  const txid = `${new Date().toISOString().replace(/[:.]/g, '-')}-${plan.id}`;
  const txDir = path.join(root, '.human', 'journal', txid);
  const entries = [];
  for (const [file, text] of newTexts) {
    const abs = path.join(root, file);
    const existed = exists(abs);
    if (existed) {
      const bk = path.join(txDir, 'backup', file);
      fs.mkdirSync(path.dirname(bk), { recursive: true });
      fs.copyFileSync(abs, bk);
    }
    entries.push({ file, existed, before: existed ? plan.fileHashes[file] : null, after: sha256(text) });
  }
  const journal = { txid, planId: plan.id, mode, state: 'committing', files: entries };
  const writeJournal = () => writeAtomic(path.join(txDir, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);
  writeJournal();

  const written = [];
  try {
    for (const [file, text] of newTexts) {
      writeAtomic(path.join(root, file), text);
      written.push(file);
    }
  } catch (e) {
    for (const f of written.reverse()) {
      const ent = entries.find((x) => x.file === f);
      if (ent.existed) fs.copyFileSync(path.join(txDir, 'backup', f), path.join(root, f));
    }
    journal.state = 'rolled-back';
    writeJournal();
    throw new Diag(7, `write failed and was rolled back: ${e.message}`);
  }

  // 6. Update the baseline last, from a fresh scan of what is now on disk.
  const fresh = scanBoth(root, cfg);
  const baseline = loadBaseline(root);
  for (const op of work) {
    const h = fresh.H.members.get(op.key);
    const n = fresh.N.members.get(op.key);
    if (h) baseline.H[op.key] = { file: h.file, hash: h.hash };
    else delete baseline.H[op.key];
    if (n) baseline.N[op.key] = { file: n.file, hash: n.hash };
    else delete baseline.N[op.key];
  }
  saveBaseline(root, baseline);
  writeMaps(root, fresh.H, fresh.N);
  journal.state = 'accepted';
  writeJournal();
  return { plan, applied: work.length, txid };
}

/** Preview-only entry point (no agent calls, no writes). */
function previewPlan(root, cfg, mode, opts) {
  return computePlan(root, cfg, mode, opts.allowDelete);
}

module.exports = {
  parseMode, computePlan, formatPlan, applyPlan, previewPlan, validateCandidate, reindent,
  saveBaseline, loadBaseline, scanBoth, writeMaps,
};
