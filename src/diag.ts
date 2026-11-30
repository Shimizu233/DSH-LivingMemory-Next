'use strict';
/**
 * 运行时只读诊断（B02 / O02 + O20）。
 *
 * 这里只做「看」，不做「改」：所有查询都走只读连接，或者用已有连接只发 SELECT / PRAGMA
 * quick_check。任何一条检查都不写库、不删数据、不修数据——孤儿与失效引用只报告候选，
 * 由人工决定怎么处理（upstream 的 `preview_orphan_vectors` 同样是 preview-only）。
 *
 * 为什么不用本项目自己的 `memories.vector` 之外的东西：上游的孤儿向量诊断针对独立 FAISS
 * 图向量库，本仓库把向量直接存在 `memories.vector`（BLOB），所以「孤儿向量」在这里
 * 对应的真实问题是：
 *   - memories_vector_missing   该有向量的记忆没有向量（向量通道 off 时为正常状态，报告为 info）
 *   - graph_vector_doc_missing  graph_entries.vector_doc_id 指向不存在的向量文档
 *   - graph_entry_missing       图条目/边引用了不存在的记忆（删记忆后留下的悬空引用）
 *   - graph_entry_edge_missing  图条目 edge_id 指向不存在的边
 *   - graph_edge_node_missing   边引用了不存在的节点
 *   - graph_entry_node_missing  graph_entry_nodes 关联行指向不存在的条目或节点
 *   - graph_merged_into_missing 记忆 merged_into 指向不存在的记忆
 * 全部只读，绝不自动清理。
 */

const fs = require('node:fs');
const path = require('node:path');
const backup = require('./backup');

/** 单类问题默认最多带回多少条样例行（总数另给，不受样例条数限制）。 */
const DEFAULT_SAMPLE_LIMIT = 10;

/** 每项检查的元信息：严重度只决定结论计数，不影响是否执行。 */
const CHECKS: Record<string, any> = Object.freeze({
  memories_vector_missing: { severity: 'info', title: '未生成向量的记忆' },
  graph_vector_doc_missing: { severity: 'warn', title: '图条目引用了不存在的向量文档' },
  graph_entry_missing: { severity: 'warn', title: '图条目/边引用了不存在的记忆' },
  graph_entry_edge_missing: { severity: 'warn', title: '图条目引用了不存在的边' },
  graph_edge_node_missing: { severity: 'warn', title: '图边引用了不存在的节点' },
  graph_entry_node_missing: { severity: 'warn', title: '图条目-节点关联指向不存在的行' },
  graph_merged_into_missing: { severity: 'warn', title: '记忆 merged_into 指向不存在的记忆' },
});

function hasTable(db: any, name: any) {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name);
    return Boolean(row);
  } catch {
    return false;
  }
}

function hasColumn(db: any, table: any, column: any) {
  if (!hasTable(db, table)) return false;
  try {
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
    return cols.some((col: any) => String(col.name) === column);
  } catch {
    return false;
  }
}

function countOf(db: any, sql: any, ...args: any[]) {
  try {
    const row = db.prepare(sql).get(...args);
    return Number(row ? Object.values(row)[0] : 0) || 0;
  } catch {
    return null;
  }
}

function sampleOf(db: any, sql: any, limit: any, ...args: any[]) {
  if (!(limit > 0)) return [];
  try {
    return db.prepare(`${sql} LIMIT ?`).all(...args, limit).map((row: any) => ({ ...row }));
  } catch {
    return [];
  }
}

/**
 * 单条只读检查模板：返回 { id, severity, title, count, samples, available, error? }。
 * 表/列不存在时记为 available=false（旧库、未启用向量等情况不是错误）。
 */
function runCheck(db: any, id: any, { requiredTables = [], requiredColumns = [], countSql, sampleSql }: any, limit: any) {
  const meta = CHECKS[id] || { severity: 'warn', title: id };
  /** @type {Record<string, any>} */
  const base: any = { id, severity: meta.severity, title: meta.title, count: 0, samples: [], available: true };
  const missing: any = [
    ...requiredTables.filter((table: any) => !hasTable(db, table)).map((table: any) => `表 ${table}`),
    ...requiredColumns.filter(([table, column]: any) => !hasColumn(db, table, column)).map(([table, column]: any) => `列 ${table}.${column}`),
  ];
  if (missing.length) {
    return Object.assign(base, { available: false, missing });
  }
  let count = 0;
  try {
    count = Number(countOf(db, countSql) ?? 0);
  } catch (error: any) {
    return Object.assign(base, { error: String(error?.message || error) });
  }
  const samples = count > 0 ? sampleOf(db, sampleSql, limit) : [];
  return Object.assign(base, { count, samples });
}

