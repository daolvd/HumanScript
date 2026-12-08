'use strict';

const fs = require('fs');
const path = require('path');
const { ADAPTERS, langFor } = require('./langs');
const { SWIFT_SDKS } = require('./langs/swift');
const { Diag, listFiles } = require('./util');
const { checkRelPath, safeProjectPath } = require('./project');

const GRADLE_BUILDS = ['build.gradle', 'build.gradle.kts'];
const GRADLE_SETTINGS = ['settings.gradle', 'settings.gradle.kts'];
const DESCRIPTORS = ['pom.xml', ...GRADLE_BUILDS, ...GRADLE_SETTINGS, 'gradle.properties'];

function readDescriptor(root, file) {
  const abs = safeProjectPath(root, file);
  if (!fs.existsSync(abs)) return '';
  if (!fs.statSync(abs).isFile()) throw new Diag(6, `${file} must be a regular file`);
  const text = fs.readFileSync(abs, 'utf8');
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function javaBuild(root) {
  const pom = readDescriptor(root, 'pom.xml');
  const gradle = GRADLE_BUILDS.map((f) => readDescriptor(root, f)).filter(Boolean);
  if ((pom && gradle.length) || gradle.length > 1) {
    throw new Diag(6, 'multiple Java build descriptors found; initialize a project with a single build system');
  }
  if (pom) return { build: 'maven', framework: /<groupId>\s*org\.springframework\.boot\s*<\/groupId>/.test(pom) ? 'Spring Boot' : '' };
  if (gradle.length) return { build: 'gradle', framework: /['"]org\.springframework\.boot['"]/.test(gradle[0]) ? 'Spring Boot' : '' };
  return { build: 'javac', framework: '' };
}

const NODE_FRAMEWORKS = ['next', 'nuxt', '@nestjs/core', '@sveltejs/kit', '@angular/core',
  'express', 'fastify', 'koa', 'hono', 'react', 'vue', 'svelte', 'vite', 'langchain', '@langchain/core'];
const PYTHON_FRAMEWORKS = ['django', 'fastapi', 'flask', 'starlette', 'sanic', 'litestar', 'pyramid',
  'streamlit', 'gradio', 'scrapy', 'celery', 'pydantic', 'langchain', 'langchain-core', 'langgraph'];

const NODE_CONFIG = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'tsconfig.json'];
const CONFIG_FILES = {
  java: [...DESCRIPTORS, 'src/main/resources/application.properties', 'src/main/resources/application.yml', 'src/main/resources/application.yaml'],
  javascript: NODE_CONFIG,
  typescript: NODE_CONFIG,
  python: ['pyproject.toml', 'uv.lock', 'requirements.txt', 'Pipfile', 'poetry.lock', 'setup.cfg', 'tox.ini', 'pytest.ini'],
  rust: ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'],
  gdscript: ['project.godot', 'export_presets.cfg'],
  csharp: ['global.json', 'Directory.Build.props', 'Directory.Packages.props'],
  swift: ['Package.swift', 'Package.resolved'],
};

// Keep project configuration references as paths. Their contents belong to the native project.
function configFiles(root, lang, xcode) {
  const files = [...CONFIG_FILES[lang.id]];
  if (xcode) files.push(`${xcode}/project.pbxproj`);
  if (lang.id === 'csharp') {
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (item.isFile() && /\.(?:csproj|slnx?)$/.test(item.name)) files.push(item.name);
    }
  }
  return files.filter((file) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile());
}

function packageInfo(root) {
  const file = safeProjectPath(root, 'package.json');
  if (!fs.existsSync(file)) return {};
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return pkg && typeof pkg === 'object' ? pkg : {};
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new Diag(2, 'package.json is not valid JSON');
  }
}

