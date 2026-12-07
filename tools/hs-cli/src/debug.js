'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { readSide, loadProject, safeProjectPath } = require('./project');
const { computePlan } = require('./sync');
const { isBalanced } = require('./scan');
const { Diag, PLACEHOLDER_RE, listFiles, sha256 } = require('./util');
const { mask } = require('./langs/brace');
const { readSteps } = require('./debug-steps');

const TARGETS = new Set(['java', 'rust', 'python', 'javascript', 'typescript', 'gdscript']);

function entryLine(source, member, language) {
  if (!member.hasBody || member.kind !== 'method') return null;
  const lines = (language === 'python' || language === 'gdscript' ? member.text : mask(member.text)).split('\n');
  const start = source.slice(0, member.start).split('\n').length;
  if (lines.length < 2) return null;
  if (language === 'python' || language === 'gdscript') {
    if (!/:\s*(?:#.*)?$/.test(lines[0])) return null;
  } else {
    const brace = lines.findIndex((line) => line.includes('{'));
    if (brace < 0 || !/\)[^{}]*\{\s*$/.test(lines.slice(0, brace + 1).join(' ').trim())) return null;
    lines.splice(0, brace);
  }
  const offset = language === 'python' || language === 'gdscript'
    ? 0 : member.text.split('\n').length - lines.length;
  for (let i = 1; i < lines.length; i++) {
    const body = lines[i].trim();
    if (!body || body.startsWith('#') || (language === 'hs' && /^purpose\s*\(/.test(body))) continue;
    if (/^(?:[{}]|['"`]{3}|@)/.test(body)) return null;
    return start + offset + i;
  }
  return null;
}

function debugBuild(root, cfg, plan, buildDir, options) {
  const cwd = root;
  if (cfg.language === 'java') {
    if (cfg.build !== 'javac') throw new Diag(6, 'Java debug currently requires build: javac; use a native IDE launch for Maven/Gradle');
    buildTool(options.javac || 'javac', ['-g', '-d', buildDir, ...[...plan.scans.N.files.keys()].map((file) => path.join(root, file))], cwd);
    return { mainClass: cfg.main, classPaths: [buildDir], sourcePaths: [path.join(root, cfg.src)], cwd, console: 'internalConsole' };
  }
  if (cfg.language === 'rust') {
    const manifest = safeProjectPath(root, 'Cargo.toml');
    const targetSource = path.join(root, cfg.src, 'main.rs');
    const cargoManifest = fs.readFileSync(manifest, 'utf8').replace(/^\s*#.*$/gm, '');
    if (!fs.existsSync(safeProjectPath(root, 'Cargo.lock'))) {
      throw new Diag(5, 'Rust debug requires Cargo.lock. Review the project and generate its lockfile before debugging.');
    }
    const manifestWithoutEmptyDependencies = cargoManifest.replace(/^\s*\[dependencies\]\s*(?=\[|$)/gm, '');
    const buildFiles = ['build.rs', '.cargo/config', '.cargo/config.toml'];
    if (!options.allowProjectBuild && (buildFiles.some((file) => fs.existsSync(safeProjectPath(root, file)))
        || /\[(?:[^\]]*dependencies[^\]]*|workspace|target[^\]]*)\]|^\s*(?:build|path)\s*=/m.test(manifestWithoutEmptyDependencies))) {
      throw new Diag(5, 'Rust debug requires allowProjectBuild: true for a reviewed Cargo project with dependencies, build scripts, Cargo configuration or custom paths');
    }
    const targetDir = path.join(buildDir, 'cargo');
    const output = buildTool('cargo', ['build', '--offline', '--locked',
      '--target-dir', targetDir, '--message-format=json-render-diagnostics'], cwd);
    const artifacts = output.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
    const programs = artifacts.filter((item) => item.reason === 'compiler-artifact' && item.executable
      && item.target.kind.includes('bin') && (options.rustBin ? options.rustBin === item.target.name : item.target.src_path === targetSource));
    if (programs.length !== 1) throw new Diag(6, 'Rust debug requires one Cargo binary; for custom targets, set rustBin in launch.json');
    return { program: programs[0].executable, cwd };
  }
  if (cfg.language === 'gdscript') {
    if (!fs.existsSync(safeProjectPath(root, 'project.godot'))) throw new Diag(6, 'Godot debug requires project.godot at the project root');
    return { project: root, launch_game_instance: true };
  }
  const file = path.posix.join(cfg.src, `${cfg.main}${cfg.ext}`);
  if (!plan.scans.N.files.has(file)) throw new Diag(6, `debug entry file missing: ${file}`);
  const program = path.join(root, file);
  if (cfg.language === 'python') {
    return { program, cwd, console: 'internalConsole', justMyCode: true, redirectOutput: true,
      ...(cfg.asgiEntry ? { program: undefined, module: 'uvicorn', args: [cfg.asgiEntry] } : {}) };
  }
  return { type: 'pwa-node', program, cwd, console: 'internalConsole', sourceMaps: true, autoAttachChildProcesses: true };
}

function buildTool(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw new Diag(7, `${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Diag(4, `${command} debug build failed (exit ${result.status})\n${result.stderr || result.stdout}`);
  return result.stdout;
}

function readDebugSnapshot(root) {
  root = fs.realpathSync(root);
  const cfg = loadProject(root);
  if (!TARGETS.has(cfg.language)) throw new Diag(6, `debug is unsupported for ${cfg.language}`);
  const plan = computePlan(root, cfg, cfg.defaultMode);
  for (const [file, { text }] of plan.scans.H.files) {
    if (!isBalanced(text)) throw new Diag(2, `SYN001 unbalanced braces: ${file}`);
  }
  if (plan.ops.length) throw new Diag(3, 'MAP002 unaccepted changes; run hs status and sync before debugging');
  const entries = [];
  const sources = new Map([['human.manage', cfg.manifestHash],
    ['.human/baseline.json', sha256(fs.readFileSync(safeProjectPath(root, '.human/baseline.json')))]]);
  for (const side of Object.values(plan.scans)) {
    for (const [file, { text }] of side.files) sources.set(file, sha256(text));
  }
  for (const [id, h] of plan.scans.H.members) {
    const n = plan.scans.N.members.get(id);
    if (!n || !plan.base.H[id] || !plan.base.N[id] || PLACEHOLDER_RE.test(h.text) || PLACEHOLDER_RE.test(h.purpose?.text || '')) continue;
    const header = entryLine(plan.scans.H.files.get(h.file).text, h, 'hs');
    const human = header && plan.scans.H.files.get(h.file).text.slice(0, h.start).split('\n').length;
    const native = entryLine(plan.scans.N.files.get(n.file).text, n, cfg.language);
    if (human && native) entries.push({ id, human: [h.file, human], native: [n.file, native] });
  }
  for (const file of ['Cargo.toml', 'Cargo.lock', 'build.rs', '.cargo/config', '.cargo/config.toml', 'package.json', 'tsconfig.json', 'project.godot']) {
    const abs = safeProjectPath(root, file);
    if (fs.existsSync(abs)) sources.set(file, sha256(fs.readFileSync(abs)));
  }
  const steps = readSteps(root, cfg.module, plan, sources);
  return { root, cfg, plan, entries, steps, sources };
}

function checkDebugSnapshot(root, cfg, sources) {
  for (const [file, hash] of sources) {
    if (sha256(fs.readFileSync(safeProjectPath(root, file))) !== hash) {
      throw new Diag(3, `MAP002 file changed during debug preparation: ${file}`);
    }
  }
}

function prepareDebug(root, buildDir, options = {}) {
  const { root: base, cfg, plan, entries, steps, sources } = readDebugSnapshot(root);
  const launch = debugBuild(base, cfg, plan, buildDir, options);
  checkDebugSnapshot(base, cfg, sources);
  for (const [dir, ext] of [[cfg.src, cfg.ext], [cfg.human, '.hs']]) {
    if (readSide(root, dir, ext).some(({ file }) => !sources.has(file))) {
      throw new Diag(3, 'MAP002 new source appeared during debug preparation');
    }
  }
  const artifactFiles = cfg.language === 'java'
    ? listFiles(buildDir, '.class').map((file) => path.join(buildDir, file))
    : cfg.language === 'rust' ? [launch.program] : [];
  const artifacts = artifactFiles.map((file) => [file, sha256(fs.readFileSync(file))]);
  return { root: base, language: cfg.language, entries, steps, sources: [...sources], artifacts, launch };
}

module.exports = { prepareDebug, readDebugSnapshot, checkDebugSnapshot };
