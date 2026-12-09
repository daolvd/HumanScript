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
const { Diag, sha256, hashFile, exists, writeAtomic, writeNew, posix } = require('./util');
const { scanTexts, scanSource, isBalanced, isUnreviewed, snakeToCamel, alignHumanToNative } = require('./scan');
const { readSide, mirrorFile, readProjectContext, nativeFiles, safeProjectPath, loadProject } = require('./project');
const { langFor, scanner } = require('./langs');
const { lowerElseArrows } = require('./langs/hs-branches');
const { nativeContext } = require('./native-context');
const { codeGraphLookup } = require('./codegraph');
const { isJvmProject } = require('./langs/jvm-project');
const { renderMany, verifyMany, AgentUnavailable } = require('./providers');
const { hasHierarchy, hierarchyIndex, hierarchyIssues } = require('./hierarchy');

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
  const N = scanTexts(readSide(root, cfg.src, cfg.ext), cfg.language);
  const H = alignHumanToNative(scanTexts(readSide(root, cfg.human, '.hs'), 'hs'), N, cfg.language);
  return { H, N };
}

function isInitialScaffold(member) {
  if (!member?.hasBody || member.kind !== 'method') return false;
  const { key, text } = member;
  const lines = text.trim().split('\n').map((line) => line.trim());
  if (!lines.shift().endsWith('{') || lines.pop() !== '}') return false;
  // hs init previously included an optional placeholder purpose before the body.
  if ([`purpose("CHƯA XÁC NHẬN: mục đích của ${key}.")`, `purpose("UNREVIEWED: purpose of ${key}.")`].includes(lines[0])) lines.shift();
  return lines.length === 1 && [
    `CHƯA XÁC NHẬN: mô tả hành vi quan sát được của ${key}.`,
    `UNREVIEWED: describe the observed behavior of ${key}.`,
  ].includes(lines[0]);
}

