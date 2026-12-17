'use strict';
const atom = require('./atom');
const embedding = require('./embedding');
/**
 * SQLite 存储层（node:sqlite 内建，无需原生编译）。
 *
 * 结构=移植 upstream storage/schema.py（图谱四表 + FTS + 索引）＋ astrbot 版
 * livingmemory.db 的 documents/messages 语义，但把 documents 换成更明确的 memories 表：
 *   memories        记忆原子（跨会话长期记忆的真相源）
 *   memories_fts    jieba 分词后的 FTS5 索引（外部内容不建，直接双写，简单可靠）
 *   graph_*         实体/关系图谱 + 条目 FTS（沿用上游 DDL）
 *   sessions/messages 原始对话（抽取 backlog 与「读原始片段」用）
 *   write_ops       可恢复写入日志（沿用上游语义）
 *   recall_log      召回遥测（看板用）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

/**
 * 库结构契约版本（写进 meta.schema_version）。
 * 2 = 图入口 FTS 改为 CJK「单字 + 相邻二字组」词元格式（见 graph_fts_version）。
 */
const SCHEMA_VERSION = 2;

/**
 * meta 中记录「memories.vector 所在的文档向量空间」的键。
 * 值是 embedding.embeddingSpaceSignature 的规范 JSON：
 *   {"model":"...","dim":1024,"documentPrefix":"..."}
 * 旧库没有这条 meta（无签名）；兼容与迁移判定见 src/vector.ts → inspectVectorSpace。
 */
const EMBEDDING_SPACE_META_KEY = 'embedding_space_signature';

/**
 * 图入口 FTS（graph_entries_fts.content）的词元格式版本。
 * 1 = 存 CJK 单字 + 相邻二字组（当前格式）；旧库为 0/缺失，首次打开时幂等回填。
 * 独立于 SCHEMA_VERSION：换词元格式不需要动表结构，只需重灌这张虚拟表。
 */
const GRAPH_FTS_VERSION = 1;
const GRAPH_FTS_VERSION_KEY = 'graph_fts_version';
/** 回填/校验时分批读取，避免一次性把整张 graph_entries 拉进内存。 */
const FTS_BACKFILL_BATCH = 500;

// CJK 连续段（同 upstream GraphStore._CJK_RUN，扩到基本区 + 扩展 A/兼容区）。
// 只匹配单个 BMP 码点，保证 JS 与 SQLite 对「字」的计数口径一致（都是 UTF-16 码元）。
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

