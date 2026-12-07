'use strict';

// hs run: the one command to run a HumanScript project from a terminal or from Claude Code.
// 1. Check for changes (no AI, no tokens): compare both sides with the accepted baseline.
// 2. Conflicts stop the run. HumanScript changes are synced to native only with --provider,
//    using the same plan-id gate as `hs sync`. Without a provider the run stops, because
//    native code would be out of date.
// 3. Native build and run: the file's class is compiled with javac and its main is run.
// HumanScript itself is never executed.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Diag, listFiles, posix, exists } = require('./util');
const { loadProject, mirrorFile } = require('./project');
const { PROVIDERS } = require('./providers');
const sync = require('./sync');

const RUN_USAGE = `Usage: hs run [file] [--provider NAME] [--no-sync] [--dir PATH] [-- program args...]
  hs run                  check changes, sync if needed, then run the manifest main class
  hs run <file>           same, then run the class of human/X.hs (its src/X.java) or src/X.java
  --provider NAME         agent used to sync HumanScript changes into native code: claude, codex or agy
  --no-sync               run the current native code without checking HumanScript changes
Changes are checked first and cost nothing. With no HumanScript changes, the program runs directly.
Exit codes: 0 ok, 2 bad target, 3 conflict, 4 native build or program failed, 5 blocked, 6 provider needed.
`;

function parseRunArgs(argv) {
  const opts = { file: null, dir: '.', programArgs: [], provider: null, noSync: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      opts.programArgs = argv.slice(i + 1);
      break;
    }
    if (a === '--dir' || a === '--provider') {
      if (!argv[i + 1]) throw new Diag(64, `${a} needs a value`);
      const value = argv[++i];
      if (a === '--dir') opts.dir = value;
      else {
        if (!PROVIDERS.includes(value)) throw new Diag(64, `unknown provider '${value}' (use one of: ${PROVIDERS.join(', ')})`);
        opts.provider = value;
      }
    } else if (a === '--no-sync') {
      opts.noSync = true;
    } else if (a.startsWith('-')) {
      throw new Diag(64, `unknown option ${a}`);
    } else if (opts.file === null) {
      opts.file = a;
    } else {
      throw new Diag(64, `unexpected argument ${a}`);
    }
  }
  return opts;
}

/** Resolves the argument to a native .java path (project-relative) and a class name. */
function resolveTarget(cfg, file) {
  if (file === null) {
    if (!cfg.main) throw new Diag(64, 'no main class in human.manage: give a file, e.g. hs run human/Main.hs');
    return { rel: null, className: cfg.main };
  }
  const norm = posix(file).replace(/^\.\//, '');
  let javaRel;
  if (norm.startsWith(`${cfg.human}/`) && norm.endsWith('.hs')) {
    javaRel = mirrorFile(cfg, norm, 'H');
  } else if (norm.startsWith(`${cfg.src}/`) && norm.endsWith('.java')) {
    javaRel = norm;
  } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(norm)) {
    return { rel: null, className: norm };
  } else {
    throw new Diag(64, `${file} is not under ${cfg.human}/ or ${cfg.src}/`);
  }
  return { rel: javaRel, className: path.basename(javaRel, '.java') };
}

/**
 * Checks changes without calling any agent. Returns { ok } or throws. Writes what it found to out.
 * Human-side changes are applied only when a provider is given; the apply uses the previewed plan id.
 */
function syncBeforeRun(base, cfg, opts, out) {
  if (!exists(path.join(base, '.human', 'baseline.json'))) {
    out.write('no baseline (hs init not run): skipping the change check\n');
    return;
  }
  const both = sync.previewPlan(base, cfg, 'both', { allowDelete: false });
  const conflicts = both.ops.filter((o) => o.action === 'conflict');
  if (conflicts.length) {
    const keys = conflicts.map((o) => o.key).join(', ');
    throw new Diag(3, `conflict on ${keys}: both sides changed the same member. Nothing was run. Resolve it, then run again.`);
  }
  const nativeChanged = both.ops.filter((o) => o.dir === 'b2a');
  if (nativeChanged.length) {
    out.write(`warning: native changed since the last sync on ${nativeChanged.map((o) => o.key).join(', ')}; HumanScript is behind (hs sync b2a). Running the native code as it is.\n`);
  }

  const human = sync.previewPlan(base, cfg, 'a2b', { allowDelete: false });
  const pending = human.ops.filter((o) => o.dir === 'a2b');
  if (pending.length === 0) {
    out.write('no HumanScript changes: running the native code directly\n');
    return;
  }
  const blocked = pending.filter((o) => o.action === 'blocked');
  if (blocked.length) {
    throw new Diag(5, `blocked: ${blocked.map((o) => `${o.key} (${o.reason})`).join('; ')}`);
  }
  if (!opts.provider) {
    throw new Diag(6, `${pending.length} HumanScript change(s) not yet in native code (${pending.map((o) => o.key).join(', ')}). `
      + 'Syncing needs an agent: run hs run --provider claude (or /hs run in Claude Code). Nothing was run.');
  }
  out.write(`syncing ${pending.length} HumanScript change(s) to native with ${opts.provider}\n`);
  const result = sync.applyPlan(base, cfg, 'a2b', { provider: opts.provider, planId: human.id, allowDelete: false, dir: base });
  out.write(`synced: applied ${result.applied} operation(s); journal .human/journal/${result.txid}/journal.json\n`);
}

function runCommand(argv, out, err, root = process.cwd()) {
  const opts = parseRunArgs(argv);
  const base = path.resolve(root, opts.dir);
  const cfg = loadProject(base);
  const target = resolveTarget(cfg, opts.file);
  if (target.rel && !exists(path.join(base, target.rel))) {
    throw new Diag(2, `native counterpart ${target.rel} does not exist; run hs sync b2a or hs init`);
  }
  if (!opts.noSync) syncBeforeRun(base, cfg, opts, out);

  const classes = path.join(base, '.human', 'run', 'classes');
  fs.rmSync(classes, { recursive: true, force: true });
  fs.mkdirSync(classes, { recursive: true });
  const sources = listFiles(path.join(base, cfg.src), '.java').map((r) => path.join(base, cfg.src, r));
  const compile = spawnSync('javac', ['-g', '-d', classes, ...sources], { encoding: 'utf8' });
  if (compile.error) throw new Diag(7, `javac could not run: ${compile.error.message}`);
  if (compile.status !== 0) {
    err.write(compile.stderr);
    throw new Diag(4, 'native build failed; nothing was run');
  }
  out.write(`compiled ${sources.length} file(s) into .human/run/classes\n`);

  const classFile = path.join(classes, `${target.className}.class`);
  if (!exists(classFile)) throw new Diag(2, `class ${target.className} was not produced by javac`);
  const srcPath = target.rel ? path.join(base, target.rel) : path.join(base, cfg.src, `${target.className}.java`);
  if (!/\bstatic\s+void\s+main\s*\(/.test(fs.readFileSync(srcPath, 'utf8'))) {
    out.write(`class ${target.className} has no main method; compile only.\n`);
    return 0;
  }
  const run = spawnSync('java', ['-cp', classes, target.className, ...opts.programArgs], { encoding: 'utf8', timeout: 300000 });
  if (run.error) throw new Diag(7, `java could not run: ${run.error.message}`);
  out.write(run.stdout || '');
  err.write(run.stderr || '');
  return run.status === null ? 1 : run.status;
}

module.exports = { runCommand, parseRunArgs, resolveTarget, RUN_USAGE };
