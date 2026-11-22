'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

for (const failure of [false, true]) test(`CLI closes supervisor IPC after ${failure ? 'failure' : 'completed work and cleanup'}`, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'recut-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'config.cjs'), preload = path.join(root, 'preload.cjs');
  await fs.writeFile(config, 'module.exports = {};');
  // Model PM2's referenced message listener without a real supervisor or API.
  await fs.writeFile(preload, `process.on('message', () => {});
    require(${JSON.stringify(require.resolve('../src/worker/client'))}).createWorker = () => ({
      run: async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        console.log('CLEANUP_COMPLETE');
        ${failure ? "throw new Error('synthetic failure');" : "return {status:'stopped'};"}
      }
    });`);
  const child = fork(path.resolve(__dirname, '../bin/recut-worker.js'), ['--config', config], {
    silent: true, execArgv: ['--require', preload],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  const timer = setTimeout(() => child.kill(), 5000);
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill(); });
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.equal(result.signal, null, 'completed CLI must exit without timeout or external termination');
  assert.equal(result.code, failure ? 2 : 0);
  assert.match(stdout, /CLEANUP_COMPLETE/);
  if (failure) assert.match(stderr, /RECUT_WORKER_START_FAILED/);
  else assert.match(stdout, /"status":"stopped"/);
});
