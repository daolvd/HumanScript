'use strict';

// hs init: creates the HumanScript project files. When the project already holds native code,
// it also creates a mirrored human/ skeleton (signatures only, bodies marked
// as unreviewed prose) and records the accepted baseline so that `hs sync` starts from a clean state.

const fs = require('fs');
const path = require('path');
const { Diag, exists, posix, writeNew } = require('./util');
const { scanSource, scanTexts } = require('./scan');
const { saveBaseline, writeMaps } = require('./sync');
const { hierarchyIndex } = require('./hierarchy');
const { supportedNames } = require('./langs');
const { SWIFT_SDKS } = require('./langs/swift');
const { discoverProject } = require('./discover');
const { nativeFiles, safeProjectPath } = require('./project');
const { bundledSkills, skillUpdateNotice } = require('./skill');

const HUMAN = 'human';
const PROJECT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function contextPaths(configFiles, nativeEntries, en) {
  const files = nativeEntries.slice(0, 6).map(({ humanFile, srcFile }) => `- \`${humanFile}\` ↔ \`${srcFile}\``);
  const mapping = en
    ? 'Paths normally mirror the layout under the configured source root. Look up the member ID in `.human/maps.json` for the current accepted file pair.'
    : 'Đường dẫn thường giữ nguyên cấu trúc tương đối so với source root. Tra ID member trong `.human/maps.json` để biết cặp file đã chấp nhận hiện tại.';
  const config = en
    ? 'Native configuration is maintained in its own files.'
    : 'Cấu hình native được quản lý trong các file riêng của dự án.';
  const initial = en ? 'File pairs created by init (examples)' : 'Ví dụ cặp file được tạo khi init';
  return `${mapping}\n${files.length ? `\n${initial}\n\n${files.join('\n')}\n` : ''}\n${config}${configFiles.length ? `\n\n${configFiles.map((file) => `- \`${file}\``).join('\n')}` : ''}\n`;
}

// Project context for the agents: read by `hs sync` and sent with each member (as data), never the whole repo.
function contextFor(name, { lang, src, build, framework, swiftSdk, asgiEntry, configFiles }, main, nativeEntries) {
  return `# Ngữ cảnh dự án ${name}

File này để cả người và agent (Claude, Codex, agy) cùng hiểu dự án. \`hs sync\` gửi nội dung này kèm từng member cần dịch, nên giữ ngắn và thực tế. Không để bí mật, API key, token hay dữ liệu cá nhân vào đây.

## Dự án này làm gì
(Một đến ba câu: sản phẩm hoặc thư viện này làm việc gì, cho ai dùng.)

## Đang xây dựng gì
(Tính năng hoặc phần đang làm ngay bây giờ, và điều gì chưa làm. Cập nhật khi mục tiêu đổi.)

## Ngôn ngữ
- Tài liệu và ý định (intent): tiếng Việt, thuật ngữ kỹ thuật giữ tiếng Anh.
- Code native: ${lang.label}${framework ? ` (${framework})` : ''}.
- Thư mục mã nguồn: \`${src}\`.
${framework ? '' : '- Framework: chưa nhận diện. Đồng bộ bằng adapter ngôn ngữ native.\n'}
## Ánh xạ file và cấu hình
${contextPaths(configFiles, nativeEntries, false)}

## Kiến trúc và quy ước
(Các class chính và vai trò của chúng, quy ước đặt tên, cách xử lý lỗi.)

## Ràng buộc
(Ví dụ: không gọi mạng thật trong test, không thêm dependency mới, không đổi chữ ký public.)

## Build và chạy
- Build: ${build} (xem human.manage).
${asgiEntry ? `- Điểm vào ASGI: \`${asgiEntry}\`.\n` : main ? `- Điểm vào: \`${main}\`.\n` : ''}${swiftSdk ? `- SDK kiểm tra kiểu: \`${swiftSdk}\`.\n` : ''}- Kiểm tra hoặc chạy: hs run${build === 'maven' || build === 'gradle' ? ' --allow-project-build' : ''}.
`;
}

/** Rules for any agent working in the project. Claude Code reads CLAUDE.md, which imports this file. */
function agentsFor(name, { lang, src }) {
  return `# AGENTS.md: quy tắc cho agent trong dự án ${name}

