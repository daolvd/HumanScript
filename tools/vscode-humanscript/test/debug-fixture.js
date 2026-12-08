'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadProject } = require('../../hs-cli/src/project');
const { saveBaseline, scanBoth, writeMaps } = require('../../hs-cli/src/sync');
const { hierarchyIndex } = require('../../hs-cli/src/hierarchy');
const { sourceBinding } = require('../../hs-cli/src/debug-steps');
const { sha256 } = require('../../hs-cli/src/util');

const nodeMain = `const { spawn } = require('node:child_process');
const { Worker, isMainThread, workerData } = require('node:worker_threads');
if (!isMainThread) console.log(target(workerData));
else if (process.argv.includes('--debug-worker')) new Worker(__filename, { workerData: 37 });
else if (process.argv.includes('--debug-child')) spawn(process.execPath, [__filename, '--child'], { stdio: 'inherit' });
else console.log(target(37));
`;

const sources = {
  java: ['Main.java', `public class Main {
    static int target(int value) {
        int result = normalize(value);
        for (int i = 0; i < 2; i++) {
            if (i == 0) result += 1;
        }
        return result;
    }
    static int normalize(int value) {
        if (value < 0) throw new IllegalArgumentException("HS_DEBUG_EXPECTED_FAILURE");
        return value + 4;
    }
    public static void main(String[] args) throws Exception {
        if (args.length > 0 && args[0].equals("fail with spaces") && args[1].equals("a\\\"b")) target(-1);
        Thread worker = new Thread(() -> {
            if (target(37) != 42) throw new AssertionError("wrong result");
        }, "human-worker");
        worker.start();
        worker.join();
    }
}
`],
  rust: ['main.rs', `fn target(value: i32) -> i32 {
    let result = value + 5;
    result
}
fn main() {
    let worker = std::thread::Builder::new().name("human-worker".to_string())
        .spawn(|| target(37)).unwrap();
    assert_eq!(worker.join().unwrap(), 42);
}
`],
  python: ['main.py', `import threading

def target(value: int) -> int:
    result = value + 5
    return result

if __name__ == "__main__":
    worker = threading.Thread(target=lambda: target(37), name="human-worker")
    worker.start()
    worker.join()
`],
  javascript: ['main.js', `function target(value) {
    const result = value + 5;
    return result;
}
${nodeMain}
`],
  typescript: ['main.ts', `function target(value: number): number {
    const result = value + 5;
    return result;
}
${nodeMain}
`],
  gdscript: ['main.gd', `extends Node

func target(value: int) -> int:
    var result = value + 5
    return result

func _ready() -> void:
    print(target(37))
    get_tree().quit()
`],
};

function makeFixture(root, language) {
  const [name, source] = sources[language];
  const write = (file, text) => {
    const abs = path.join(root, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  const owner = path.parse(name).name;
  write(`src/${name}`, source);
  if (language === 'rust') {
    write('Cargo.toml', '[package]\nname = "hs-debug-fixture"\nversion = "0.1.0"\nedition = "2021"\n');
    execFileSync('cargo', ['generate-lockfile', '--offline'], { cwd: root });
  }
  if (language === 'gdscript') {
    write('project.godot', '[application]\nconfig/name="HS Debug Fixture"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    write('main.tscn', '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://src/main.gd" id="1"]\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n');
  }
  write('human.manage', `modules:\n  app:\n    language: ${language}\n    main: ${owner}\n    src: src\n    human: human\n    sync: BIDIRECTIONAL\n`);
  write(`human/${owner}.hs`, `class ${owner}${language === 'gdscript' ? ' extends Node' : ''} {\n    int target(int value) {\n        return value + 5\n    }\n}\n`);
  acceptFixture(root);
}

function acceptFixture(root) {
  const cfg = loadProject(root);
  const { H, N } = scanBoth(root, cfg);
  const index = (side) => Object.fromEntries([...side.members].map(([id, item]) => [id, { hash: item.hash, logic: item.logic, file: item.file }]));
  saveBaseline(root, { version: 1, module: 'app', H: index(H), N: index(N), hierarchy: { H: hierarchyIndex(H), N: hierarchyIndex(N) } });
  writeMaps(root, H, N);
}

function addJavaSteps(root) {
  const human = 'human/Main.hs';
  const native = 'src/Main.java';
  const sourceHashes = Object.fromEntries([human, native].map((file) => [file, sha256(fs.readFileSync(path.join(root, file)))]));
  const span = (file, line, startColumn, endColumn) => ({ path: file, startLine: line, endLine: line, startColumn, endColumn });
  const provenance = span(human, 3, 9, 15);
  const functionId = 'Main.target/1';
  const statementId = 'return-adjusted-value';
  const steps = [
    { id: 'call-normalize', description: 'Call the normalization helper', operation: 'call', inputs: ['value'],
      outputs: ['result'], effects: [], callTarget: 'Main.normalize/1', onError: 'propagate', next: ['check-value'] },
    { id: 'check-value', description: 'Reject a negative value', operation: 'branch', inputs: ['value'],
      outputs: [], effects: [], callTarget: null, onError: 'throw', next: ['adjust-value'] },
    { id: 'adjust-value', description: 'Adjust the normalized result', operation: 'loop', inputs: ['result'],
      outputs: ['result'], effects: [], callTarget: null, onError: null, next: [] },
  ].map((step, order) => ({ ...step, order, provenance, statementId }));
  const records = steps.map(({ id }, order) => ({
    statementId, semantic: provenance, stepIds: [id], irIds: ['fixture-' + id],
    native: [span(native, [3, 10, 4][order], 9, 12)], quality: 'exact', reason: null,
  }));
  for (const [folder, doc] of [
    ['steps', { schemaVersion: '0.3', functionId, steps }],
    ['maps', { schemaVersion: '0.3', moduleId: 'app', functionId, buildId: sourceBinding(sourceHashes), sourceHashes, records }],
  ]) {
    const dir = path.join(root, '.human', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'target.json'), JSON.stringify(doc));
  }
}

module.exports = { makeFixture, acceptFixture, addJavaSteps };
