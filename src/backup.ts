'use strict';
/**
 * 数据库备份原语（B02 / R13 + O10）。
 *
 * 这里是「怎么安全地做一份备份、怎么按数量+总量裁剪」的唯一实现，两个入口共用：
 *   - 离线脚本 tools/db-maintenance.cjs（CommonJS，`require('../dist/src/backup')`）
 *   - 运行时只读诊断 /api/diag 的备份概览（src/diag.ts）
 *
 * 对应 upstream 2.15.x 的行为：`storage/sqlite_connection.backup_sqlite_file()`（VACUUM INTO
 * 优先、失败回退第二通道）与 `core/managers/backup_manager.prune()`（按数量+总大小保留）。
 * 本仓库的差异：
 *   - 备份是**目录**发布（一个含 memory.sqlite3 + backup-manifest.json 的目录，用 tmp 目录 +
 *     rename 原子落地），而不是覆盖同一个 vX 目录；因此不需要 upstream 的 archive/swap 回滚。
 *   - 只清理**受管**目录：名字匹配 livingmemory-auto-<时间戳>-<pid> 且清单 tool 字段是
 *     livingmemory 本工具。手工备份、外来的同名前缀目录一律不碰。
 *   - 保留顺序固定为 R13 要求的「先满足数量保留，再套总量上限」，总量上限永远从最旧的受管
 *     备份开始删，并且至少留下一份。
 *
 * 失败路径的设计约束（B02 验证项「故障注入不留下伪备份」）：
 *   任何一步失败都只删除本次的 staging 目录；已发布的旧备份不受影响；最终目录只在
 *   quick_check + 六表计数一致之后才出现。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** 受管自动备份的目录名前缀。 */
const AUTO_BACKUP_PREFIX = 'livingmemory-auto-';
/** 受管自动备份的目录名：livingmemory-auto-<yyyyMMdd>-<HHmmss>-<ms>-<pid>。 */
const MANAGED_DIR_RE = /^livingmemory-auto-\d{8}-\d{6}-\d{3}-\d+$/;
/** 清单文件名与工具标识（与 tools/db-maintenance.cjs 历史写入保持一致，不可改）。 */
const MANIFEST_NAME = 'backup-manifest.json';
const MANIFEST_FILENAME = 'memory.sqlite3';
/** 备份目录内只有这两个文件，其余文件视为「不认识的目录」，不参与清理。 */
const MANIFEST_TOOLS: readonly any[] = Object.freeze(['db-maintenance.cjs']);
/** 参与事务一致性计数的六张表（沿用现有维护脚本语义）。 */
const TABLES: readonly any[] = Object.freeze(['memories', 'graph_nodes', 'graph_edges', 'graph_entries', 'messages', 'sessions']);
/** 磁盘预检的安全余量：VACUUM INTO 的输出可能大于源库，留 1.5 倍与 8 MiB 两者取大。 */
const DISK_SPACE_FACTOR = 1.5;
const DISK_SPACE_HEADROOM = 8 * 1024 * 1024;
/** O10：自动备份总大小默认上限（MiB）。 */
const DEFAULT_MAX_TOTAL_MB = 512;
/** SQLite 文件头（16 字节），用来区分「0 字节空库」与「不是 SQLite 文件」。 */
const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'latin1');

/**
 * 判断文件是否像一个可用的 SQLite 库：存在、至少 16 字节、且魔数正确。
 * @param {string} file
 * @returns {{ exists: boolean, bytes: number, isSqlite: boolean }}
 */