const DDL: any = [
  // ── 记忆原子 ───────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS memories (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     atom_type TEXT NOT NULL DEFAULT 'unknown',
     content TEXT NOT NULL,
     content_tokens TEXT NOT NULL DEFAULT '',
     entities TEXT NOT NULL DEFAULT '[]',
     importance REAL NOT NULL DEFAULT 0.5,
     confidence REAL NOT NULL DEFAULT 0.7,
     decay_type TEXT NOT NULL DEFAULT 'exponential',
     base_ttl_days REAL NOT NULL DEFAULT 30,
     status TEXT NOT NULL DEFAULT 'active',
     session_id TEXT,
     persona_id TEXT,
     scope TEXT NOT NULL DEFAULT 'global',
     raw_quote TEXT,
     source_turns TEXT,
     event_time REAL,
     created_at REAL NOT NULL,
     updated_at REAL NOT NULL,
     last_accessed_at REAL,
     last_reinforced_at REAL,
     access_count INTEGER NOT NULL DEFAULT 0,
     reinforced_count INTEGER NOT NULL DEFAULT 0,
     merged_into INTEGER,
     vector BLOB,
     meta TEXT NOT NULL DEFAULT '{}'
   )`,
  'CREATE INDEX IF NOT EXISTS idx_mem_status ON memories(status, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mem_session ON memories(session_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mem_type ON memories(atom_type, status)',
  'CREATE INDEX IF NOT EXISTS idx_mem_created ON memories(created_at DESC)',
  `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts
     USING fts5(content_tokens, memory_id UNINDEXED, tokenize='unicode61')`,
  // 注意：FTS5 是虚拟表，不能建索引；memory_id 只作 UNINDEXED 列随行存。

  // ── 图谱（沿用 upstream schema.py）────────────────────────
  `CREATE TABLE IF NOT EXISTS graph_nodes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     node_key TEXT NOT NULL UNIQUE,
     node_type TEXT NOT NULL,
     node_value TEXT NOT NULL,
     canonical_value TEXT NOT NULL,
     metadata TEXT DEFAULT '{}',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS graph_edges (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     edge_key TEXT NOT NULL UNIQUE,
     source_node_id INTEGER NOT NULL,
     target_node_id INTEGER NOT NULL,
     relation_type TEXT NOT NULL,
     source_memory_id INTEGER NOT NULL,
     weight REAL NOT NULL DEFAULT 1.0,
     confidence REAL NOT NULL DEFAULT 0.8,
     status TEXT NOT NULL DEFAULT 'active',
     metadata TEXT DEFAULT '{}',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     FOREIGN KEY(source_node_id) REFERENCES graph_nodes(id) ON DELETE CASCADE,
     FOREIGN KEY(target_node_id) REFERENCES graph_nodes(id) ON DELETE CASCADE
   )`,
  `CREATE TABLE IF NOT EXISTS graph_entries (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     entry_key TEXT NOT NULL UNIQUE,
     source_memory_id INTEGER NOT NULL,
     session_id TEXT,
     persona_id TEXT,
     entry_type TEXT NOT NULL,
     relation_type TEXT,
     content TEXT NOT NULL,
     metadata TEXT DEFAULT '{}',
     edge_id INTEGER,
     vector_doc_id INTEGER,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     FOREIGN KEY(edge_id) REFERENCES graph_edges(id) ON DELETE CASCADE
   )`,
  `CREATE TABLE IF NOT EXISTS graph_entry_nodes (
     entry_id INTEGER NOT NULL,
     node_id INTEGER NOT NULL,
     PRIMARY KEY(entry_id, node_id),
     FOREIGN KEY(entry_id) REFERENCES graph_entries(id) ON DELETE CASCADE,
     FOREIGN KEY(node_id) REFERENCES graph_nodes(id) ON DELETE CASCADE
   )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS graph_entries_fts
     USING fts5(content, entry_id UNINDEXED, tokenize='unicode61')`,
  'CREATE INDEX IF NOT EXISTS idx_graph_nodes_canonical ON graph_nodes(canonical_value)',
  'CREATE INDEX IF NOT EXISTS idx_graph_edges_memory_id ON graph_edges(source_memory_id)',
  'CREATE INDEX IF NOT EXISTS idx_graph_entries_memory_id ON graph_entries(source_memory_id)',
  'CREATE INDEX IF NOT EXISTS idx_graph_edges_target ON graph_edges(target_node_id, status)',

  // ── 原始对话 ──────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS sessions (
     session_id TEXT PRIMARY KEY,
     platform TEXT,
     cwd TEXT,
     created_at REAL NOT NULL,
     last_active_at REAL NOT NULL,
     message_count INTEGER NOT NULL DEFAULT 0,
     metadata TEXT DEFAULT '{}'
   )`,
  `CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     role TEXT NOT NULL,
     content TEXT NOT NULL,
     sender_id TEXT,
     sender_name TEXT,
     timestamp REAL NOT NULL,
     metadata TEXT DEFAULT '{}',
     extracted INTEGER NOT NULL DEFAULT 0
   )`,
  'CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_id, timestamp DESC, id DESC)',
  'CREATE INDEX IF NOT EXISTS idx_msg_pending ON messages(session_id, extracted)',

  // ── 可恢复写入 + 遥测 ─────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS write_ops (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     op_type TEXT NOT NULL,
     memory_id INTEGER,
     status TEXT NOT NULL DEFAULT 'pending',
     step TEXT NOT NULL DEFAULT 'started',
     payload TEXT DEFAULT '{}',
     error TEXT,
     retry_count INTEGER NOT NULL DEFAULT 0,
     created_at REAL NOT NULL,
     updated_at REAL NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_write_ops_status ON write_ops(status, updated_at)',
  `CREATE TABLE IF NOT EXISTS recall_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT,
     query TEXT,
     hit_count INTEGER NOT NULL DEFAULT 0,
     injected_chars INTEGER NOT NULL DEFAULT 0,
     top_score REAL,
     created_at REAL NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_recall_log_time ON recall_log(created_at DESC)',
  `CREATE TABLE IF NOT EXISTS patrol_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL,
     detail TEXT,
     created_at REAL NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
];

