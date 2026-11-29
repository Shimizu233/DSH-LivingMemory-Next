'use strict';
/**
 * LivingMemory 窗口期数据库维护：截断 WAL、生成事务一致备份、校验并保留最近 N 份。
 *
 *   node tools/db-maintenance.cjs [--db <path>] [--backup-root <dir>] [--keep 5]
 *                                 [--max-total-mb 512] [--json]
 *
 * 运行前必须停用或卸载 LivingMemory，确保没有插件连接仍在写库。宿主 3080 是否在跑
 * 本身不是判据：插件卸载后宿主可以继续工作。SQLite checkpoint 返回 busy 时会直接中止。
 *
 * 备份实现在 dist/src/backup.js（与运行时 /api/diag 共用同一套预检 / 保留逻辑），
 * 本脚本只负责「维护流程编排 + 命令行」：
 *   1. 磁盘预检（R13）：备份根所在文件系统必须能放下 (主库+WAL)×1.5 字节；
 *   2. 0 字节且无 WAL 的未初始化库直接跳过（R13），不产出伪备份；
 *   3. 主通道 VACUUM INTO 失败、且失败原因不是「空间不足 / 库损坏」时，尝试第二通道
 *      node:sqlite `backup()`（Node 提供时）；两个通道都失败就明确报错，不留 staging；
 *   4. 发布前 quick_check + 六表计数一致（R01 式事务一致备份的原有语义不变）；
 *   5. 保留（O10）：先满足 --keep 数量，再套 --max-total-mb 总量；只删受管自动备份。
 *
 * 默认备份根目录：--backup-root > $LM_BACKUP_DIR > ~/.dsh/backups。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOOL_ID = 'db-maintenance.cjs';

const DEFAULT_KEEP = 5;
const DEFAULT_MAX_TOTAL_MB = 512;
const MAX_KEEP = 100;
const MAX_TOTAL_MB_UPPER = 1024 * 1024; // 1 TiB，防止误传天文数字把上限变成「不限」。

/**
 * 延迟加载 dist/src/backup：未构建时给出明确的构建提示，而不是 MODULE_NOT_FOUND 堆栈。
 * 单测可以从 process.env.LM_MAINTENANCE_BACKUP_MODULE 注入替身（故障注入用）。
 */
function loadBackupModule() {
  const override = process.env.LM_MAINTENANCE_BACKUP_MODULE;
  if (override && String(override).trim()) return require(path.resolve(String(override).trim()));
  try {
    return require('../dist/src/backup');
  } catch (error) {
    const err = new Error(`无法加载 dist/src/backup 模块（先运行 npm run build）: ${error?.message || error}`);
    err.code = 'ENODIST';
    throw err;
  }
}

function parseArgs(argv) {
  const out = { dbPath: null, backupRoot: null, keep: DEFAULT_KEEP, maxTotalMb: DEFAULT_MAX_TOTAL_MB, json: false };
  const take = (arg, name, index) => {
    if (arg === name) {
      if (index + 1 >= argv.length) throw new Error(`${name} 缺少参数`);
      return { value: argv[index + 1], consumed: 1 };
    }
    if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), consumed: 0 };
    return null;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') { out.json = true; continue; }
    let matched = false;
    for (const [name, key] of [
      ['--db', 'dbPath'],
      ['--backup-root', 'backupRoot'],
      ['--keep', 'keep'],
      ['--max-total-mb', 'maxTotalMb'],
    ]) {
      const parsed = take(arg, name, i);
      if (!parsed) continue;
      out[key] = parsed.value;
      i += parsed.consumed;
      matched = true;
      break;
    }
    if (!matched) throw new Error(`未知参数: ${arg}`);
  }
  out.keep = Number(out.keep);
  if (!Number.isInteger(out.keep) || out.keep < 1 || out.keep > MAX_KEEP) {
    throw new Error(`--keep 必须是 1~${MAX_KEEP} 的整数`);
  }
  out.maxTotalMb = Number(out.maxTotalMb);
  if (!Number.isFinite(out.maxTotalMb) || out.maxTotalMb < 0 || out.maxTotalMb > MAX_TOTAL_MB_UPPER) {
    throw new Error(`--max-total-mb 必须是 0~${MAX_TOTAL_MB_UPPER} 的数字（0 = 不限总量）`);
  }
  return out;
}

function timestamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    + `-${pad(date.getMilliseconds(), 3)}`;
}

/** 兼容旧导出：真正的实现在 dist/src/backup.js。 */
function quickCheck(db) {
  return loadBackupModule().quickCheck(db);
}

function tableCounts(db) {
  return loadBackupModule().tableCounts(db);
}

/**
 * 保留策略（O10）：先数量、后总量，只碰受管自动备份。
 * @param {string} root
 * @param {number} keep
 * @param {number} [maxTotalBytes]
 * @returns {string[]} 被清理的目录名
 */