function frameworkInfo(root, lang, pkg) {
  if (lang.id === 'javascript' || lang.id === 'typescript') {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
    return NODE_FRAMEWORKS.filter((name) => Object.hasOwn(deps, name)).join(', ');
  }
  if (lang.id === 'python') {
    const pyproject = readDescriptor(root, 'pyproject.toml');
    const requirements = readDescriptor(root, 'requirements.txt');
    const deps = new Set(PYTHON_FRAMEWORKS.filter((name) => {
      const quoted = new RegExp(`["']${name}(?=["'\\[<>=~; ])`, 'i');
      const line = new RegExp(`^\\s*${name}(?=$|[ \\[<>=~;])`, 'im');
      return quoted.test(pyproject) || line.test(requirements) || new RegExp(`^\\s*${name}\\s*=`, 'im').test(pyproject);
    }));
    if (fs.existsSync(safeProjectPath(root, 'manage.py'))) {
      const main = readDescriptor(root, 'manage.py');
      if (/\bfrom django\.core\.management import execute_from_command_line\b/.test(main)) deps.add('django');
    }
    return [...deps].join(', ');
  }
  return '';
}

function nodeEntry(root, src, lang, pkg) {
  const start = /^node\s+([\w./-]+)$/.exec(pkg.scripts?.start)?.[1];
  for (const file of [start, pkg.main]) {
    if (typeof file !== 'string' || !/^(?:\.\/)?[\w./-]+$/.test(file)) continue;
    const rel = path.posix.normalize(file);
    if (rel.startsWith('../') || !rel.endsWith(lang.ext)) continue;
    const within = path.posix.relative(src, rel);
    if (!within.startsWith('../') && fs.statSync(safeProjectPath(root, rel), { throwIfNoEntry: false })?.isFile()) {
      return within.slice(0, -lang.ext.length);
    }
  }
  return '';
}

