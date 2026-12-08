'use strict';

// hs run: the one command to run a HumanScript project from a terminal or from Claude Code.
// 1. Check for changes (no AI, no tokens): compare both sides with the accepted baseline.
// 2. With autosync enabled or a provider supplied for this run, apply pending HumanScript changes
//    before running. A conflict or failed sync stops execution.
// 3. Native build and run with the project's language adapter (javac, node, python3, cargo).
// HumanScript itself is never executed.

const fs = require('fs');
const path = require('path');
const { Diag, posix, exists } = require('./util');
const { checkRelPath, loadProject, mirrorFile, safeProjectPath } = require('./project');
const { PROVIDERS } = require('./providers');
const { isJvmProject } = require('./langs/jvm-project');
const { langFor } = require('./langs');
const { syncForward } = require('./sync-settings');
const { previewPlan } = require('./sync');

const RUN_USAGE = `Usage: hs run [file] [--provider NAME] [--no-sync] [--dir PATH] [-- program args...]
  hs run                  with autosync: true, sync if needed before running the manifest main
  hs run <file>           same, then run the native counterpart of human/X.hs (or src/X.<ext>)
  --provider NAME         authorize a sync with this agent for this run only
  --no-verify             skip the second agent check that each translation matches its description
  --allow-project-build   allow the reviewed Maven or Gradle build and tests to run offline
  --no-sync               run the current native code without checking HumanScript changes
  --require-current       stop if the native source and HumanScript need sync before running
Change checks run locally. If a sync is requested and there are no HumanScript changes, no agent is called.
Languages: Java, JavaScript, TypeScript, Python, Rust, GDScript, C#, Swift (set by 'language' in human.manage).
Swift apps with an SDK or framework are type-checked. Use Xcode to build and launch them.
FastAPI and LangChain projects are syntax-checked. Run them in their native Python environment.
Exit codes: 0 ok, 2 bad target, 3 conflict, 4 native build or program failed, 5 blocked, 6 provider needed.
`;

function parseRunArgs(argv) {
  const opts = { file: null, dir: '.', programArgs: [], provider: null, noSync: false, noVerify: false };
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
    } else if (a === '--allow-project-build') {
      opts.allowProjectBuild = true;
    } else if (a === '--no-verify') {
      opts.noVerify = true;
    } else if (a === '--no-sync') {
      opts.noSync = true;
    } else if (a === '--require-current') {
      opts.requireCurrent = true;
    } else if (a.startsWith('-')) {
      throw new Diag(64, `unknown option ${a}`);
    } else if (opts.file === null) {
      opts.file = a;
    } else {
      throw new Diag(64, `unexpected argument ${a}`);
    }
  }
  if (opts.noSync && opts.requireCurrent) throw new Diag(64, 'use either --no-sync or --require-current');
  return opts;
}

/**
 * Resolves the argument to a native file (project-relative, may be null for a bare class name) and a name.
 * Without an argument the manifest main is used.
 */
function resolveTarget(cfg, file) {
  const lang = langFor(cfg.language);
  if (file === null) {
    if (!cfg.main) throw new Diag(64, 'no main in human.manage: give a file, e.g. hs run human/Main.hs');
    const stem = lang.id === 'java' ? cfg.main.replace(/\./g, '/') : cfg.main;
    checkRelPath(stem, 'main');
    return { rel: posix(path.join(cfg.src, stem + cfg.ext)), name: cfg.main };
  }
  const norm = checkRelPath(file, 'run target');
  let rel;
  if (norm.startsWith(`${cfg.human}/`) && norm.endsWith('.hs')) {
    rel = mirrorFile(cfg, norm, 'H');
  } else if ((cfg.src === '.' ? !norm.includes('/') : norm.startsWith(`${cfg.src}/`)) && norm.endsWith(cfg.ext)) {
    rel = norm;
  } else if (lang.id === 'java' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(norm)) {
    return { rel: null, name: norm };
  } else {
    throw new Diag(64, `${file} is not under ${cfg.human}/ or ${cfg.src}/ (with a ${cfg.ext} file)`);
  }
  return { rel, name: path.basename(rel, cfg.ext) };
}

