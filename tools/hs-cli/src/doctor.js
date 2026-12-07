'use strict';

// hs doctor: reports what is installed and what is missing, in plain words. It installs nothing.
// Required: Node 18+ and the toolchain of the project's native language (from human.manage). Without a
// project, every supported language's toolchain is listed as optional. Agents are needed only for sync.
// The kit's own validator (tools/validate_kit.py) also needs PyYAML and jsonschema.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { exists } = require('./util');
const { ADAPTERS, langFor } = require('./langs');
const { loadProject } = require('./project');

function probe(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
  if (r.error) return { ok: false, detail: 'not found' };
  if (r.status !== 0) return { ok: false, detail: `exited ${r.status}` };
  const first = `${r.stdout || ''}${r.stderr || ''}`.split('\n').find((l) => l.trim()) || 'ok';
  return { ok: true, detail: first.trim() };
}

/** Language of the project in root, or null when there is no readable human.manage. */
function readProject(root) {
  if (!exists(path.join(root, 'human.manage'))) return null;
  try {
    return loadProject(root);
  } catch (e) {
    return null;
  }
}

function checks(root) {
  const major = Number(process.versions.node.split('.')[0]);
  const list = [
    { name: 'Node.js 18+', required: true, ok: major >= 18, detail: `node ${process.versions.node}`, hint: 'install Node.js 18 or newer' },
  ];
  const cfg = readProject(root);
  const lang = cfg ? langFor(cfg.language) : null;
  const adapters = lang ? [lang] : ADAPTERS;
  const seen = new Set();
  for (const a of adapters) {
    for (const t of a.tools) {
      if (seen.has(t.cmd)) continue;
      seen.add(t.cmd);
      const p = probe(t.cmd, t.args);
      list.push({ name: t.name, required: Boolean(lang) && t.required, ...p, hint: t.hint });
    }
  }
  if (cfg && ['maven', 'gradle'].includes(cfg.build)) {
    const cmd = cfg.build === 'maven' ? 'mvn' : 'gradle';
    list.push({ name: cfg.build, required: true, ...probe(cmd, ['--version']), hint: `install ${cmd} or add it to PATH` });
  }
  if (cfg?.swiftSdk) {
    list.push({ name: `Xcode SDK ${cfg.swiftSdk}`, required: true, ...probe('xcrun', ['--sdk', cfg.swiftSdk, '--show-sdk-path']), hint: `install the ${cfg.swiftSdk} SDK in Xcode` });
  }
  for (const agent of ['claude', 'codex', 'agy']) {
    const p = probe(agent, ['--version']);
    list.push({ name: `${agent} agent (for sync)`, required: false, ...p, hint: `needed only for hs sync with --provider ${agent}` });
  }
  const py = probe('python3', ['-c', 'import yaml, jsonschema']);
  list.push({ name: 'python3 with PyYAML and jsonschema (kit validator only)', required: false, ...py, hint: 'install PyYAML and jsonschema for tools/validate_kit.py' });
  list.push({ name: 'human.manage in this folder', required: false, ok: exists(path.join(root, 'human.manage')), detail: root, hint: 'run hs init' });
  const { SKILL_SOURCE, SKILL_TARGETS } = require('./skill');
  if (exists(path.join(root, 'human.manage'))) {
    const source = fs.readFileSync(SKILL_SOURCE, 'utf8');
    for (const rel of SKILL_TARGETS) {
      const copy = path.join(root, rel);
      const present = fs.existsSync(copy);
      const ok = present && fs.statSync(copy).isFile() && fs.readFileSync(copy, 'utf8') === source;
      list.push({ name: `/hs skill in ${rel}`, required: false, ok, detail: ok ? 'same as the kit' : 'missing or outdated', hint: 'run hs skill update' });
    }
  }
  list.push({ name: 'project.context.md in this folder', required: false, ok: exists(path.join(root, 'project.context.md')), detail: root, hint: 'hs init creates it; fill it in so agents know the project' });
  return list;
}

function doctorCommand(root, out) {
  const list = checks(root);
  for (const c of list) {
    const mark = c.ok ? 'ok     ' : c.required ? 'MISSING' : 'missing';
    out.write(`${mark}  ${c.name}${c.ok ? ` — ${c.detail}` : ` — ${c.hint}`}\n`);
  }
  const blocked = list.filter((c) => c.required && !c.ok);
  if (blocked.length) {
    out.write(`\n${blocked.length} required tool(s) missing. Ask Claude Code to install them; hs does not install anything itself.\n`);
    return 6;
  }
  out.write('\nAll required tools are present.\n');
  return 0;
}

module.exports = { doctorCommand, checks };
