'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Diag, exists, sha256, writeAtomic } = require('./util');
const { checkRelPath, loadProject, safeProjectPath } = require('./project');
const { formatPlan, applyPlan, previewPlan } = require('./sync');
const { AGENT_PROVIDERS, AgentUnavailable } = require('./providers');

const AUTOSYNC_USAGE = `Usage: hs autosync --true [--provider NAME] [--allow-project-build] [--dir PATH]
       hs autosync --false [--dir PATH]

  --true    enable autosync, authorize the configured local agent(s), and sync pending HumanScript changes
  --false   disable autosync and remove local authorization for the project
  --provider NAME         choose claude, codex or agy if human.manage has no provider
  --allow-project-build   allow the reviewed Maven or Gradle build and tests to run offline
`;

function autoProviderFile(root) {
  // Keep permission outside the workspace so a cloned manifest cannot grant it.
  const config = process.env.HS_CONFIG_DIR || path.join(os.homedir(), '.config', 'humanscript');
  return path.join(config, 'autosync', sha256(fs.realpathSync(root)));
}

function readAutoProviders(root) {
  const file = autoProviderFile(root);
  if (!exists(file)) return [];
  const providers = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  if (providers.some((name) => !AGENT_PROVIDERS.includes(name))) {
    throw new Diag(2, 'invalid local autosync authorization; use hs autosync --true or hs sync disable');
  }
  return providers;
}

