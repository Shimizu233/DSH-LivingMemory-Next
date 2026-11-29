'use strict';
/**
 * B02 备份与只读诊断回归（R13 / O10 / O02 / O20）。
 *
 * 依赖 dist/src/backup.js 与 dist/src/diag.js（本仓库测试一律测 dist，不绕过构建）。
 * dist 还没构建时整组 skip 而不是报错：主代理统一 `npm run build` 之后再跑本文件。
 *
 * 覆盖：
 *   - R13 0 字节跳过、非法 SQLite 文件拒绝、磁盘预检在放不下时中止且不留 staging
 *   - R13 第二通道：主通道（VACUUM INTO）失败时回退 node:sqlite backup()，结果仍然事务一致
 *   - 故障注入：两条通道都失败 / 计数不一致时不留伪备份，且已发布的旧备份不受影响
 *   - O10 数量保留 + 总量保留，手工备份与不成清单的目录永不被删
 *   - O02 只读诊断能发现缺失向量、失效 graph entry/edge 引用，且绝不修改数据库
 *   - O20 buildDiag：quick_check + 体积 + 引用 + 备份概览，只读
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const BACKUP_JS = path.join(ROOT, 'dist', 'src', 'backup.js');
const DIAG_JS = path.join(ROOT, 'dist', 'src', 'diag.js');
const AVAILABLE = fs.existsSync(BACKUP_JS) && fs.existsSync(DIAG_JS);

const skipReason = 'dist/src/backup.js 或 dist/src/diag.js 尚未构建，请先 npm run build';

/** 延迟加载：skip 时根本不会 require 不存在的模块。 */
function load() {
  return {
    backup: require(BACKUP_JS),
    diag: require(DIAG_JS),
    maintenance: require(path.join(ROOT, 'tools', 'db-maintenance.cjs')),
  };
}

const TABLES = ['memories', 'graph_nodes', 'graph_edges', 'graph_entries', 'messages', 'sessions'];

/** 建一个六表齐全的最小库。 */
function createFixture(file, { rows = 1 } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    for (const table of TABLES) db.exec(`CREATE TABLE "${table}" (id INTEGER PRIMARY KEY)`);
    for (let i = 0; i < rows; i += 1) db.prepare('INSERT INTO memories DEFAULT VALUES').run();
  } finally {
    db.close();
  }
}

function newRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function backupDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('livingmemory-auto-'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * 只算本工具真正认得的受管备份（名字匹配 + 清单 tool 是本工具）。
 * 测试里故意放的「长得像受管目录但清单不属于本工具」的目录必须被排除在外。
 */
function managedDirs(root) {
  const expectedTool = 'db-maintenance.cjs';
  return backupDirs(root).filter((name) => {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, name, 'backup-manifest.json'), 'utf8'));
      return manifest && manifest.tool === expectedTool;
    } catch {
      return false;
    }
  });
}

function stagingDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('.'))
    .map((entry) => entry.name);
}

// ── R13：0 字节跳过与非法文件 ─────────────────────────────────────

test('R13 未初始化的 0 字节库直接跳过，不产出备份目录', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { maintenance } = load();
  const root = newRoot(t, 'lm-b02-skip-');
  const source = path.join(root, 'empty.sqlite3');
  fs.writeFileSync(source, '');
  const backupRoot = path.join(root, 'backups');

  const result = await maintenance.runMaintenance({ dbPath: source, backupRoot, keep: 2, logger: () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /0 字节/);
  assert.deepEqual(backupDirs(backupRoot), []);
  assert.deepEqual(stagingDirs(backupRoot), []);
  assert.ok(fs.existsSync(source), '源文件不能被顺手删掉');
});

test('R13 0 字节但 WAL 有数据时不跳过（数据在 WAL 里）', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { maintenance } = load();
  const root = newRoot(t, 'lm-b02-wal-');
  const source = path.join(root, 'walonly.sqlite3');
  fs.writeFileSync(`${source}-wal`, Buffer.alloc(64));
  const probe = require(BACKUP_JS).shouldSkipBackup(source);
  assert.equal(probe.skip, false);
  assert.equal(probe.walBytes, 64);
  // 真的跑一次维护也不会用 0 字节主库产出一个空备份：SQLite 会从 WAL 恢复/报错，
  // 只断言「要么明确失败、要么不留 staging」这两条底线。
  const backupRoot = path.join(root, 'backups');
  await maintenance.runMaintenance({ dbPath: source, backupRoot, logger: () => {} }).catch(() => null);
  assert.deepEqual(stagingDirs(backupRoot), []);
});

