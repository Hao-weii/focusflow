const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { npmInvocation } = require('../scripts/ensureShortRenderDeps');

const ARGS = ['ci', '--omit=dev', '--ignore-scripts'];

describe('ensureShortRenderDeps npmInvocation', () => {
  it('由 npm 啟動時用目前的 node 執行 npm-cli.js，不直接執行 npm.cmd', () => {
    const result = npmInvocation(ARGS, {
      platform: 'win32',
      env: { npm_execpath: 'C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js' },
      execPath: 'C:\Program Files\nodejs\node.exe',
    });
    assert.equal(result.command, 'C:\Program Files\nodejs\node.exe');
    assert.deepEqual(result.args, ['C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js', ...ARGS]);
    assert.deepEqual(result.options, {});
  });

  it('Windows 沒有 npm_execpath 時改用 shell 執行 npm', () => {
    const result = npmInvocation(ARGS, { platform: 'win32', env: {}, execPath: 'node.exe' });
    assert.equal(result.command, 'npm');
    assert.deepEqual(result.args, ARGS);
    assert.deepEqual(result.options, { shell: true });
  });

  it('npm_execpath 不是 JS 檔（例如 pnpm 的執行檔）時不交給 node', () => {
    const result = npmInvocation(ARGS, { platform: 'win32', env: { npm_execpath: 'C:\tools\pnpm.exe' }, execPath: 'node.exe' });
    assert.equal(result.command, 'npm');
    assert.deepEqual(result.options, { shell: true });
  });

  it('非 Windows 直接執行 npm', () => {
    const result = npmInvocation(ARGS, { platform: 'linux', env: {}, execPath: '/usr/bin/node' });
    assert.equal(result.command, 'npm');
    assert.deepEqual(result.options, {});
  });
});
