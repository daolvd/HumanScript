'use strict';

// hs: HumanScript command-line entry point. Commands: init, sync.
// Exit codes (spec/11-cli-and-api.md): 0 success, 2 parse/ambiguity/invalid output, 3 conflict or stale,
// 4 native build or test failed, 5 blocked by policy, 6 unsupported target/capability, 7 tool/provider/I/O failure.
// 64 is used for CLI usage errors (not in the spec's table).

const path = require('path');
const { createInterface } = require('node:readline');
const { Diag, exists } = require('./util');
const { init, USAGE: INIT_USAGE } = require('./init');
const { runCommand, RUN_USAGE } = require('./run');
const sync = require('./sync');
const { loadProject, MODEL_ID } = require('./project');
const { PROVIDERS, AgentUnavailable } = require('./providers');
const { needsProjectBuild, writeApplyHint, providerLabel } = require('./sync-settings');

const SYNC_USAGE = `Usage: hs sync [direction] [--config | --provider NAME [--model MODEL]] [--preview | --apply --plan ID] [--allow-delete] [--dir PATH]
       hs sync get | set true|false | recommend [--dir PATH]
       hs sync enable claude|codex|agy | disable [--dir PATH]

  direction  a2b (a->b, human to native), b2a (b->a, native to human), both (a<>b).
             Shell note: quote a>b, or use a2b / b2a / both. The direction must be allowed by human.manage
             sync: (FORWARD: a2b only; BIDIRECTIONAL: all). Without a direction, the manifest's full set is used.
  (default)  without a direction in a terminal, show the plan and ask before applying.
             With a direction or outside a terminal, only show the plan.
  --preview  show the plan without applying or asking for confirmation. Add --json for structured output.
  get / set  read or change autosync in human.manage. Manual sync is available in either mode.
  enable / disable   allow or revoke a local provider for automatic sync before hs run.
  recommend  preview the allowed direction and suggest the next command without calling an agent.
  --apply    apply the reviewed plan whose id is given with --plan.
             Provider priority and model pins default to human.manage.
  --config   explicitly select the default human.manage provider routing.
  --provider claude | codex | agy   select a provider for this sync.
  --model MODEL   select a model with --provider. When omitted, the provider CLI uses its default.
  --allow-delete   also delete members removed on the changed side.
  --adopt         with b2a, include untouched method skeletons from hs init.
  --prefer human|native   resolve conflicts (both sides changed a member) by keeping that side,
                          or write back a member that the other side removed.
  --allow-project-build   allow the reviewed Maven or Gradle build and tests to run offline.
  --no-verify      skip the second agent check that the translation matches its source.
  Edits to comments or purpose only are accepted without an agent call. A HumanScript member that still
  has a CHƯA XÁC NHẬN / UNREVIEWED line is never used as forward translation input.
  Exit: 0 ok or no changes, 3 conflict/stale/plan mismatch, 5 blocked, 4 native build failed.
`;

const USAGE = `Usage: hs <command> [options]

Commands:
  init   create the project files and the mirrored human/ skeleton of src/
  sync   synchronize human (a) and native (b): a2b, b2a or both
  autosync --true or --false   enable and check pending HumanScript changes, or switch to manual sync
  run    compile the native module and run a file's class (hs run [file])
  status where the project stands and what to do next (no agent calls)
  skill  hs skill update: refresh the project's copy of the /hs skill from the kit
  doctor check tools (node, the project's language toolchain, agents) and the project files, in plain words
  lsp    run the language server over stdio (used by the VS Code extension)

Run 'hs init --help' or 'hs sync --help' for options.
`;

function parseSyncArgs(args) {
  const opts = { mode: null, dir: '.', provider: null, apply: false, planId: null, allowDelete: false, prefer: null, noVerify: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--preview') opts.preview = true;
    else if (arg === '--config') opts.config = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--allow-project-build') opts.allowProjectBuild = true;
    else if (arg === '--allow-delete') opts.allowDelete = true;
    else if (arg === '--adopt') opts.adopt = true;
    else if (arg === '--no-verify') opts.noVerify = true;
    else if (['--provider', '--model', '--plan', '--dir', '--prefer'].includes(arg)) {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Diag(64, `hs sync: ${arg} requires a value`);
      const value = args[++i];
      if (arg === '--provider') {
        if (!PROVIDERS.includes(value)) throw new Diag(64, `hs sync: unknown provider '${value}' (use one of: ${PROVIDERS.join(', ')})`);
        opts.provider = value;
      } else if (arg === '--model') opts.model = value;
      else if (arg === '--plan') opts.planId = value;
      else if (arg === '--prefer') {
        if (value !== 'human' && value !== 'native') throw new Diag(64, `hs sync: --prefer must be human or native, not '${value}'`);
        opts.prefer = value;
      }
      else opts.dir = value;
    } else if (!arg.startsWith('--') && opts.mode === null) {
      opts.mode = sync.parseMode(arg);
    } else {
      throw new Diag(64, `hs sync: unknown option '${arg}'`);
    }
  }
  if (opts.preview && opts.apply) throw new Diag(64, 'hs sync: use either --preview or --apply');
  if (opts.json && !opts.preview) throw new Diag(64, 'hs sync: --json requires --preview');
  if (opts.config && (opts.provider || opts.model)) throw new Diag(64, 'hs sync: --config cannot be combined with --provider or --model');
  if (opts.model && !opts.provider) throw new Diag(64, 'hs sync: --model requires --provider');
  if (opts.model && !MODEL_ID.test(opts.model)) throw new Diag(64, 'hs sync: invalid model ID in --model');
  return opts;
}