function probeSqliteFile(file: any) {
  let bytes = 0;
  let exists = false;
  try {
    const stat = fs.statSync(file);
    exists = stat.isFile();
    bytes = exists ? stat.size : 0;
  } catch {
    return { exists: false, bytes: 0, isSqlite: false };
  }
  if (!exists || bytes < SQLITE_MAGIC.length) return { exists, bytes, isSqlite: false };
  let fd: any = null;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(SQLITE_MAGIC.length);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return { exists, bytes, isSqlite: read === head.length && head.equals(SQLITE_MAGIC) };
  } catch {
    return { exists, bytes, isSqlite: false };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function walBytes(file: any) {
  try {
    return fs.statSync(`${file}-wal`).size;
  } catch {
    return 0;
  }
}

function shmBytes(file: any) {
  try {
    return fs.statSync(`${file}-shm`).size;
  } catch {
    return 0;
  }
}

function mib(bytes: any) {
  return Number((Number(bytes || 0) / 1048576).toFixed(2));
}

/**
 * 备份前的磁盘预检（R13）。
 *
 * 需求字节 = (主库 + 现存 WAL) × 1.5，再与 8 MiB 取大；两路备份都落在同一个
 * backupRoot，所以只检查 backupRoot 所在的文件系统。`shutil.disk_usage` 在 Windows 上
 * 对目录同样可用（Node 的 fs.statfsSync 是等价调用）。
 *
 * 预检失败**只降级不中断**：拿不到 statfs 的旧 Node/受限挂载上仍按原有流程继续，
 * 由真正的写入失败（ENOSPC）兜底。
 *
 * @param {string} dir
 * @param {number} requiredBytes
 * @param {string} [label]
 * @returns {{ ok: boolean, dir: string, freeBytes: number|null, totalBytes: number|null, requiredBytes: number }}
 */
function ensureDiskSpace(dir: any, requiredBytes: any, label: any = '备份') {
  const required = Math.max(0, Math.ceil(Number(requiredBytes) || 0));
  let stats: any = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const raw = fs.statfsSync(dir);
      const bsize = Number(raw.bsize ?? raw.frsize ?? 0);
      stats = {
        freeBytes: Number(raw.bavail) * bsize,
        totalBytes: Number(raw.blocks) * bsize,
      };
    }
  } catch {
    stats = null;
  }
  if (!stats || !Number.isFinite(stats.freeBytes)) {
    return { ok: true, dir, freeBytes: null, totalBytes: null, requiredBytes: required };
  }
  if (stats.freeBytes < required) {
    const shortfall = required - stats.freeBytes;
    const error = Object.assign(new Error(
      `磁盘空间不足，无法完成${label}：${dir} 当前可用 ${mib(stats.freeBytes)} MiB，`
        + `至少需要 ${mib(required)} MiB（差 ${mib(shortfall)} MiB），`
        + '请先清理磁盘空间或历史备份后重试',
    ), {
      // 与 upstream 的 ENOSPC 对齐，便于调用方按错误码判断（Node 的 fs 错误码是字符串）。
      code: 'ENOSPC',
      requiredBytes: required,
      freeBytes: stats.freeBytes,
    });
    throw error;
  }
  return { ok: true, dir, freeBytes: stats.freeBytes, totalBytes: stats.totalBytes, requiredBytes: required };
}

/**
 * 计算备份所需的最小空间（源文件 + WAL，放大 1.5 倍，再与 8 MiB 取大）。
 * @param {number} sourceBytes
 * @param {number} [walBytesValue]
 */
function estimateBackupBytes(sourceBytes: any, walBytesValue: any = 0) {
  const raw = Number(sourceBytes || 0) + Number(walBytesValue || 0);
  return Math.max(DISK_SPACE_HEADROOM, Math.ceil(raw * DISK_SPACE_FACTOR));
}

/**
 * 判断这次备份要不要跳过（R13「0 字节跳过」）。
 *
 * 只跳过「主库 0 字节且没有 WAL / WAL 也是 0 字节」的未初始化库：
 * 那种状态下 VACUUM INTO 只会产出一个空库，留着它反而会在事后被当成可恢复的备份。
 * 主库 0 字节但 WAL 里有数据的情况**不跳**（数据在 WAL 里，SQLite 打开时会自动恢复）。
 *
 * @param {string} dbPath
 * @returns {{ skip: boolean, reason: string|null, sourceBytes: number, walBytes: number }}
 */
function shouldSkipBackup(dbPath: any) {
  const probe = probeSqliteFile(dbPath);
  const wal = walBytes(dbPath);
  if (!probe.exists) {
    return { skip: false, reason: null, sourceBytes: 0, walBytes: wal };
  }
  if (probe.bytes === 0 && wal === 0) {
    return {
      skip: true,
      reason: '源库是 0 字节且没有 WAL，未初始化的库不做备份',
      sourceBytes: 0,
      walBytes: wal,
    };
  }
  if (probe.bytes > 0 && !probe.isSqlite) {
    throw Object.assign(new Error(`不是 SQLite 数据库（文件头不匹配）: ${dbPath}`), { code: 'ENOTSQLITE' });
  }
  return { skip: false, reason: null, sourceBytes: probe.bytes, walBytes: wal };
}

