'use strict';

const path = require('path');
const { braceBalanced, makeMember, matchParen, scanBraces } = require('./brace');

const SWIFT_SDKS = ['macosx', 'iphonesimulator'];
const simpleType = /^[A-Za-z_][\w.<>?, :\[\]]*$/;

function scanSwift(text, file, splitTop) {
  const spec = {
    insertSemicolons: true,
    continuation: (line, next) => /^\s*@/.test(line) || /^(?:->|async\b|throws\b|rethrows\b|where\b)/.test(next),
    implicitStatementEnd: true,
    blockInitializersAreNativeOnly: true,
    skipStatement: (h) => /^(?:@testable\s+)?import\s+/.test(h),
    fileContainer: (f) => f ? `${path.basename(f, '.swift').replace(/[^\w]/g, '_')}_functions` : null,
    containerOf(h, owner) {
      if (/\bfunc\s+\w+\s*\(/.test(h)) return null;
      const m = /^(?:(?:@\w+|open|public|internal|package|private|fileprivate|final|indirect)\s+)*(class|struct|enum|actor|protocol|extension)\s+(\w+)(?:\s*:\s*([\w., ]+))?$/.exec(h);
      if (!m) return /\b(?:class|struct|enum|actor|protocol|extension)\s+\w+/.test(h) ? 'skip' : null;
      if (owner !== null || m[1] === 'extension') return 'skip';
      return { kind: m[1] === 'protocol' ? 'interface' : 'class', name: m[2], bases: m[3]?.split(',').map((n) => n.trim()) || [] };
    },
    parseMember(h, owner, ctx) {
      const head = /^(?:(?:@[\w.]+(?:\([^)]*\))?|open|public|internal|package|private|fileprivate|final|static|class|override|mutating|nonmutating|nonisolated|distributed)\s+)*func\s+([A-Za-z_]\w*)\s*\(/.exec(h);
      if (!head || (!ctx.hasBody && ctx.container?.kind !== 'interface')) return null;
      const start = head[0].length - 1;
      const end = matchParen(h, start);
      if (end < 0) return null;
      const suffix = /^(?:\s+async)?(?:\s+(?:throws|rethrows))?(?:\s*->\s*(.+))?$/.exec(h.slice(end + 1));
      if (!suffix || (suffix[1] && !simpleType.test(suffix[1]) && !/^\[[\w.<>?, :\[\]]+\]$/.test(suffix[1]))) return null;
      const paramsText = h.slice(start + 1, end);
      const types = splitTop(paramsText).map((p) => /^(?:\w+\s+)?([A-Za-z_]\w*)\s*:\s*([\w.<>?, :\[\]]+)$/.exec(p.trim()));
      if (types.some((p) => !p)) return null;
      const returnType = suffix[1] === 'Void' || !suffix[1] ? 'void' : suffix[1];
      const params = types.map((p) => `${p[2]} ${p[1]}`).join(', ');
      return {
        ...makeMember('method', owner, head[1], types.length, h, paramsText, returnType, `${returnType} ${head[1]}(${params})`),
        abstract: !ctx.hasBody,
        override: /\boverride\b/.test(head[0]),
      };
    },
  };
  return scanBraces(text, spec, file);
}

function swiftAdapter({ listSrc, runCmd, splitTop }) {
  const binary = (outDir) => path.join(outDir, 'swift-app');
  const validateOnly = (cfg) => Boolean(cfg.swiftSdk || cfg.framework || !cfg.main);
  const runMain = (root, cfg, outDir, args = []) => runCmd(binary(outDir), args, { cwd: root });
  return {
    id: 'swift', label: 'Swift', names: ['swift'], ext: '.swift', buildNames: ['swiftc'],
    defaultBuild: 'swiftc', canCreateFile: true,
    tools: [{ name: 'swiftc', cmd: 'swiftc', args: ['--version'], required: true, hint: 'install the Swift toolchain or Xcode' }],
    styleHint: () => 'Write one Swift func. Preserve the existing declaration, argument labels, types, access control and actor isolation. Use existing Swift APIs and preserve ARC capture behavior.',
    scan: (text, file) => scanSwift(text, file, splitTop),
    balanced: braceBalanced,
    wrap: (member) => `struct __HsWrap {\n${member}\n}\n`,
    shell: (name, kind) => `${kind === 'interface' ? 'protocol' : 'class'} ${name} {\n}\n`,
    preserveSignature: true,
    validateOnly,
    build(root, cfg, outDir) {
      const source = listSrc(root, cfg, '.swift');
      const args = validateOnly(cfg) ? ['-typecheck'] : ['-o', binary(outDir)];
      if (!source.some((file) => path.basename(file) === 'main.swift')) args.push('-parse-as-library');
      if (cfg.swiftSdk === 'iphonesimulator') {
        const version = runCmd('xcrun', ['--sdk', cfg.swiftSdk, '--show-sdk-version'], { cwd: root });
        if (version.status !== 0) return version;
        const sdkVersion = version.raw?.stdout.trim();
        if (!/^\d+(?:\.\d+){0,2}$/.test(sdkVersion)) return { status: 1, output: 'could not determine iOS Simulator SDK version' };
        const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
        args.push('-target', `${arch}-apple-ios${sdkVersion}-simulator`);
      }
      if (cfg.swiftSdk) return runCmd('xcrun', ['--sdk', cfg.swiftSdk, 'swiftc', ...args, ...source], { cwd: root });
      return runCmd('swiftc', [...args, ...source], { cwd: root });
    },
    runMain,
    runFile: (root, cfg, outDir, file, args) => runMain(root, cfg, outDir, args),
    projectFiles: [],
  };
}

module.exports = { SWIFT_SDKS, swiftAdapter };