function fastApiConfig(root, src) {
  const toml = readDescriptor(root, 'pyproject.toml');
  const table = toml.split(/^\s*\[tool\.fastapi\][ \t]*(?:#.*)?\r?\n/m)[1]?.split(/^\s*\[/m)[0] || '';
  const entry = /^[ \t]*entrypoint[ \t]*=[ \t]*(["'])([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*:[A-Za-z_]\w*)\1[ \t]*(?:#.*)?$/m.exec(table)?.[2];
  if (!entry) return null;
  const module = entry.split(':')[0].replaceAll('.', '/') + '.py';
  for (const base of new Set(['.', src || 'src'])) {
    const file = path.posix.join(base, module);
    if (src && !nativePathContains(src, file)) continue;
    if (!fs.statSync(safeProjectPath(root, file), { throwIfNoEntry: false })?.isFile()) continue;
    const source = file.includes('/') ? file.split('/')[0] : '.';
    return { entry, source: src || source };
  }
  return null;
}

function nativePathContains(src, file) {
  return src === '.' ? !file.includes('/') : file.startsWith(src + '/');
}

function xcodeProjects(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.xcodeproj'))
    .map((entry) => entry.name);
}

function swiftInfo(root, src, xcode, sdk) {
  const descriptor = xcode ? readDescriptor(root, `${xcode}/project.pbxproj`) : '';
  const sdkRoots = new Set([...descriptor.matchAll(/\bSDKROOT\s*=\s*"?(iphoneos|macosx)"?\s*;/g)].map((match) => match[1]));
  if (!sdk && sdkRoots.size > 1) throw new Diag(6, 'Xcode declares both iOS and macOS; select --swift-sdk');
  const inferred = sdkRoots.has('iphoneos') ? 'iphonesimulator' : sdkRoots.has('macosx') ? 'macosx' : '';
  const swiftUI = listFiles(safeProjectPath(root, src), '.swift', { flat: src === '.' }).some((file) =>
    /^\s*import\s+SwiftUI\b/m.test(fs.readFileSync(path.join(root, src, file), 'utf8')));
  return { framework: swiftUI ? 'SwiftUI' : xcode ? 'Xcode' : readDescriptor(root, 'Package.swift') ? 'SwiftPM' : '', swiftSdk: sdk || inferred };
}

function discoverProject(root, { target, src, swiftSdk }) {
  const requested = target || swiftSdk ? langFor(target || 'swift') : null;
  if (swiftSdk && (requested.id !== 'swift' || !SWIFT_SDKS.includes(swiftSdk))) {
    throw new Diag(64, `--swift-sdk requires the Swift target and one of: ${SWIFT_SDKS.join(', ')}`);
  }
  const hasJvmBuild = !requested || requested.id === 'java';
  const jvm = hasJvmBuild ? javaBuild(root) : null;
  const conventional = ['app', 'backend', 'server', 'scripts', 'lib', 'Sources'];
  const pkg = !requested || ['javascript', 'typescript'].includes(requested.id) ? packageInfo(root) : {};
  const asgi = !requested || requested.id === 'python' ? fastApiConfig(root, src && checkRelPath(src, 'src')) : null;
  const modes = requested ? [requested] : ADAPTERS;
  const xcode = !requested || requested.id === 'swift' ? xcodeProjects(root) : [];
  if (xcode.length > 1 && !src) throw new Diag(6, 'multiple Xcode projects found; select a Swift --src directory and --swift-sdk');
  const swiftProject = xcode.length === 1 ? xcode[0] : '';
  const candidates = [];
  const add = (lang, dir, flat = false) => {
    const abs = safeProjectPath(root, dir);
    if (listFiles(abs, lang.ext, { flat }).length) candidates.push({ lang, src: dir });
  };

  if (src) {
    const dir = checkRelPath(src, 'src');
    for (const lang of modes) add(lang, dir, dir === '.');
  } else {
    if (jvm && jvm.build !== 'javac') {
      if (listFiles(safeProjectPath(root, 'src/main/java'), '.java').length ||
          fs.existsSync(safeProjectPath(root, 'src/main/java'))) {
        candidates.push({ lang: langFor('java'), src: 'src/main/java' });
      } else if (fs.existsSync(safeProjectPath(root, 'src/main/kotlin'))) {
        throw new Diag(6, 'Kotlin is outside the Java adapter; pass --target and --src for a supported module');
      }
    }
    if (!candidates.length) {
      if (swiftProject) add(langFor('swift'), swiftProject.slice(0, -'.xcodeproj'.length));
      for (const lang of modes) {
        const dir = lang.id === 'python' && asgi ? asgi.source : 'src';
        add(lang, dir, dir === '.');
      }
    }
    if (!candidates.length) {
      for (const dir of conventional) for (const lang of modes) add(lang, dir);
      if (!candidates.length) for (const lang of modes) add(lang, '.', true);
    }
  }
  if (!requested && candidates.length === 2 && candidates.some((project) => project.lang.id === 'typescript') &&
      candidates.some((project) => project.lang.id === 'javascript') && candidates[0].src === candidates[1].src &&
      fs.existsSync(safeProjectPath(root, 'tsconfig.json'))) {
    candidates.splice(candidates.findIndex((project) => project.lang.id === 'javascript'), 1);
  }
  if (candidates.length > 1) {
    throw new Diag(6, `several languages or source roots found (${candidates.map(({ lang, src: dir }) => `${lang.label} in ${dir}`).join(', ')}); use --target and/or --src`);
  }
  const project = candidates[0] || { lang: requested || langFor('java'), src: src ? checkRelPath(src, 'src') : 'src' };
  const { lang, src: sourceRoot } = project;
  const config = lang.id === 'java' ? jvm : { build: lang.defaultBuild, framework: frameworkInfo(root, lang, pkg) };
  if (lang.id === 'python' && asgi) {
    const frameworks = new Set(['fastapi', ...config.framework.split(', ').filter(Boolean)]);
    Object.assign(config, { framework: [...frameworks].join(', '), asgiEntry: asgi.entry });
  }
  if (lang.id === 'swift') Object.assign(config, swiftInfo(root, sourceRoot, swiftProject, swiftSdk));
  const entry = ['javascript', 'typescript'].includes(lang.id) ? nodeEntry(root, sourceRoot, lang, pkg) : '';
  return { ...project, ...config, entry, configFiles: configFiles(root, lang, lang.id === 'swift' ? swiftProject : '') };
}

module.exports = { DESCRIPTORS, GRADLE_SETTINGS, discoverProject, javaBuild, readDescriptor };