function quickCheck(db: any) {
  const rows = db.prepare('PRAGMA quick_check').all();
  const problems = rows
    .map((row: any) => row.quick_check ?? Object.values(row)[0])
    .filter((value: any) => value !== 'ok');
  if (problems.length) throw new Error(`quick_check 未通过: ${problems.slice(0, 3).join(' | ')}`);
  return 'ok';
}

function tableCounts(db: any) {
  return Object.fromEntries(TABLES.map((table: any) => [
    table,
    Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n),
  ]));
}

/** 目录大小（递归，只统计普通文件）。 */
function dirBytes(dir: any) {
  let total = 0;
  let stack: any = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries: any = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile()) continue;
      try { total += fs.statSync(full).size; } catch { /* ignore */ }
    }
  }
  return total;
}

/** 读取备份目录的清单；缺清单 / 损坏 / 不是本工具写的都返回 null（= 不受管）。 */
function readManifest(dir: any) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8'));
    if (!manifest || typeof manifest !== 'object') return null;
    if (!MANIFEST_TOOLS.includes(String(manifest.tool || ''))) return null;
    return manifest;
  } catch {
    return null;
  }
}

/**
 * 列出受管的自动备份（按新→旧排序）。不认识的目录既不出现在结果里，也不会被清理。
 * @param {string} root
 * @returns {Array<{ name: string, dir: string, createdAt: string, bytes: number, manifest: Record<string, any> }>}
 */
function listManagedBackups(root: any) {
  let entries: any = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const managed: any = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !MANAGED_DIR_RE.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const manifest = readManifest(dir);
    if (!manifest) continue; // 缺清单或清单损坏的目录不由本工具删除。
    managed.push({
      name: entry.name,
      dir,
      createdAt: String(manifest.createdAt || ''),
      bytes: dirBytes(dir),
      manifest,
    });
  }
  return managed.sort((a: any, b: any) => b.name.localeCompare(a.name) || b.createdAt.localeCompare(a.createdAt));
}