function pruneManagedBackups(root, keep, maxTotalBytes = DEFAULT_MAX_TOTAL_MB * 1024 * 1024) {
  const result = loadBackupModule().pruneManagedBackups(root, { keep, maxTotalBytes });
  return result.removed;
}

function isDiskFull(error) {
  if (!error) return false;
  if (error.code === 'ENOSPC' || error.errno === 28) return true;
  return /disk is full|no space left|磁盘空间不足/i.test(String(error.message || ''));
}

function isCorruption(error) {
  return /malformed|corrupt|not a database|database disk image/i.test(String(error?.message || ''));
}

/**
 * 用一条通道把源库写成 staging 里的 memory.sqlite3。
 * @returns {{ channel: string, bytes: number, pages?: number }}
 */
async function writeSnapshot(channel, { backup, source, stagingFile, log }) {
  if (channel === 'vacuum-into') {
    backup.quickCheck(source);
    source.prepare('VACUUM INTO ?').run(stagingFile);
    return { channel, bytes: fs.statSync(stagingFile).size };
  }
  // 第二通道：node:sqlite 的 online backup()，失败时由调用方删掉半成品。
  const result = await backup.runBackupChannel(source.dbPath, stagingFile);
  return { channel, bytes: fs.statSync(stagingFile).size, pages: result.pages };
}

/**
 * @param {{ dbPath?: string, backupRoot?: string, keep?: number, maxTotalMb?: number,
 *           logger?: (...args: any[]) => void, skipPrune?: boolean, channels?: string[] }} [options]
 */
