#!/usr/bin/env python3
"""Validate kit structure, schema fixtures and source mapping; not a compiler."""
from pathlib import Path
import hashlib, json
import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
ROOT = Path(__file__).resolve().parents[1]
schemas = {p.name: json.loads(p.read_text()) for p in (ROOT/'contracts').glob('*.schema.json')}
registry = Registry().with_resources([(name, Resource.from_contents(s)) for name,s in schemas.items()])
for s in schemas.values(): Draft202012Validator.check_schema(s)
def check(name, obj):
    Draft202012Validator(schemas[name+'.schema.json'],registry=registry).validate(obj)
for p in ROOT.glob('examples/**/human.manage'):
    check('manager',yaml.safe_load(p.read_text()))
for p in ROOT.glob('skills/*/SKILL.md'):
    parts=p.read_text().split('---',2)
    meta=yaml.safe_load(parts[1]); assert meta['name']==p.parent.name and meta['description']
b = ROOT/'examples/http-java'
for name, folder in [('steps','steps'),('ir','ir'),('source-map','maps')]:
    for p in (b/'.human'/folder).glob('*.json'): check(name,json.loads(p.read_text()))
for p in [b/'.human/agent-result.json', ROOT/'examples/negative/ambiguous-result.json']:
    o=json.loads(p.read_text());check('agent-result',o)
    if o['status']=='ok': assert o['steps'] and o['ir']
    else: assert o['ir'] is None and any(d['severity']=='error' for d in o['diagnostics'])
m=json.loads((b/'.human/maps/google.connect.json').read_text())
for path,digest in m['sourceHashes'].items(): assert hashlib.sha256((b/path).read_bytes()).hexdigest()==digest
steps=json.loads((b/'.human/steps/google.connect.json').read_text()); ir=json.loads((b/'.human/ir/google.connect.json').read_text())
sids={x['id'] for x in steps['steps']}; iids={i['id'] for bl in ir['blocks'] for i in bl['instructions']}
for rec in m['records']:
    assert set(rec['stepIds'])<=sids and set(rec['irIds'])<=iids
    for sp in [rec['semantic'],*rec['native']]:
        lines=(b/sp['path']).read_text().splitlines(); assert 1<=sp['startLine']<=sp['endLine']<=len(lines)
        assert sp['startColumn']<=len(lines[sp['startLine']-1])+1 and sp['endColumn']<=len(lines[sp['endLine']-1])+1
assert len(list((ROOT/'spec').glob('*.md')))==13
print(f'PASS: {len(schemas)} schemas, manager and agent fixtures, {len(list(ROOT.glob("skills/*/SKILL.md")))} skill headers, source hashes and map references; no compiler/debugger tested.')