// 图索引类 DDL 单独一段：全部 IF NOT EXISTS，旧库上重复执行安全，
// 顺序上放在 FTS 回填之前，便于任何一次打开都幂等补齐。
const GRAPH_INDEX_DDL: any = [
  // 图入口 -> 边的反查（按 edge_id 清理孤儿/级联查询用）
  'CREATE INDEX IF NOT EXISTS idx_graph_entries_edge_id ON graph_entries(edge_id)',
  // 边按 memory 批量删除 + 语义合并查找
  'CREATE INDEX IF NOT EXISTS idx_graph_edges_semantic ON graph_edges(source_node_id, target_node_id, relation_type)',
  // 条目节点反查（entriesForNodeIds 的 JOIN 侧）
  'CREATE INDEX IF NOT EXISTS idx_graph_entry_nodes_node ON graph_entry_nodes(node_id)',
];

function nowSec() {
  return Date.now() / 1000;
}

/**
 * 打开数据库并确保 schema 存在。
 *
 * 失败语义（R01）：PRAGMA 或建表任一步抛错时，**关闭已打开的连接**再把原始
 * sqlite 错误包一层重新抛出，消息里带上库路径与失败阶段，便于定位
 * 「为什么这次启动没起来」（旧实现会漏掉句柄，且堆栈里看不出是哪个库）。
 *
 * @param {string} dbPath
 * @returns {{db: import('node:sqlite').DatabaseSync,
 *            close: () => void,
 *            path: string,
 *            transaction: <T>(fn: () => T) => T,
 *            graphFtsVersion: () => number}}
 */
function openDb(dbPath: any) {
  let db: any = null;
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    // O22：临时表/排序结果放内存，避免 /tmp 或 %TEMP% 写盘抖动与配额问题
    db.exec('PRAGMA temp_store = MEMORY');
    ensureSchema(db);
  } catch (e: any) {
    closeQuietly(db);
    throw wrapOpenError(dbPath, e);
  }
  return {
    db,
    path: dbPath,
    close: () => closeQuietly(db),
    transaction: (fn: any) => transaction(db, fn),
    graphFtsVersion: () => graphFtsVersion(db),
  };
}

/** 关闭连接；关闭本身失败不覆盖原始错误（R01 的「尽力关闭」）。 */
function closeQuietly(db: any) {
  if (!db) return;
  try {
    if (typeof db.isOpen === 'boolean' && !db.isOpen) return;
    db.close();
  } catch { /* ignore：关闭失败只影响资源回收，不能盖住真实原因 */ }
}

/**
 * 把「打开/建库失败」统一包成带路径与阶段的错误。
 * @param {string} dbPath
 * @param {any} cause
 * @returns {Error & {dbPath: string, phase: string, cause?: any}}
 */
function wrapOpenError(dbPath: any, cause: any) {
  const message = String(cause?.message || cause || 'unknown error');
  const phase = /unable to open database file|cannot open database/i.test(message)
    ? 'open'
    : 'pragmas/schema';
  const failure = new Error(
    `[db] 打开数据库失败（${phase === 'open' ? '建连' : 'PRAGMA/schema'}）: ${dbPath}: ${message}`,
    { cause },
  ) as Error & { dbPath: string; phase: string; cause?: any };
  failure.name = 'DatabaseOpenError';
  failure.dbPath = dbPath;
  failure.phase = phase;
  return failure;
}

function ensureSchema(db: any) {
  for (const stmt of DDL) db.exec(stmt);
  migrateSchema(db);
}