File này do \`hs init\` tạo. Mọi agent (Claude Code, Codex, agy) làm việc trong dự án này phải đọc file này trước. Người dùng có thể sửa nó.

## Cấu trúc
- \`project.context.md\`: dự án làm gì và đang xây dựng gì. Đọc trước khi bắt đầu việc mới.
- Skill \`hs\`: đọc \`.agents/skills/hs/SKILL.md\` để cấu hình, tạo tính năng và đồng bộ.
- Khi viết hoặc sửa file \`.hs\`, đọc \`.agents/skills/humanscript-writer/SKILL.md\`. Khi kiểm tra hoặc chuyển HumanScript sang native, đọc \`.agents/skills/humanscript-compiler/SKILL.md\`.
- Tra ID member trong \`.human/maps.json\` để tìm cặp file HumanScript ↔ native. Đọc file native tương ứng và chữ ký các symbol liên quan trước khi sửa HumanScript.
- \`${src}/\`: code native (${lang.label}). Đây là code chạy thật.
- \`human/\`: HumanScript, mô tả cùng member bằng văn xuôi. Đây là phía người đọc và sửa.
- \`human.manage\`: manifest (ngôn ngữ, build, main). \`human.rules\`: chính sách.
- \`.human/baseline.json\`, \`.human/maps.json\`: trạng thái đã chấp nhận và ánh xạ member. Không sửa tay.

## Quy tắc
1. Đồng bộ và chạy bằng CLI \`hs\`: \`hs sync a2b|b2a|both\`, \`hs run\`. Không viết lại logic đồng bộ, không tạo file shell hay batch cho việc này.
2. Chiều đồng bộ theo \`sync:\` trong \`human.manage\`: FORWARD chỉ cho \`a2b\`; BIDIRECTIONAL cho \`a2b\`, \`b2a\`, \`both\`. Không chạy chiều manifest không cho phép.
3. Lệnh sync thực hiện đồng bộ ngay khi được yêu cầu. Dùng \`--preview\` khi chỉ cần xem trước.
4. Dòng \`CHƯA XÁC NHẬN\` là mô tả chưa được người duyệt. Không tự điền hành vi thay người dùng. Nếu được yêu cầu điền, báo lại đã điền gì.
5. Khi mô tả mơ hồ, hỏi người dùng. Không tự đoán ý định. Lỗi mơ hồ là lỗi ở source, không tự sửa.
6. Xung đột (cả hai phía cùng đổi một member) không tự giải quyết. Hiện cả hai bên và hỏi người dùng giữ bên nào.
7. Không đưa bí mật, API key, token hay dữ liệu cá nhân vào repo, vào \`project.context.md\`, hay vào prompt gửi agent. \`hs sync\` gửi member đang dịch và \`project.context.md\` cho nhà cung cấp agent.
8. Không gọi mạng thật trong test. Không thêm dependency mới khi chưa được duyệt.
9. Báo kết quả thực tế của lệnh: exit code, file đã đổi và lỗi nếu có. Không nói là đã đồng bộ khi chưa thấy output.
10. Không commit \`.human/journal/\` và \`.human/stage/\` (cục bộ). \`.human/baseline.json\` và \`.human/maps.json\` nên commit.
`;
}

