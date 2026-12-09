'use strict';

const fs = require('fs');
const path = require('path');

const SKILLS_ROOT = path.resolve(__dirname, '..', '..', '..', 'skills');
const COMPILER_SKILL = 'humanscript-compiler';
const WRITER_SKILL = 'humanscript-writer';
const SKILL_NAMES = ['hs', COMPILER_SKILL, WRITER_SKILL];
const SKILL_DIRS = ['.claude/skills', '.agents/skills'];
const HUMANSCRIPT_REFERENCES = [
  'references/00-decisions.md',
  'references/01-language.md',
  'references/06-recommendation-lsp.md',
];
const UPSTREAM_SKILL = 'https://raw.githubusercontent.com/daolvd/HumanScript/main/skills/hs/SKILL.md';

function readSkill(name) {
  return fs.readFileSync(path.join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8');
}

function bundledSkills() {
  return SKILL_NAMES.flatMap((name) => {
    const files = ['SKILL.md'];
    if (name === COMPILER_SKILL || name === WRITER_SKILL) files.push(...HUMANSCRIPT_REFERENCES);
    if (name === WRITER_SKILL) files.push('references/style-examples.md');
    return files.flatMap((file) => {
      const content = fs.readFileSync(path.join(SKILLS_ROOT, name, file), 'utf8');
      return SKILL_DIRS.map((dir) => ({ name, rel: `${dir}/${name}/${file}`, content }));
    });
  });
}

function providerGuidance(name) {
  const section = readSkill(name).split(/^## /m).find((section) => /^Provider guidance\r?\n/.test(section));
  const guidance = section?.slice(section.indexOf('\n') + 1).trim();
  if (!guidance) throw new Error(`Missing provider guidance in the bundled ${name} skill`);
  return guidance;
}

function skillVersion(text) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!frontmatter || !/^name: hs\r?$/m.test(frontmatter)) return null;
  return /^metadata:\r?\n(?: +[^\r\n]+\r?\n)*? +version: ["']?(\d{1,9}\.\d{1,9}\.\d{1,9})["']?\r?$/m.exec(frontmatter)?.[1] || null;
}

function newerVersion(a, b) {
  if (!a || !b) return false;
  const parts = b.split('.').map(Number);
  for (const [i, part] of a.split('.').map(Number).entries()) {
    if (part !== parts[i]) return part > parts[i];
  }
  return false;
}

async function skillUpdateNotice(root, bundled, { offline = false } = {}) {
  const installed = SKILL_DIRS.flatMap((dir) => {
    const rel = `${dir}/hs/SKILL.md`;
    try {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      return [{ rel, text, version: skillVersion(text) }];
    } catch {
      return [];
    }
  });
  const bundledVersion = skillVersion(bundled);
  let unavailable = null;
  if (!offline) {
    try {
      const response = await fetch(UPSTREAM_SKILL, { signal: AbortSignal.timeout(2500), redirect: 'error' });
      if (response.status === 404) {
        unavailable = 'the upstream /hs skill has not been published on GitHub yet';
      } else if (response.ok) {
        const latest = skillVersion(await response.text());
        if (!latest) unavailable = 'the upstream /hs skill has no recognized version';
        if (newerVersion(latest, bundledVersion) && (!installed.length || installed.some(({ version }) => !version || newerVersion(latest, version)))) {
          return `/hs skill ${latest} is available on GitHub (kit ${bundledVersion}); update the HumanScript kit, then run hs skill update in this project`;
        }
      } else {
        unavailable = `could not check the /hs skill on GitHub (HTTP ${response.status})`;
      }
    } catch {
      unavailable = 'could not check the /hs skill on GitHub';
    }
  }
  const stale = installed.find(({ version }) => newerVersion(bundledVersion, version));
  if (stale) return `/hs skill ${stale.version} in ${stale.rel} is older than the kit copy (${bundledVersion}); run hs skill update`;
  if (installed.some(({ text, version }) => text !== bundled && !newerVersion(version, bundledVersion))) {
    return '/hs skill differs from the kit copy; review it or run hs skill update to refresh it with a backup';
  }
  return unavailable;
}

module.exports = { COMPILER_SKILL, WRITER_SKILL, bundledSkills, providerGuidance, skillUpdateNotice };