/**
 * 幂等迁移：建索引 → 版本标记 / FTS 词元格式回填。
 *
 * 迁移只做「补」不做「清」：除了 graph_entries_fts（虚拟表，内容可由
 * graph_entries.content 完全重建）之外不删任何业务行；memories / graph_nodes /
 * graph_edges / graph_entries / messages 一律原样保留。
 */
function migrateSchema(db: any) {
  for (const stmt of GRAPH_INDEX_DDL) db.exec(stmt);

  const stampCreated = !readMeta(db, 'schema_version');
  const storedVersion = Number(readMeta(db, 'schema_version') || 0) || 0;
  if (storedVersion < SCHEMA_VERSION) writeMeta(db, 'schema_version', String(SCHEMA_VERSION));
  if (stampCreated && !readMeta(db, 'created_at')) writeMeta(db, 'created_at', String(nowSec()));

  ensureGraphEntryFts(db);
  sweepLegacyOrphansOnce(db);
}

function readMeta(db: any, key: any) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? String(row.value ?? '') : null;
}

function writeMeta(db: any, key: any, value: any) {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function deleteMeta(db: any, key: any) {
  db.prepare('DELETE FROM meta WHERE key = ?').run(key);
}

/**
 * 读取 meta 中的向量空间签名并区分三态：
 *   missing = 从未写过签名（旧版遗留库）
 *   ok      = 合法规范签名
 *   invalid = 值存在但为空 / JSON 损坏 / 形状不合法（不能当作「无签名旧库」蒙混）
 */
function readEmbeddingSpaceState(db: any) {
  const raw = readMeta(db, EMBEDDING_SPACE_META_KEY);
  if (raw === null) return { status: 'missing' as const, signature: null, raw: null as string | null, error: null as string | null };
  if (!raw.trim()) {
    return { status: 'invalid' as const, signature: null, raw, error: `${EMBEDDING_SPACE_META_KEY} 的值为空` };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (e: any) {
    return { status: 'invalid' as const, signature: null, raw, error: `JSON 解析失败: ${String(e?.message || e)}` };
  }
  const signature = embedding.parseEmbeddingSpaceSignature(parsed);
  if (!signature) {
    return {
      status: 'invalid' as const,
      signature: null,
      raw,
      error: `${EMBEDDING_SPACE_META_KEY} 形状非法（需要字符串 model、正整数 dim、字符串 documentPrefix）`,
    };
  }
  return { status: 'ok' as const, signature, raw, error: null as string | null };
}

/** 仅当 meta 中存在合法签名时返回规范签名对象，否则 null（详细信息用 readEmbeddingSpaceState）。 */
function readEmbeddingSpaceSignature(db: any) {
  const state = readEmbeddingSpaceState(db);
  return state.status === 'ok' ? state.signature : null;
}

/**
 * 写入 / 覆盖向量空间签名（只接受合法签名对象，写入前做规范序列化）。
 * 本身不开启事务；需要与清空 / 写入向量原子提交时，由调用方包在 transaction 里。
 */
function writeEmbeddingSpaceSignature(db: any, signature: any) {
  const canonical = embedding.parseEmbeddingSpaceSignature(signature);
  if (!canonical) {
    throw new TypeError(`writeEmbeddingSpaceSignature: 非法向量空间签名（需要字符串 model、正整数 dim、字符串 documentPrefix）`);
  }
  writeMeta(db, EMBEDDING_SPACE_META_KEY, embedding.serializeEmbeddingSpaceSignature(canonical));
  return canonical;
}

/** 删除签名（仅用于显式维护 / 还原为无签名状态；普通路径不要调用）。 */
function clearEmbeddingSpaceSignature(db: any) {
  deleteMeta(db, EMBEDDING_SPACE_META_KEY);
}

/** 当前库的图入口 FTS 词元格式版本（0 = 旧格式或未标记）。 */
function graphFtsVersion(db: any) {
  return Number(readMeta(db, GRAPH_FTS_VERSION_KEY) || 0) || 0;
}

/**
 * CJK 连续段展开成「单字 + 相邻二字组」，非 CJK 片段原样保留。
 *
 * 与 upstream GraphStore._tokenize_cjk_text 同口径：为什么需要它 ——
 * FTS5 的 unicode61 把整句中文当成一个词元，2 字中文词（人名、地名、短实体）
 * 无法命中；展开后 `备用钥匙` 会同时产出 `备 用 钥 匙 备用 用钥 钥匙`，
 * 于是「钥匙」这类短查询、以及 jieba 未能对齐切分的长词都能命中。
 * 本仓库**不**在这里套 jieba：jieba 切分随词典版本变化，会把索引格式绑死在
 * 运行时依赖上；字符 n-gram 对 FTS 召回足够，且与运行时无关、可重现。
 *
 * @param {string} value
 * @returns {string} 空格分隔、去重的词元串（可直接喂 unicode61）
 */
function tokenizeCjkText(value: any) {
  const text = String(value ?? '');
  if (!text) return '';
  const tokens: any = [];
  for (const match of text.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    // 先二字组再单字：词元总数不变（最后去重），只是让更有区分度的二字组排在
    // 前面，debug 时肉眼扫词元串更容易判断格式（顺序同上游 _tokenize_cjk_text）。
    for (let i = 0; i + 1 < run.length; i++) tokens.push(run.slice(i, i + 2));
    for (let i = 0; i < run.length; i++) tokens.push(run[i]);
  }
  for (const part of text.split(CJK_RUN_RE)) {
    const trimmed = part.trim();
    if (trimmed) tokens.push(trimmed);
  }
  return [...new Set(tokens)].join(' ');
}

/**
 * 校验 / 回填图入口 FTS，并在完成后打版本标记（R06）。
 *
 * 判定「需要回填」的两个条件（任一成立即回填）：
 *   1. meta.graph_fts_version < GRAPH_FTS_VERSION（旧库 / 首次升级）；
 *   2. 版本已是最新但 FTS 行数少于 graph_entries（外部工具清理过虚拟表、
 *      或历史写入漏写）—— 只补缺失的 entry_id，不动已有行。
 *
 * 回填在**一个事务**里完成（DELETE 虚拟表 + 按主键游标分批 INSERT），中途失败
 * 整体回滚、版本标记不会前进，下次打开自动重试 —— 幂等：已是新格式且行数齐全的
 * 库不写任何一个字节。
 */
function ensureGraphEntryFts(db: any) {
  const current = graphFtsVersion(db);
  if (current >= GRAPH_FTS_VERSION && !graphEntryFtsHasGaps(db)) return false;

  transaction(db, () => {
    if (current < GRAPH_FTS_VERSION) {
      // 全量重灌：graph_entries_fts 是虚拟表，内容完全由 graph_entries.content 派生
      db.exec('DELETE FROM graph_entries_fts');
      backfillGraphEntryFts(db, null);
    } else {
      // 版本已最新、只是缺行：只补 FTS 里没有的 entry_id
      backfillGraphEntryFts(db, missingEntryIds(db));
    }
    writeMeta(db, GRAPH_FTS_VERSION_KEY, String(GRAPH_FTS_VERSION));
  });
  return true;
}

function graphEntryFtsHasGaps(db: any) {
  const row = db.prepare(`SELECT
      (SELECT COUNT(*) FROM graph_entries) AS entries,
      (SELECT COUNT(*) FROM graph_entries_fts) AS fts_rows`).get();
  return Number(row.fts_rows || 0) < Number(row.entries || 0);
}

function missingEntryIds(db: any) {
  return db.prepare(`SELECT ge.id, ge.content FROM graph_entries ge
      WHERE ge.id NOT IN (SELECT DISTINCT entry_id FROM graph_entries_fts)
      ORDER BY ge.id`).all().map((row: any) => ({ id: Number(row.id), content: row.content }));
}

/**
 * 逐批把条目正文写成 bigram 词元。`rows === null` 表示全表回填。
 * 用主键游标分页，避免 OFFSET 在大表上的线性代价。
 */
function backfillGraphEntryFts(db: any, rows: any) {
  const insert = db.prepare('INSERT INTO graph_entries_fts(content, entry_id) VALUES (?, ?)');
  if (rows) {
    for (const row of rows) insert.run(tokenizeCjkText(row.content), row.id);
    return;
  }
  let cursor = 0;
  const select = db.prepare('SELECT id, content FROM graph_entries WHERE id > ? ORDER BY id LIMIT ?');
  for (;;) {
    const batch = select.all(cursor, FTS_BACKFILL_BATCH);
    if (!batch.length) break;
    for (const row of batch) insert.run(tokenizeCjkText(row.content), Number(row.id));
    cursor = Number(batch[batch.length - 1].id);
  }
}

/**
 * 历史遗留孤儿节点的一次性清扫（R05 的配套迁移）。
 *
 * 旧版 deleteMemoryGraph 用的是「全表 NOT IN」清扫，性能差且语义含糊；这里在
 * 升级时做一次**有界**清扫并打标记，之后孤儿清理只发生在写路径的局部范围里。
 * 只删「既没有边引用、也没有条目引用」的节点 —— 有引用的节点一个都不动。
 */
function sweepLegacyOrphansOnce(db: any) {
  if (readMeta(db, 'graph_orphan_sweep_version')) return;
  transaction(db, () => {
    db.prepare(`DELETE FROM graph_nodes
        WHERE NOT EXISTS (SELECT 1 FROM graph_edges WHERE source_node_id = graph_nodes.id)
          AND NOT EXISTS (SELECT 1 FROM graph_edges WHERE target_node_id = graph_nodes.id)
          AND NOT EXISTS (SELECT 1 FROM graph_entry_nodes WHERE node_id = graph_nodes.id)`).run();
    writeMeta(db, 'graph_orphan_sweep_version', '1');
  });
}

// ── 事务 ──────────────────────────────────────────────────

/**
 * 在单个写事务里跑 fn。可嵌套：外层 BEGIN IMMEDIATE，内层用 SAVEPOINT。
 *
 * node:sqlite 没有事务辅助函数，而 db.exec('BEGIN') 不能重入，图谱写路径里
 * 「删旧 + 写新」「写点 + 写边 + 写条目」必须整体成功或整体不留痕，所以这里
 * 自己维护一层（同连接的嵌套用保存点，失败只回滚内层）。
 *
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
function transaction(db: any, fn: any) {
  const nested = Boolean(db.isTransaction);
  const savepoint = `lm_sp_${crypto.randomBytes(6).toString('hex')}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (e: any) {
    try {
      db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    } catch { /* 回滚失败（连接已坏）时保留原始错误 */ }
    throw e;
  }
}