/** English versions, used with --doc-lang en (semantic_language: [en]). */
function contextForEn(name, { lang, src, build, framework, swiftSdk, asgiEntry, configFiles }, main, nativeEntries) {
  return `# Project context: ${name}

This file is for both people and agents. \`hs sync\` sends it with each member it translates, so keep it short and true. Never put secrets, API keys, tokens or personal data here.

## What this project does
(One to three sentences: what this product or library does, and for whom.)

## What is being built now
(The feature or part being worked on now, and what is not done yet. Update it when the goal changes.)

## Language
- Documentation and intent: English.
- Native code: ${lang.label}${framework ? ` (${framework})` : ''}.
- Source directory: \`${src}\`.
${framework ? '' : '- Framework: not detected. Sync uses the native language adapter.\n'}
## File mapping and configuration
${contextPaths(configFiles, nativeEntries, true)}

## Architecture and conventions
(Main classes and their roles, naming conventions, error handling.)

## Constraints
(For example: no real network calls in tests, no new dependencies, no changes to public signatures.)

## Build and run
- Build: ${build} (see human.manage).
${asgiEntry ? `- ASGI entry point: \`${asgiEntry}\`.\n` : main ? `- Entry point: \`${main}\`.\n` : ''}${swiftSdk ? `- SDK for type checking: \`${swiftSdk}\`.\n` : ''}- Validate or run: hs run${build === 'maven' || build === 'gradle' ? ' --allow-project-build' : ''}.
`;
}

function agentsForEn(name, { lang, src }) {
  return `# AGENTS.md: rules for agents in ${name}

Created by \`hs init\`. Every agent (Claude Code, Codex, agy) working in this project reads this file first. The user may edit it.

## Layout
- \`project.context.md\`: what the project does and what is being built. Read it before starting new work.
- Read the \`hs\` skill at \`.agents/skills/hs/SKILL.md\` for project setup, feature development and sync.
- When writing or editing \`.hs\` files, read \`.agents/skills/humanscript-writer/SKILL.md\`. When checking HumanScript or converting it to native code, read \`.agents/skills/humanscript-compiler/SKILL.md\`.
- Look up the member ID in \`.human/maps.json\` for its HumanScript ↔ native file pair. Read the native file and relevant symbol signatures before editing HumanScript.
- \`${src}/\`: the ${lang.label} code that actually runs.
- \`human/\`: the HumanScript description of the same members, written as plain prose.
- \`human.manage\`: the manifest (language, build, main, sync). \`human.rules\`: policy.
- \`.human/baseline.json\` and \`.human/maps.json\`: accepted state and member mapping. Do not edit by hand.

## Rules
1. Sync and run only through the \`hs\` CLI: \`hs sync a2b|b2a|both\`, \`hs run\`, \`hs status\`. Do not rewrite the sync logic and do not create shell or batch files for it.
2. The direction must be allowed by \`sync:\` in \`human.manage\` (FORWARD allows only a2b; BIDIRECTIONAL allows a2b, b2a and both).
3. A sync request applies immediately. Use \`--preview\` when only a preview is requested.
4. A line marked \`UNREVIEWED\` is not approved. Do not fill in behavior on the user's behalf.
5. When a description is ambiguous, ask the user. Do not guess intent.
6. Both sides changed the same member is a conflict. Do not resolve it yourself: show both sides and ask which one to keep (then \`--prefer human|native\`).
7. Do not put secrets, API keys, tokens or personal data in the repo, in \`project.context.md\`, or in prompts sent to an agent. \`hs sync\` sends the member being translated and \`project.context.md\` to the agent provider.
8. No real network calls in tests. Do not add dependencies without approval.
9. Report the actual command result: exit code, changed files and any blocker. Do not say a sync succeeded without seeing its output.
10. Do not commit \`.human/journal/\` or \`.human/stage/\` (local). \`.human/baseline.json\` and \`.human/maps.json\` should be committed.
`;
}

const CLAUDE_MD_EN = `# CLAUDE.md

@AGENTS.md

## Claude Code in this project
- The \`hs\` skill is in \`.claude/skills/hs/SKILL.md\`. Use it for \`/hs init\`, \`/hs sync\`, \`/hs run\` and \`/hs status\`.
- Read \`project.context.md\` before starting new work.
- These files were created by \`hs init\`. Change them only when the user agrees.
`;

const CLAUDE_MD = `# CLAUDE.md

@AGENTS.md

## Claude Code trong dự án này
- Skill \`hs\` nằm ở \`.claude/skills/hs/SKILL.md\`. Dùng nó cho \`/hs init\`, \`/hs sync\` và \`/hs run\`.
- Đọc \`project.context.md\` trước khi bắt đầu việc mới.
- Các file này do \`hs init\` tạo. Chỉ sửa khi người dùng đồng ý.
`;

