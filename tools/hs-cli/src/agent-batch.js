'use strict';

// Runs several agent requests in parallel (each in agent-one.js) and prints the results in order.
const path = require('path');
const { spawn } = require('child_process');

function one(kind, provider, req) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'agent-one.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    // 'close' follows spawn errors and drains stderr. A broken pipe can arrive first.
    child.on('error', (error) => { err += error.message; });
    child.stdin.on('error', (error) => { err += error.message; });
    child.on('close', (code) => {
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        resolve({ error: { code: 7, message: `agent process failed (exit ${code}): ${err.trim().slice(0, 300)}` } });
      }
    });
    child.stdin.end(JSON.stringify({ kind, provider, req }));
  });
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', async () => {
  const { kind, provider, reqs, concurrency } = JSON.parse(input);
  const results = new Array(reqs.length);
  let next = 0;
  const worker = async () => {
    while (next < reqs.length) {
      const i = next++;
      results[i] = await one(kind, provider, reqs[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, reqs.length) }, worker));
  process.stdout.write(JSON.stringify(results));
});