// ── memories CRUD ──────────────────────────────────────────

/**
 * 插入一条记忆原子并同步 FTS。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} m
 * @returns {number} new id
 */
function insertMemory(db: any, m: any) {
  const t = nowSec();
  const stmt = db.prepare(`INSERT INTO memories
    (atom_type, content, content_tokens, entities, importance, confidence, decay_type, base_ttl_days,
     status, session_id, persona_id, scope, raw_quote, source_turns, event_time,
     created_at, updated_at, last_accessed_at, last_reinforced_at, access_count, reinforced_count, vector, meta)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const info = stmt.run(
    m.atom_type || 'unknown',
    m.content || '',
    m.content_tokens || '',
    JSON.stringify(m.entities || []),
    num(m.importance, 0.5),
    num(m.confidence, 0.7),
    m.decay_type || 'exponential',
    num(m.base_ttl_days, 30),
    m.status || 'active',
    m.session_id || null,
    m.persona_id || null,
    m.scope || 'global',
    m.raw_quote || null,
    m.source_turns || null,
    m.event_time || null,
    num(m.created_at, t),
    num(m.updated_at, t),
    num(m.last_accessed_at, t),
    m.last_reinforced_at || null,
    0,
    0,
    m.vector || null,
    typeof m.meta === 'string' ? m.meta : JSON.stringify(m.meta || {}),
  );
  const id = Number(info.lastInsertRowid);
  syncFts(db, id, m.content_tokens || '');
  return id;
}

function syncFts(db: any, memoryId: any, tokens: any) {
  db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(memoryId);
  if (tokens) db.prepare('INSERT INTO memories_fts(content_tokens, memory_id) VALUES(?, ?)').run(tokens, memoryId);
}

/** 更新元数据 + 重建 FTS（只在 content 变化时传 contentTokens）。 */
function updateMemory(db: any, id: any, patch: any = {}) {
  const cols: any = [];
  const vals: any = [];
  const map: any = {
    atom_type: 'atom_type', content: 'content', content_tokens: 'content_tokens', entities: 'entities',
    importance: 'importance',
    confidence: 'confidence', decay_type: 'decay_type', base_ttl_days: 'base_ttl_days',
    status: 'status', merged_into: 'merged_into', vector: 'vector',
    last_accessed_at: 'last_accessed_at', last_reinforced_at: 'last_reinforced_at',
    meta: 'meta', access_count: 'access_count', reinforced_count: 'reinforced_count',
  };
  for (const [k, col] of Object.entries(map)) {
    if (!(k in patch)) continue;
    cols.push(`${col} = ?`);
    const v = k === 'entities' || k === 'meta'
      ? (typeof patch[k] === 'string' ? patch[k] : JSON.stringify(patch[k]))
      : patch[k];
    vals.push(v);
  }
  cols.push('updated_at = ?');
  vals.push(nowSec());
  vals.push(id);
  db.prepare(`UPDATE memories SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
  if ('content_tokens' in patch) syncFts(db, id, patch.content_tokens || '');
}

function deleteMemory(db: any, id: any) {
  db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
  db.prepare('DELETE FROM memories WHERE id = ?').run(id);
}

function getMemory(db: any, id: any) {
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  return row ? hydrate(row) : null;
}

function hydrate(row: any) {
  if (!row) return null;
  let entities: any = [];
  let meta: any = {};
  try { entities = JSON.parse(row.entities || '[]'); } catch { /* ignore */ }
  try { meta = JSON.parse(row.meta || '{}'); } catch { /* ignore */ }
  return { ...row, atom_type: atom.normalizeAtomType(row.atom_type, { warn: (message: any) => process.emitWarning(message) }), entities, meta };
}

/**
 * FTS 检索：返回 [{ id, score }]，score 已归一化为 (0,1] 的 bm25 倒数。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} ftsQuery
 * @param {number} limit
 */
function searchFts(db: any, ftsQuery: any, limit: any = 30) {
  if (!ftsQuery) return [];
  const rows = db.prepare(`SELECT memory_id AS id, bm25(memories_fts) AS b
                           FROM memories_fts WHERE memories_fts MATCH ?
                           ORDER BY b LIMIT ?`).all(ftsQuery, limit);
  // bm25 越小越相关（负值）；映射到 (0,1]
  return rows.map((r: any) => ({ id: Number(r.id), score: 1 / (1 + Math.max(0, -Number(r.b))) }))
    .map((r: any) => ({ id: r.id, score: Math.min(1, 0.5 + r.score / 2) }));
}

function listMemories(db: any, { status, atomType, sessionId, limit = 50, offset = 0, order = 'updated_at DESC' }: any = {}) {
  const where: any = [];
  const args: any = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (atomType) { where.push('atom_type = ?'); args.push(atomType); }
  if (sessionId) { where.push('session_id = ?'); args.push(sessionId); }
  const sql = `SELECT * FROM memories ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY ${order} LIMIT ? OFFSET ?`;
  return db.prepare(sql).all(...args, limit, offset).map(hydrate);
}

function countMemories(db: any, { status, atomType }: any = {}) {
  const where: any = [];
  const args: any = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (atomType) { where.push('atom_type = ?'); args.push(atomType); }
  const sql = `SELECT COUNT(*) AS c FROM memories ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  return Number(db.prepare(sql).get(...args).c || 0);
}

function stats(db: any) {
  const t = nowSec();
  const byStatus = db.prepare('SELECT status, COUNT(*) AS c FROM memories GROUP BY status').all();
  const byType = db.prepare('SELECT atom_type, COUNT(*) AS c FROM memories GROUP BY atom_type').all();
  const totals = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS last24h,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
    FROM memories`).get(t - 86400);
  const msg = db.prepare('SELECT COUNT(*) AS c FROM messages').get();
  const pending = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE extracted = 0').get();
  const nodes = db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get();
  const edges = db.prepare('SELECT COUNT(*) AS c FROM graph_edges WHERE status = ?').get('active');
  const recalls = db.prepare('SELECT COUNT(*) AS c FROM recall_log').get();
  const dbsize = fs.existsSync(db.path || '') ? 0 : 0;
  return {
    total: Number(totals.total || 0),
    active: Number(totals.active || 0),
    last24h: Number(totals.last24h || 0),
    byStatus: Object.fromEntries(byStatus.map((r: any) => [r.status, Number(r.c)])),
    byType: Object.fromEntries(Object.entries(byType.reduce((acc: any, row: any) => {
      const type = atom.normalizeAtomType(row.atom_type);
      acc[type] = (acc[type] || 0) + Number(row.c);
      return acc;
    }, {}))),
    messages: Number(msg.c || 0),
    pendingMessages: Number(pending.c || 0),
    graphNodes: Number(nodes.c || 0),
    graphEdges: Number(edges.c || 0),
    recalls: Number(recalls.c || 0),
    dbsize,
  };
}

