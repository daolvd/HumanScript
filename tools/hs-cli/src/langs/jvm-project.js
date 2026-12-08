'use strict';

const fs = require('fs');
const path = require('path');
const { Diag, listFiles } = require('../util');

const isJvmProject = (cfg) => cfg.build === 'maven' || cfg.build === 'gradle';

function checkJvmProject(root, cfg, options) {
  if (!isJvmProject(cfg)) return;
  if (!options.allowProjectBuild) {
    throw new Diag(5, `${cfg.build} can execute project plugins and tests; review the native build and pass --allow-project-build`);
  }
  const { javaBuild, readDescriptor, GRADLE_SETTINGS } = require('../discover');
  if (javaBuild(root).build !== cfg.build) throw new Diag(6, `missing or incompatible ${cfg.build} build descriptor`);
  if (cfg.src !== 'src/main/java') throw new Diag(6, 'the Maven/Gradle adapter validates the standard src/main/java layout');
  if (cfg.build === 'maven') {
    if (/<(?:modules|sourceDirectory|testSourceDirectory|extensions)\b/.test(readDescriptor(root, 'pom.xml')) ||
        ['maven.config', 'jvm.config', 'extensions.xml'].some((name) => fs.existsSync(path.join(root, '.mvn', name)))) {
      throw new Diag(6, 'custom Maven source roots, reactor modules and .mvn execution configuration are outside the staged build profile');
    }
  } else if (GRADLE_SETTINGS.some((f) => /\binclude(?:Build|Flat)?\b/.test(readDescriptor(root, f))) ||
      fs.existsSync(path.join(root, 'buildSrc'))) {
    throw new Diag(6, 'Gradle included builds and buildSrc are outside the staged build profile');
  }
}

function jvmProjectFiles(root, cfg) {
  if (!isJvmProject(cfg)) return [];
  const { DESCRIPTORS } = require('../discover');
  const { safeProjectPath } = require('../project');
  return [
    ...DESCRIPTORS.filter((file) => fs.existsSync(safeProjectPath(root, file))),
    ...['src/main/resources', 'src/ide/java', 'src/test', 'gradle'].flatMap((dir) => listFiles(safeProjectPath(root, dir), '')
      .filter((file) => dir !== 'gradle' || file.endsWith('.toml')).map((file) => `${dir}/${file}`)),
  ];
}

module.exports = { isJvmProject, checkJvmProject, jvmProjectFiles };