/** 与历史备份目录名一致的本地时间戳：yyyyMMdd-HHmmss-SSS。 */
function timestamp(date: any = new Date()) {
  const pad = (value: any, width: any = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    + `-${pad(date.getMilliseconds(), 3)}`;
}

/**
 * 解析受管备份目录名里的时间戳与 pid（目录名格式由 pickBackupLeaf 保证）。
 * @param {string} name
 * @returns {{ sortKey: string, pid: number } | null}
 */
function parseManagedName(name: any) {
  const m = MANAGED_DIR_RE.exec(String(name || ''));
  if (!m) return null;
  // livingmemory-auto-<yyyyMMdd>-<HHmmss>-<ms>-<pid>
  const parts = String(name).slice(AUTO_BACKUP_PREFIX.length).split('-');
  if (parts.length < 4) return null;
  return { sortKey: `${parts[0]}-${parts[1]}-${parts[2]}`, pid: Number(parts[3]) || 0 };
}

/**
 * 生成一个不会撞名、且按名字排序 = 按时间排序的备份目录名。
 *
 * 为什么不用「时间戳 + pid」：同一毫秒内连做两份（例如看板误触）会撞名；
 * 而把 pid 放在时间戳前面又会让数值比较不同 pid 的有序性失效。这里改成
 *   - 时间戳至少比「当前目录里最新的受管备份」大 1 ms，保证严格递增；
 *   - 撞名时给最后一段（序号）加 1 重试。
 * 结果名字里的时间部分始终单调递增，listManagedBackups 的字符串排序就是时间排序。
 *
 * @param {string} root 备份根目录
 * @param {number} pid
 * @param {Date} [now]
 * @returns {string} 目录名（不保证目录不存在，只是已避开已知的受管目录）
 */
function pickBackupLeaf(root: any, pid: any, now: any = new Date()) {
  let ms = now.getTime();
  const latest = listManagedBackups(root)[0];
  if (latest) {
    const latestMs = Date.parse(latest.createdAt);
    const latestName = parseManagedName(latest.name);
    if (Number.isFinite(latestMs) && latestMs >= ms) ms = latestMs + 1;
    else if (!Number.isFinite(latestMs) && latestName) ms = Math.max(ms, now.getTime());
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const stamp = timestamp(new Date(ms));
    const name = `${AUTO_BACKUP_PREFIX}${stamp}-${Number(pid) || process.pid}`;
    if (!fs.existsSync(path.join(root, name)) && !fs.existsSync(path.join(root, `.${name}.tmp`))) return name;
    ms += 1;
  }
  throw new Error(`无法生成唯一的备份目录名（${root}）`);
}

/**
 * 备份保留（O10）：先按数量保留，再按总大小保留。
 *
 * 规则（顺序不可颠倒，这样 `--keep` 的语义永远是「至少留这么多份」）：
 *   1. 数量：只保留最新的 keep 份，其余删除；
 *   2. 总量：剩下的受管备份总字节超过 maxTotalBytes 时，从最旧的开始删，直到达标；
 *   3. 无论总量怎么算，永远至少留一份（最新那份最不容易被删）。
 *
 * 只处理 listManagedBackups 认得的目录，因此手工备份不会被删。
 *
 * @param {string} root
 * @param {Record<string, number>} [opts] keep / maxTotalBytes，maxTotalBytes <= 0 表示不限
 */
function pruneManagedBackups(root: any, opts: any = {}) {
  const keep = Number(opts['keep'] ?? 5);
  const rawMax = Number(opts['maxTotalBytes'] ?? 0);
  const maxTotalBytes = Number(rawMax) > 0 ? Math.floor(Number(rawMax)) : 0;
  const managed = listManagedBackups(root);

  const removed: any = [];
  const removedForCount: any = [];
  const removedForSize: any = [];
  const kept = managed.slice(0, Math.max(1, keep));
  for (const item of managed.slice(Math.max(1, keep))) {
    removedForCount.push(item);
  }

  let totalBytes = kept.reduce((sum: any, item: any) => sum + item.bytes, 0);
  let survivors = kept.slice();
  if (maxTotalBytes > 0) {
    while (totalBytes > maxTotalBytes && survivors.length > 1) {
      const victim = survivors[survivors.length - 1]; // 最旧的一份
      survivors = survivors.slice(0, -1);
      totalBytes -= victim.bytes;
      removedForSize.push(victim);
    }
  }
  removed.push(...removedForCount, ...removedForSize);

  const removedNames: any = [];
  for (const item of removed) {
    try {
      fs.rmSync(item.dir, { recursive: true, force: false });
      removedNames.push(item.name);
    } catch {
      // 删不掉（被占用/权限）就保持原样，留给下一次。
    }
  }

  const removedSet = new Set(removedNames);
  const finalKept = managed.filter((item: any) => !removedSet.has(item.name));
  return {
    removed: removedNames,
    removedForCount: removedForCount.map((item: any) => item.name).filter((name: any) => removedSet.has(name)),
    removedForBytes: removedForSize.map((item: any) => item.name).filter((name: any) => removedSet.has(name)),
    kept: finalKept.map((item: any) => item.name),
    keptBytes: finalKept.reduce((sum: any, item: any) => sum + item.bytes, 0),
    totalManaged: managed.length,
    maxTotalBytes,
  };
}

/** 备份根目录里所有目录的总字节（含手工备份），用于 diag 概览。 */
function backupsOverview(root: any, { keep = 5, maxTotalBytes = DEFAULT_MAX_TOTAL_MB * 1024 * 1024 }: any = {}) {
  const managed = listManagedBackups(root);
  let allBytes = 0;
  let manualCount = 0;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(root, entry.name);
      const manifest = readManifest(full);
      if (!manifest || !MANAGED_DIR_RE.test(entry.name)) {
        manualCount += 1;
        allBytes += dirBytes(full);
        continue;
      }
      allBytes += dirBytes(full);
    }
  } catch {
    // root 不存在：保持 0。
  }
  return {
    dir: root,
    exists: fs.existsSync(root),
    managedCount: managed.length,
    manualCount,
    managedBytes: managed.reduce((sum: any, item: any) => sum + item.bytes, 0),
    totalBytes: allBytes,
    keep,
    maxTotalBytes,
    latest: managed.length
      ? {
        name: managed[0].name,
        createdAt: managed[0].createdAt,
        bytes: managed[0].bytes,
        counts: managed[0].manifest.counts || null,
      }
      : null,
  };
}