test('R13 文件头不是 SQLite 时明确拒绝而不是备份', { skip: !AVAILABLE && skipReason }, (t) => {
  const { backup } = load();
  const root = newRoot(t, 'lm-b02-header-');
  const source = path.join(root, 'notes.sqlite3');
  fs.writeFileSync(source, 'this is definitely not a sqlite database file');
  const probe = backup.probeSqliteFile(source);
  assert.equal(probe.exists, true);
  assert.equal(probe.isSqlite, false);
  assert.throws(() => backup.shouldSkipBackup(source), (error) => error.code === 'ENOTSQLITE');
});

// ── R13：磁盘预检 ────────────────────────────────────────────────

test('R13 磁盘预检：空间不足时 ENOSPC 中止，且不留 staging 目录', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { maintenance, backup } = load();
  const root = newRoot(t, 'lm-b02-disk-');
  const source = path.join(root, 'source.sqlite3');
  createFixture(source);
  const backupRoot = path.join(root, 'backups');

  // 依赖真实可用磁盘空间：声明需要 1 PiB，任何机器都放不下。
  const huge = 1024 ** 5;
  assert.throws(() => backup.ensureDiskSpace(root, huge, '测试备份'), (error) => error.code === 'ENOSPC');

  // 走真实的 runMaintenance 路径：把 estimateBackupBytes 临时抬高到 1 PiB。
  // require 缓存共享同一个模块对象，所以用完必须还原，否则后面的用例全被污染。
  const originalEstimate = backup.estimateBackupBytes;
  let threw = null;
  try {
    backup.estimateBackupBytes = () => huge;
    await maintenance.runMaintenance({ dbPath: source, backupRoot, logger: () => {} });
  } catch (error) {
    threw = error;
  } finally {
    backup.estimateBackupBytes = originalEstimate;
  }
  assert.ok(threw, '应当因磁盘空间不足中止');
  assert.equal(threw.code, 'ENOSPC');
  assert.deepEqual(backupDirs(backupRoot), [], '磁盘预检失败不能留下已发布的备份');
  assert.deepEqual(stagingDirs(backupRoot), [], '磁盘预检失败不能留下 staging');
  assert.ok(fs.existsSync(source));
});

test('R13 磁盘预检：可用空间充足时给出 ok 和字节数', { skip: !AVAILABLE && skipReason }, (t) => {
  const { backup } = load();
  const root = newRoot(t, 'lm-b02-disk-ok-');
  const verdict = backup.ensureDiskSpace(root, 1024, '测试备份');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.requiredBytes, 1024);
  assert.ok(verdict.freeBytes === null || verdict.freeBytes >= 0);
});

// ── R13：第二备份通道 ────────────────────────────────────────────

test('R13 能力探测：不臆造 API，当前 Node 支持时给出 backup()', { skip: !AVAILABLE && skipReason }, () => {
  const { backup } = load();
  const capability = backup.detectBackupCapability();
  assert.equal(typeof capability.version, 'string');
  assert.equal(typeof capability.method, 'string');
  if (capability.backup === null) {
    assert.match(capability.method, /不提供/);
  } else {
    assert.equal(typeof capability.backup, 'function');
  }
});