function syncProviders(cfg, opts) {
  if (opts.provider) return [{ name: opts.provider, model: opts.model ?? null }];
  return cfg.providers.map((name) => ({ name, model: cfg.providerModels?.[name] ?? null }));
}

async function confirmPlan(input, out) {
  const lines = createInterface({ input, terminal: false });
  try {
    out.write('Apply this plan? [y/N] ');
    for await (const answer of lines) return /^y(es)?$/i.test(answer.trim());
    return false;
  } finally {
    lines.close();
  }
}

function applyWithProviders(root, cfg, mode, opts, providers, out) {
  for (const [index, { name, model }] of (providers.length ? providers : [{}]).entries()) {
    try {
      const result = sync.applyPlan(root, cfg, mode, { ...opts, provider: name, model });
      if (result.rendered.length) out.write(`Provider: ${providerLabel(name, model)}.\n`);
      return result;
    } catch (error) {
      const fallback = providers[index + 1];
      if (!(error instanceof AgentUnavailable) || !fallback) throw error;
      out.write(`${name} could not complete the request. Trying ${fallback.name}.\n`);
    }
  }
}

async function runSync(args, input, out, err) {
  if (args.includes('--help') || args.includes('-h')) {
    out.write(SYNC_USAGE);
    return 0;
  }
  if (['get', 'set', 'recommend', 'enable', 'disable'].includes(args[0])) return require('./sync-settings').syncSettings(args, out);
  const opts = parseSyncArgs(args);
  const root = path.resolve(opts.dir);
  if (!exists(root)) throw new Diag(64, `hs sync: project directory does not exist: ${root}`);
  const cfg = loadProject(root);
  const mode = opts.mode ?? cfg.defaultMode;
  const providers = syncProviders(cfg, opts);

  if (!opts.apply) {
    const plan = sync.previewPlan(root, cfg, mode, opts);
    const conflicts = plan.ops.some((op) => op.action === 'conflict');
    const blocked = plan.ops.some((op) => op.action === 'blocked');
    const needsProvider = plan.ops.some((op) => op.action === 'render');
    const providerOrder = needsProvider ? providers.map(({ name, model }) => providerLabel(name, model)) : [];
    const needsBuild = needsProjectBuild(plan, cfg);
    const summary = sync.formatPlan(plan, true);
    if (opts.json) {
      out.write(`${JSON.stringify({
        id: plan.id, mode, summary, providerOrder, count: plan.ops.length,
        conflicts, blocked, missingProvider: needsProvider && !providers.length,
        projectBuild: needsBuild ? cfg.build : null,
      })}\n`);
      return conflicts ? 3 : 0;
    }
    out.write(`${summary}\n`);
    if (conflicts) {
      err.write('conflicts present: resolve them before applying\n');
      return 3;
    }
    if (!plan.ops.length || blocked) return 0;
    if (providerOrder.length) out.write(`Provider order: ${providerOrder.join(', ')}.\n`);
    const interactive = !opts.preview && !opts.mode && !opts.planId && input.isTTY && out.isTTY;
    if (!interactive || (needsProvider && !providers.length) || (needsBuild && !opts.allowProjectBuild)) {
      writeApplyHint(plan, cfg, opts, out, { missingProvider: needsProvider && !providers.length });
      return 0;
    }
    if (!await confirmPlan(input, out)) {
      out.write('Cancelled. No files were changed.\n');
      return 1;
    }
    opts.planId = plan.id;
  }

  const result = applyWithProviders(root, cfg, mode, opts, providers, out);
  if (opts.apply) out.write(`${sync.formatPlan(result.plan, false)}\n`);
  if (result.applied === 0) {
    out.write('Nothing to apply.\n');
  } else {
    for (const r of result.rendered) out.write(`--- written ${r.file} (${r.key}, ${r.dir}):\n${r.text}\n`);
    out.write(`Applied ${result.applied} operation(s).${result.txid ? ` Journal: .human/journal/${result.txid}/journal.json` : ' Baseline updated; no file was written.'}\n`);
  }
  return 0;
}

async function main(argv, { input = process.stdin, out, err }) {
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
      return await init(rest, out, err);
    }
    if (command === 'sync') return await runSync(rest, input, out, err);
    if (command === 'autosync') return require('./sync-settings').autosyncCommand(rest, out);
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
    if (command === 'status') return require('./status').statusCommand(rest, out);
    if (command === 'skill') return require('./status').skillCommand(rest, out);
    if (command === 'ide') return require('./ide').ideCommand(rest, out);
    if (command === 'debug-prepare') {
      if (rest.length !== 3) throw new Diag(64, 'debug-prepare is used by the VS Code debug extension');
      const [root, buildDir, options] = rest;
      const prepared = require('./debug').prepareDebug(root, buildDir, JSON.parse(options));
      out.write(`${JSON.stringify(prepared)}\n`);
      return 0;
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