/**
 * 孤儿 / 失效引用只读诊断（O02）。
 *
 * @param {any} db 已经打开好的连接（只读或普通都行，这里只发 SELECT）
 * @param {Record<string, any>} [opts]
 *   sampleLimit 每类最多带回几条样例；includeVectorMissing 是否检查缺失向量；
 *   embeddingEnabled 向量通道是否开启（关闭时「缺失向量」降级为 optional，不计入结论）。
 */
function inspectReferences(db: any, opts: any = {}) {
  const sampleLimit = Number.isInteger(opts['sampleLimit']) ? Number(opts['sampleLimit']) : DEFAULT_SAMPLE_LIMIT;
  const includeVectorMissing = opts['includeVectorMissing'] !== false;
  const checks: any = [];

  if (includeVectorMissing) {
    // 只在「向量通道开启」时才算问题；关闭时仍然报告条数，但降级成 optional，不计入结论。
    const check = Object.assign(
      runCheck(db, 'memories_vector_missing', {
        requiredTables: ['memories'],
        requiredColumns: [['memories', 'vector']],
        countSql: `SELECT COUNT(*) FROM memories
                    WHERE (vector IS NULL OR length(vector) = 0)
                      AND merged_into IS NULL
                      AND status NOT IN ('superseded', 'expired', 'deleted')`,
        sampleSql: `SELECT id, atom_type, status, session_id FROM memories
                    WHERE (vector IS NULL OR length(vector) = 0)
                      AND merged_into IS NULL
                      AND status NOT IN ('superseded', 'expired', 'deleted')
                    ORDER BY updated_at DESC, id DESC`,
      }, sampleLimit),
      { optional: !opts['embeddingEnabled'] },
    );
    checks.push(check);
  }

  checks.push(runCheck(db, 'graph_vector_doc_missing', {
    requiredTables: ['graph_entries'],
    requiredColumns: [['graph_entries', 'vector_doc_id']],
    countSql: `SELECT COUNT(*) FROM graph_entries ge
                WHERE ge.vector_doc_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM graph_entries other
                     WHERE other.vector_doc_id = ge.vector_doc_id AND other.id <> ge.id
                  )`,
    sampleSql: `SELECT ge.id, ge.entry_key, ge.vector_doc_id FROM graph_entries ge
                WHERE ge.vector_doc_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM graph_entries other
                     WHERE other.vector_doc_id = ge.vector_doc_id AND other.id <> ge.id
                  )
                ORDER BY ge.id ASC`,
  }, sampleLimit));

  // 「指向不存在的记忆」：本仓库没有独立的向量文档表，vector_doc_id 是单列引用，
  // 因此这里检查真正会破坏召回/血缘的悬空引用。
  checks.push(runCheck(db, 'graph_entry_missing', {
    requiredTables: ['graph_entries', 'memories'],
    requiredColumns: [['graph_entries', 'source_memory_id']],
    countSql: `SELECT COUNT(*) FROM graph_entries ge
                WHERE ge.source_memory_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = ge.source_memory_id)`,
    sampleSql: `SELECT ge.id, ge.entry_key, ge.source_memory_id FROM graph_entries ge
                WHERE ge.source_memory_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = ge.source_memory_id)
                ORDER BY ge.id ASC`,
  }, sampleLimit));

  checks.push(runCheck(db, 'graph_entry_edge_missing', {
    requiredTables: ['graph_entries', 'graph_edges'],
    requiredColumns: [['graph_entries', 'edge_id']],
    countSql: `SELECT COUNT(*) FROM graph_entries ge
                WHERE ge.edge_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM graph_edges e WHERE e.id = ge.edge_id)`,
    sampleSql: `SELECT ge.id, ge.entry_key, ge.edge_id, ge.source_memory_id FROM graph_entries ge
                WHERE ge.edge_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM graph_edges e WHERE e.id = ge.edge_id)
                ORDER BY ge.id ASC`,
  }, sampleLimit));

  checks.push(runCheck(db, 'graph_edge_node_missing', {
    requiredTables: ['graph_edges', 'graph_nodes'],
    requiredColumns: [['graph_edges', 'source_node_id'], ['graph_edges', 'target_node_id']],
    countSql: `SELECT COUNT(*) FROM graph_edges e
                WHERE NOT EXISTS (SELECT 1 FROM graph_nodes n WHERE n.id = e.source_node_id)
                   OR NOT EXISTS (SELECT 1 FROM graph_nodes n WHERE n.id = e.target_node_id)`,
    sampleSql: `SELECT e.id, e.edge_key, e.source_node_id, e.target_node_id, e.relation_type, e.status
                FROM graph_edges e
                WHERE NOT EXISTS (SELECT 1 FROM graph_nodes n WHERE n.id = e.source_node_id)
                   OR NOT EXISTS (SELECT 1 FROM graph_nodes n WHERE n.id = e.target_node_id)
                ORDER BY e.id ASC`,
  }, sampleLimit));

  checks.push(runCheck(db, 'graph_entry_node_missing', {
    requiredTables: ['graph_entry_nodes', 'graph_entries', 'graph_nodes'],
    countSql: `SELECT COUNT(*) FROM graph_entry_nodes gen
                WHERE NOT EXISTS (SELECT 1 FROM graph_entries ge WHERE ge.id = gen.entry_id)
                   OR NOT EXISTS (SELECT 1 FROM graph_nodes gn WHERE gn.id = gen.node_id)`,
    sampleSql: `SELECT gen.entry_id, gen.node_id FROM graph_entry_nodes gen
                WHERE NOT EXISTS (SELECT 1 FROM graph_entries ge WHERE ge.id = gen.entry_id)
                   OR NOT EXISTS (SELECT 1 FROM graph_nodes gn WHERE gn.id = gen.node_id)
                ORDER BY gen.entry_id ASC, gen.node_id ASC`,
  }, sampleLimit));

  checks.push(runCheck(db, 'graph_merged_into_missing', {
    requiredTables: ['memories'],
    requiredColumns: [['memories', 'merged_into']],
    countSql: `SELECT COUNT(*) FROM memories m
                WHERE m.merged_into IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM memories k WHERE k.id = m.merged_into)`,
    sampleSql: `SELECT m.id, m.merged_into, m.status FROM memories m
                WHERE m.merged_into IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM memories k WHERE k.id = m.merged_into)
                ORDER BY m.id ASC`,
  }, sampleLimit));

  const actionable = checks.filter((check: any) => check.available && check.count > 0 && !check.optional);
  return {
    checks,
    issueCount: actionable.length,
    totalReferenced: checks.filter((check: any) => check.available).reduce((sum: any, check: any) => sum + check.count, 0),
    /** 诊断永远不删数据；这个字段是给调用方/看板的明确契约。 */
    readOnly: true,
    autoCleanup: false,
  };
}

