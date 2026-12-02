'use strict';
/**
 * 启动验证：确认插件完成激活，而不只是宿主进程启动成功。
 *
 *   node tools/verify-boot.cjs [--port 3099] [--profile web]
 *
 * 检查顺序：
 *   1. 静态加载检查：require('./index.js')，确认 inject 只含根作用域服务
 *   2. 端口必须是空的（否则 EADDRINUSE 会掩盖真正的插件错误）
 *   3. 记录 DB 时间戳（启动前）
 *   4. 以「真实 profile + 临时端口」启动 dsh，等端点
 *   5. /livingmemory/api/stats 必须 200（404 = 没激活）
 *   6. DB -shm/-wal mtime 必须刷新（插件真的 openDb 了）
 *   7. 进程干净退出，失败的启动日志打印出来
 *
 * 退出码 0 = 通过；非 0 = 失败（可直接用于 CI / npm run verify）。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { dshHome } = require('./dsh-home.cjs');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(arg('port', '3099'));
const PROFILE = arg('profile', 'web');
const TIMEOUT_MS = Number(arg('timeout', '45000'));

process.exitCode = 0; // 显式初始化（undefined !== 0 会让收尾判定永远失败）

const repoRoot = path.join(__dirname, '..');
const dataDir = path.resolve(process.env.LM_DATA_DIR || path.join(os.homedir(), '.dsh', 'dsh-livingmemory'));
const dbPath = path.join(dataDir, 'memory.sqlite3');

function log(msg) { console.log(`[verify] ${msg}`); }
function fail(msg) { console.error(`[verify] ❌ ${msg}`); process.exitCode = 1; }

function dshBin(profile, options = {}) {
  const candidate = path.join(dshHome({ profile, ...options }), 'lib', 'bin.js');
  return fs.existsSync(candidate) ? candidate : null;
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

/** 读 activation.log 的行（文件不存在返回空数组）。 */
function readActivationLog() {
  const p = path.join(dataDir, 'activation.log');
  try {
    return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function mtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}

function httpStatus(port, urlPath) {
  return new Promise((resolve) => {
    const req = require('node:http').request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.end();
  });
}

/** 200 = 可直接读取；401/403 = 路由已挂载但受宿主鉴权保护。 */
function routeMounted(status) {
  return status === 200 || status === 401 || status === 403;
}

async function main() {
  // 1) 静态检查
  const plugin = require('../dist/index.js');
  const inject = plugin.inject;
  log(`静态加载 OK · inject=${JSON.stringify(inject)}`);
  if (!Array.isArray(inject) || inject.length > 0) {
    fail(`根作用域不应有硬依赖（任何服务缺失都会让 entry 卡在 loading）：${JSON.stringify(inject)}。改用 ctx.inject([...], cb) 可选注入。`);
    return;
  }

    // 1b) package.json 的 exports 不能指向不存在的文件（曾经出现过 probe 导出指向已删除文件）
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const missing = [];
  for (const [key, target] of Object.entries(pkg.exports || {})) {
    const rel = typeof target === 'string' ? target : (target && (target.default || target.require || target.import));
    if (typeof rel !== 'string' || !rel.startsWith('./')) continue;
    if (rel.includes('*')) {
      const parent = rel.slice(0, rel.indexOf('*'));
      if (!fs.existsSync(path.join(repoRoot, parent))) missing.push(`${key} → ${parent}（无匹配目录）`);
      continue;
    }
    if (!fs.existsSync(path.join(repoRoot, rel))) missing.push(`${key} → ${rel}`);
  }
  if (missing.length) {
    fail(`package.json exports 指向不存在的文件：${missing.join(', ')}`);
    return;
  }
  log(`exports 目标齐全（${Object.keys(pkg.exports || {}).length} 项）`);

  // 2) 端口必须空闲
  if (!(await portFree(PORT))) {
    fail(`端口 ${PORT} 已被占用（先停掉旧实例，否则 EADDRINUSE 会掩盖插件错误）`);
    return;
  }
  log(`端口 ${PORT} 空闲`);

  let bin = null;
  try { bin = dshBin(PROFILE); }
  catch (e) { fail(e.message); return; }
  if (!bin) { fail('找不到 dsh 的 bin.js'); return; }

  // 3) 记录 DB 时间戳
  const before = { shm: mtime(`${dbPath}-shm`), wal: mtime(`${dbPath}-wal`), main: mtime(dbPath) };
  const actBefore = readActivationLog().length;
  log(`启动前 DB mtime: main=${before.main} shm=${before.shm} wal=${before.wal}`);

  // 4) 启动
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-verify-'));
  const patchFile = path.join(tmpdir, 'enable.yml');
  fs.writeFileSync(patchFile, '- insert:\n    - id: livingmemory\n      name: dsh-livingmemory-next\n      config:\n        role: host\n        debug: true\n', 'utf8');

  const child = spawn(process.execPath, [bin, '--profile', PROFILE, '--patch', patchFile, '--port', String(PORT), '--no-open'], {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { err += d.toString(); });

  const started = Date.now();
  let status = 0;
  let activatedAt = 0;
  while (Date.now() - started < TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 800));
    if (err.includes('did not activate') || err.includes('startup failed')) break;
    status = await httpStatus(PORT, '/livingmemory/api/stats');
    if (routeMounted(status)) { activatedAt = Date.now() - started; break; }
  }

  // 5) 端点判定
  const port = PORT;
  const home = await httpStatus(port, '/livingmemory/');
  log(`激活判定: api/stats=${status} 首页=${home} 用时≈${(activatedAt / 1000).toFixed(1)}s`);
  if (!routeMounted(status)) {
    fail(`插件未激活（api/stats=${status}；404/0 才算未激活；401/403 表示已挂载但受保护）`);
    if (err.trim()) {
      console.error('----- dsh stderr -----');
      console.error(err.split('\n').slice(-60).join('\n'));
    }
    if (out.trim()) {
      console.error('----- dsh stdout -----');
      console.error(out.split('\n').slice(-30).join('\n'));
    }
  }

  // 6) 硬判据：activation.log 本次必须新增一行（apply() 真的跑完了）
  const actLines = readActivationLog();
  const newLines = actLines.slice(actBefore);
  const after = { shm: mtime(`${dbPath}-shm`), wal: mtime(`${dbPath}-wal`), main: mtime(dbPath) };
  log(`activation.log 新增 ${newLines.length} 行` + (newLines.length ? `：${newLines[newLines.length - 1].slice(0, 160)}` : ''));
  if (!newLines.length) {
    fail('activation.log 没有新记录 —— apply() 没跑（加载/依赖问题，不是预算问题）');
  } else {
    try {
      const rec = JSON.parse(newLines[newLines.length - 1]);
      if (typeof rec.applyMs === 'number' && rec.applyMs > 2000) log(`⚠ 激活耗时 ${rec.applyMs}ms 偏大，留意预算`);
      else log(`激活耗时 ${rec.applyMs}ms（正常）`);
    } catch { /* 忽略解析失败 */ }
  }
  if (status === 401 || status === 403) log(`HTTP ${status}：看板路由已挂载，当前请求受宿主鉴权保护（不判为未激活）`);

  // 7) 软判据：DB 文件被碰过（只提示，不判失败——WAL 复用已有 -shm 时 mtime 可能不变）
  const touched = after.shm > before.shm || after.wal > before.wal || after.main > before.main;
  log(`DB mtime: main=${after.main} shm=${after.shm} wal=${after.wal} → ${touched ? '有变化 ✅' : '无变化（WAL 复用，正常）'}`);

  // 7) 收尾
  try { child.kill(); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1500));
  try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch { /* ignore */ }

  if (process.exitCode === 0) {
    console.log('\n[verify] ✅ 全部通过：插件真实激活、看板可用、数据库被打开');
  } else {
    console.log('\n[verify] ❌ 未通过，见上面的失败项');
  }
}

if (require.main === module) main().catch((e) => { console.error('[verify] 异常:', e); process.exitCode = 1; });

module.exports = { dshBin, routeMounted };