// ── 原始对话 ───────────────────────────────────────────────

function ensureSession(db: any, sessionId: any, meta: any = {}) {
  const t = nowSec();
  const existing = db.prepare('SELECT session_id FROM sessions WHERE session_id = ?').get(sessionId);
  if (existing) {
    db.prepare('UPDATE sessions SET last_active_at = ? WHERE session_id = ?').run(t, sessionId);
    return;
  }
  db.prepare(`INSERT INTO sessions(session_id, platform, cwd, created_at, last_active_at, message_count, metadata)
              VALUES(?,?,?,?,?,0,?)`)
    .run(sessionId, meta.platform || 'dsh', meta.cwd || null, t, t, JSON.stringify(meta || {}));
}

function appendMessage(db: any, msg: any) {
  const t = num(msg.timestamp, nowSec());
  ensureSession(db, msg.session_id, msg.sessionMeta || {});
  db.prepare(`INSERT INTO messages(session_id, role, content, sender_id, sender_name, timestamp, metadata, extracted)
              VALUES(?,?,?,?,?,?,?,'0')`)
    .run(msg.session_id, msg.role, msg.content, msg.sender_id || null, msg.sender_name || null, t,
      typeof msg.metadata === 'string' ? msg.metadata : JSON.stringify(msg.metadata || {}));
  db.prepare('UPDATE sessions SET message_count = message_count + 1, last_active_at = ? WHERE session_id = ?')
    .run(t, msg.session_id);
}

