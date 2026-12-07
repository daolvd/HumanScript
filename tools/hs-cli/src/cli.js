'use strict';

// hs: HumanScript command-line entry point. Commands: init, sync.
// Exit codes (spec/11-cli-and-api.md): 0 success, 2 parse/ambiguity/invalid output, 3 conflict or stale,
// 4 native build or test failed, 5 blocked by policy, 6 unsupported target/capability, 7 tool/provider/I/O failure.
// 64 is used for CLI usage errors (not in the spec's table).

const path = require('path');
const { Diag, exists } = require('./util');
const { init, USAGE: INIT_USAGE } = require('./init');
const { runCommand, RUN_USAGE } = require('./run');
const sync = require('./sync');
const { loadProject } = require('./project');
const { PROVIDERS } = require('./providers');

const SYNC_USAGE = `Usage: hs sync <direction> [--provider NAME] [--apply --plan ID] [--allow-delete] [--dir PATH]

  direction  a2b (a->b, human to native), b2a (b->a, native to human), both (a<>b).
             Shell note: quote a>b, or use a2b / b2a / both.
  (default)  preview only: prints the plan and its id. Writes nothing and calls no agent.
  --apply    apply the plan whose id is given with --plan. Needs --provider when rendering.
  --provider claude | codex | agy   agent used to render members (text only, no tools, no repo access).
  --allow-delete   also delete members removed on the changed side.
  Exit: 0 ok or no changes, 3 conflict/stale/plan mismatch, 5 blocked, 4 native build failed.
`;

const USAGE = `Usage: hs <command> [options]

Commands:
  init   create the project files and the mirrored human/ skeleton of src/
  sync   synchronize human (a) and native (b): a2b, b2a or both
  run    compile the native module and run a file's class (hs run [file])
  doctor check tools (node, javac, java, agents) and the project files, in plain words
  lsp    run the language server over stdio (used by the VS Code extension)

Run 'hs init --help' or 'hs sync --help' for options.
`;

function parseSyncArgs(args) {
  const opts = { mode: null, dir: '.', provider: null, apply: false, planId: null, allowDelete: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--allow-delete') opts.allowDelete = true;
    else if (arg === '--provider' || arg === '--plan' || arg === '--dir') {
      if (i + 1 >= args.length) throw new Diag(64, `hs sync: ${arg} requires a value`);
      const value = args[++i];
      if (arg === '--provider') {
        if (!PROVIDERS.includes(value)) throw new Diag(64, `hs sync: unknown provider '${value}' (use one of: ${PROVIDERS.join(', ')})`);
        opts.provider = value;
      } else if (arg === '--plan') opts.planId = value;
      else opts.dir = value;
    } else if (!arg.startsWith('--') && opts.mode === null) {
      opts.mode = sync.parseMode(arg);
    } else {
      throw new Diag(64, `hs sync: unknown option '${arg}'`);
    }
  }
  if (opts.mode === null) throw new Diag(64, 'hs sync: give a direction: a2b, b2a or both');
  return opts;
}

function runSync(args, out, err) {
  if (args.includes('--help') || args.includes('-h')) {
    out.write(SYNC_USAGE);
    return 0;
  }
  const opts = parseSyncArgs(args);
  const root = path.resolve(opts.dir);
  if (!exists(root)) throw new Diag(64, `hs sync: project directory does not exist: ${root}`);
  const cfg = loadProject(root);

  if (!opts.apply) {
    const plan = sync.previewPlan(root, cfg, opts.mode, opts);
    out.write(`${sync.formatPlan(plan, true)}\n`);
    const hasConflict = plan.ops.some((o) => o.action === 'conflict');
    if (hasConflict) err.write('conflicts present: resolve them before applying\n');
    if (plan.ops.some((o) => o.action !== 'conflict' && o.action !== 'blocked') && !hasConflict) {
      const providerHint = plan.ops.some((o) => o.action === 'render') ? ' --provider <claude|codex|agy>' : '';
      out.write(`No files were changed. To apply: hs sync ${args[0]} --apply --plan ${plan.id}${providerHint}\n`);
    }
    return hasConflict ? 3 : 0;
  }

  const result = sync.applyPlan(root, cfg, opts.mode, opts);
  out.write(`${sync.formatPlan(result.plan, false)}\n`);
  if (result.applied === 0) {
    out.write('Nothing to apply.\n');
  } else {
    out.write(`Applied ${result.applied} operation(s). Journal: .human/journal/${result.txid}/journal.json\n`);
  }
  return 0;
}

function main(argv, { out, err }) {
  try {
    if (argv.length === 0 || ['help', '--help', '-h'].includes(argv[0])) {
      out.write(USAGE);
      return 0;
    }
    const [command, ...rest] = argv;
    if (command === 'init') {
      if (rest.includes('--help') || rest.includes('-h')) {
        out.write(INIT_USAGE);
        return 0;
      }
      return init(rest, out, err);
    }
    if (command === 'sync') return runSync(rest, out, err);
    if (command === 'run') {
      if (rest.includes('--help') || rest.includes('-h')) {
        out.write(RUN_USAGE);
        return 0;
      }
      return runCommand(rest, out, err);
    }
    if (command === 'doctor') {
      const { doctorCommand } = require('./doctor');
      const dirIndex = rest.indexOf('--dir');
      const root = require('path').resolve(dirIndex >= 0 ? rest[dirIndex + 1] : '.');
      return doctorCommand(root, out);
    }
    if (command === 'lsp') {
      // Language server over stdio. Does not return until the client disconnects.
      require('./lsp').serve();
      return 0;
    }
    err.write(`hs: unknown command '${command}'\n`);
    err.write(USAGE);
    return 64;
  } catch (e) {
    if (e instanceof Diag) {
      err.write(`hs: ${e.message}\n`);
      return e.exitCode;
    }
    err.write(`hs: unexpected error: ${e && e.stack ? e.stack : e}\n`);
    return 7;
  }
}

module.exports = { main };