test('R13 第二通道：VACUUM INTO 失败时回退 node:sqlite backup() 且计数一致', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { backup } = load();
  const root = newRoot(t, 'lm-b02-channel-');
  const source = path.join(root, 'source.sqlite3');
  createFixture(source, { rows: 3 });

  const capability = backup.detectBackupCapability();
  if (!capability.backup) {
    // 明确失败路径：没有 API 时必须给出可诊断的错误码，而不是静默成功。
    await assert.rejects(
      () => backup.runBackupChannel(source, path.join(root, 'out.sqlite3')),
      (error) => error.code === 'ENOBACKUPAPI',
    );
    return;
  }

  const target = path.join(root, 'out.sqlite3');
  const result = await backup.runBackupChannel(source, target);
  assert.equal(result.ok, true);
  assert.equal(result.channel, 'node:sqlite-backup');
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    assert.deepEqual(copy.prepare('PRAGMA quick_check').all().map((row) => row.quick_check), ['ok']);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 3);
  } finally {
    copy.close();
  }
});

// ── 事务一致备份 + 故障注入不留伪备份 ─────────────────────────────

test('备份成功后 quick_check 与六表计数一致，manifest 记录通道', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { maintenance } = load();
  const root = newRoot(t, 'lm-b02-ok-');
  const source = path.join(root, 'source.sqlite3');
  createFixture(source, { rows: 2 });
  const result = await maintenance.runMaintenance({
    dbPath: source,
    backupRoot: path.join(root, 'backups'),
    logger: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, false);
  assert.equal(result.quickCheck, 'ok');
  for (const table of TABLES) assert.equal(result.counts[table], table === 'memories' ? 2 : 0);
  assert.equal(result.channel, 'vacuum-into');
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir, 'backup-manifest.json'), 'utf8'));
  assert.equal(manifest.tool, 'db-maintenance.cjs');
  assert.equal(manifest.channel, 'vacuum-into');
  assert.deepEqual(manifest.counts, result.counts);
  const copy = new DatabaseSync(result.file, { readOnly: true });
  try {
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 2);
  } finally {
    copy.close();
  }
});

test('故障注入：源库打不开时不留下伪备份，已有备份不受影响', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { maintenance } = load();
  const root = newRoot(t, 'lm-b02-fault-');
  const source = path.join(root, 'source.sqlite3');
  const backupRoot = path.join(root, 'backups');
  createFixture(source);
  const first = await maintenance.runMaintenance({ dbPath: source, backupRoot, keep: 5, logger: () => {} });
  assert.equal(first.ok, true);

  // 把源库换成损坏文件：预检（文件头）与 quick_check 都必须拦下来。
  const corrupt = path.join(root, 'corrupt.sqlite3');
  fs.writeFileSync(corrupt, Buffer.concat([Buffer.from('SQLite format 3\u0000', 'latin1'), Buffer.alloc(512, 0x5a)]));
  await assert.rejects(() => maintenance.runMaintenance({ dbPath: corrupt, backupRoot, keep: 5, logger: () => {} }));
  assert.deepEqual(stagingDirs(backupRoot), [], '失败后不能残留 staging');
  assert.deepEqual(backupDirs(backupRoot), [path.basename(first.backupDir)], '已发布的备份必须原样保留');
  assert.ok(fs.existsSync(path.join(first.backupDir, 'memory.sqlite3')));
});

test('故障注入：VACUUM INTO 失败且第二通道不可用时明确报错', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { backup } = load();
  const root = newRoot(t, 'lm-b02-nofallback-');
  const source = path.join(root, 'source.sqlite3');
  createFixture(source);
  const target = path.join(root, 'out.sqlite3');
  // 目标已存在时 node:sqlite backup() 必须失败（Node 语义：目标文件必须不存在）。
  fs.writeFileSync(target, 'occupied');
  const capability = backup.detectBackupCapability();
  if (!capability.backup) {
    await assert.rejects(() => backup.runBackupChannel(source, target), (error) => error.code === 'ENOBACKUPAPI');
    return;
  }
  await assert.rejects(() => backup.runBackupChannel(source, target));
});