/**
 * 默认备份根目录。与维护脚本一致：显式参数 > LM_BACKUP_DIR > ~/.dsh/backups。
 *
 * 注意不放在 `<dataDir>/backups`：那个目录属于 api.ts 的 backup_status（按目录列出手工
 * 备份），把自动备份写进去会让看板把自动备份也列成「备份」。
 */
function resolveBackupRoot(explicit: any) {
  if (explicit) return path.resolve(String(explicit));
  const env = process.env.LM_BACKUP_DIR;
  if (env && String(env).trim()) return path.resolve(String(env).trim());
  return path.join(os.homedir(), '.dsh', 'backups');
}

/**
 * node:sqlite 的能力探测：DatabaseSync.backup 从 Node 22.16 / 23.8 起提供，
 * 但旧版本 Node 上不存在。这里只**探测**、不臆造 API：不可用就返回 null，
 * 调用方必须走 VACUUM INTO 并保留明确的失败路径。
 *
 * @returns {{ backup: null | ((db: any, file: string, options?: Record<string, unknown>) => Promise<number>), version: string, method: string }}
 */
function detectBackupCapability() {
  let sqlite: any = null;
  try {
    sqlite = require('node:sqlite');
  } catch {
    sqlite = null;
  }
  const version = process.versions.node;
  if (sqlite && typeof sqlite.backup === 'function') {
    const major = Number(String(version).split('.')[0] || 0);
    const minor = Number(String(version).split('.')[1] || 0);
    const supported = major > 24 || (major === 24) || (major === 23 && minor >= 8) || (major === 22 && minor >= 16);
    return {
      backup: supported ? sqlite.backup : null,
      version,
      method: supported ? 'node:sqlite backup()' : `当前 Node ${version} 不提供稳定的 backup()`,
    };
  }
  return { backup: null, version, method: '当前 Node 不提供 node:sqlite backup()' };
}

/**
 * 第二备份通道：node:sqlite 的在线 `backup()`（sqlite3_backup_* 封装）。
 * 它按页把源库复制到目标，带 WAL 一起合并，适合 VACUUM INTO 失败（例如临时目录
 * 不可用、VACUUM 期间被占用）时兜底。
 *
 * 目标文件由调用方保证不存在（这里是 staging 目录里的新文件）。
 *
 * @param {string} dbPath
 * @param {string} targetFile
 * @param {Record<string, number>} [opts] rate：每批传输页数（默认 1000）
 * @returns {Promise<{ ok: boolean, pages: number, channel: string }>}
 */
async function runBackupChannel(dbPath: any, targetFile: any, opts: any = {}) {
  const capability = detectBackupCapability();
  if (!capability.backup) {
    throw Object.assign(new Error(`第二备份通道不可用：${capability.method}`), { code: 'ENOBACKUPAPI' });
  }
  const { DatabaseSync } = require('node:sqlite');
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout=5000');
    const pages = await capability.backup(source, targetFile, {
      rate: Number(opts['rate'] ?? 1000),
      progress: () => {},
    });
    return { ok: true, pages: Number(pages ?? 0), channel: 'node:sqlite-backup' };
  } finally {
    try { source.close(); } catch { /* ignore */ }
  }
}

module.exports = {
  AUTO_BACKUP_PREFIX,
  MANAGED_DIR_RE,
  MANIFEST_NAME,
  MANIFEST_FILENAME,
  MANIFEST_TOOLS,
  TABLES,
  DEFAULT_MAX_TOTAL_MB,
  DISK_SPACE_FACTOR,
  DISK_SPACE_HEADROOM,
  SQLITE_MAGIC,
  probeSqliteFile,
  walBytes,
  shmBytes,
  estimateBackupBytes,
  ensureDiskSpace,
  shouldSkipBackup,
  quickCheck,
  tableCounts,
  dirBytes,
  readManifest,
  listManagedBackups,
  parseManagedName,
  pickBackupLeaf,
  pruneManagedBackups,
  backupsOverview,
  resolveBackupRoot,
  detectBackupCapability,
  runBackupChannel,
};
