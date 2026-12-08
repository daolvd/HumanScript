'use strict';

function hasHierarchy(t) {
  return Boolean(t && (t.kind === 'interface' || t.kind === 'trait-impl' || t.abstract || t.parents?.length || t.interfaces?.length || t.unsupportedHierarchy));
}

function hierarchyIndex(scan) {
  return Object.fromEntries([...scan.types.values()].filter(hasHierarchy).map((t) => [t.name, {
    file: t.file, header: t.hsHeader,
  }]));
}

function unsupportedHierarchy(t, lang) {
  if (!hasHierarchy(t)) return false;
  if (lang === 'rust') return t.kind === 'class';
  if (lang === 'gdscript') return t.kind !== 'class' || Boolean(t.interfaces?.length);
  if (lang === 'swift') return t.kind === 'trait-impl' || Boolean(t.abstract);
  if (lang === 'java' || lang === 'csharp') return t.kind === 'trait-impl';
  return true;
}

function parentNames(t) {
  return [...(t?.parents || []), ...(t?.interfaces || [])];
}

function memberSuffix(member) {
  return member.key.slice(member.key.indexOf('.') + 1);
}

/** Project-local inherited members, keeping conflicting declarations from unrelated interfaces. */
function visibleMembers(scan, owner, visited = new Set()) {
  if (visited.has(owner)) return [];
  const next = new Set(visited).add(owner);
  const own = [...scan.members.values()].filter((m) => m.className === owner);
  const type = scan.types.get(owner);
  const shadowed = new Set(own.map(memberSuffix));
  const inherited = parentNames(type).flatMap((name) =>
    visibleMembers(scan, name, next).filter((m) => !/\bprivate\b/.test(m.header)));
  const implMembers = [...scan.types.values()].filter((t) => t.implementor === owner).flatMap((t) => {
    const overrides = [...scan.members.values()].filter((m) => m.className === t.name);
    const implemented = new Set(overrides.map(memberSuffix));
    const defaults = [...scan.members.values()].filter((m) => m.className === t.trait && m.hasBody && !implemented.has(memberSuffix(m)));
    return [...overrides, ...defaults];
  });
  const traitDefaults = type?.trait
    ? [...scan.members.values()].filter((m) => m.className === type.trait && m.hasBody) : [];
  return [...new Set([...own, ...[...inherited, ...implMembers, ...traitDefaults].filter((m) => !shadowed.has(memberSuffix(m)))])];
}

function knownReceiver(scan, name) {
  return scan.types.has(name) || [...scan.types.values()].some((t) => t.implementor === name);
}

function hierarchyIssues(H, N, language) {
  const issues = [];
  const h = hierarchyIndex(H);
  const n = hierarchyIndex(N);
  for (const name of new Set([...Object.keys(h), ...Object.keys(n)])) {
    const ht = H.types.get(name);
    const nt = N.types.get(name);
    if (nt?.unsupportedHierarchy && ht) {
      issues.push({ name, h: ht, n: nt, reason: `TGT001 ${name} uses a base declaration outside the ${language} adapter subset` });
    } else if (nt?.unsupportedHierarchy) {
      continue; // Native-only and no mapped HumanScript declaration.
    } else if (unsupportedHierarchy(ht, language)) {
      issues.push({ name, h: ht, n: nt, reason: `TGT001 ${ht.hsHeader} has no supported representation in ${language}` });
    } else if (h[name]?.header !== n[name]?.header) {
      issues.push({ name, h: ht, n: nt, reason: `TGT001 hierarchy of ${name} differs between human and native; update both declarations before syncing` });
    }
  }
  for (const m of H.members.values()) {
    if (!m.override) continue;
    const t = H.types.get(m.className);
    const parents = t?.trait ? [t.trait] : parentNames(t);
    let external = false;
    const seen = new Set();
    const find = (name) => {
      if (seen.has(name)) return false;
      seen.add(name);
      const type = H.types.get(name);
      if (!type) {
        external = true;
        return false;
      }
      if (H.members.has(`${name}.${memberSuffix(m)}`)) return true;
      return !t?.trait && parentNames(type).some(find);
    };
    if (!parents.some(find) && !external) {
      issues.push({ name: m.key, h: m, n: N.members.get(m.key), reason: `SEM003 ${m.key} has no matching inherited declaration` });
    }
  }
  return issues;
}

module.exports = { hasHierarchy, hierarchyIndex, hierarchyIssues, visibleMembers, knownReceiver };