test('R13 第二通道回退：VACUUM INTO 失败后仍发布事务一致的备份并记录 fallbackReason', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { backup, maintenance } = load();
  if (!backup.detectBackupCapability().backup) {
    t.skip('当前 Node 没有 node:sqlite backup()，回退路径无从验证（能力探测已在上一项覆盖）');
    return;
  }
  const root = newRoot(t, 'lm-b02-fallback-');
  const source = path.join(root, 'source.sqlite3');
  const backupRoot = path.join(root, 'backups');
  createFixture(source, { rows: 2 });

  // 故障注入：用一个语句对象让 VACUUM INTO 抛「非空间不足、非库损坏」的错误。
  // 这里只替换内存里的 driver 引用，不改盘上的任何数据文件。
  const { DatabaseSync } = require('node:sqlite');
  const originalPrepare = DatabaseSync.prototype.prepare;
  let injected = 0;
  DatabaseSync.prototype.prepare = function patchedPrepare(sql, ...rest) {
    const statement = originalPrepare.call(this, sql, ...rest);
    if (/^\s*VACUUM\s+INTO/i.test(String(sql))) {
      return {
        run() { injected += 1; throw new Error('模拟 VACUUM INTO 失败（测试注入）'); },
        all() { return []; },
        get() { return undefined; },
      };
    }
    return statement;
  };
  let result;
  try {
    result = await maintenance.runMaintenance({ dbPath: source, backupRoot, keep: 3, logger: () => {} });
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }

  assert.equal(injected, 1, '应当真的走到了 VACUUM INTO 注入点');
  assert.equal(result.ok, true);
  assert.equal(result.channel, 'node-sqlite-backup', '应当由第二通道完成');
  assert.match(String(result.fallbackReason), /模拟 VACUUM INTO 失败/);
  for (const table of TABLES) assert.equal(result.counts[table], table === 'memories' ? 2 : 0);
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir, 'backup-manifest.json'), 'utf8'));
  assert.equal(manifest.channel, 'node-sqlite-backup');
  assert.match(String(manifest.fallbackReason), /模拟 VACUUM INTO 失败/);
  const copy = new DatabaseSync(result.file, { readOnly: true });
  try {
    assert.deepEqual(copy.prepare('PRAGMA quick_check').all().map((row) => row.quick_check), ['ok']);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 2);
  } finally {
    copy.close();
  }
  assert.deepEqual(stagingDirs(backupRoot), []);
});

// ── O10：数量 + 总量保留 ────────────────────────────────────────

test('O10 按数量保留，且手工备份与不成清单的目录永不被删', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { maintenance } = load();
  const root = newRoot(t, 'lm-b02-prune-');
  const source = path.join(root, 'source.sqlite3');
  const backupRoot = path.join(root, 'backups');
  createFixture(source);
  fs.mkdirSync(backupRoot, { recursive: true });
  // 手工备份：名字不在受管格式内。
  fs.mkdirSync(path.join(backupRoot, 'manual-2026-11-01'));
  fs.writeFileSync(path.join(backupRoot, 'manual-2026-11-01', 'memory.sqlite3'), 'manual');
  // 长得像受管目录但清单不属于本工具：必须当成别人的东西。
  const foreign = path.join(backupRoot, 'livingmemory-auto-20260101-000000-000-1');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'backup-manifest.json'), JSON.stringify({ tool: 'other-tool' }));

  const managed = [];
  for (let i = 0; i < 4; i += 1) {
    managed.push(await maintenance.runMaintenance({ dbPath: source, backupRoot, keep: 2, logger: () => {} }));
    // 目录名精确到毫秒 + pid，同一毫秒内连跑两次会撞名，等一下让新备份严格排在最前。
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const remaining = managedDirs(backupRoot);
  assert.equal(remaining.length, 2, '只保留最新两份受管备份');
  assert.deepEqual(remaining, [path.basename(managed[2].backupDir), path.basename(managed[3].backupDir)].sort());
  assert.ok(fs.existsSync(path.join(backupRoot, 'manual-2026-11-01')), '手工备份不能被删');
  assert.ok(fs.existsSync(foreign), '清单不属于本工具的目录不能被删');
});

