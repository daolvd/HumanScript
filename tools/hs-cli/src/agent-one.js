'use strict';

// One agent request in its own process: reads {kind, provider, req} on stdin, prints {result} or {error}.
const { renderMember, verifyMember, AgentUnavailable } = require('./providers');
const { Diag } = require('./util');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const { kind, provider, req } = JSON.parse(input);
  let out;
  try {
    out = kind === 'render' ? renderMember(provider, req) : verifyMember(provider, req);
  } catch (e) {
    out = { error: { code: e instanceof Diag ? e.exitCode : 7, message: e.message, unavailable: e instanceof AgentUnavailable } };
  }
  process.stdout.write(JSON.stringify(out));
});