function setAutosync(root, cfg, value) {
  const file = safeProjectPath(root, 'human.manage');
  const source = fs.readFileSync(file);
  if (sha256(source) !== cfg.manifestHash) throw new Diag(3, 'human.manage changed while setting autosync; retry');
  const before = source.toString('utf8');
  const field = /^(autosync:[ ]+)(true|false)(?=[ ]*(?:#|\r?$))/m;
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const after = field.test(before)
    ? before.replace(field, (_, prefix) => `${prefix}${value}`)
    : `autosync: ${value}${eol}${before}`;
  if (before === after) return;
  if (fs.readFileSync(file, 'utf8') !== before) throw new Diag(3, 'human.manage changed while setting autosync; retry');
  writeAtomic(file, after);
}

/** Checks and applies a forward plan before launching native code or finishing explicit opt-in. */
function syncForward(base, cfg, opts, out, next) {
  const human = previewPlan(base, cfg, 'a2b', {});
  const conflicts = human.ops.filter((o) => o.action === 'conflict');
  if (conflicts.length) {
    const keys = conflicts.map((o) => o.key).join(', ');
    throw new Diag(3, `conflict on ${keys}: both sides changed the same member. Nothing was run. Resolve it, then run again.`);
  }
  const sharedBlocked = human.ops.filter((o) => o.action === 'blocked' && o.dir === 'both');
  if (sharedBlocked.length) {
    throw new Diag(5, sharedBlocked.map((o) => o.reason).join('\n'));
  }
  const pending = human.ops.filter((o) => o.dir === 'a2b' && o.action !== 'accept');
  const accepts = human.ops.filter((o) => o.action === 'accept');
  const nativeBlocked = human.ops.filter((o) => o.dir === 'b2a' && o.action === 'blocked');
  if (pending.length === 0) {
    if (nativeBlocked.length) {
      const keys = nativeBlocked.map((o) => o.key).join(', ');
      out.write(cfg.allowedModes.includes('b2a')
        ? `warning: native changed since the last sync on ${keys}; HumanScript is behind (hs sync b2a).\n`
        : `note: native changed on ${keys}; human.manage sync is ${cfg.sync}, so native edits are not synced back.\n`);
    }
    if (accepts.length && nativeBlocked.length === 0) {
      applyPlan(base, cfg, 'a2b', { planId: human.id, allowDelete: false, allowProjectBuild: opts.allowProjectBuild });
      const summary = accepts.some((op) => op.checkNative) ? 'matching edit(s) after native validation' : 'comment/purpose-only edit(s)';
      out.write(`accepted ${accepts.length} ${summary} without an agent call\n`);
    }
    out.write(`no HumanScript changes${next ? `: ${next} the native code directly` : ''}\n`);
    return;
  }
  const blocked = pending.filter((o) => o.action === 'blocked');
  if (blocked.length) {
    throw new Diag(5, `blocked: ${blocked.map((o) => `${o.key} (${o.reason})`).join('; ')}`);
  }
  if (nativeBlocked.length) {
    throw new Diag(5, `both sides have changes (native: ${nativeBlocked.map((o) => o.key).join(', ')}). `
      + (cfg.allowedModes.includes('both')
        ? 'Run hs sync both first, then hs run. Nothing was run.'
        : `human.manage sync is ${cfg.sync}: native edits are not synced back. Undo them or change sync:, then run again. Nothing was run.`));
  }
  const granted = opts.provider ? [opts.provider] : readAutoProviders(base);
  const providers = opts.provider || !cfg.providers.length ? granted : cfg.providers.filter((name) => granted.includes(name));
  if (!providers.length || (!opts.provider && cfg.providers.length > providers.length)) {
    throw new Diag(6, `AUT001 ${pending.length} HumanScript change(s) not yet in native code (${pending.map((o) => o.key).join(', ')}). `
      + 'Syncing needs an agent authorized for this project. Review Sync & Run in IntelliJ, run hs autosync --true in a terminal, or use hs run --provider NAME for one run. Nothing was run.');
  }
  out.write(`${formatPlan(human, false)}\n`);
  for (const [index, provider] of providers.entries()) {
    out.write(`syncing ${pending.length} HumanScript change(s) to native with ${provider}${opts.noVerify ? ' (no verify)' : ', then checking each translation against its description'}\n`);
    try {
      const result = applyPlan(base, cfg, 'a2b', { provider, planId: human.id, noVerify: opts.noVerify, allowProjectBuild: opts.allowProjectBuild });
      for (const r of result.rendered) out.write(`--- written ${r.file} (${r.key}):\n${r.text}\n`);
      out.write(`synced: applied ${result.applied} operation(s)${result.txid ? `; journal .human/journal/${result.txid}/journal.json` : ''}\n`);
      return;
    } catch (error) {
      const fallback = providers[index + 1];
      if (!(error instanceof AgentUnavailable) || !fallback) throw error;
      out.write(`${provider} could not complete the request. Trying ${fallback}.\n`);
    }
  }
}

function autosyncCommand(args, out) {
  if (args.includes('--help') || args.includes('-h')) {
    out.write(AUTOSYNC_USAGE);
    return 0;
  }
  const [mode, ...options] = args;
  if (mode !== '--true' && mode !== '--false') throw new Diag(64, AUTOSYNC_USAGE.trim());
  const enabled = mode === '--true';
  let dir = '.';
  let provider;
  let allowProjectBuild = false;
  while (options.length) {
    const flag = options.shift();
    if (flag === '--allow-project-build' && enabled) {
      allowProjectBuild = true;
      continue;
    }
    if (flag !== '--dir' && !(enabled && flag === '--provider')) throw new Diag(64, `hs autosync: unexpected option '${flag}'`);
    const value = options.shift();
    if (!value || value.startsWith('--')) throw new Diag(64, `hs autosync: ${flag} requires a value`);
    if (flag === '--dir') dir = value;
    else if (AGENT_PROVIDERS.includes(value)) provider = value;
    else throw new Diag(64, `hs autosync: choose claude, codex or agy for --provider`);
  }
  const root = path.resolve(dir);
  const cfg = loadProject(root);
  if (enabled && provider && cfg.providers.length && (cfg.providers.length !== 1 || cfg.providers[0] !== provider)) {
    throw new Diag(64, 'human.manage already specifies provider; omit --provider to authorize the configured list');
  }
  if (enabled && !exists(path.join(root, '.human', 'baseline.json'))) {
    throw new Diag(3, 'no accepted baseline: run hs init before enabling automatic sync');
  }
  setAutosync(root, cfg, enabled);
  const auth = autoProviderFile(root);
  if (!enabled) {
    fs.rmSync(auth, { force: true });
    out.write('autosync: false. Run hs sync to synchronize manually.\n');
    return 0;
  }
  const providers = provider ? [provider] : cfg.providers;
  if (providers.length) writeAtomic(auth, `${providers.join('\n')}\n`);
  const local = readAutoProviders(root);
  out.write(`autosync: true. Locally authorized providers: ${local.join(', ') || 'none'}.\n`);
  syncForward(root, loadProject(root), { allowProjectBuild }, out);
  return 0;
}

function isManagedSource(cfg, relative) {
  const file = checkRelPath(relative, 'saved file');
  const inSource = cfg.src === '.' ? !file.includes('/') : file.startsWith(`${cfg.src}/`);
  return (file.startsWith(`${cfg.human}/`) && file.endsWith('.hs')) || (inSource && file.endsWith(cfg.ext));
}

function needsProjectBuild(plan, cfg) {
  return ['maven', 'gradle'].includes(cfg.build) && plan.ops.some((op) =>
    op.checkNative || (op.dir === 'a2b' && ['render', 'delete'].includes(op.action)));
}

function providerLabel(name, model) {
  return model ? `${name} (${model})` : name;
}

function writeApplyHint(plan, cfg, opts, out, { missingProvider }) {
  const args = ['hs', 'sync'];
  if (opts.mode) args.push(opts.mode);
  if (opts.config) args.push('--config');
  if (opts.adopt) args.push('--adopt');
  args.push('--apply', '--plan', plan.id);
  if (opts.provider) args.push('--provider', opts.provider);
  if (opts.model) args.push('--model', opts.model);
  if (opts.prefer) args.push('--prefer', opts.prefer);
  if (opts.allowDelete) args.push('--allow-delete');
  if (opts.noVerify) args.push('--no-verify');
  if (opts.allowProjectBuild || needsProjectBuild(plan, cfg)) args.push('--allow-project-build');
  out.write('No files were changed.\n');
  if (missingProvider) {
    out.write(opts.config
      ? 'Set provider in human.manage and preview again.\n'
      : 'Set provider in human.manage or pass --provider NAME (claude, codex or agy), then preview again.\n');
  }
  if (!opts.allowProjectBuild && needsProjectBuild(plan, cfg)) {
    out.write(`Review the ${cfg.build} build and tests before passing --allow-project-build.\n`);
  }
  out.write(`From the project directory, apply the reviewed plan with:\n  ${args.join(' ')}\n`);
}

function recommend(root, cfg, savedFile, out) {
  const automatic = savedFile !== undefined;
  if (automatic && (!cfg.autosync || !isManagedSource(cfg, savedFile))) return 0;
  if (!exists(path.join(root, '.human', 'baseline.json'))) {
    if (!automatic) out.write('Run hs init to record the initial baseline.\n');
    return 0;
  }
  const plan = previewPlan(root, cfg, cfg.defaultMode, {});
  if (automatic && plan.ops.length === 0) return 0;
  if (automatic && plan.ops.every((op) => op.action === 'accept' && !op.checkNative)) {
    const result = applyPlan(root, cfg, plan.mode, { planId: plan.id, automatic: true });
    out.write(`Auto sync recorded ${result.applied} comment or purpose change(s). Plan ${plan.id}.\n`);
    return 0;
  }
  out.write(`${formatPlan(plan, false)}\n`);
  if (!plan.ops.length) return 0;
  if (plan.ops.some((op) => op.action === 'conflict' || op.action === 'blocked')) {
    out.write('Resolve the conflicts or blocked changes above, then preview again.\n');
    return 0;
  }
  const needsProvider = plan.ops.some((op) => op.action === 'render');
  if (cfg.providers.length && needsProvider) {
    out.write(`Provider order: ${cfg.providers.map((name) => providerLabel(name, cfg.providerModels?.[name])).join(', ')}.\n`);
  }
  writeApplyHint(plan, cfg, { config: true }, out, { missingProvider: needsProvider && !cfg.providers.length });
  return 0;
}

function syncSettings(args, out) {
  const [command, ...options] = args;
  const value = ['set', 'enable'].includes(command) ? options.shift() : undefined;
  if (command === 'set' && !['true', 'false'].includes(value)) {
    throw new Diag(64, 'usage: hs sync set true|false [--dir PATH]');
  }
  if (command === 'enable' && !AGENT_PROVIDERS.includes(value)) {
    throw new Diag(64, 'usage: hs sync enable claude|codex|agy [--dir PATH]');
  }
  let dir = '.';
  let savedFile;
  while (options.length) {
    const flag = options.shift();
    const arg = options.shift();
    if (!arg || arg.startsWith('--')) throw new Diag(64, `hs sync ${command}: ${flag} requires a value`);
    if (flag === '--dir') dir = arg;
    else if (flag === '--on-save' && command === 'recommend') savedFile = arg;
    else throw new Diag(64, `hs sync ${command}: unknown option '${flag}'`);
  }
  const root = path.resolve(dir);
  const cfg = loadProject(root);
  if (command === 'recommend') return recommend(root, cfg, savedFile, out);
  if (command === 'enable' || command === 'disable') {
    const file = autoProviderFile(root);
    if (command === 'enable') writeAtomic(file, `${value}\n`);
    else fs.rmSync(file, { force: true });
    out.write(`Auto sync provider for this project: ${value ?? 'disabled'}.\n`);
    if (value && !cfg.autosync) out.write('Set autosync: true in human.manage to enable automatic sync.\n');
    return 0;
  }
  if (command === 'set') setAutosync(root, cfg, value);
  out.write(`autosync: ${value ?? cfg.autosync}\n`);
  return 0;
}

module.exports = { autosyncCommand, syncSettings, syncForward, readAutoProviders, needsProjectBuild, writeApplyHint, providerLabel };