test('O10 总量上限：先满足数量，再按最旧优先裁到总量以下，且至少留一份', { skip: !AVAILABLE && skipReason }, (t) => {
  const { backup } = load();
  const root = newRoot(t, 'lm-b02-size-');
  const names = [
    'livingmemory-auto-20260101-000000-000-1',
    'livingmemory-auto-20260102-000000-000-1',
    'livingmemory-auto-20260103-000000-000-1',
  ];
  for (const name of names) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'backup-manifest.json'), JSON.stringify({ tool: 'db-maintenance.cjs', createdAt: name }));
    fs.writeFileSync(path.join(dir, 'memory.sqlite3'), Buffer.alloc(1024, 1));
  }
  // 数量保留 3 份都留下；总量上限只够两份 → 删最旧的一份。
  const first = backup.pruneManagedBackups(root, { keep: 5, maxTotalBytes: 2500 });
  assert.deepEqual(first.removed, [names[0]]);
  assert.equal(first.kept.length, 2);
  assert.ok(first.keptBytes <= 2500);

  // 上限比单份还小：也必须留一份（最新），不能删成空目录。
  const second = backup.pruneManagedBackups(root, { keep: 5, maxTotalBytes: 1 });
  assert.deepEqual(second.kept, [names[2]]);
  assert.deepEqual(backupDirs(root), [names[2]]);
});

test('O10 keep 与 maxTotalBytes 的顺序：数量优先，总量在数量结果上再裁', { skip: !AVAILABLE && skipReason }, (t) => {
  const { backup } = load();
  const root = newRoot(t, 'lm-b02-order-');
  for (let i = 1; i <= 4; i += 1) {
    const name = `livingmemory-auto-2026010${i}-000000-000-1`;
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'backup-manifest.json'), JSON.stringify({ tool: 'db-maintenance.cjs', createdAt: name }));
    fs.writeFileSync(path.join(dir, 'memory.sqlite3'), Buffer.alloc(500, 1));
  }
  const result = backup.pruneManagedBackups(root, { keep: 3, maxTotalBytes: 1200 });
  assert.equal(result.totalManaged, 4);
  assert.equal(result.removedForCount.length, 1, '先按数量删掉最旧的第 4 份');
  assert.equal(result.removedForBytes.length, 1, '再按总量删掉次旧的 1 份');
  assert.equal(result.kept.length, 2);
});

// ── O02 / O20：只读诊断 ─────────────────────────────────────────

