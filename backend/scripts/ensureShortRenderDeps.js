'use strict';

// 後端測試與服務會 require short_render/src/plan。
// Node 從該檔往上找依賴，不會看 backend/node_modules，
// 所以只在 backend 執行 npm ci 時，圖示套件仍然找不到。
// 這裡在 npm test 前把 short_render 的依賴對齊鎖定檔。
// 標記內容與部署流程的 `sha256sum package-lock.json package.json` 相同；
// 已對齊時只做本機檔案檢查，不重跑 npm ci。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const shortRenderRoot = path.resolve(__dirname, '../../short_render');
const stampPath = path.join(shortRenderRoot, 'node_modules', '.focusflow-installed');
const iconRoot = path.join(shortRenderRoot, 'node_modules', '@iconify-json', 'fluent-emoji-flat');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function lockStamp() {
  const lines = ['package-lock.json', 'package.json'].map((name) => {
    return `${sha256File(path.join(shortRenderRoot, name))}  ${name}`;
  });
  return `${lines.join('\n')}\n`;
}

function readStamp() {
  try {
    return fs.readFileSync(stampPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function directDepsReady(lock) {
  const dependencies = readJson(path.join(shortRenderRoot, 'package.json')).dependencies || {};
  for (const name of Object.keys(dependencies)) {
    const expected = lock.packages?.[`node_modules/${name}`]?.version;
    const pkgJson = path.join(shortRenderRoot, 'node_modules', name, 'package.json');
    if (!expected || !fs.existsSync(pkgJson)) return false;
    if (readJson(pkgJson).version !== expected) return false;
  }
  return fs.existsSync(path.join(iconRoot, 'icons.json'))
    && fs.existsSync(path.join(iconRoot, 'metadata.json'));
}

function requiredPackagesPresent(lock) {
  for (const [rel, meta] of Object.entries(lock.packages || {})) {
    if (!rel.startsWith('node_modules/') || meta.optional) continue;
    if (!fs.existsSync(path.join(shortRenderRoot, rel, 'package.json'))) return false;
  }
  return true;
}

function installedVersionsMatch(lock) {
  for (const [rel, meta] of Object.entries(lock.packages || {})) {
    if (!rel.startsWith('node_modules/') || !meta.version) continue;
    const pkgJson = path.join(shortRenderRoot, rel, 'package.json');
    if (!fs.existsSync(pkgJson)) {
      if (meta.optional) continue;
      return false;
    }
    if (readJson(pkgJson).version !== meta.version) return false;
  }
  return true;
}

function writeStamp(stamp) {
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  const temporary = `${stampPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, stamp);
  fs.renameSync(temporary, stampPath);
}

// Node 22 起，Windows 上 spawnSync 不能直接執行 .cmd，會丟 EINVAL。
// 由 npm 啟動時用 npm_execpath 交給目前的 node 執行；直接用 node 跑腳本時，
// Windows 才改用 shell 執行 npm。
function npmInvocation(args, { platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  const npmCli = env.npm_execpath;
  if (npmCli && /\.c?js$/i.test(npmCli)) {
    return { command: execPath, args: [npmCli, ...args], options: {} };
  }
  if (platform === 'win32') {
    return { command: 'npm', args, options: { shell: true } };
  }
  return { command: 'npm', args, options: {} };
}

function installFromLockfile() {
  console.log('short_render 依賴尚未對齊鎖定檔，正在執行 npm ci');
  const npm = npmInvocation(['ci', '--omit=dev', '--ignore-scripts']);
  const result = spawnSync(npm.command, npm.args, {
    cwd: shortRenderRoot,
    stdio: 'inherit',
    env: process.env,
    ...npm.options,
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function provePlanLoads() {
  try {
    require(path.join(shortRenderRoot, 'src', 'plan'));
  } catch (error) {
    console.error('short_render 施工單模組在安裝後仍無法載入');
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  }
}

function main() {
  const lockPath = path.join(shortRenderRoot, 'package-lock.json');
  const pkgPath = path.join(shortRenderRoot, 'package.json');
  if (!fs.existsSync(lockPath) || !fs.existsSync(pkgPath)) {
    console.error('找不到 short_render/package-lock.json 或 package.json');
    process.exit(1);
  }
  const lock = readJson(lockPath);
  const stamp = lockStamp();
  if (readStamp() === stamp && directDepsReady(lock) && requiredPackagesPresent(lock)) return;
  if (directDepsReady(lock) && requiredPackagesPresent(lock) && installedVersionsMatch(lock)) {
    writeStamp(stamp);
    return;
  }
  installFromLockfile();
  if (!directDepsReady(lock) || !requiredPackagesPresent(lock) || !installedVersionsMatch(lock)) {
    console.error('npm ci 完成後 short_render 依賴仍與鎖定檔不一致');
    process.exit(1);
  }
  provePlanLoads();
  writeStamp(stamp);
}

if (require.main === module) main();

module.exports = { npmInvocation };
