'use strict';

// Tests for `hs init`, using node:test (built in, no dependencies). Only throwaway directories are touched.
// Set PYTHON to a Python with PyYAML and jsonschema to also validate the generated manifest
// against contracts/manager.schema.json; otherwise that check is skipped.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI_DIR = path.resolve(__dirname, '..');
const BIN = path.join(CLI_DIR, 'bin', 'hs.js');
const ROOT = path.resolve(CLI_DIR, '..', '..');
const EXAMPLE_RULES = path.join(ROOT, 'examples', 'http-java', 'human.rules');
const SKILL_DIRS = ['.agents/skills', '.claude/skills'];
const CUSTOM_SKILLS = ['humanscript-compiler', 'humanscript-writer'];
const REFERENCE_FILES = ['00-decisions.md', '01-language.md', '06-recommendation-lsp.md'];

function hs(args) {
  const r = spawnSync(process.execPath, [BIN, ...args, ...(args[0] === 'init' ? ['--offline'] : [])], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-init-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listAll(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort();
}

test('fresh project: creates the project files and nothing else', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'shop-api');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });

  const r = hs(['init', '--dir', proj]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(proj, 'human.manage')));
  assert.ok(fs.existsSync(path.join(proj, 'human.rules')));
  assert.ok(fs.existsSync(path.join(proj, 'project.context.md')));
  assert.ok(fs.existsSync(path.join(proj, 'human', '.gitkeep')));
  const manifest = fs.readFileSync(path.join(proj, 'human.manage'), 'utf8');
  assert.match(manifest, /^project: shop-api$/m);
  assert.match(manifest, /^autosync: false\nprovider: claude --model haiku$/m);
  assert.deepEqual(fs.readdirSync(path.join(proj, 'src')), [], 'must not create native source');
  assert.deepEqual(
    listAll(proj).sort(),
    ['.agents', '.agents/skills', '.claude', '.claude/skills',
     ...SKILL_DIRS.flatMap((dir) => [
       `${dir}/hs`, `${dir}/hs/SKILL.md`,
       ...CUSTOM_SKILLS.flatMap((name) => [
         `${dir}/${name}`, `${dir}/${name}/SKILL.md`, `${dir}/${name}/references`,
         ...REFERENCE_FILES.map((file) => `${dir}/${name}/references/${file}`),
         ...(name === 'humanscript-writer' ? [`${dir}/${name}/references/style-examples.md`] : []),
       ]),
     ]),
     '.human', '.human/baseline.json', '.human/maps.json',
     'AGENTS.md', 'CLAUDE.md', 'human', 'human.manage', 'human.rules', 'project.context.md', 'human/.gitkeep', 'src'].sort()
  );
});

test('agent instructions route writing and conversion, and skill update backfills both complete skills', (t) => {
  const proj = tmpDir(t);
  for (const language of ['vi', 'en']) {
    const root = path.join(proj, language);
    fs.mkdirSync(root);
    const init = hs(['init', '--offline', '--doc-lang', language, '--dir', root]);
    assert.equal(init.code, 0, init.stderr);
    const instructions = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    for (const name of CUSTOM_SKILLS) {
      assert.ok(instructions.includes(`.agents/skills/${name}/SKILL.md`));
      for (const dir of SKILL_DIRS) {
        const installed = path.join(root, dir, name);
        fs.unlinkSync(path.join(installed, 'SKILL.md'));
        fs.rmSync(path.join(installed, 'references'), { recursive: true });
      }
    }
    const update = hs(['skill', 'update', '--dir', root]);
    assert.equal(update.code, 0, update.stderr);
    for (const name of CUSTOM_SKILLS) {
      for (const dir of SKILL_DIRS) {
        const installed = path.join(root, dir, name);
        const content = fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8');
        assert.ok(content.startsWith(`---\nname: ${name}\n`));
        for (const file of REFERENCE_FILES) {
          assert.ok(content.includes(`(references/${file})`));
          assert.deepEqual(fs.readFileSync(path.join(installed, 'references', file)), fs.readFileSync(path.join(ROOT, 'spec', file)));
        }
        if (name === 'humanscript-writer') {
          assert.ok(content.includes('(references/style-examples.md)'));
          assert.equal(fs.readFileSync(path.join(installed, 'references/style-examples.md'), 'utf8'),
            fs.readFileSync(path.join(ROOT, 'skills', name, 'references/style-examples.md'), 'utf8'));
        }
      }
    }
  }
});

