#!/usr/bin/env node
'use strict';

const { main } = require('../src/cli');

main(process.argv.slice(2), { out: process.stdout, err: process.stderr }).then((code) => {
  process.exitCode = code;
});