function createDiagFixture(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'active',
        merged_into INTEGER, vector BLOB, updated_at REAL, atom_type TEXT, session_id TEXT)`);
    db.exec(`CREATE TABLE graph_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, node_key TEXT NOT NULL)`);
    db.exec(`CREATE TABLE graph_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, edge_key TEXT,
        source_node_id INTEGER NOT NULL DEFAULT 0, target_node_id INTEGER NOT NULL DEFAULT 0,
        relation_type TEXT, status TEXT)`);
    db.exec(`CREATE TABLE graph_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, entry_key TEXT,
        source_memory_id INTEGER, edge_id INTEGER, vector_doc_id INTEGER)`);
    db.exec('CREATE TABLE graph_entry_nodes (entry_id INTEGER NOT NULL, node_id INTEGER NOT NULL, PRIMARY KEY(entry_id, node_id))');
    db.prepare("INSERT INTO memories (status, vector, updated_at, atom_type) VALUES ('active', X'01', 1, 'fact')").run();
    db.prepare("INSERT INTO memories (status, vector, updated_at, atom_type) VALUES ('active', NULL, 2, 'fact')").run();
    db.prepare("INSERT INTO memories (status, vector, merged_into, updated_at, atom_type) VALUES ('superseded', NULL, 999, 3, 'fact')").run();
    db.prepare("INSERT INTO graph_nodes (node_key) VALUES ('a')").run();
    db.prepare("INSERT INTO graph_edges (edge_key, source_node_id, target_node_id) VALUES ('e1', 1, 1)").run();
    db.prepare("INSERT INTO graph_edges (edge_key, source_node_id, target_node_id) VALUES ('e-bad', 1, 4242)").run();
    db.prepare("INSERT INTO graph_entries (entry_key, source_memory_id, edge_id, vector_doc_id) VALUES ('ok', 1, 1, 5)").run();
    db.prepare("INSERT INTO graph_entries (entry_key, source_memory_id, edge_id, vector_doc_id) VALUES ('bad', 12345, 777, 6)").run();
    db.prepare('INSERT INTO graph_entry_nodes (entry_id, node_id) VALUES (1, 1)').run();
    db.prepare('INSERT INTO graph_entry_nodes (entry_id, node_id) VALUES (2, 99)').run();
  } finally {
    db.close();
  }
}

function readFileBytes(file) {
  return fs.statSync(file).size;
}

test('O02 只读诊断能发现缺失向量与失效 graph entry/edge 引用，且不修改数据库', { skip: !AVAILABLE && skipReason }, (t) => {
  const { diag } = load();
  const root = newRoot(t, 'lm-b02-diag-');
  const file = path.join(root, 'mem.sqlite3');
  createDiagFixture(file);
  const sizesBefore = {
    file: readFileBytes(file),
    wal: fs.existsSync(`${file}-wal`) ? readFileBytes(`${file}-wal`) : 0,
    shm: fs.existsSync(`${file}-shm`) ? readFileBytes(`${file}-shm`) : 0,
  };

  const db = new DatabaseSync(file);
  let report;
  try {
    report = diag.inspectReferences(db, { embeddingEnabled: true, sampleLimit: 5 });
    // 关键：传进来的连接仍然可用，说明诊断没有把它关掉或改坏。
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 3);
  } finally {
    db.close();
  }

  const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.memories_vector_missing.count, 1, '只有 active 且未合并的记忆算缺失向量');
  assert.equal(byId.memories_vector_missing.samples[0].id, 2);
  assert.equal(byId.graph_entry_missing.count, 1, 'graph_entries 引用不存在的记忆');
  assert.equal(byId.graph_entry_edge_missing.count, 1, 'graph_entries.edge_id 指向不存在的边');
  assert.equal(byId.graph_edge_node_missing.count, 1, 'graph_edges 引用不存在的节点');
  assert.equal(byId.graph_entry_node_missing.count, 1, 'graph_entry_nodes 指向不存在的节点');
  assert.equal(byId.graph_merged_into_missing.count, 1, 'merged_into 指向不存在的记忆');
  assert.equal(report.readOnly, true);
  assert.equal(report.autoCleanup, false);

  // 诊断前后文件字节必须完全不变（只读，不写库、不开新 WAL 页）。
  assert.equal(readFileBytes(file), sizesBefore.file);
  assert.equal(fs.existsSync(`${file}-wal`) ? readFileBytes(`${file}-wal`) : 0, sizesBefore.wal);
  assert.equal(fs.existsSync(`${file}-shm`) ? readFileBytes(`${file}-shm`) : 0, sizesBefore.shm);
  const recheck = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(recheck.prepare('SELECT COUNT(*) AS n FROM graph_entries').get().n, 2);
    assert.equal(recheck.prepare('SELECT COUNT(*) AS n FROM graph_edges').get().n, 2);
  } finally {
    recheck.close();
  }
});

test('O02 向量通道关闭时「缺失向量」降级为 optional，不计入问题数', { skip: !AVAILABLE && skipReason }, (t) => {
  const { diag } = load();
  const root = newRoot(t, 'lm-b02-diag-off-');
  const file = path.join(root, 'mem.sqlite3');
  createDiagFixture(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const on = diag.inspectReferences(db, { embeddingEnabled: true });
    const off = diag.inspectReferences(db, { embeddingEnabled: false });
    const onVector = on.checks.find((check) => check.id === 'memories_vector_missing');
    const offVector = off.checks.find((check) => check.id === 'memories_vector_missing');
    assert.equal(onVector.count, 1);
    assert.equal(offVector.count, 1, '关闭向量时仍然报告条数，只是不算问题');
    assert.equal(offVector.optional, true);
    assert.equal(off.issueCount, on.issueCount - 1);
  } finally {
    db.close();
  }
});

test('O02 缺表/缺列的旧库不会抛错，只标记 available=false', { skip: !AVAILABLE && skipReason }, (t) => {
  const { diag } = load();
  const root = newRoot(t, 'lm-b02-diag-old-');
  const file = path.join(root, 'old.sqlite3');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY)');
  } finally {
    db.close();
  }
  const report = diag.buildDiag({ dbPath: file }, { backupRoot: path.join(root, 'backups') });
  assert.equal(report.ok, true, '缺列不算错误，只是不可用');
  const check = report.references.checks.find((item) => item.id === 'memories_vector_missing');
  assert.equal(check.available, false);
  assert.match(check.missing.join(','), /memories\.vector/);
  assert.equal(report.references.issueCount, 0);
});

test('O20 buildDiag：quick_check + 体积 + 引用 + 备份概览，全部只读', { skip: !AVAILABLE && skipReason }, async (t) => {
  const { diag, maintenance } = load();
  const root = newRoot(t, 'lm-b02-builddiag-');
  const file = path.join(root, 'mem.sqlite3');
  const backupRoot = path.join(root, 'backups');
  createDiagFixture(file);
  // 维护脚本要求六表齐全（事务一致计数），诊断夹具只建了图/记忆表，这里补齐。
  const filler = new DatabaseSync(file);
  try {
    for (const table of ['graph_nodes', 'graph_edges', 'graph_entries', 'messages', 'sessions']) {
      filler.exec(`CREATE TABLE IF NOT EXISTS "${table}" (id INTEGER PRIMARY KEY)`);
    }
  } finally {
    filler.close();
  }
  // 先做一份真实备份，让备份概览有内容可读。
  const made = await maintenance.runMaintenance({ dbPath: file, backupRoot, keep: 3, logger: () => {} });
  assert.equal(made.ok, true);
  const sizeBefore = readFileBytes(file);

  const report = diag.buildDiag({ dbPath: file, cfg: { embedding: 'full' } }, { backupRoot });
  assert.equal(report.readOnly, true);
  assert.equal(report.quickCheck.ok, true);
  assert.equal(report.durationMs >= 0, true);
  assert.ok(report.storage.exists);
  assert.ok(report.storage.bytes > 0);
  assert.equal(report.references.issueCount > 0, true);
  assert.equal(report.backups.managedCount, 1);
  assert.equal(report.backups.latest.name, path.basename(made.backupDir));
  assert.equal(report.ok, false, '有引用问题时整体 ok=false');
  assert.match(diag.summarizeDiag(report), /引用问题/);

  // 只读：诊断不写源库，也不新增备份。
  assert.equal(readFileBytes(file), sizeBefore);
  assert.equal(backupDirs(backupRoot).length, 1);

  // 干净的库：整体 ok=true。
  const cleanRoot = newRoot(t, 'lm-b02-builddiag-clean-');
  const cleanFile = path.join(cleanRoot, 'mem.sqlite3');
  createFixture(cleanFile);
  const clean = diag.buildDiag({ dbPath: cleanFile }, { backupRoot: path.join(cleanRoot, 'backups') });
  assert.equal(clean.quickCheck.ok, true);
  assert.equal(clean.references.issueCount, 0);
  assert.equal(clean.ok, true);
});

test('O20 buildDiag 在库打不开时返回错误而不是抛异常', { skip: !AVAILABLE && skipReason }, (t) => {
  const { diag } = load();
  const root = newRoot(t, 'lm-b02-builddiag-missing-');
  const report = diag.buildDiag({ dbPath: path.join(root, 'nope.sqlite3') }, { backupRoot: path.join(root, 'backups') });
  assert.equal(report.ok, false);
  assert.equal(report.quickCheck, null);
  assert.equal(report.references, null);
  assert.ok(report.errors.some((message) => /打不开数据库/.test(message)));
});

// ── 命令行参数 ─────────────────────────────────────────────────

test('parseArgs 支持 --max-total-mb 并校验 keep 范围', { skip: !AVAILABLE && skipReason }, () => {
  const { maintenance } = load();
  const parsed = maintenance.parseArgs(['--db', 'x.db', '--keep', '2', '--max-total-mb', '256', '--json']);
  assert.equal(parsed.dbPath, 'x.db');
  assert.equal(parsed.keep, 2);
  assert.equal(parsed.maxTotalMb, 256);
  assert.equal(parsed.json, true);
  assert.throws(() => maintenance.parseArgs(['--keep', '0']), /1~100/);
  assert.throws(() => maintenance.parseArgs(['--max-total-mb', '-1']), /--max-total-mb/);
  assert.throws(() => maintenance.parseArgs(['--nope']), /未知参数/);
});