'use strict';

const fs = require('fs');
const { safeProjectPath } = require('./project');
const { sha256, Diag } = require('./util');

function sourceBinding(hashes) {
  return 'source:' + sha256(JSON.stringify(Object.entries(hashes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

function readSteps(root, moduleId, plan, sources) {
  const folder = safeProjectPath(root, '.human/maps');
  if (!fs.existsSync(folder)) return [];
  const steps = [];
  const ids = new Set();
  for (const name of fs.readdirSync(folder).sort().filter((file) => file.endsWith('.json'))) {
    const file = '.human/maps/' + name;
    const stepFile = '.human/steps/' + name;
    const fail = (message) => { throw new Diag(3, 'MAP002 ' + file + ' ' + message); };
    const read = (rel) => {
      try {
        const contents = fs.readFileSync(safeProjectPath(root, rel), 'utf8');
        sources.set(rel, sha256(contents));
        const document = JSON.parse(contents);
        if (!document || typeof document !== 'object' || Array.isArray(document)) fail('contains an invalid document');
        return document;
      } catch (error) {
        if (error instanceof Diag) throw error;
        fail('cannot read a valid JSON document at ' + rel);
      }
    };
    const map = read(file);
    if (map.buildId === 'fixture-unbound') continue;
    if (map.schemaVersion !== '0.3' || map.moduleId !== moduleId || !map.sourceHashes
        || map.buildId !== sourceBinding(map.sourceHashes) || !Array.isArray(map.records)) {
      fail('has no supported source binding');
    }
    const doc = read(stepFile);
    if (doc.schemaVersion !== '0.3' || doc.functionId !== map.functionId || !Array.isArray(doc.steps)) {
      fail('does not match its Steps document');
    }
    for (const [rel, hash] of Object.entries(map.sourceHashes)) {
      if (sources.get(rel) !== hash) fail('has a stale source hash for ' + rel);
    }
    const h = plan.scans.H.members.get(map.functionId);
    if (!h || !plan.scans.N.members.has(map.functionId) || !plan.base.H[map.functionId] || !plan.base.N[map.functionId]) {
      fail('has no accepted function ' + map.functionId);
    }
    function validSpan(span, side) {
      const text = plan.scans[side].files.get(span?.path)?.text;
      if (!text || !Object.hasOwn(map.sourceHashes, span.path)) return false;
      const lines = text.split('\n');
      const [start, end] = [span.startLine, span.endLine];
      return [start, end, span.startColumn, span.endColumn].every((n) => Number.isInteger(n) && n > 0)
        && start <= end && end <= lines.length
        && span.startColumn <= [...lines[start - 1]].length + 1 && span.endColumn <= [...lines[end - 1]].length + 1
        && (start < end || span.startColumn < span.endColumn);
    }
    const definitions = new Map();
    for (const step of doc.steps) {
      const { id, provenance } = step;
      if (typeof id !== 'string' || !id || ids.has(id) || !validSpan(provenance, 'H') || provenance.path !== h.file
          || !['statementId', 'description', 'operation'].every((key) => typeof step[key] === 'string')
          || !['inputs', 'outputs', 'effects', 'next'].every((key) => Array.isArray(step[key])
            && step[key].every((item) => typeof item === 'string'))
          || !['callTarget', 'onError'].every((key) => step[key] === null || typeof step[key] === 'string')
          || !Number.isInteger(step.order) || step.order < 0) {
        fail('contains an invalid or duplicate Step');
      }
      ids.add(id);
      definitions.set(id, { ...step, functionId: map.functionId, locations: [] });
    }
    for (const record of map.records) {
      const { semantic, native, quality, stepIds, statementId, reason } = record;
      if (!validSpan(semantic, 'H') || semantic.path !== h.file || !Array.isArray(native)
          || !native.every((span) => validSpan(span, 'N')) || !['exact', 'approximate', 'unobservable'].includes(quality)
          || (quality === 'unobservable' ? native.length > 0 : native.length === 0)
          || !Array.isArray(stepIds) || (reason !== null && typeof reason !== 'string')) {
        fail('contains an invalid mapped record');
      }
      for (const id of stepIds) {
        const step = definitions.get(id);
        if (!step || step.statementId !== statementId) fail('contains an invalid Step reference');
        step.locations.push({ semantic, native, quality, reason });
      }
    }
    if ([...definitions.values()].some((step) => !step.locations.length || step.next.some((id) => !definitions.has(id)))) {
      fail('contains a Step without a mapping or with an invalid successor');
    }
    steps.push(...definitions.values());
  }
  return steps.sort((a, b) => a.order - b.order);
}

module.exports = { readSteps, sourceBinding };