async function runMaintenance(options = {}) {
  const backup = loadBackupModule();
  const cfg = loadConfig();
  const dbPath = path.resolve(options.dbPath || cfg.dbPath);
  const backupRoot = backup.resolveBackupRoot(options.backupRoot);
  const keep = options.keep ?? DEFAULT_KEEP;
  const maxTotalMb = options.maxTotalMb ?? DEFAULT_MAX_TOTAL_MB;
  const maxTotalBytes = maxTotalMb > 0 ? Math.floor(maxTotalMb * 1024 * 1024) : 0;
  const log = options.logger || console.log;
  if (!Number.isInteger(keep) || keep < 1 || keep > MAX_KEEP) throw new Error(`keep 必须是 1~${MAX_KEEP} 的整数`);
  if (!Number.isFinite(maxTotalMb) || maxTotalMb < 0) throw new Error('maxTotalMb 必须 >= 0（0 = 不限总量）');
  if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在: ${dbPath}`);

  // ── R13-1：0 字节跳过 ──────────────────────────────────────────
  const skip = backup.shouldSkipBackup(dbPath);
  if (skip.skip) {
    log(`跳过备份: ${skip.reason}（${dbPath}）`);
    return {
      ok: true,
      skipped: true,
      reason: skip.reason,
      dbPath,
      backupDir: null,
      file: null,
      bytes: 0,
      pruned: [],
      retained: { keep, maxTotalBytes, totalBytes: 0 },
    };
  }

  // ── R13-2：磁盘预检 ───────────────────────────────────────────
  fs.mkdirSync(backupRoot, { recursive: true });
  const required = backup.estimateBackupBytes(skip.sourceBytes, skip.walBytes);
  const disk = backup.ensureDiskSpace(backupRoot, required, '数据库备份');
  if (disk.freeBytes === null) log(`磁盘预检: 无法读取可用空间，按流程继续（需要约 ${required} 字节）`);
  else log(`磁盘预检: 可用 ${(disk.freeBytes / 1048576).toFixed(2)} MiB / 需要约 ${(required / 1048576).toFixed(2)} MiB`);

  // 目录名取严格递增的时间戳（避免同毫秒重复 / 多进程撞名，见 backup.pickBackupLeaf）。
  const leaf = backup.pickBackupLeaf(backupRoot, process.pid);
  const stagingDir = path.join(backupRoot, `.${leaf}.tmp`);
  const finalDir = path.join(backupRoot, leaf);
  if (fs.existsSync(stagingDir) || fs.existsSync(finalDir)) throw new Error(`备份目标已存在: ${finalDir}`);
  fs.mkdirSync(stagingDir);
  const stagingFile = path.join(stagingDir, backup.MANIFEST_FILENAME);

  let finalized = false;
  try {
    log(`源库: ${dbPath}`);
    /** @type {Record<string, number>|null} */
    let beforeCounts = null;
    /** @type {{ channel: string, bytes: number, pages?: number, fallbackReason: string|null }|null} */
    let snapshot = null;
    let source;
    try {
      source = new (require('node:sqlite').DatabaseSync)(dbPath);
      source.dbPath = dbPath; // 第二通道（node:sqlite backup()）需要源文件路径
      source.exec('PRAGMA busy_timeout=5000');
      log(`源库 quick_check: ${backup.quickCheck(source)}`);
      beforeCounts = backup.tableCounts(source);
      const checkpoint = source.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all();
      if (checkpoint.some((row) => Number(row.busy ?? 0) !== 0)) {
        throw new Error(`WAL checkpoint 被占用，已中止: ${JSON.stringify(checkpoint)}`);
      }
      log(`WAL checkpoint: ${JSON.stringify(checkpoint)}`);

      // ── R13-3：主通道 + 第二通道 ────────────────────────────────
      const capability = backup.detectBackupCapability();
      let fallbackReason = null;
      try {
        snapshot = await writeSnapshot('vacuum-into', { backup, source, stagingFile, log });
      } catch (error) {
        // 空间不足 / 库损坏是「继续也没有意义」的失败，直接抛出；其余才降级。
        if (isDiskFull(error) || isCorruption(error)) throw error;
        if (!capability.backup) {
          error.message = `${error.message}（第二备份通道不可用：${capability.method}）`;
          throw error;
        }
        fallbackReason = String(error?.message || error);
        log(`VACUUM INTO 失败，改用第二备份通道: ${fallbackReason}`);
        try { if (fs.existsSync(stagingFile)) fs.rmSync(stagingFile, { force: true }); } catch { /* ignore */ }
        snapshot = await writeSnapshot('node-sqlite-backup', { backup, source, stagingFile, log });
      }
      snapshot.fallbackReason = fallbackReason;
    } finally {
      if (source) { try { source.close(); } catch { /* ignore */ } }
    }

    if (!beforeCounts || !snapshot) throw new Error('未生成快照（内部状态异常）');

    /** @type {Record<string, number>} */
    let after;
    const verify = new (require('node:sqlite').DatabaseSync)(stagingFile, { readOnly: true });
    try {
      log(`备份 quick_check: ${backup.quickCheck(verify)}`);
      after = backup.tableCounts(verify);
    } finally {
      try { verify.close(); } catch { /* ignore */ }
    }
    if (JSON.stringify(after) !== JSON.stringify(beforeCounts)) {
      throw new Error(`备份计数不一致: source=${JSON.stringify(beforeCounts)} backup=${JSON.stringify(after)}`);
    }
    if (!(snapshot.bytes > 0)) throw new Error('备份文件为空，已放弃发布');

    const manifest = {
      tool: TOOL_ID,
      createdAt: new Date().toISOString(),
      source: dbPath,
      quickCheck: 'ok',
      counts: after,
      bytes: snapshot.bytes,
      node: process.version,
      channel: snapshot.channel,
      ...(snapshot.fallbackReason ? { fallbackReason: snapshot.fallbackReason } : {}),
      disk: disk.freeBytes === null ? null : { freeBytes: disk.freeBytes, requiredBytes: required },
    };
    fs.writeFileSync(path.join(stagingDir, backup.MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.renameSync(stagingDir, finalDir);
    finalized = true;

    const prune = options.skipPrune
      ? { removed: [], kept: [], keptBytes: snapshot.bytes, maxTotalBytes }
      : backup.pruneManagedBackups(backupRoot, { keep, maxTotalBytes });
    const result = {
      ok: true,
      skipped: false,
      backupDir: finalDir,
      file: path.join(finalDir, backup.MANIFEST_FILENAME),
      bytes: manifest.bytes,
      channel: snapshot.channel,
      fallbackReason: snapshot.fallbackReason,
      quickCheck: 'ok',
      counts: after,
      pruned: prune.removed,
      retained: { keep, maxTotalBytes, totalBytes: prune.keptBytes, remaining: prune.kept.length },
    };
    log(`备份完成: ${finalDir}（通道 ${snapshot.channel}）`);
    if (prune.removed.length) log(`已清理旧自动备份: ${prune.removed.join(', ')}`);
    return result;
  } catch (error) {
    if (!finalized) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw error;
  }
}

/**
 * 读取 dist/src/config 的 dbPath；读不到时退回仓库默认位置（与 resolveConfig 一致）。
 * 单独包一层是为了让 test/tools 在没有 dist 时仍能显式传 --db 跑。
 */
function loadConfig() {
  if (process.env.LM_DB_PATH) return { dbPath: path.resolve(process.env.LM_DB_PATH) };
  try {
    return require('../dist/src/config').resolveConfig({});
  } catch {
    const dataDir = path.join(os.homedir(), '.dsh', 'dsh-livingmemory');
    return { dbPath: path.join(dataDir, 'memory.sqlite3') };
  }
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exitCode = 2;
    return;
  }
  try {
    const result = await runMaintenance({ ...options, logger: options.json ? () => {} : console.log });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else if (result.skipped) console.log(`⏭ 未做备份：${result.reason}`);
    else console.log('✅ 数据库维护完成');
    return result;
  } catch (error) {
    if (options.json) console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }));
    else console.error(`✗ 数据库维护失败: ${error?.stack || error}`);
    process.exitCode = 1;
    return null;
  }
}

if (require.main === module) main();

module.exports = {
  TOOL_ID,
  DEFAULT_KEEP,
  DEFAULT_MAX_TOTAL_MB,
  parseArgs,
  pruneManagedBackups,
  quickCheck,
  tableCounts,
  runMaintenance,
  main,
};