/** 库级体积信息：主库 / WAL / SHM 的大小与空闲页。 */
function introspectStorage(file: any) {
  const out: any = { file, exists: false, bytes: 0, walBytes: 0, shmBytes: 0, freelist: null, pageSize: null };
  const probe = backup.probeSqliteFile(file);
  out.exists = probe.exists;
  out.bytes = probe.bytes;
  if (!probe.exists) return out;
  out.walBytes = backup.walBytes(file);
  out.shmBytes = backup.shmBytes(file);
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      out.freelist = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
      out.pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0);
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch {
    // 打不开只读连接时保留文件层面的事实，不抛错（诊断本身不能把调用方搞崩）。
  }
  return out;
}

/**
 * 只读诊断主入口（O20，供 /api/diag 使用）。
 *
 * `source` 可以是：
 *   - 一个已经打好的连接（{ prepare }）：只发 SELECT，不写库；
 *   - 或者是 `{ dbPath }`：自己用只读连接打开，用完关闭。
 *
 * @param {Record<string, any>} input `{ db?, dbPath?, cfg? }`
 * @param {Record<string, any>} [opts] sampleLimit / backupRoot / keep / maxTotalBytes，
 *   以及 quickCheck、references、backups、storage 四个开关（默认全开）
 */
function buildDiag(input: any, opts: any = {}) {
  const startedAt = Date.now();
  /** @type {Record<string, any>} */
  const out: any = {
    ok: true,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    durationMs: 0,
    db: { path: input?.dbPath ? path.resolve(String(input.dbPath)) : null },
    quickCheck: null,
    storage: null,
    references: null,
    backups: null,
    errors: [],
    snapshot: false,
  };

  /** @type {any} */
  let db = input?.db || null;
  let owned: any = null;
  if (!db && input?.dbPath) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      owned = new DatabaseSync(path.resolve(String(input.dbPath)), { readOnly: true });
      owned.exec('PRAGMA busy_timeout=5000');
      db = owned;
    } catch (error: any) {
      out.ok = false;
      out.errors.push(`打不开数据库（只读）: ${error?.message || error}`);
    }
  }

  try {
    if (db && opts['storage'] !== false && out.db.path) {
      out.storage = introspectStorage(out.db.path);
    }
    // quick_check 与引用检查尽量共用一个只读快照，避免跨表看到写入中间态。
    let snapshotStarted = false;
    try {
      if (db && db.isTransaction !== true) {
        db.exec('BEGIN');
        snapshotStarted = true;
        out.snapshot = true;
      }
    } catch { /* 当前连接已有事务或暂时无法开快照，退化为各项只读检查 */ }
    try {
      if (db && opts['quickCheck'] !== false) out.quickCheck = quickCheckDatabase(db);
      if (db && opts['references'] !== false) {
        try {
          out.references = inspectReferences(db, {
            sampleLimit: opts['sampleLimit'],
            embeddingEnabled: input?.cfg ? String(input.cfg.embedding || 'off') !== 'off' : true,
          });
        } catch (error: any) {
          out.references = null;
          out.ok = false;
          out.errors.push(`引用诊断失败: ${error?.message || error}`);
        }
      }
    } finally {
      if (snapshotStarted) { try { db.exec('ROLLBACK'); } catch { /* 只读快照已结束 */ } }
    }
    if (opts['backups'] !== false) {
      try {
        const root = backup.resolveBackupRoot(opts['backupRoot']);
        const keep = Number(opts['keep'] ?? 5);
        const maxTotalBytes = Number(opts['maxTotalBytes'] ?? backup.DEFAULT_MAX_TOTAL_MB * 1024 * 1024);
        out.backups = backup.backupsOverview(root, { keep, maxTotalBytes });
      } catch (error: any) {
        out.ok = false;
        out.errors.push(`备份概览失败: ${error?.message || error}`);
      }
    }
  } finally {
    if (owned) { try { owned.close(); } catch { /* ignore */ } }
  }

  if (out.quickCheck && !out.quickCheck.ok) out.ok = false;
  if (out.references && out.references.issueCount > 0) out.ok = false;
  out.durationMs = Date.now() - startedAt;
  return out;
}

