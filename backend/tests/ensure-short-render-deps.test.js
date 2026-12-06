const { it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installFromLockfile } = require('../scripts/ensureShortRenderDeps');

const shortRenderRoot = path.resolve(__dirname, '../../short_render');
const npmArgs = ['ci', '--omit=dev', '--ignore-scripts'];

function captureSpawn() {
  const calls = [];
  return {
    calls,
    spawnSync(...args) {
      calls.push(args);
      return { status: 0 };
    },
  };
}

it('有 npm_execpath 時用目前的 node 執行該檔，不呼叫 npm.cmd', () => {
  const env = { npm_execpath: 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' };
  const { calls, spawnSync } = captureSpawn();
  installFromLockfile({ platform: 'win32', env, spawnSync });
  assert.deepEqual(calls, [[
    process.execPath,
    [env.npm_execpath, ...npmArgs],
    { cwd: shortRenderRoot, stdio: 'inherit', env },
  ]]);
});

it('沒有 npm_execpath 的 Windows 以 shell 執行 npm', () => {
  const env = { SystemRoot: 'C:\\Windows' };
  const { calls, spawnSync } = captureSpawn();
  installFromLockfile({ platform: 'win32', env, spawnSync });
  assert.deepEqual(calls, [[
    'npm',
    npmArgs,
    { cwd: shortRenderRoot, stdio: 'inherit', env, shell: true },
  ]]);
});

it('沒有 npm_execpath 的非 Windows 仍直接執行 npm', () => {
  const env = { PATH: '/usr/bin' };
  const { calls, spawnSync } = captureSpawn();
  installFromLockfile({ platform: 'linux', env, spawnSync });
  assert.deepEqual(calls, [[
    'npm',
    npmArgs,
    { cwd: shortRenderRoot, stdio: 'inherit', env },
  ]]);
});