/** Compares the current scans with the baseline and returns the plan. */
function computePlan(root, cfg, mode, options = {}) {
  const o = typeof options === 'boolean' ? { allowDelete: options } : options;
  const allowDelete = Boolean(o.allowDelete);
  if (o.adopt && mode !== 'b2a') throw new Diag(64, '--adopt requires hs sync b2a');
  if (o.prefer && o.prefer !== 'human' && o.prefer !== 'native') throw new Diag(64, `--prefer must be human or native, not '${o.prefer}'`);
  if (!cfg.allowedModes.includes(mode)) {
    throw new Diag(6, `hs sync ${mode} is not allowed: human.manage sync is ${cfg.sync}, which allows ${cfg.allowedModes.join(', ')}`);
  }
  const base = loadBaseline(root);
  const scans = scanBoth(root, cfg);
  const { H, N } = scans;
  const keys = [...new Set([...Object.keys(base.H), ...Object.keys(base.N), ...H.members.keys(), ...N.members.keys()])].sort();

  const ops = hierarchyIssues(H, N, cfg.language).map(({ name, h, n, reason }) => ({
    key: name, dir: 'both', action: 'blocked', reason, human: h?.file, native: n?.file, hierarchy: true,
  }));
  const currentHierarchy = { H: hierarchyIndex(H), N: hierarchyIndex(N) };
  const baseHierarchy = base.hierarchy || { H: {}, N: {} };
  const hierarchyNames = new Set([
    ...Object.keys(baseHierarchy.H), ...Object.keys(baseHierarchy.N),
    ...Object.keys(currentHierarchy.H), ...Object.keys(currentHierarchy.N),
  ]);
  for (const name of [...hierarchyNames].sort()) {
    if (ops.some((o) => o.key === name) || N.types.get(name)?.unsupportedHierarchy) continue;
    const changed = ['H', 'N'].some((side) => JSON.stringify(baseHierarchy[side][name]) !== JSON.stringify(currentHierarchy[side][name]));
    if (!changed) continue;
    ops.push({
      key: name, dir: 'both', action: 'accept', hierarchy: true, checkNative: true,
      reason: 'matching declarations on both sides; validate native before accepting the hierarchy',
      human: H.types.get(name)?.file || baseHierarchy.H[name]?.file,
      native: N.types.get(name)?.file || baseHierarchy.N[name]?.file,
    });
  }
  for (const key of keys) {
    const hm = H.members.get(key) || null;
    const nm = N.members.get(key) || null;
    const hbE = base.H[key] || null;
    const nbE = base.N[key] || null;
    const hCh = (hm ? hm.hash : null) !== (hbE ? hbE.hash : null);
    const nCh = (nm ? nm.hash : null) !== (nbE ? nbE.hash : null);
    if (o.adopt && !hCh && !nCh && nm?.hasBody && isInitialScaffold(hm)) {
      const op = planChange('N', key, { H, N, allowDelete, cfg });
      if (op.action === 'render') {
        op.adopt = true;
        op.checkNative = true;
        op.reason = 'initial adoption of an untouched HumanScript skeleton';
      }
      ops.push(op);
      continue;
    }
    if (!hCh && !nCh) continue;
    if (!hm && !nm) {
      ops.push({
        key, dir: 'both', action: 'accept', checkNative: Boolean(nbE),
        reason: 'removed on both sides; the baseline entry is dropped',
        sourceFile: null, targetFile: null, human: null, native: null,
      });
      continue;
    }
    // Only comments or the purpose statement changed: behavior is the same, so no agent call is needed.
    const hMeta = hCh && hm && hbE && hbE.logic && hbE.logic === hm.logic;
    const nMeta = nCh && nm && nbE && nbE.logic && nbE.logic === nm.logic;
    if ((!hCh || hMeta) && (!nCh || nMeta)) {
      ops.push({
        key, dir: hCh && nCh ? 'both' : hCh ? 'a2b' : 'b2a', action: 'accept',
        reason: 'only comments or the purpose changed; the baseline is updated without an agent call',
        sourceFile: hCh ? hm.file : nm.file, targetFile: null,
        human: hm ? hm.file : null, native: nm ? nm.file : null,
      });
      continue;
    }
    const hReal = hCh && !hMeta;
    const nReal = nCh && !nMeta;
    if (hm?.abstract || nm?.abstract) {
      const normalizeSignature = (m) => m?.hsHeader.replace(/\b(?:public|protected|private|internal|abstract|override)\s+/g, '');
      const matching = hm?.abstract && nm?.abstract && !hm.hasBody && !nm.hasBody
        && normalizeSignature(hm) === normalizeSignature(nm);
      ops.push({
        key, dir: 'both', action: matching ? 'accept' : 'blocked', checkNative: matching,
        reason: matching ? 'matching abstract declarations; validate native without an agent'
          : 'TGT001 edit the matching abstract declaration on both sides before syncing',
        human: hm?.file, native: nm?.file,
      });
      continue;
    }
    // One side removed the member and --prefer names the side that still has it: write it back.
    const restore = (o.prefer === 'human' && hm && !nm && nbE) || (o.prefer === 'native' && nm && !hm && hbE);
    if (restore && !(hReal && nReal)) {
      const op = planChange(o.prefer === 'human' ? 'H' : 'N', key, { H, N, allowDelete, cfg });
      if (op.action === 'render') op.reason = `removed on the other side; --prefer ${o.prefer} writes it back`;
      ops.push(op);
      continue;
    }
    if (hReal && nReal && o.prefer) {
      const op = planChange(o.prefer === 'human' ? 'H' : 'N', key, { H, N, allowDelete, cfg });
      if (op) {
        op.reason = `conflict: both sides changed; --prefer ${o.prefer} keeps the ${o.prefer} side`;
        ops.push(op);
      }
      continue;
    }
    if (hReal && nReal) {
      ops.push({
        key, dir: 'both', action: 'conflict',
        reason: 'changed on both sides since the accepted baseline; choose one side and re-run',
        sourceFile: null, targetFile: null,
        human: (hm && hm.file) || (base.H[key] && base.H[key].file) || null,
        native: (nm && nm.file) || (base.N[key] && base.N[key].file) || null,
      });
      continue;
    }
    const op = planChange(hReal ? 'H' : 'N', key, { H, N, allowDelete, cfg });
    if (op) ops.push(op);
  }

  for (const op of ops) {
    if (op.action !== 'render' && op.action !== 'delete') continue;
    if (op.action === 'render' && op.dir === 'a2b' && H.members.has(op.key) && isUnreviewed(H.members.get(op.key))) {
      op.action = 'blocked';
      op.reason = 'unreviewed: this HumanScript member still has a CHƯA XÁC NHẬN / UNREVIEWED line in its body; write the real text first. Nothing is sent to the agent.';
      continue;
    }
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
    for (const f of [op.sourceFile, op.targetFile, op.human, op.native, op.extraEdit && op.extraEdit.file]) if (f) fileSet.add(f);
  }
  if (ops.some((op) => op.checkNative || (['render', 'delete'].includes(op.action) && op.dir === 'a2b'))) {
    const lang = langFor(cfg.language);
    for (const f of [...H.files.keys(), ...N.files.keys(), ...lang.projectFiles, ...(lang.nativeProjectFiles?.(root, cfg) || [])]) fileSet.add(f);
  }
  if (ops.some((op) => op.action === 'render')) {
    fileSet.add('project.context.md');
    for (const file of N.files.keys()) fileSet.add(file);
  }
  if (ops.length) fileSet.add('human.manage');
  const fileHashes = {};
  for (const f of [...fileSet].sort()) {
    const abs = safeProjectPath(root, f);
    const snapshot = H.files.get(f) || N.files.get(f);
    if (snapshot) fileHashes[f] = sha256(snapshot.text);
    else if (f === 'human.manage' && cfg.manifestHash) fileHashes[f] = cfg.manifestHash;
    else fileHashes[f] = exists(abs) ? hashFile(abs) : null;
  }
  const id = sha256(JSON.stringify({ mode, ops, fileHashes })).slice(0, 16);
  return { id, mode, ops, fileHashes, scans, base, adopt: Boolean(o.adopt) };
}