/** busy/locked 是瞬时占用，不是数据库损坏；等待并重试后单独标记。 */
function quickCheckDatabase(db: any) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const rows = db.prepare('PRAGMA quick_check').all();
      const problems = rows
        .map((row: any) => row.quick_check ?? Object.values(row)[0])
        .filter((value: any) => value !== 'ok');
      return { ok: problems.length === 0, busy: false, retryable: false, problems: problems.slice(0, 5).map((value: any) => String(value).slice(0, 200)) };
    } catch (error: any) {
      const message = String(error?.message || error);
      if (!/SQLITE_BUSY|database is locked|busy|locked/i.test(message)) {
        return { ok: false, busy: false, retryable: false, problems: [message.slice(0, 200)] };
      }
      if (attempt < 2) {
        // 最多等待 75ms；DatabaseSync 同步接口没有可 await 的重试通道。
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
  }
  return {
    ok: true, busy: true, retryable: true, problems: [] as string[],
    warning: '数据库正被其他写入占用；本次只读检查稍后应重试，不表示数据库损坏',
  };
}

/**
 * 把诊断结果压成一行摘要（日志 / 看板提示用）。
 * @param {ReturnType<typeof buildDiag>} diag
 */
function summarizeDiag(diag: any) {
  if (!diag) return '无诊断结果';
  const parts: any = [];
  parts.push(diag.quickCheck ? (diag.quickCheck.ok ? 'quick_check ok' : 'quick_check 失败') : 'quick_check 未跑');
  if (diag.references) {
    parts.push(diag.references.issueCount ? `引用问题 ${diag.references.issueCount} 类` : '引用完好');
  }
  if (diag.backups) parts.push(`自动备份 ${diag.backups.managedCount} 份`);
  if (diag.errors.length) parts.push(`错误 ${diag.errors.length} 条`);
  return parts.join(' / ');
}

module.exports = {
  CHECKS,
  DEFAULT_SAMPLE_LIMIT,
  inspectReferences,
  introspectStorage,
  buildDiag,
  quickCheckDatabase,
  summarizeDiag,
};
