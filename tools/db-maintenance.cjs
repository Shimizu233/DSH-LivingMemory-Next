'use strict';
/**
 * LivingMemory 窗口期数据库维护：截断 WAL、生成事务一致备份、校验并保留最近 N 份。
 *
 *   node tools/db-maintenance.cjs [--db <path>] [--backup-root <dir>] [--keep 5] [--json]
 *
 * 运行前必须停用或卸载 LivingMemory，确保没有插件连接仍在写库。宿主 3080 是否在跑
 * 本身不是判据：插件卸载后宿主可以继续工作。SQLite checkpoint 返回 busy 时会直接中止。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TOOL_ID = 'db-maintenance.cjs';
const TABLES = ['memories', 'graph_nodes', 'graph_edges', 'graph_entries', 'messages', 'sessions'];

function parseArgs(argv) {
  const out = { dbPath: null, backupRoot: null, keep: 5, json: false };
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
    for (const [name, key] of [['--db', 'dbPath'], ['--backup-root', 'backupRoot'], ['--keep', 'keep']]) {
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
  if (!Number.isInteger(out.keep) || out.keep < 1 || out.keep > 100) {
    throw new Error('--keep 必须是 1~100 的整数');
  }
  return out;
}

function timestamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    + `-${pad(date.getMilliseconds(), 3)}`;
}

function quickCheck(db) {
  const rows = db.prepare('PRAGMA quick_check').all();
  const problems = rows.map((row) => row.quick_check ?? Object.values(row)[0]).filter((value) => value !== 'ok');
  if (problems.length) throw new Error(`quick_check 未通过: ${problems.slice(0, 3).join(' | ')}`);
  return 'ok';
}

function tableCounts(db) {
  return Object.fromEntries(TABLES.map((table) => [
    table,
    Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n),
  ]));
}

function pruneManagedBackups(root, keep) {
  const managed = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^livingmemory-auto-\d{8}-\d{6}-\d{3}-\d+$/.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'backup-manifest.json'), 'utf8'));
      if (manifest.tool !== TOOL_ID) continue;
      managed.push({ name: entry.name, dir, createdAt: manifest.createdAt || '' });
    } catch {
      // 缺清单或清单损坏的目录不由本工具删除。
    }
  }
  managed.sort((a, b) => b.name.localeCompare(a.name) || b.createdAt.localeCompare(a.createdAt));
  const removed = managed.slice(keep);
  for (const item of removed) fs.rmSync(item.dir, { recursive: true, force: false });
  return removed.map((item) => item.name);
}

function runMaintenance(options = {}) {
  const dbPath = path.resolve(options.dbPath || require('../dist/src/config').resolveConfig({}).dbPath);
  const backupRoot = path.resolve(options.backupRoot || path.join(os.homedir(), '.dsh', 'backups'));
  const keep = options.keep ?? 5;
  const log = options.logger || console.log;
  if (!Number.isInteger(keep) || keep < 1 || keep > 100) throw new Error('keep 必须是 1~100 的整数');
  if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在: ${dbPath}`);

  fs.mkdirSync(backupRoot, { recursive: true });
  const leaf = `livingmemory-auto-${timestamp()}-${process.pid}`;
  const stagingDir = path.join(backupRoot, `.${leaf}.tmp`);
  const finalDir = path.join(backupRoot, leaf);
  if (fs.existsSync(stagingDir) || fs.existsSync(finalDir)) throw new Error(`备份目标已存在: ${finalDir}`);
  fs.mkdirSync(stagingDir);

  let finalized = false;
  try {
    log(`源库: ${dbPath}`);
    let source;
    let before;
    try {
      source = new DatabaseSync(dbPath);
      source.exec('PRAGMA busy_timeout=5000');
      log(`源库 quick_check: ${quickCheck(source)}`);
      before = tableCounts(source);
      const checkpoint = source.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all();
      if (checkpoint.some((row) => Number(row.busy ?? 0) !== 0)) {
        throw new Error(`WAL checkpoint 被占用，已中止: ${JSON.stringify(checkpoint)}`);
      }
      log(`WAL checkpoint: ${JSON.stringify(checkpoint)}`);
      source.prepare('VACUUM INTO ?').run(path.join(stagingDir, 'memory.sqlite3'));
    } finally {
      if (source) source.close();
    }

    const stagingFile = path.join(stagingDir, 'memory.sqlite3');
    let after;
    const backup = new DatabaseSync(stagingFile, { readOnly: true });
    try {
      log(`备份 quick_check: ${quickCheck(backup)}`);
      after = tableCounts(backup);
    } finally {
      backup.close();
    }
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new Error(`备份计数不一致: source=${JSON.stringify(before)} backup=${JSON.stringify(after)}`);
    }

    const manifest = {
      tool: TOOL_ID,
      createdAt: new Date().toISOString(),
      source: dbPath,
      quickCheck: 'ok',
      counts: after,
      bytes: fs.statSync(stagingFile).size,
      node: process.version,
    };
    fs.writeFileSync(path.join(stagingDir, 'backup-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.renameSync(stagingDir, finalDir);
    finalized = true;

    const pruned = pruneManagedBackups(backupRoot, keep);
    const result = {
      ok: true,
      backupDir: finalDir,
      file: path.join(finalDir, 'memory.sqlite3'),
      bytes: manifest.bytes,
      quickCheck: 'ok',
      counts: after,
      pruned,
    };
    log(`备份完成: ${finalDir}`);
    if (pruned.length) log(`已清理旧自动备份: ${pruned.join(', ')}`);
    return result;
  } catch (error) {
    if (!finalized) fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exitCode = 2;
    return;
  }
  try {
    const result = runMaintenance({ ...options, logger: options.json ? () => {} : console.log });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log('✅ 数据库维护完成');
  } catch (error) {
    if (options.json) console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }));
    else console.error(`✗ 数据库维护失败: ${error?.stack || error}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { parseArgs, pruneManagedBackups, quickCheck, tableCounts, runMaintenance, main };