// Same policy as examples/http-java/human.rules.
const RULES = `# HumanScript policy (generated by hs init). Keys are normative; see spec/10-testing-security.md.
ambiguity: error
prefer_existing_symbols: true
new_dependencies: review
public_api_change: review
schema_change: review
native_behavior_change: review
mapping_required: true
helper_notifications: required
network: deny
`;

// Single module "app", matching examples/http-java/human.manage and contracts/manager.schema.json.
const MANIFEST = `# HumanScript manifest (spec/05-manager.md). Generated by hs init; edit as needed.
project: {{NAME}}
autosync: false
provider: claude --model haiku
semantic_language: {{SEMLANG}}
modules:
  app:
    language: {{LANGUAGE}}
    build: {{BUILD}}
    human: ${HUMAN}
    src: {{SRC}}
{{MAIN}}{{CONFIG}}    sync: BIDIRECTIONAL
    lib: {}
policies:
  ambiguity: error
  new_dependencies: review
  step_review: on_material_change
`;

/** main is declared only when the native side has a real entry point (Java: class Main; others: src/main.<ext>). */
function manifestFor(name, { lang, src, build, framework, swiftSdk, asgiEntry }, mainValue, docLang = 'vi') {
  const scalar = (value) => /^[A-Za-z0-9_./-]+$/.test(value) ? value : JSON.stringify(value);
  const config = `${framework ? `      framework: ${framework}\n` : ''}${swiftSdk ? `      swift_sdk: ${swiftSdk}\n` : ''}${asgiEntry ? `      asgi_entry: ${scalar(asgiEntry)}\n` : ''}`;
  return MANIFEST.replace('{{NAME}}', name)
    .replace('{{SEMLANG}}', docLang === 'en' ? '[en]' : '[vi, en]')
    .replace('{{LANGUAGE}}', lang.label)
    .replace('{{BUILD}}', build)
    .replace('{{SRC}}', () => scalar(src))
    .replace('{{CONFIG}}', config ? `    config:\n${config}` : '')
    .replace('{{MAIN}}', () => mainValue ? `    main: ${scalar(mainValue)}\n` : '');
}

const USAGE = `Usage: hs init [--target LANG] [--src PATH] [--swift-sdk SDK] [--doc-lang vi|en] [--name NAME] [--dir PATH] [--dry-run] [--offline]

  init       Create human.manage, human.rules, project.context.md, AGENTS.md, CLAUDE.md, the bundled skills
             in .claude/skills/ and .agents/skills/, and the mirrored human/ skeleton of the discovered source tree.
             Never overwrites. If human.manage, human.rules, a human/ file or the baseline exists, nothing is
             written (exit 3). An existing project.context.md, AGENTS.md, CLAUDE.md or skill copy is kept.
  --doc-lang Language of the prose, placeholders and agent files: vi (default) or en.
  --target   Native language: ${supportedNames().join(', ')}. Default: detected from existing source.
  --src      Project-relative native source directory. Resolves ambiguous source layouts.
  --swift-sdk  Swift SDK for type checking: ${SWIFT_SDKS.join(' or ')}. Default: inferred for a single-platform Xcode project.
  --name     Project name (default: directory name). Letters, digits, '_' and '-'.
  --dir      Project root (default: current directory). Must already exist.
  --dry-run  Print what would be created; write nothing.
  --offline  Skip the optional GitHub skill version check.
`;

function parseInitArgs(args) {
  const opts = { target: null, src: null, name: null, dir: '.', dryRun: false, offline: false, docLang: 'vi' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--offline') {
      opts.offline = true;
      continue;
    }
    if (!['--target', '--src', '--swift-sdk', '--name', '--dir', '--doc-lang'].includes(arg)) throw new Diag(64, `hs init: unknown option '${arg}'`);
    if (i + 1 >= args.length) throw new Diag(64, `hs init: ${arg} requires a value`);
    const value = args[++i];
    if (arg === '--doc-lang') {
      if (value !== 'vi' && value !== 'en') throw new Diag(64, `hs init: --doc-lang must be vi or en, not '${value}'`);
      opts.docLang = value;
    } else if (arg === '--target') opts.target = value;
    else if (arg === '--src') opts.src = value;
    else if (arg === '--swift-sdk') opts.swiftSdk = value;
    else if (arg === '--name') opts.name = value;
    else opts.dir = value;
  }
  return opts;
}