function runCommand(argv, out, err, root = process.cwd()) {
  const opts = parseRunArgs(argv);
  const base = path.resolve(root, opts.dir);
  const cfg = loadProject(base);
  const lang = langFor(cfg.language);
  lang.checkBuild?.(base, cfg, opts);
  const validateOnly = isJvmProject(cfg) || lang.validateOnly?.(cfg);
  if (validateOnly && opts.programArgs.length) throw new Diag(64, 'this project is validated by hs run; pass application arguments through the native launcher');
  const target = validateOnly && opts.file === null ? { rel: null } : resolveTarget(cfg, opts.file);
  const shouldSync = !opts.noSync && (cfg.autosync || opts.provider !== null);
  const native = target.rel && safeProjectPath(base, target.rel);
  if (native && !exists(native) && !(shouldSync && exists(safeProjectPath(base, mirrorFile(cfg, target.rel, 'N'))))) {
    throw new Diag(2, `native counterpart ${target.rel} does not exist`);
  }
  if (shouldSync) syncForward(base, cfg, opts, out, validateOnly ? 'validating' : 'running');
  if (opts.requireCurrent) {
    const pending = previewPlan(base, cfg, 'a2b', {}).ops.filter((op) => op.action !== 'accept');
    if (pending.length) {
      const details = pending.map((op) => `${op.key} (${op.reason || op.action})`).join('\n  ');
      throw new Diag(3, `Sync HumanScript before running. Nothing was run.\n  ${details}`);
    }
  }
  if (native && !exists(native)) throw new Diag(2, `native counterpart ${target.rel} does not exist; check hs sync for unmapped changes`);
  if (!shouldSync && !opts.noSync) out.write('autosync is off in human.manage; use hs sync to synchronize manually\n');

  const outDir = safeProjectPath(base, '.human/run');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const built = lang.build(base, cfg, outDir);
  if (built.status !== 0) {
    err.write(`${built.output}\n`);
    throw new Diag(4, `native build failed (${lang.label}); nothing was run`);
  }
  out.write(`built ${lang.label} with ${cfg.build} (${cfg.src}/) ${built.note || ''}\n`.replace(/ \n$/, '\n'));

  if (isJvmProject(cfg)) {
    if (built.output) out.write(`${built.output}\n`);
    if (cfg.framework === 'Spring Boot') {
      const launcher = cfg.build === 'maven' ? 'mvn spring-boot:run' : 'gradle bootRun';
      out.write(`Native build check passed. Launch the Spring Boot app from IntelliJ or with ${launcher}.\n`);
    }
    return 0;
  }
  if (validateOnly) {
    if (lang.id === 'python') {
      const uv = exists(path.join(base, 'uv.lock')) ? 'uv run ' : '';
      const fastapi = cfg.asgiEntry || cfg.framework.split(', ').includes('fastapi');
      const launcher = fastapi
        ? `Launch in the project environment with ${uv}fastapi dev${cfg.asgiEntry ? ` --entrypoint ${cfg.asgiEntry}` : ''}.`
        : 'Use the project environment and its documented entry point to run the workflow.';
      out.write(`Python syntax check passed. ${launcher}\n`);
    } else {
      out.write(`Swift type check passed${cfg.swiftSdk ? ` (${cfg.swiftSdk})` : ''}. Use the native project tools to build and launch the app.\n`);
    }
    return 0;
  }
  // Java runs a class and needs a main method; the other languages run the file, or the whole crate.
  if (lang.id === 'java') {
    const srcPath = path.join(base, target.rel || cfg.src, ...(target.rel ? [] : [target.name.replace(/\./g, '/') + cfg.ext]));
    if (!exists(srcPath) || !/\bstatic\s+void\s+main\s*\(/.test(fs.readFileSync(srcPath, 'utf8'))) {
      out.write(`class ${target.name} has no main method; compile only.\n`);
      return 0;
    }
  }
  const runResult = target.rel && lang.id !== 'rust'
    ? lang.runFile(base, cfg, outDir, target.rel, opts.programArgs)
    : lang.runMain(base, cfg, outDir, opts.programArgs);
  if (runResult.status === 127) throw new Diag(7, runResult.output);
  out.write(runResult.raw ? runResult.raw.stdout || '' : '');
  err.write(runResult.raw ? runResult.raw.stderr || '' : '');
  if (lang.id === 'rust') out.write('note: Rust runs the crate binary (src/main.rs); the file argument does not select it.\n');
  if (lang.id === 'csharp') out.write('note: C# runs the project entry point; the file argument does not select it.\n');
  return runResult.status;
}

module.exports = { runCommand, parseRunArgs, resolveTarget, RUN_USAGE };