test('human.rules matches the example policy (ignoring the generated header comment)', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'p');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj]).code, 0);
  const generated = fs.readFileSync(path.join(proj, 'human.rules'), 'utf8').split('\n').filter((l) => !l.startsWith('#'));
  const example = fs.readFileSync(EXAMPLE_RULES, 'utf8').split('\n');
  assert.deepEqual(generated.map((l) => l.trim()).filter(Boolean), example.map((l) => l.trim()).filter(Boolean));
});

test('--name overrides the directory name', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'folder');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj, '--name', 'MeowFarm']).code, 0);
  assert.match(fs.readFileSync(path.join(proj, 'human.manage'), 'utf8'), /^project: MeowFarm$/m);
});

test('re-running init never overwrites: exit 3 and manifest unchanged', (t) => {
  const base = tmpDir(t);
  const proj = path.join(base, 'p');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj]).code, 0);
  const before = fs.readFileSync(path.join(proj, 'human.manage'), 'utf8');
  fs.writeFileSync(path.join(proj, 'human.manage'), before + '# user edit\n');
  const r = hs(['init', '--dir', proj]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /exists: human\.manage/);
  assert.equal(fs.readFileSync(path.join(proj, 'human.manage'), 'utf8'), before + '# user edit\n');
});

test('partial conflict: one existing file blocks everything, nothing new is written', (t) => {
  const base = tmpDir(t);
  fs.writeFileSync(path.join(base, 'human.rules'), 'keep\n');
  const r = hs(['init', '--dir', base]);
  assert.equal(r.code, 3);
  assert.equal(fs.readFileSync(path.join(base, 'human.rules'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(path.join(base, 'human.manage')), false);
  assert.equal(fs.existsSync(path.join(base, 'human')), false);
});

test('--dry-run exits 0 and writes nothing', (t) => {
  const base = tmpDir(t);
  const r = hs(['init', '--dir', base, '--dry-run']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /would create/);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('invalid --name is rejected (exit 64) and writes nothing', (t) => {
  const base = tmpDir(t);
  assert.equal(hs(['init', '--dir', base, '--name', 'bad name']).code, 64);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('unsupported target is rejected (exit 6) and writes nothing', (t) => {
  const base = tmpDir(t);
  assert.equal(hs(['init', '--dir', base, '--target', 'go']).code, 6);
  assert.deepEqual(fs.readdirSync(base), []);
});

test('usage errors exit 64', () => {
  assert.equal(hs(['bogus']).code, 64);
  assert.equal(hs(['init', '--dir']).code, 64);
  assert.equal(hs(['init', '--nope']).code, 64);
});

test('help exits 0', () => {
  const r = hs(['help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: hs <command>/);
});

test('generated human.manage validates against contracts/manager.schema.json', (t) => {
  const py = process.env.PYTHON;
  if (!py) {
    t.skip('set PYTHON to a Python with PyYAML and jsonschema');
    return;
  }
  const base = tmpDir(t);
  const proj = path.join(base, 'p');
  fs.mkdirSync(proj);
  assert.equal(hs(['init', '--dir', proj]).code, 0);
  const script = [
    'import json, sys, yaml, jsonschema',
    'm = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))',
    'jsonschema.validate(m, json.load(open(sys.argv[2], encoding="utf-8")))',
  ].join('\n');
  const r = spawnSync(py, ['-c', script, path.join(proj, 'human.manage'), path.join(ROOT, 'contracts', 'manager.schema.json')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('hs init derives a valid project name from a directory with dots', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-init-name.'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  fs.writeFileSync(path.join(base, 'src', 'A.java'), 'class A {\n}\n');
  const r = spawnSync(process.execPath, [BIN, 'init'], { cwd: base, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Initialized HumanScript project 'hs-init-name-/);
});

test('hs init creates project.context.md for agents and never overwrites it', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ctx-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  fs.writeFileSync(path.join(base, 'src', 'A.java'), 'class A {\n}\n');
  assert.equal(spawnSync(process.execPath, [BIN, 'init'], { cwd: base, encoding: 'utf8' }).status, 0);
  const ctx = fs.readFileSync(path.join(base, 'project.context.md'), 'utf8');
  assert.match(ctx, /## Dự án này làm gì/);
  assert.match(ctx, /## Đang xây dựng gì/);
  assert.match(ctx, /Không để bí mật/);
});

test('hs init writes AGENTS.md, CLAUDE.md (importing AGENTS.md) and the hs skill copy into the project', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-agents-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(spawnSync(process.execPath, [BIN, 'init', '--name', 'shop'], { cwd: base, encoding: 'utf8' }).status, 0);
  const agents = fs.readFileSync(path.join(base, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# AGENTS\.md: quy tắc cho agent trong dự án shop/m);
  assert.match(agents, /CHƯA XÁC NHẬN/);
  assert.match(fs.readFileSync(path.join(base, 'CLAUDE.md'), 'utf8'), /^@AGENTS\.md$/m);
  const skill = fs.readFileSync(path.join(base, '.claude', 'skills', 'hs', 'SKILL.md'), 'utf8');
  assert.match(skill, /^name: hs$/m);
  assert.equal(skill, fs.readFileSync(path.join(__dirname, '..', '..', '..', 'skills', 'hs', 'SKILL.md'), 'utf8'), 'the project copy is the kit skill, unchanged');
});

test('hs init keeps an existing AGENTS.md or CLAUDE.md, reports it, and still initializes', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-agents-keep-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.writeFileSync(path.join(base, 'AGENTS.md'), 'mine\n');
  fs.writeFileSync(path.join(base, 'CLAUDE.md'), '# ours\n');
  const r = spawnSync(process.execPath, [BIN, 'init'], { cwd: base, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /kept existing AGENTS\.md/);
  assert.match(r.stdout, /add the line @AGENTS\.md/);
  assert.equal(fs.readFileSync(path.join(base, 'AGENTS.md'), 'utf8'), 'mine\n');
  assert.equal(fs.readFileSync(path.join(base, 'CLAUDE.md'), 'utf8'), '# ours\n');
  assert.ok(fs.existsSync(path.join(base, 'human.manage')));
});

test('hs init still refuses when human.manage exists (exit 3) and writes nothing', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-core-conf-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.writeFileSync(path.join(base, 'human.manage'), 'x\n');
  const r = spawnSync(process.execPath, [BIN, 'init'], { cwd: base, encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.ok(!fs.existsSync(path.join(base, 'AGENTS.md')));
});

test('hs init --doc-lang en writes English placeholders, agent files and semantic_language [en]', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-en-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  fs.writeFileSync(path.join(base, 'src', 'A.java'), 'class A {\n  int f(int x) {\n    return x;\n  }\n}\n');
  const r = spawnSync(process.execPath, [BIN, 'init', '--doc-lang', 'en'], { cwd: base, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const hs = fs.readFileSync(path.join(base, 'human', 'A.hs'), 'utf8');
  assert.match(hs, /UNREVIEWED: describe the observed behavior of A\.f\/1\./);
  assert.doesNotMatch(hs, /CHƯA XÁC NHẬN/);
  assert.match(fs.readFileSync(path.join(base, 'human.manage'), 'utf8'), /^semantic_language: \[en\]$/m);
  assert.match(fs.readFileSync(path.join(base, 'AGENTS.md'), 'utf8'), /^# AGENTS\.md: rules for agents/m);
});

test('init recommends an upstream skill update without replacing the project copy', async (t) => {
  const { main } = require('../src/cli');
  const root = tmpDir(t);
  const file = path.join(root, '.claude/skills/hs/SKILL.md');
  const installed = '---\nname: hs\nmetadata:\n  version: "0.1.0"\n---\nProject edits\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, installed);
  const requests = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(url);
    assert.equal(opts.redirect, 'error');
    return new Response(installed.replace('0.1.0', '0.12.0'));
  });
  let output = '';
  const stream = { write: (text) => { output += text; } };
  const args = ['init', '--dir', root];
  assert.equal(await main(args, { out: stream, err: stream }), 0);
  assert.match(output, /0\.12\.0 is available on GitHub.+hs skill update/);
  assert.match(requests[0], /\/HumanScript\/main\/skills\/hs\/SKILL\.md$/);
  assert.equal(fs.readFileSync(file, 'utf8'), installed);
  output = '';
  assert.equal(await main(args, { out: stream, err: stream }), 3);
  assert.match(output, /0\.12\.0 is available/);
  assert.equal(await main([...args, '--offline'], { out: stream, err: stream }), 3);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('an unpublished upstream skill does not prevent init', async (t) => {
  const { main } = require('../src/cli');
  const root = tmpDir(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  let output = '';
  const stream = { write: (text) => { output += text; } };
  assert.equal(await main(['init', '--dir', root], { out: stream, err: stream }), 0);
  assert.match(output, /has not been published on GitHub yet/);
  assert.ok(fs.existsSync(path.join(root, '.human', 'baseline.json')));
});

function writeFixture(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

test('init adopts the Spring Boot Maven production tree and records its qualified entry', (t) => {
  const root = tmpDir(t);
  const source = 'package com.example;\nimport org.springframework.boot.SpringApplication;\npublic class ShopApplication { public static void main(String[] args) { SpringApplication.run(ShopApplication.class, args); } }\n';
  writeFixture(root, {
    'pom.xml': '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId></parent></project>',
    'src/main/java/com/example/ShopApplication.java': source,
    'src/test/java/com/example/ShopApplicationTest.java': 'package com.example; class ShopApplicationTest {}',
    'src/main/resources/application.yml': 'spring: {}\n',
  });
  const preview = hs(['init', '--dir', root, '--dry-run']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Java \(Spring Boot\), source src\/main\/java, build maven/);
  assert.ok(!fs.existsSync(path.join(root, 'human.manage')));
  const result = hs(['init', '--dir', root, '--doc-lang', 'en']);
  assert.equal(result.code, 0, result.stderr);
  const { loadProject } = require('../src/project');
  const cfg = loadProject(root);
  assert.equal(cfg.main, 'com.example.ShopApplication');
  assert.equal(cfg.framework, 'Spring Boot');
  assert.deepEqual(fs.readdirSync(path.join(root, 'human', 'com', 'example')), ['ShopApplication.hs']);
  assert.equal(fs.readFileSync(path.join(root, 'src/main/java/com/example/ShopApplication.java'), 'utf8'), source);
  assert.match(fs.readFileSync(path.join(root, 'project.context.md'), 'utf8'), /Java \(Spring Boot\)/);
  assert.match(fs.readFileSync(path.join(root, '.agents/skills/hs/SKILL.md'), 'utf8'), /Adopt an existing project/);
});

test('init detects the Gradle Kotlin DSL Spring Boot descriptor', (t) => {
  const root = tmpDir(t);
  writeFixture(root, {
    'build.gradle.kts': 'plugins { java; id("org.springframework.boot") version "4.1.2" }',
    'src/main/java/shop/App.java': 'package shop; class App {}',
  });
  const result = hs(['init', '--dir', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Java \(Spring Boot\), source src\/main\/java, build gradle/);
});

test('init recognizes Node dependencies and a TypeScript source entry, ignoring generated JS', (t) => {
  const root = tmpDir(t);
  writeFixture(root, {
    'package.json': '{"main":"src/server.ts","dependencies":{"fastify":"^5.0.0"}}',
    'tsconfig.json': '{}',
    'src/server.ts': 'export function port(): number { return 3000; }\n',
    'src/server.js': 'export function port() { return 3000; }\n',
  });
  const result = hs(['init', '--dir', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /TypeScript \(fastify\)/);
  assert.match(fs.readFileSync(path.join(root, 'human.manage'), 'utf8'), /main: server/);
  assert.match(fs.readFileSync(path.join(root, 'human', 'server.hs'), 'utf8'), /number port\(\)/);
});

test('init recognizes Python framework declarations and the app source root', (t) => {
  const root = tmpDir(t);
  writeFixture(root, {
    'pyproject.toml': '[project]\nname = "shop"\ndependencies = ["fastapi[standard]>=0.120"]\n',
    'app/main.py': 'from fastapi import FastAPI\n\ndef health() -> str:\n    return "ok"\n',
    'tests/test_health.py': 'def test_health():\n    pass\n',
  });
  const result = hs(['init', '--dir', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Python \(fastapi\), source app/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'human')), ['main.hs']);
});

test('init and run use the configured FastAPI entry point and detect the LangChain dependency', (t) => {
  const root = tmpDir(t);
  writeFixture(root, {
    'pyproject.toml': '[project]\nname = "shop"\ndependencies = ["fastapi[standard]", "langchain"]\n\n[tool.fastapi]\nentrypoint = "backend.gateway:application"\n',
    'uv.lock': '',
    'backend/gateway.py': 'from fastapi import FastAPI\napplication = FastAPI()\n',
    'backend/service.py': 'def greet(name: str) -> str:\n    return name\n',
    'tests/test_service.py': 'def test_greet():\n    pass\n',
  });
  const result = hs(['init', '--dir', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Python \(fastapi, langchain\), source backend/);
  const cfg = require('../src/project').loadProject(root);
  assert.equal(cfg.asgiEntry, 'backend.gateway:application');
  assert.equal(cfg.main, '');
  assert.deepEqual(fs.readdirSync(path.join(root, 'human')).sort(), ['gateway.hs', 'service.hs']);
  const context = fs.readFileSync(path.join(root, 'project.context.md'), 'utf8');
  assert.match(context, /`human\/service\.hs` ↔ `backend\/service\.py`/);
  assert.match(context, /`pyproject\.toml`/);
  assert.match(context, /`backend\.gateway:application`/);
  if (spawnSync('python3', ['--version']).status === 0) {
    const run = hs(['run', '--dir', root]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Python syntax check passed.*uv run fastapi dev --entrypoint backend.gateway:application/);
  }
});

test('init uses direct Node start commands but leaves shell and framework launchers to the project', (t) => {
  const root = tmpDir(t);
  writeFixture(root, {
    'package.json': '{"scripts":{"start":"node ./src/api.js"},"dependencies":{"express":"^5"}}',
    'src/api.js': 'function port() { return 3000; }\n',
  });
  const result = hs(['init', '--dir', root]);
  assert.equal(result.code, 0, result.stderr);
  const cfg = require('../src/project').loadProject(root);
  assert.equal(cfg.framework, 'express');
  assert.equal(cfg.main, 'api');
});

test('native context gives providers relevant imports and declarations without sibling bodies', () => {
  const { scanTexts } = require('../src/scan');
  const { nativeContext } = require('../src/native-context');
  const { buildPrompt, buildVerifyPrompt } = require('../src/providers');
  const cfg = { language: 'java', build: 'maven', framework: 'Spring Boot', src: 'src/main/java', main: 'shop.Shop' };
  const file = 'src/main/java/shop/Shop.java';
  const scan = scanTexts([{ file, text: 'package shop;\nimport shop.Rates;\nclass Shop { int total() { return 1; } }' },
    { file: 'src/main/java/shop/Rates.java', text: 'class Rates { int rate() { return 987654321; } }' },
    { file: 'src/main/java/shop/Other.java', text: 'class Other { int hidden() { return 999999999; } }' }], 'java');
  const op = { dir: 'a2b', key: 'Shop.total/0', className: 'Shop', sourceFile: 'human/Shop.hs', targetFile: file, sourceText: 'Use Rates to calculate the total.', targetText: 'int total() { return 1; }' };
  const native = nativeContext(cfg, scan, op);
  assert.deepEqual(native.imports, ['shop', 'shop.Rates']);
  assert.deepEqual(native.symbols, [{ key: 'Rates.rate/0', signature: 'int rate()' }]);
  assert.equal(native.humanFile, 'human/Shop.hs');
  assert.equal(native.nativeFile, file);
  const reverse = nativeContext(cfg, scan, { ...op, dir: 'b2a', sourceFile: file, targetFile: op.sourceFile });
  assert.equal(reverse.humanFile, native.humanFile);
  assert.equal(reverse.nativeFile, native.nativeFile);
  for (const prompt of [buildPrompt({ ...op, native }), buildVerifyPrompt({ ...op, native, candidate: op.targetText })]) {
    assert.match(prompt, /NATIVE_CONTEXT[\s\S]*Spring Boot[\s\S]*shop\.Shop[\s\S]*human\/Shop\.hs[\s\S]*src\/main\/java\/shop\/Shop\.java[\s\S]*Rates\.rate\/0/);
    assert.doesNotMatch(prompt, /987654321|999999999|Other\.hidden/);
  }
});