/**
 * Signature-level HumanScript skeleton of one native file. Bodies become unreviewed prose placeholders;
 * unsupported code is kept as native-only comments. Supported container declarations keep their hierarchy.
 */
const SKELETON_TEXT = {
  vi: {
    header: (f) => `/** Mục đích: CHƯA XÁC NHẬN (quan sát từ native ${f}). */`,
    classPurpose: (n) => `CHƯA XÁC NHẬN: mục đích của class ${n}.`,
    purpose: (k) => `CHƯA XÁC NHẬN: mục đích của ${k}.`,
    body: (k) => `CHƯA XÁC NHẬN: mô tả hành vi quan sát được của ${k}.`,
    nativeOnly: 'native-only (chưa chuyển đổi)',
  },
  en: {
    header: (f) => `/** Purpose: UNREVIEWED (observed from native ${f}). */`,
    classPurpose: (n) => `UNREVIEWED: purpose of class ${n}.`,
    purpose: (k) => `UNREVIEWED: purpose of ${k}.`,
    body: (k) => `UNREVIEWED: describe the observed behavior of ${k}.`,
    nativeOnly: 'native-only (not converted)',
  },
};

function renderSkeleton(srcFile, text, langId = 'java', docLang = 'vi', index = null) {
  const T = SKELETON_TEXT[docLang] || SKELETON_TEXT.vi;
  const scan = index ? {
    types: [...index.types.values()].filter((t) => t.file === srcFile),
    members: [...index.members.values()].filter((m) => m.file === srcFile),
    unsupported: index.files.get(srcFile).scan.unsupported,
  } : scanSource(text, langId, srcFile);
  const lines = [T.header(srcFile)];
  for (const t of scan.types) {
    if (t.unsupportedHierarchy) {
      lines.push(`// ${T.nativeOnly}: ${t.name} (unsupported base declaration)`);
      continue;
    }
    const word = t.kind === 'interface' ? 'interface' : 'class';
    lines.push(`${t.hsHeader || `${word} ${t.name}`} {`);
    lines.push(`    purpose("${T.classPurpose(t.name)}")`);
    for (const m of scan.members.filter((x) => x.className === t.name)) {
      if (m.kind === 'method' && m.hasBody) {
        lines.push(`    ${m.hsHeader} {`);
        lines.push(`        purpose("${T.purpose(m.key)}")`);
        lines.push(`        ${T.body(m.key)}`);
        lines.push('    }');
      } else {
        lines.push(`    ${m.hsHeader};`);
      }
    }
    for (const u of scan.unsupported.filter((x) => x.cls === t.name)) {
      lines.push(`    // ${T.nativeOnly}: ${u.text}`);
    }
    lines.push('}');
  }
  for (const u of scan.unsupported.filter((x) => x.cls === null || !scan.types.some((t) => t.name === x.cls))) {
    lines.push(`// ${T.nativeOnly}: ${u.text}`);
  }
  return `${lines.join('\n')}\n`;
}

function sideIndex(scan) {
  const out = {};
  for (const [key, m] of scan.members) out[key] = { file: m.file, hash: m.hash, logic: m.logic };
  return out;
}