/** 取该会话尚未抽取的消息（按时间正序）。 */
function pendingMessages(db: any, sessionId: any, limit: any = 200) {
  return db.prepare(`SELECT * FROM messages WHERE session_id = ? AND extracted = 0
                     ORDER BY timestamp ASC, id ASC LIMIT ?`).all(sessionId, limit);
}

function markExtracted(db: any, ids: any) {
  if (!ids.length) return;
  const stmt = db.prepare('UPDATE messages SET extracted = 1 WHERE id = ?');
  for (const id of ids) stmt.run(id);
}

function recentMessages(db: any, sessionId: any, limit: any = 40) {
  return db.prepare(`SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?`)
    .all(sessionId, limit).reverse();
}

function num(v: any, dflt: any) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

module.exports = {
  SCHEMA_VERSION,
  GRAPH_FTS_VERSION,
  EMBEDDING_SPACE_META_KEY,
  nowSec,
  openDb,
  ensureSchema,
  transaction,
  tokenizeCjkText,
  graphFtsVersion,
  readMeta,
  writeMeta,
  deleteMeta,
  readEmbeddingSpaceState,
  readEmbeddingSpaceSignature,
  writeEmbeddingSpaceSignature,
  clearEmbeddingSpaceSignature,
  insertMemory,
  updateMemory,
  deleteMemory,
  getMemory,
  searchFts,
  listMemories,
  countMemories,
  stats,
  ensureSession,
  appendMessage,
  pendingMessages,
  markExtracted,
  recentMessages,
  hydrate,
};
