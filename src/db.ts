'use strict';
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
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;

const DDL = [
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

function nowSec() {
  return Date.now() / 1000;
}

/**
 * 打开数据库并确保 schema 存在。
 * @param {string} dbPath
 * @returns {{db: import('node:sqlite').DatabaseSync, close: () => void, path: string}}
 */
function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  ensureSchema(db);
  return { db, path: dbPath, close: () => { try { db.close(); } catch { /* ignore */ } } };
}

function ensureSchema(db) {
  for (const stmt of DDL) db.exec(stmt);
  const cur = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  if (!cur) {
    db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run('schema_version', String(SCHEMA_VERSION));
    db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run('created_at', String(nowSec()));
  }
}

// ── memories CRUD ──────────────────────────────────────────

/**
 * 插入一条记忆原子并同步 FTS。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} m
 * @returns {number} new id
 */
function insertMemory(db, m) {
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

function syncFts(db, memoryId, tokens) {
  db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(memoryId);
  if (tokens) db.prepare('INSERT INTO memories_fts(content_tokens, memory_id) VALUES(?, ?)').run(tokens, memoryId);
}

/** 更新元数据 + 重建 FTS（只在 content 变化时传 contentTokens）。 */
function updateMemory(db, id, patch = {}) {
  const cols = [];
  const vals = [];
  const map = {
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

function deleteMemory(db, id) {
  db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
  db.prepare('DELETE FROM memories WHERE id = ?').run(id);
}

function getMemory(db, id) {
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  return row ? hydrate(row) : null;
}

function hydrate(row) {
  if (!row) return null;
  let entities = [];
  let meta = {};
  try { entities = JSON.parse(row.entities || '[]'); } catch { /* ignore */ }
  try { meta = JSON.parse(row.meta || '{}'); } catch { /* ignore */ }
  return { ...row, entities, meta };
}

/**
 * FTS 检索：返回 [{ id, score }]，score 已归一化为 (0,1] 的 bm25 倒数。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} ftsQuery
 * @param {number} limit
 */
function searchFts(db, ftsQuery, limit = 30) {
  if (!ftsQuery) return [];
  const rows = db.prepare(`SELECT memory_id AS id, bm25(memories_fts) AS b
                           FROM memories_fts WHERE memories_fts MATCH ?
                           ORDER BY b LIMIT ?`).all(ftsQuery, limit);
  // bm25 越小越相关（负值）；映射到 (0,1]
  return rows.map((r) => ({ id: Number(r.id), score: 1 / (1 + Math.max(0, -Number(r.b))) }))
    .map((r) => ({ id: r.id, score: Math.min(1, 0.5 + r.score / 2) }));
}

function listMemories(db, { status, atomType, sessionId, limit = 50, offset = 0, order = 'updated_at DESC' }: any = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (atomType) { where.push('atom_type = ?'); args.push(atomType); }
  if (sessionId) { where.push('session_id = ?'); args.push(sessionId); }
  const sql = `SELECT * FROM memories ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY ${order} LIMIT ? OFFSET ?`;
  return db.prepare(sql).all(...args, limit, offset).map(hydrate);
}

function countMemories(db, { status, atomType }: any = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (atomType) { where.push('atom_type = ?'); args.push(atomType); }
  const sql = `SELECT COUNT(*) AS c FROM memories ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  return Number(db.prepare(sql).get(...args).c || 0);
}

function stats(db) {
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
    byStatus: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.c)])),
    byType: Object.fromEntries(byType.map((r) => [r.atom_type, Number(r.c)])),
    messages: Number(msg.c || 0),
    pendingMessages: Number(pending.c || 0),
    graphNodes: Number(nodes.c || 0),
    graphEdges: Number(edges.c || 0),
    recalls: Number(recalls.c || 0),
    dbsize,
  };
}

// ── 原始对话 ───────────────────────────────────────────────

function ensureSession(db, sessionId, meta: any = {}) {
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

function appendMessage(db, msg) {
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
function pendingMessages(db, sessionId, limit = 200) {
  return db.prepare(`SELECT * FROM messages WHERE session_id = ? AND extracted = 0
                     ORDER BY timestamp ASC, id ASC LIMIT ?`).all(sessionId, limit);
}

function markExtracted(db, ids) {
  if (!ids.length) return;
  const stmt = db.prepare('UPDATE messages SET extracted = 1 WHERE id = ?');
  for (const id of ids) stmt.run(id);
}

function recentMessages(db, sessionId, limit = 40) {
  return db.prepare(`SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?`)
    .all(sessionId, limit).reverse();
}

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

module.exports = {
  SCHEMA_VERSION,
  nowSec,
  openDb,
  ensureSchema,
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
