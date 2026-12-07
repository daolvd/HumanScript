'use strict';

// hs status: one screen that says where the project stands and what to do next. No agent calls, no writes.
// hs skill update: refreshes the project's copy of the /hs skill from the kit.

const fs = require('fs');
const path = require('path');
const { Diag, exists, PLACEHOLDER_RE, writeAtomic } = require('./util');
const { loadProject, safeProjectPath } = require('./project');
const { readAutoProviders } = require('./sync-settings');
const sync = require('./sync');

function dirArg(args, name) {
  const i = args.indexOf('--dir');
  if (i >= 0 && i + 1 >= args.length) throw new Diag(64, `hs ${name}: --dir requires a value`);
  return path.resolve(i >= 0 ? args[i + 1] : '.');
}

function statusCommand(args, out) {
  const root = dirArg(args, 'status');
  const cfg = loadProject(root);
  const buildFlag = ['maven', 'gradle'].includes(cfg.build) ? ' --allow-project-build' : '';
  out.write(`project ${root}\n  language ${cfg.language}, sync ${cfg.sync} (allowed: ${cfg.allowedModes.join(', ')}), autosync ${cfg.autosync}, prose ${cfg.proseLanguage}\n`);
  out.write(`  source ${cfg.src}, build ${cfg.build}${cfg.framework ? `, framework ${cfg.framework}` : ''}${cfg.asgiEntry ? `, ASGI ${cfg.asgiEntry}` : ''}\n`);
  if (cfg.providers.length) out.write(`  provider priority ${cfg.providers.join(' → ')}\n`);
  if (cfg.autosync) out.write(`  locally authorized providers ${readAutoProviders(root).join(', ') || 'none'}\n`);
  if (!exists(path.join(root, '.human', 'baseline.json'))) {
    out.write('  no accepted baseline yet: run hs init\n');
    return 0;
  }
  const plan = sync.previewPlan(root, cfg, cfg.defaultMode, {});
  const { H, N } = plan.scans;
  const unreviewed = [...H.members.values()].filter((m) => PLACEHOLDER_RE.test(m.text)).map((m) => m.key);
  out.write(`  members: ${H.members.size} in human/, ${N.members.size} in ${cfg.src}/\n`);
  out.write(`  unreviewed (CHƯA XÁC NHẬN / UNREVIEWED): ${unreviewed.length}${unreviewed.length ? ` (${unreviewed.slice(0, 8).join(', ')}${unreviewed.length > 8 ? ', ...' : ''})` : ''}\n`);
  const by = (a) => plan.ops.filter((o) => o.action === a);
  const [conflicts, renders, blocked, accepts, deletes] = ['conflict', 'render', 'blocked', 'accept', 'delete'].map(by);
  if (plan.ops.length === 0) {
    out.write(`  in sync: human and native match the accepted baseline\nnext: edit ${cfg.human}/ or ${cfg.src}/, then hs run${buildFlag}\n`);
    return 0;
  }
  out.write(`${sync.formatPlan(plan, false).split('\n').slice(1).join('\n')}\n`);
  const next = [];
  if (conflicts.length) next.push(`resolve ${conflicts.length} conflict(s): hs sync both --prefer human (or native)`);
  if (blocked.length) next.push(`fix ${blocked.length} blocked change(s) (see the reasons above)`);
  if (conflicts.length || blocked.length) {
    // Applying is refused while conflicts or blocked changes remain.
  } else if (renders.length || deletes.length) next.push(`hs sync ${cfg.defaultMode} --apply --plan ${plan.id} --provider claude${buildFlag}   (or /hs sync in Claude Code)`);
  else if (accepts.length) next.push(`hs sync ${cfg.defaultMode} --apply --plan ${plan.id}   (no agent call needed)`);
  out.write(`next: ${next.join('\n      ')}\n`);
  return 0;
}

function skillCommand(args, out) {
  if (args[0] !== 'update') throw new Diag(64, 'usage: hs skill update [--dir PATH]');
  const root = dirArg(args, 'skill');
  const { SKILL_SOURCE, SKILL_TARGETS } = require('./skill');
  const source = fs.readFileSync(SKILL_SOURCE, 'utf8');
  const copies = SKILL_TARGETS.map((rel) => ({
    rel, target: safeProjectPath(root, rel), backup: safeProjectPath(root, `${rel}.bak`),
  }));
  for (const { rel, target, backup } of copies) {
    if (exists(target)) {
      const current = fs.readFileSync(target, 'utf8');
      if (current === source) {
        out.write(`${rel} is up to date\n`);
        continue;
      }
      writeAtomic(backup, current);
      writeAtomic(target, source);
      out.write(`updated ${rel} (previous copy saved as ${rel}.bak)\n`);
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeAtomic(target, source);
      out.write(`installed ${rel}\n`);
    }
  }
  return 0;
}

module.exports = { statusCommand, skillCommand };
