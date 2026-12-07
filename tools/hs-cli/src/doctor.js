'use strict';

// hs doctor: reports what is installed and what is missing, in plain words. It installs nothing.
// Required: Node 18+, javac and java (native build and run). Agents are needed only for sync.
// Python is only used by the kit's own validator (tools/validate_kit.py), never by hs.

const path = require('path');
const { spawnSync } = require('child_process');
const { exists } = require('./util');

function probe(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
  if (r.error) return { ok: false, detail: 'not found' };
  if (r.status !== 0) return { ok: false, detail: `exited ${r.status}` };
  const first = `${r.stdout || ''}${r.stderr || ''}`.split('\n').find((l) => l.trim()) || 'ok';
  return { ok: true, detail: first.trim() };
}

function checks(root) {
  const major = Number(process.versions.node.split('.')[0]);
  const list = [
    { name: 'Node.js 18+', required: true, ok: major >= 18, detail: `node ${process.versions.node}`, hint: 'install Node.js 18 or newer' },
  ];
  const javac = probe('javac', ['-version']);
  list.push({ name: 'javac (JDK 21 recommended)', required: true, ...javac, hint: 'install a JDK 21; Claude Code can do this for you' });
  const java = probe('java', ['-version']);
  list.push({ name: 'java (runs the program)', required: true, ...java, hint: 'install a JDK 21; Claude Code can do this for you' });
  for (const agent of ['claude', 'codex', 'agy']) {
    const p = probe(agent, ['--version']);
    list.push({ name: `${agent} agent (for sync)`, required: false, ...p, hint: `needed only for hs sync with --provider ${agent}` });
  }
  const py = probe('python3', ['-c', 'import yaml, jsonschema']);
  list.push({ name: 'python3 with PyYAML and jsonschema (kit validator only)', required: false, ...py, hint: 'not needed for hs; only tools/validate_kit.py uses it' });
  list.push({ name: 'human.manage in this folder', required: false, ok: exists(path.join(root, 'human.manage')), detail: root, hint: 'run hs init' });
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