/** Plans one change. changed is 'H' (human side changed) or 'N' (native side changed). */
function planChange(changed, key, ctx) {
  const { H, N, allowDelete, cfg } = ctx;
  const S = changed === 'H' ? H : N;
  const D = changed === 'H' ? N : H;
  const dir = changed === 'H' ? 'a2b' : 'b2a';
  const sourceLang = changed === 'H' ? 'hs' : cfg.language;
  const targetLang = changed === 'H' ? cfg.language : 'hs';
  const sideName = changed === 'H' ? 'human' : 'native';
  const sm = S.members.get(key) || null;
  const dm = D.members.get(key) || null;
  const owner = sm?.className || dm?.className;
  if (S.types.get(owner)?.unsupportedHierarchy || D.types.get(owner)?.unsupportedHierarchy) {
    return { key, dir, action: 'blocked', reason: `TGT001 ${owner} uses a base declaration outside the ${cfg.language} adapter subset`,
      human: H.members.get(key)?.file, native: N.members.get(key)?.file };
  }
  const checkNative = sm?.override || dm?.override || hasHierarchy(S.types.get(owner)) || hasHierarchy(D.types.get(owner));

  if (!sm) {
    if (!dm) return null;
    return {
      key, dir, sourceLang, targetLang, checkNative,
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
    key, dir, sourceLang, targetLang, checkNative,
    sourceFile: sm.file, sourceKind: sm.kind, sourceText: sm.text, className: sm.className,
    purpose: sm.purpose ? sm.purpose.text : null,
    requireOverride: (changed === 'N' && sm.override)
      || (changed === 'H' && (dm?.override || sm.override) && ['java', 'csharp', 'swift'].includes(cfg.language)),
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
      targetStart: null, targetEnd: null,
      insertAt: cls.insertAt, insertBefore: cls.before, insertAfter: cls.after, insertIndent: cls.indent,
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
  const kind = srcType ? srcType.kind : 'class';
  let createText;
  let extraEdit = null;
  if (changed === 'H') {
    const adapter = langFor(cfg.language);
    if (!adapter.canCreateFile) {
      return {
        ...base, action: 'blocked', targetFile: newFile, targetText: null,
        reason: `${cfg.language} cannot create ${newFile} automatically; create it with class ${sm.className} yourself, then re-run`,
      };
    }
    createText = adapter.shell(sm.className, kind, { relDir: posix(path.dirname(path.relative(cfg.src, newFile))) });
    if (adapter.moduleDecl) {
      const decl = adapter.moduleDecl(cfg, newFile, D.files);
      if (decl && decl.blocked) return { ...base, action: 'blocked', targetFile: newFile, targetText: null, reason: decl.blocked };
      extraEdit = decl;
    }
  } else {
    createText = `${kind === 'interface' ? 'interface' : 'class'} ${sm.className} {\n}\n`;
  }
  const probe = scanSource(createText, targetLang, newFile).types.find((t) => t.name === sm.className);
  if (!probe) {
    return {
      ...base, action: 'blocked', targetFile: newFile, targetText: null,
      reason: `could not create class ${sm.className} in ${newFile}`,
    };
  }
  return {
    ...base, action: 'render',
    targetFile: newFile, targetKind: null, targetText: null,
    targetStart: null, targetEnd: null,
    insertAt: probe.insertAt, insertBefore: probe.before, insertAfter: probe.after, insertIndent: probe.indent,
    createFile: true, createText, extraEdit,
  };
}

function formatPlan(plan, includeTexts) {
  const lines = [`Plan ${plan.id} (mode ${plan.mode})`];
  if (plan.adopt) {
    const { N } = plan.scans;
    const bodies = [...N.members.values()].filter((m) => m.kind === 'method' && m.hasBody).length;
    const nativeOnly = new Map();
    for (const entry of [...N.unsupported, ...[...N.types.values()].filter((t) => t.unsupportedHierarchy)]) {
      nativeOnly.set(entry.file, (nativeOnly.get(entry.file) || 0) + 1);
    }
    lines.push(`  adoption scan: ${N.files.size} source files, ${bodies} recognized function bodies`);
    for (const [file, count] of nativeOnly) lines.push(`  native-only entries in ${file}: ${count}`);
  }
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
function validateCandidate(member, key, kind, lang, requireOverride = false, expectedHeader = null, nativeLang = lang) {
  if (lang === 'python' && !/^(?:async\s+)?def\s/.test(member.trimStart())) {
    throw new Diag(2, `GEN001 candidate for ${key} must start with its Python function declaration`);
  }
  const wrapped = scanner(lang).wrap(member);
  const scan = scanSource(wrapped, lang);
  if (scan.errors?.length) throw new Diag(2, `GEN001 candidate for ${key}: ${scan.errors[0].message}`);
  if (scan.unsupported.length || scan.members.length !== 1) {
    throw new Diag(2, 'GEN001 candidate must contain exactly one supported member');
  }
  const got = scan.members[0];
  if (lang === 'python' && wrapped.slice(got.end).trim()) {
    throw new Diag(2, `GEN001 candidate for ${key} must end with its Python function body`);
  }
  const tail = (k) => k.slice(k.indexOf('.') + 1);
  const expectedTail = tail(key);
  const sameTail = tail(got.key) === expectedTail
    || (lang === 'hs' && nativeLang === 'rust' && got.kind === 'method'
      && tail(got.key) === `${snakeToCamel(expectedTail.split('/')[0])}/${got.arity}`);
  if (!sameTail) throw new Diag(2, `GEN001 candidate is ${tail(got.key)}, expected ${expectedTail}`);
  if (got.kind !== kind) throw new Diag(2, `GEN001 candidate is a ${got.kind}, expected a ${kind}`);
  if (requireOverride && !got.override) throw new Diag(2, `GEN001 candidate for ${key} must preserve override`);
  const candidateHeader = lang === 'python' ? got.text.split('\n', 1)[0].trim() : got.header;
  const extraRustText = lang === 'rust' && got.text !== member.trim();
  if (expectedHeader && (candidateHeader !== expectedHeader || extraRustText)) {
    throw new Diag(2, `GEN001 candidate for ${key} must preserve the existing ${scanner(lang).label} declaration`);
  }
  return member.trim();
}

/**
 * Re-indents a member to `indent`. Continuation lines are dedented by the first line's indentation first.
 * With prefixFirst=false (replacing an existing member) the first line keeps the original indentation.
 */
function reindent(member, indent, prefixFirst = false) {
  const lines = member.trim().split('\n');
  // Continuation lines are relative to the first line's own indentation (brace bodies, Python bodies alike).
  const common = /^ */.exec(member.trim().split('\n')[0])[0].length;
  const first = prefixFirst ? `${indent}${lines[0].trim()}` : lines[0];
  const cut = (l) => Math.min(common, /^ */.exec(l)[0].length);
  return [first, ...lines.slice(1).map((l) => (l.trim() ? `${indent}${l.slice(cut(l))}` : ''))].join('\n');
}

/** Indentation of the line where a member starts (leading whitespace only). */
function indentAt(text, start) {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, start))[0];
}

function verifyNativeBuild(root, cfg, planId, newTexts) {
  const lang = langFor(cfg.language);
  const stage = safeProjectPath(root, `.human/stage/${planId}`);
  fs.rmSync(stage, { recursive: true, force: true });
  for (const rel of nativeFiles(root, cfg.src, cfg.ext)) {
    const to = path.join(stage, cfg.src, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, cfg.src, rel), to);
  }
  for (const rel of [...lang.projectFiles, ...(lang.nativeProjectFiles?.(root, cfg) || [])]) {
    const source = safeProjectPath(root, rel);
    if (exists(source)) {
      const dest = path.join(stage, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest);
    }
  }
  lang.checkStage?.(stage);
  for (const [file, text] of newTexts) {
    if (!file.endsWith(cfg.ext)) continue;
    writeAtomic(path.join(stage, file), text);
  }
  const outDir = path.join(stage, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const built = lang.build(stage, cfg, outDir, { staged: true });
  if (built.status !== 0) {
    throw new Diag(4, `native build failed (${lang.label}); accepted files unchanged\n${built.output}`);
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

function checkAgentResults(results) {
  const errors = results.flatMap((r) => r.error ? [r.error] : []);
  const invalid = errors.find((e) => !e.unavailable);
  if (invalid) throw new Diag(invalid.code, invalid.message);
  if (errors.length) throw new AgentUnavailable(errors[0].message);
}

/** Applies a confirmed plan. Throws Diag with the CLI exit code on any refusal. */
function applyPlan(root, cfg, mode, opts) {
  const lock = safeProjectPath(root, '.human/stage/apply.lock');
  try {
    writeNew(lock, `${process.pid}\n`);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Diag(3, 'sync is locked by .human/stage/apply.lock. Retry when the recorded process finishes. If it crashed, confirm the PID is no longer running before removing the lock.');
  }
  try {
    return applyLocked(root, opts.automatic ? loadProject(root) : cfg, mode, opts);
  } finally {
    fs.unlinkSync(lock);
  }
}

function applyLocked(root, cfg, mode, opts) {
  const manifest = safeProjectPath(root, 'human.manage');
  if (!exists(manifest) || hashFile(manifest) !== cfg.manifestHash) {
    throw new Diag(3, 'stale: human.manage changed since preview. Run preview again');
  }
  const plan = computePlan(root, cfg, mode, opts);
  if (!opts.planId || opts.planId !== plan.id) {
    let hint = '';
    for (const other of opts.planId && !opts.adopt ? cfg.allowedModes : []) {
      if (other === mode) continue;
      try {
        if (computePlan(root, cfg, other, opts).id === opts.planId) hint = ` That id is the plan of mode ${other}: run hs sync ${other} --apply --plan ${opts.planId}.`;
      } catch (e) { /* ignore */ }
    }
    throw new Diag(3, `plan is ${plan.id}, not ${opts.planId || '(none)'}: the plan changed since preview, or it was not confirmed. Run preview again and apply with --plan ${plan.id}.${hint}`);
  }
  if (opts.automatic && (!cfg.autosync || plan.ops.some((op) => op.action !== 'accept' || op.checkNative))) {
    throw new Diag(5, 'auto sync is disabled or this plan requires review');
  }
  if (plan.ops.some((o) => o.action === 'conflict')) throw new Diag(3, 'conflicts present: resolve them before applying (no last-write-wins)');
  if (plan.ops.some((o) => o.action === 'blocked')) throw new Diag(5, 'blocked operations present; nothing was written (see preview)');
  const work = plan.ops.filter((o) => o.action === 'render' || o.action === 'delete');
  const accepts = plan.ops.filter((o) => o.action === 'accept');
  if (work.length === 0 && accepts.length === 0) return { plan, applied: 0, rendered: [] };
  const checkNative = plan.ops.some((o) => o.checkNative) || work.some((o) => o.dir === 'a2b');
  if (checkNative) {
    const lang = langFor(cfg.language);
    lang.checkBuild?.(root, cfg, opts);
    lang.checkStage?.(root);
  }
  if (work.some((o) => o.action === 'render') && !opts.provider) {
    throw new Diag(6, opts.config
      ? 'rendering needs a provider in human.manage'
      : 'rendering needs a provider: set provider in human.manage or pass --provider NAME');
  }

  // Current text of every file in the plan scan (positions in ops refer to these texts).
  const projectContext = work.some((op) => op.action === 'render') ? readProjectContext(root) : '';
  const texts = new Map();
  for (const side of [plan.scans.H, plan.scans.N]) for (const [f, v] of side.files) texts.set(f, v.text);

  // New class files start from their shell text, so insertions land inside the class body.
  for (const op of work) {
    if (op.createFile && !texts.has(op.targetFile)) texts.set(op.targetFile, op.createText);
  }
  const renders = work.filter((o) => o.action === 'render');
  const scanNative = plan.scans.N;
  const relatedSymbols = renders.length ? codeGraphLookup(root, cfg, scanNative) : undefined;
  const reqs = renders.map((op) => ({
    model: opts.model === undefined ? cfg.providerModels?.[opts.provider] : opts.model,
    dir: op.dir, key: op.key, kind: op.sourceKind,
    sourceText: op.dir === 'a2b' ? lowerElseArrows(plan.scans.H.members.get(op.key)) : op.sourceText,
    targetText: op.adopt ? null : op.targetText, context: projectContext, purpose: op.purpose,
    humanHeader: op.dir === 'b2a' && op.sourceKind === 'method'
      ? (plan.scans.H.members.get(op.key)?.humanKey ? plan.scans.H.members.get(op.key).header : scanNative.members.get(op.key).hsHeader)
      : null,
    className: op.className, native: nativeContext(cfg, scanNative, op, relatedSymbols?.(op)), ...promptLabels(cfg, op.dir),
  }));
  // Agents run in parallel; each result is checked before anything is written.
  const results = renders.length ? renderMany(opts.provider, reqs) : [];
  const candidates = new Map();
  renders.forEach((op, i) => {
    const r = results[i];
    if (r.error) return;
    if (r.member === null) throw new Diag(2, `GEN001 provider declined ${op.key}: ${r.notes.join('; ') || 'no reason given'}`);
    const preserve = scanner(op.targetLang).preserveSignature;
    const native = scanNative.members.get(op.key);
    const preserveRust = op.targetLang === 'rust' && native && native.hsHeader === plan.scans.H.members.get(op.key)?.header;
    const existing = op.dir === 'a2b' && (preserveRust || (typeof preserve === 'function' ? preserve(cfg) : preserve)) ? native : null;
    const canonicalHuman = op.dir === 'b2a' && (cfg.language === 'rust' || (op.adopt && cfg.language === 'java'));
    const header = canonicalHuman ? reqs[i].humanHeader
      : op.targetLang === 'python' ? existing?.text.split('\n', 1)[0].trim() : existing?.header;
    candidates.set(op, validateCandidate(r.member, op.key, op.sourceKind, op.targetLang, op.requireOverride, header, cfg.language));
  });
  checkAgentResults(results);
  // Check each translation against its source in a separate provider call.
  if (renders.length && opts.verify !== false) {
    const checks = verifyMany(opts.provider, renders.map((op, i) => ({ ...reqs[i], candidate: candidates.get(op) })));
    const bad = [];
    renders.forEach((op, i) => {
      const c = checks[i];
      if (!c.error && !c.match) bad.push(`${op.key}: ${c.issues.join('; ') || 'does not match its source'}`);
    });
    if (bad.length) {
      throw new Diag(2, `GEN002 the translation does not match its source; nothing written:\n  ${bad.join('\n  ')}\n`
        + 'Clarify the description or select a different model for the active provider.');
    }
    checkAgentResults(checks);
  }
  const rendered = [];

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
    const member = candidates.get(op);
    rendered.push({ key: op.key, dir: op.dir, file: op.targetFile, text: member });
    if (op.extraEdit) addEdit(op.extraEdit.file, { start: op.extraEdit.at, end: op.extraEdit.at, text: op.extraEdit.text });
    if (op.targetText !== null) {
      const fileText = texts.get(op.targetFile);
      const indent = indentAt(fileText, op.targetStart);
      addEdit(op.targetFile, { start: op.targetStart, end: op.targetEnd, text: reindent(member, indent) });
    } else {
      addEdit(op.targetFile, { start: op.insertAt, end: op.insertAt, text: `${op.insertBefore}${reindent(member, op.insertIndent, true)}${op.insertAfter}` });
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
    if (!isBalanced(text, file.endsWith('.hs') ? 'hs' : cfg.language)) {
      throw new Diag(2, `GEN001 ${file}: candidate is not structurally complete; nothing written`);
    }
    newTexts.set(file, text);
  }

  // 3. Native build and tests on a staged copy before anything is written.
  if (work.some((op) => op.checkNative)) {
    const scanCandidate = (side, lang) => {
      const files = new Map([...plan.scans[side].files].map(([file, value]) => [file, value.text]));
      for (const [file, text] of newTexts) if (file.endsWith(side === 'H' ? '.hs' : cfg.ext)) files.set(file, text);
      return scanTexts([...files].map(([file, text]) => ({ file, text })), lang);
    };
    const nextN = scanCandidate('N', cfg.language);
    const nextH = alignHumanToNative(scanCandidate('H', 'hs'), nextN, cfg.language);
    const issues = hierarchyIssues(nextH, nextN, cfg.language);
    if (issues.length) throw new Diag(2, `GEN001 ${issues[0].reason}; nothing written`);
  }
  if (checkNative) {
    verifyNativeBuild(root, cfg, plan.id, newTexts);
  }

  // 4. Compare-and-swap: every file must still match the hash recorded at preview.
  for (const [file, before] of Object.entries(plan.fileHashes)) {
    const abs = safeProjectPath(root, file);
    const now = exists(abs) ? hashFile(abs) : null;
    if (now !== before) throw new Diag(3, `stale: ${file} changed since preview; nothing written. Run preview again`);
  }

  if (isJvmProject(cfg) && checkNative) {
    const inputs = langFor(cfg.language).nativeProjectFiles(root, cfg);
    if (inputs.some((file) => !Object.hasOwn(plan.fileHashes, file))) {
      throw new Diag(3, 'stale: a native build input was added since preview; nothing written. Run preview again');
    }
  }

  // 5. Journal with backups, then write each file atomically; roll back on failure.
  let txid = null;
  if (newTexts.size) {
  txid = `${new Date().toISOString().replace(/[:.]/g, '-')}-${plan.id}`;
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
  journal.state = 'written';
  writeJournal();
  }

  // 6. Update the baseline last. On-save acceptance uses the snapshot that just passed the file checks.
  const fresh = opts.automatic ? plan.scans : scanBoth(root, cfg);
  const baseline = loadBaseline(root);
  for (const op of [...work, ...accepts]) {
    if (op.hierarchy) continue;
    const h = fresh.H.members.get(op.key);
    const n = fresh.N.members.get(op.key);
    if (h) baseline.H[op.key] = { file: h.file, hash: h.hash, logic: h.logic };
    else delete baseline.H[op.key];
    if (n) baseline.N[op.key] = { file: n.file, hash: n.hash, logic: n.logic };
    else delete baseline.N[op.key];
  }
  baseline.hierarchy = { H: hierarchyIndex(fresh.H), N: hierarchyIndex(fresh.N) };
  // Older baselines have no logic hash: fill it in for members that are unchanged.
  for (const [side, scan] of [['H', fresh.H], ['N', fresh.N]]) {
    for (const [k, e] of Object.entries(baseline[side])) {
      const m = scan.members.get(k);
      if (m && !e.logic && m.hash === e.hash) e.logic = m.logic;
    }
  }
  saveBaseline(root, baseline);
  writeMaps(root, fresh.H, fresh.N);
  if (txid) {
    const jf = path.join(root, '.human', 'journal', txid, 'journal.json');
    const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
    j.state = 'accepted';
    writeAtomic(jf, `${JSON.stringify(j, null, 2)}\n`);
  }
  return { plan, applied: work.length + accepts.length, txid, rendered };
}

/** Labels and style text for the agent prompt, for one direction. */
function promptLabels(cfg, dir) {
  if (dir === 'a2b') {
    const adapter = langFor(cfg.language);
    return { fromLabel: 'HumanScript (.hs)', toLabel: adapter.label, style: adapter.styleHint(), proseLanguage: cfg.proseLanguage };
  }
  return { fromLabel: langFor(cfg.language).label, toLabel: 'HumanScript (.hs)', style: null, proseLanguage: cfg.proseLanguage };
}

/** Preview-only entry point (no agent calls, no writes). */
function previewPlan(root, cfg, mode, opts) {
  return computePlan(root, cfg, mode, opts);
}

module.exports = {
  parseMode, computePlan, formatPlan, applyPlan, previewPlan, validateCandidate, reindent,
  saveBaseline, loadBaseline, scanBoth, writeMaps,
};