async function init(args, out, err) {
  let opts;
  try {
    opts = parseInitArgs(args);
  } catch (e) {
    if (e instanceof Diag) {
      err.write(`${e.message}\n`);
      return e.exitCode;
    }
    throw e;
  }

  const root = path.resolve(opts.dir);
  let isDir = false;
  try {
    isDir = fs.statSync(root).isDirectory();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!isDir) {
    err.write(`hs init: project directory does not exist: ${root}\n`);
    return 64;
  }
  // Default name comes from the directory: keep letters, digits, '_' and '-', and start with a letter.
  const derived = path.basename(path.resolve(root)).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z]+/, '');
  const name = opts.name === null ? (derived || 'project') : opts.name;
  if (!PROJECT_NAME.test(name)) {
    err.write(`hs init: invalid project name '${name}'. Use --name with letters, digits, '_' or '-', starting with a letter.\n`);
    return 64;
  }

  let project;
  try {
    project = discoverProject(root, opts);
  } catch (e) {
    if (e instanceof Diag) {
      err.write(`hs init: ${e.message}\n`);
      return e.exitCode;
    }
    throw e;
  }

  const { lang, src, build, framework } = project;
  const nativeEntries = nativeFiles(root, src, lang.ext).map((rel) => {
    const srcFile = posix(path.join(src, rel));
    return {
      srcFile,
      humanFile: posix(path.join(HUMAN, rel.slice(0, rel.length - lang.ext.length) + '.hs')),
      text: fs.readFileSync(path.join(root, srcFile), 'utf8'),
    };
  });

  let skeletons;
  let H;
  let N;
  let mainValue = null;
  try {
    N = scanTexts(nativeEntries.map((e) => ({ file: e.srcFile, text: e.text })), lang.id);
    skeletons = nativeEntries.map((e) => ({ rel: e.humanFile, content: renderSkeleton(e.srcFile, e.text, lang.id, opts.docLang, N) }));
    if (lang.id === 'java') {
      const mains = [...N.members.values()].filter((m) => m.name === 'main' && m.arity === 1 &&
        /\bpublic\s+static\s+void\s+main\s*\(/.test(m.header) && /\bString\s*(?:\[\]|\.\.\.)/.test(m.paramsText));
      const springMains = mains.filter((m) => /\bSpringApplication\s*\.\s*run\s*\(/.test(m.text));
      const selected = framework && springMains.length ? springMains : mains;
      if (selected.length === 1) {
        const m = selected[0];
        const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(N.files.get(m.file).text)?.[1];
        mainValue = pkg ? `${pkg}.${m.className}` : m.className;
      }
    } else if (lang.id === 'csharp' && exists(path.join(root, src, 'Program.cs'))) {
      mainValue = 'Program';
    } else if (project.entry) {
      mainValue = project.entry;
    } else if (!project.asgiEntry && exists(path.join(root, src, `main${lang.ext}`))) {
      mainValue = 'main';
    } else if (lang.id === 'swift' && !framework && !project.swiftSdk) {
      const mains = nativeEntries.filter((entry) => /^\s*@main\b/m.test(entry.text));
      if (mains.length === 1) mainValue = posix(path.relative(src, mains[0].srcFile)).slice(0, -lang.ext.length);
    }
    H = scanTexts(skeletons.map((s) => ({ file: s.rel, text: s.content })), 'hs');
  } catch (e) {
    if (e instanceof Diag) {
      err.write(`hs init: ${e.message}\n`);
      return e.exitCode;
    }
    throw e;
  }

  let skills;
  try {
    skills = bundledSkills();
  } catch (e) {
    err.write(`hs init: cannot read bundled skills (${e.message}). Reinstall the HumanScript kit.\n`);
    return 7;
  }
  const skillText = skills.find(({ name }) => name === 'hs').content;

  const en = opts.docLang === 'en';
  const targets = [
    { rel: 'human.manage', content: manifestFor(name, project, mainValue, opts.docLang) },
    { rel: 'human.rules', content: RULES },
    ...skeletons,
  ];
  if (skeletons.length === 0) targets.push({ rel: `${HUMAN}/.gitkeep`, content: '' });
  // Files a project may already have: an existing copy is kept and reported, never overwritten.
  const optional = [
    { rel: 'project.context.md', content: en ? contextForEn(name, project, mainValue, nativeEntries) : contextFor(name, project, mainValue, nativeEntries) },
    { rel: 'AGENTS.md', content: en ? agentsForEn(name, project) : agentsFor(name, project) },
    { rel: 'CLAUDE.md', content: en ? CLAUDE_MD_EN : CLAUDE_MD },
    ...skills,
  ];
  const kept = optional.filter((t) => exists(path.join(root, t.rel)));
  targets.push(...optional.filter((t) => !kept.includes(t)));

  for (const rel of [...targets, ...kept].map((t) => t.rel).concat('.human/baseline.json', '.human/maps.json')) safeProjectPath(root, rel);
  const conflicts = targets.filter((t) => exists(path.join(root, t.rel))).map((t) => t.rel);
  if (conflicts.length > 0 || exists(path.join(root, '.human', 'baseline.json'))) {
    err.write('hs init: refusing to overwrite existing files (nothing written):\n');
    for (const c of conflicts) err.write(`  exists: ${c}\n`);
    if (exists(path.join(root, '.human', 'baseline.json'))) err.write('  exists: .human/baseline.json\n');
    const notice = await skillUpdateNotice(root, skillText, { offline: opts.offline || opts.dryRun });
    if (notice) err.write(`note: ${notice}\n`);
    return 3;
  }

  const warnings = kept.map((t) => `kept existing ${t.rel}`);
  if (kept.some((t) => t.rel === 'CLAUDE.md') && !/^@AGENTS\.md\s*$/m.test(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'))) {
    warnings.push('note: CLAUDE.md does not import AGENTS.md; add the line @AGENTS.md to it so Claude Code reads the HumanScript rules');
  }
  if (!exists(path.join(root, src))) {
    warnings.push(`warning: no ${src}/ directory in ${root}. hs init does not create native source; add it, or use hs adopt later.`);
  }
  for (const f of lang.projectFiles) {
    if (!exists(path.join(root, f))) warnings.push(`warning: ${lang.label} build uses ${f} in the project root.`);
  }
  if (!framework && nativeEntries.length) warnings.push(`note: no framework detected; using the ${lang.label} adapter for normal sync`);
  if (build === 'maven' || build === 'gradle') warnings.push('note: sync/apply and hs run need --allow-project-build after review of the native build and test configuration');
  const mapped = [...H.members.keys()].filter((k) => N.members.has(k)).length;
  const nativeOnly = [...N.unsupported, ...H.unsupported].length;
  const summary = `language ${lang.label}${framework ? ` (${framework})` : ''}, source ${src}, build ${build}${project.swiftSdk ? ` (${project.swiftSdk})` : ''}: skeleton ${skeletons.length} file(s), ${mapped} member(s) mapped, ${nativeOnly} native-only item(s) not converted`;

  if (opts.dryRun) {
    out.write(`hs init --dry-run: would create in ${root}:\n`);
    for (const t of targets) out.write(`  ${t.rel}\n`);
    out.write(`  .human/baseline.json, .human/maps.json\n`);
    out.write(`  ${summary}\n`);
    for (const w of warnings) out.write(`${w}\n`);
    return 0;
  }

  try {
    for (const t of targets) {
      writeNew(path.join(root, t.rel), t.content);
      out.write(`created ${t.rel}\n`);
    }
  } catch (e) {
    if (e.code === 'EEXIST') {
      err.write('hs init: a target appeared during init; stopped. Files already created stay in place.\n');
      return 3;
    }
    err.write(`hs init: I/O error: ${e.message}\n`);
    return 7;
  }

  const baseline = { version: 1, module: 'app', H: sideIndex(H), N: sideIndex(N), hierarchy: { H: hierarchyIndex(H), N: hierarchyIndex(N) } };
  saveBaseline(root, baseline);
  writeMaps(root, H, N);
  out.write(`Initialized HumanScript project '${name}' in ${root}\n`);
  out.write(`${summary}\n`);
  for (const w of warnings) out.write(`${w}\n`);
  const notice = await skillUpdateNotice(root, skillText, opts);
  if (notice) out.write(`note: ${notice}\n`);
  out.write(`Next: review human/ (lines marked ${en ? 'UNREVIEWED' : 'CHƯA XÁC NHẬN'} are unreviewed), then run: hs status\n`);
  return 0;
}

module.exports = { init, renderSkeleton, USAGE };
