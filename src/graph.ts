'use strict';
/**
 * 实体/关系图谱的写入与查询。
 *
 * 移植自 upstream：
 *   - storage/graph_store_write.py（upsert_node / _add_edge / _add_entry / delete_memory）
 *   - storage/graph_store_read.py（search_nodes_by_tokens / get_entries_for_node_ids /
 *     get_neighbor_node_ids）
 *   - storage/graph_store_snapshot.py（节点权重公式与快照字段名）
 *   - core/processors/graph_extractor.py（node_key / edge_key / entry_key 口径与条目文案）
 *   - core/processors/entity_resolver.py（canonicalize / 保序去重）
 *   - core/models/graph_models.py（node_key = `type:canonical`，edge_key 含 memory_id）
 *   - core/managers/graph_memory_manager.py（按记忆整体重建：先删后写）
 *
 * 与上游的差异（受本仓库 DDL 约束）：
 *   1. FTS 表名为 graph_entries_fts(content, entry_id UNINDEXED)，不是上游的
 *      livingmemory_graph_entries_fts；两列顺序也不同，这里按本仓库 DDL 写入。
 *   2. graph_entries_fts 里存的是 CJK「单字 + 相邻二字组」词元（同上游
 *      GraphStore._tokenize_cjk_text 的口径，实现见 src/db.js tokenizeCjkText）。
 *      unicode61 会把整句中文当成一个词元，只有展开成 n-gram 才能被短词命中；
 *      旧库的那份词元由 src/db.js 的幂等回填（meta.graph_fts_version）升级。
 *      原文仍完整保存在 graph_entries.content。
 *   3. 上游的 trigram 节点 FTS 表（livingmemory_graph_nodes_fts）与影子库重建未移植：
 *      节点匹配用 canonical_value 的 LIKE 扫描（同上游的降级路径）。
 *   4. upstram 的 Personalized PageRank 并不存在于 Python 版（那是本移植新增的
 *      图通道打分器），语义沿用「以种子节点为重启分布的有偏随机游走」。
 *   5. 所有打分/截断的并列项一律用**稳定业务键**（node_key / memory_id /
 *      content / entry_key）兜底，不用物理 id —— 物理 id 取决于插入顺序，
 *      库重建或迁移后同分项的先后会漂移（上游 #451 的同一问题）。
 *
 * 上游为 AGPL-3.0，本仓库同为 AGPL-3.0。
 */

const crypto = require('node:crypto');
const dbm = require('./db');

const DEFAULT_DAMPING = 0.85;
const DEFAULT_ITERS = 20;
const DEFAULT_PPR_LIMIT = 5000;
const NODE_WEIGHT_ENTRY = 1;
const NODE_WEIGHT_MEMORY = 0.75;
const NODE_WEIGHT_DEGREE = 0.35;
/** 扩展候选先按 N 倍 limit 取回再精算/截断，避免多路径命中被过早截掉。 */
const EXPANSION_OVERFETCH = 3;
/** 单条 SQL 里 IN (...) 的参数上限（保守值，避开 SQLite 变量数限制）。 */
const SQL_CHUNK = 400;

// 首尾标点（同 upstream EntityResolver._edge_punctuation_re）
const EDGE_PUNCT_CLASS = '\\s,.;:!?\'"，。；：！？、（）()[\\]{}<>《》';
const EDGE_PUNCT_RE = new RegExp(`^[${EDGE_PUNCT_CLASS}]+|[${EDGE_PUNCT_CLASS}]+$`, 'gu');

const NODE_TYPE_ALIASES: Record<string, any> = Object.freeze({
  person: 'person',
  people: 'person',
  participant: 'person',
  account: 'person',
  user: 'person',
  topic: 'topic',
  entity: 'topic',
  tag: 'topic',
  fact: 'fact',
  summary: 'summary',
  event: 'fact',
});

const CONTENT_BUILDERS: Record<string, any> = Object.freeze({
  fact: (value: any, summary: any) => `Fact: ${value}. Summary: ${summary}`,
  topic: (value: any, summary: any) => `Topic: ${value}. Summary: ${summary}`,
  person: (value: any, summary: any) => `Participant: ${value}. Summary: ${summary}`,
  participant: (value: any, summary: any) => `Participant: ${value}. Summary: ${summary}`,
  summary: (value: any) => `Summary: ${value}`,
  edge: (label: any) => label,
});

// ── 基础工具 ──────────────────────────────────────────────

/** ISO 时间戳（同 upstream GraphStore._now_iso）。 */
function nowIso() {
  return new Date().toISOString();
}

/** 实体规范化：去首尾标点、压空白、纯 ASCII 转小写（同 EntityResolver.canonicalize）。 */
function canonicalize(value: any) {
  if (value === null || value === undefined) return '';
  let out = String(value).trim().replace(EDGE_PUNCT_RE, '');
  out = out.replace(/\s+/gu, ' ');
  // isascii() 语义：所有字符码点 < 128 时转小写
  if (/^[\u0000-\u007f]*$/u.test(out)) out = out.toLowerCase();
  return out;
}

/** 保序去重（同 EntityResolver.dedupe_preserve_order）。 */
function dedupePreserveOrder(values: any) {
  const seen = new Set();
  const out: any = [];
  for (const value of Array.isArray(values) ? values : []) {
    const canonical = canonicalize(value);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(String(value).trim());
  }
  return out;
}

/** node_key = `type:canonical`（同 upstream GraphNode.node_key）。 */
function makeNodeKey(nodeType: any, value: any) {
  const type = normalizeNodeType(nodeType);
  const canonical = canonicalize(value);
  if (!canonical) return '';
  return `${type}:${canonical}`;
}

function normalizeNodeType(type: any) {
  const key = String(type || 'topic').trim().toLowerCase();
  return NODE_TYPE_ALIASES[key] || 'topic';
}

function sha1(payload: any) {
  return crypto.createHash('sha1').update(payload, 'utf8').digest('hex');
}

function jsonOf(value: any, fallback: any = {}) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  return value && typeof value === 'object' ? value : fallback;
}

function clamp01(n: any) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

// ── 节点 / 边 / 条目的底层写入 ─────────────────────────────

/**
 * 插入或更新一个节点并返回 id（同 upstream _upsert_node）。
 * 冲突时只更新 node_value/metadata/updated_at，canonical_value 由 node_key 保证。
 * @returns {number|null}
 */
function upsertNode(db: any, node: any, now: any = nowIso()) {
  const nodeKey = node.nodeKey || makeNodeKey(node.type, node.value);
  if (!nodeKey) return null;
  db.prepare(`INSERT INTO graph_nodes
      (node_key, node_type, node_value, canonical_value, metadata, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_key) DO UPDATE SET
        node_value = excluded.node_value,
        metadata = excluded.metadata,
        updated_at = excluded.updated_at`)
    .run(
      nodeKey,
      normalizeNodeType(node.type),
      String(node.value ?? '').trim() || nodeKey,
      canonicalize(node.canonicalValue ?? node.value),
      JSON.stringify(jsonOf(node.metadata, {})),
      now,
      now,
    );
  const row = db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(nodeKey);
  return row ? Number(row.id) : null;
}

/**
 * 插入或更新一条边（同 upstream _add_edge）：
 * 先按 edge_key 精确命中，再按「同源同目标同关系」做跨记忆语义合并（EMA 置信度）。
 *
 * 语义合并只在**同一条记忆**内进行：跨记忆合并会让 A 记忆的边被 B 记忆的
 * 写入顺手改掉权重，而 B 的删除又会把这条边整条删掉（A 的图结构被误伤）。
 * 上游的跨记忆合并依赖「按记忆先删后写」，本仓库是增量写，必须按 memory 隔离。
 */
function addEdge(db: any, edge: any, now: any = nowIso()) {
  const exact = db.prepare('SELECT id FROM graph_edges WHERE edge_key = ?').get(edge.edgeKey);
  if (exact) {
    db.prepare(`UPDATE graph_edges
        SET weight = ?, confidence = ?, status = ?, metadata = ?, updated_at = ?
        WHERE id = ?`)
      .run(edge.weight, edge.confidence, edge.status, JSON.stringify(edge.metadata || {}), now, Number(exact.id));
    return Number(exact.id);
  }

  const semantic = db.prepare(`SELECT id, confidence, weight FROM graph_edges
      WHERE source_node_id = ? AND target_node_id = ? AND relation_type = ? AND source_memory_id = ?
      ORDER BY edge_key ASC LIMIT 1`)
    .get(edge.sourceNodeId, edge.targetNodeId, edge.relationType, edge.memoryId);
  if (semantic) {
    const oldConf = Number(semantic.confidence || 0.8);
    const oldWeight = Number(semantic.weight || 1.0);
    const mergedConfidence = oldConf * 0.7 + Number(edge.confidence) * 0.3;
    const mergedWeight = oldWeight + Number(edge.weight) * 0.15;
    db.prepare('UPDATE graph_edges SET confidence = ?, weight = ?, updated_at = ? WHERE id = ?')
      .run(mergedConfidence, mergedWeight, now, Number(semantic.id));
    return Number(semantic.id);
  }

  db.prepare(`INSERT INTO graph_edges
      (edge_key, source_node_id, target_node_id, relation_type, source_memory_id,
       weight, confidence, status, metadata, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(edge_key) DO UPDATE SET
        weight = excluded.weight,
        confidence = excluded.confidence,
        status = excluded.status,
        metadata = excluded.metadata,
        updated_at = excluded.updated_at`)
    .run(
      edge.edgeKey,
      edge.sourceNodeId,
      edge.targetNodeId,
      edge.relationType,
      edge.memoryId,
      Number(edge.weight ?? 1.0),
      Number(edge.confidence ?? 0.8),
      edge.status || 'active',
      JSON.stringify(edge.metadata || {}),
      now,
      now,
    );
  const row = db.prepare('SELECT id FROM graph_edges WHERE edge_key = ?').get(edge.edgeKey);
  return row ? Number(row.id) : null;
}

/**
 * 插入或更新一个可检索条目（同 upstream _add_entry）。
 * 已存在时先清 FTS/节点关联再重建，保证内容与关系同步。
 *
 * 词元用 dbm.tokenizeCjkText（CJK 单字 + 相邻二字组），与 src/db.js 的
 * 回填/迁移保持同一口径 —— 两处口径一旦不一致，旧库回填后就再也命不中新写入。
 */
function addEntry(db: any, entry: any, now: any = nowIso()) {
  const existing = db.prepare('SELECT id FROM graph_entries WHERE entry_key = ?').get(entry.entryKey);
  let entryId: any;
  if (existing) {
    entryId = Number(existing.id);
    db.prepare(`UPDATE graph_entries
        SET session_id = ?, persona_id = ?, entry_type = ?, relation_type = ?,
            content = ?, metadata = ?, edge_id = ?, updated_at = ?
        WHERE id = ?`)
      .run(
        entry.sessionId || null,
        entry.personaId || null,
        entry.entryType,
        entry.relationType || null,
        entry.content,
        JSON.stringify(entry.metadata || {}),
        entry.edgeId ?? null,
        now,
        entryId,
      );
    db.prepare('DELETE FROM graph_entries_fts WHERE entry_id = ?').run(entryId);
    db.prepare('DELETE FROM graph_entry_nodes WHERE entry_id = ?').run(entryId);
  } else {
    const info = db.prepare(`INSERT INTO graph_entries
        (entry_key, source_memory_id, session_id, persona_id, entry_type, relation_type,
         content, metadata, edge_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        entry.entryKey,
        entry.memoryId,
        entry.sessionId || null,
        entry.personaId || null,
        entry.entryType,
        entry.relationType || null,
        entry.content,
        JSON.stringify(entry.metadata || {}),
        entry.edgeId ?? null,
        now,
        now,
      );
    entryId = Number(info.lastInsertRowid);
  }

  const tokens = dbm.tokenizeCjkText(entry.content);
  if (tokens) db.prepare('INSERT INTO graph_entries_fts(content, entry_id) VALUES (?, ?)').run(tokens, entryId);

  const stmt = db.prepare('INSERT OR IGNORE INTO graph_entry_nodes(entry_id, node_id) VALUES (?, ?)');
  for (const nodeId of entry.nodeIds || []) {
    if (nodeId === null || nodeId === undefined) continue;
    stmt.run(entryId, Number(nodeId));
  }
  return entryId;
}

function resolveNodeId(db: any, nodeKey: any, nodeKeyToId: any) {
  if (nodeKeyToId && nodeKeyToId.has(nodeKey)) return nodeKeyToId.get(nodeKey);
  const row = db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(nodeKey);
  return row ? Number(row.id) : null;
}

/** 找某记忆已有的全部节点 key（用于关系边只引用本记忆的节点）。 */
function nodesOfMemory(db: any, memoryId: any) {
  const rows = db.prepare(`SELECT DISTINCT gn.id, gn.node_key, gn.node_type, gn.node_value
      FROM graph_entry_nodes gen
      JOIN graph_entries ge ON ge.id = gen.entry_id
      JOIN graph_nodes gn ON gn.id = gen.node_id
      WHERE ge.source_memory_id = ?`).all(memoryId);
  const out = new Map();
  for (const row of rows) out.set(row.node_key, Number(row.id));
  return out;
}

// ── 写入入口 ──────────────────────────────────────────────

/**
 * 把一个记忆的实体/关系写进图谱（移植 graph_memory_manager._store_graph_structure）。
 *
 * 记忆 -> fact 节点 + 实体节点（topic/person）+ 关系边 + 可检索条目（含 FTS）。
 * 同一记忆重复写入是幂等的（entry_key 由 memoryId+节点+文本决定）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} o
 * @param {number} o.memoryId - 源记忆 id（graph_entries.source_memory_id）
 * @param {Array<string|Record<string, any>>} [o.entities] - 字符串或 {type,value,metadata}
 * @param {string|null} [o.sessionId]
 * @param {string|null} [o.personaId]
 * @param {Array<Record<string, any>>} [o.relationEdges] - {source,target,relationType,confidence,weight,metadata}
 * @param {string} [o.content] - 记忆正文；会生成 fact 节点与摘要文案
 * @param {string} [o.summary] - 摘要（默认取 content）
 * @param {number} [o.importance] - 条目元数据里的 importance
 * @param {string} [o.atomType] - 原子类型（写进 fact 节点 metadata）
 * @returns {{memoryId:number,nodeIds:Map<string,number>,edgeIds:Map<string,number>,
 *            entryIds:number[],nodes:object[],edges:object[],entries:object[]}}
 */
function upsertEntities(db: any, {
  memoryId,
  entities = [],
  sessionId = null,
  personaId = null,
  relationEdges = [],
  content = '',
  summary,
  importance = 0.5,
  atomType = null,
}: any = {}) {
  const mid = Number(memoryId);
  if (!Number.isFinite(mid)) throw new TypeError('upsertEntities: memoryId 必须是数字');
  // 节点 / 边 / 条目 / FTS 必须整体成功：中途失败会留下「有边没条目」或
  // 「条目没进 FTS」的半成品，图谱检索要么命中不了、要么命中到空壳记忆。
  return dbm.transaction(db, () => upsertEntitiesInTx(db, {
    memoryId: mid,
    entities,
    sessionId,
    personaId,
    relationEdges,
    content,
    summary,
    importance,
    atomType,
  }));
}

/** upsertEntities 的事务内实现：事务边界由调用方提供。 */
function upsertEntitiesInTx(db: any, {
  memoryId,
  entities = [],
  sessionId = null,
  personaId = null,
  relationEdges = [],
  content = '',
  summary,
  importance = 0.5,
  atomType = null,
}: any) {
  const mid = Number(memoryId);
  const now = nowIso();
  const summaryText = String(summary ?? content ?? '').trim();
  const importanceValue = Number.isFinite(Number(importance)) ? clamp01(importance) : 0.5;

  // 1) 收集节点：实体 + （可选）记忆正文的 fact 节点
  const nodeMap = new Map(); // nodeKey -> node
  const addNode = (type: any, value: any, metadata: any = {}) => {
    const canonical = canonicalize(value);
    if (!canonical) return '';
    const key = `${normalizeNodeType(type)}:${canonical}`;
    if (!nodeMap.has(key)) {
      nodeMap.set(key, {
        nodeKey: key,
        type: normalizeNodeType(type),
        value: String(value).trim(),
        canonicalValue: canonical,
        metadata,
      });
    }
    return key;
  };

  const entityNodes: any = [];
  for (const entity of Array.isArray(entities) ? entities : []) {
    const normalized = typeof entity === 'string'
      ? { type: 'topic', value: entity, metadata: {} }
      : {
        type: entity?.type || entity?.node_type || entity?.nodeType || 'topic',
        value: entity?.value ?? entity?.node_value ?? entity?.label ?? entity?.name ?? '',
        metadata: jsonOf(entity?.metadata, {}),
      };
    const key = addNode(normalized.type, normalized.value, normalized.metadata);
    if (key) entityNodes.push({ key, type: normalizeNodeType(normalized.type), value: String(normalized.value).trim() });
  }

  let factKey = '';
  if (summaryText) {
    factKey = addNode('fact', summaryText, atomType ? { atom_type: String(atomType) } : {});
  }

  if (!nodeMap.size) {
    return { memoryId: mid, nodeIds: new Map(), edgeIds: new Map(), entryIds: [], nodes: [], edges: [], entries: [] };
  }

  // 2) 落库节点
  const nodeIds = new Map();
  for (const [key, node] of nodeMap) {
    const id = upsertNode(db, node, now);
    if (id !== null) nodeIds.set(key, id);
  }

  // 3) 关系边：relationEdges 的 source/target 可以是 node key、实体值或实体对象
  const edgeEntries: any = [];
  const edgeIds = new Map();
  const edges: any = [];
  for (const raw of Array.isArray(relationEdges) ? relationEdges : []) {
    if (!raw || typeof raw !== 'object') continue;
    const relationType = String(raw.relationType || raw.relation_type || raw.type || 'related_to').trim() || 'related_to';
    const sourceKey = resolveEndpointKey(raw.source ?? raw.from, nodeMap, nodeIds);
    const targetKey = resolveEndpointKey(raw.target ?? raw.to, nodeMap, nodeIds);
    if (!sourceKey || !targetKey || sourceKey === targetKey) continue;
    const sourceNodeId = resolveNodeId(db, sourceKey, nodeIds);
    const targetNodeId = resolveNodeId(db, targetKey, nodeIds);
    if (sourceNodeId === null || targetNodeId === null) continue;
    const edgeKey = `${sourceKey}|${relationType}|${targetKey}|${mid}`;
    const edge: any = {
      edgeKey,
      sourceKey,
      targetKey,
      sourceNodeId,
      targetNodeId,
      relationType,
      memoryId: mid,
      weight: Number(raw.weight ?? 1.0),
      confidence: clamp01(raw.confidence ?? 0.8),
      status: raw.status || 'active',
      metadata: jsonOf(raw.metadata, {}),
    };
    const id = addEdge(db, edge, now);
    if (id === null) continue;
    edgeIds.set(edgeKey, id);
    edges.push(edge);
    edgeEntries.push({ edge, edgeId: id });
  }

  // 4) 条目：每个节点一条 + 每条边一条（同 upstream graph_extractor 的 fact/topic/participant/edge）
  const entries: any = [];
  const entryIds: any = [];
  const addEntryRecord = (entry: any) => {
    const id = addEntry(db, entry, now);
    entries.push({ ...entry, id });
    entryIds.push(id);
  };

  for (const [key, id] of nodeIds) {
    const node = nodeMap.get(key);
    if (!node) continue;
    const entryType = node.type === 'person' ? 'participant' : node.type;
    const builder = CONTENT_BUILDERS[entryType] || CONTENT_BUILDERS.topic;
    const text = builder(node.value, summaryText || node.value);
    addEntryRecord({
      entryKey: sha1(`${entryType}|${mid}||${key}|${text}`),
      memoryId: mid,
      sessionId,
      personaId,
      entryType,
      relationType: node.type,
      content: text,
      metadata: baseEntryMetadata(mid, sessionId, personaId, importanceValue, summaryText, 0.9),
      nodeIds: [id],
    });
  }

  for (const { edge, edgeId } of edgeEntries) {
    const sourceNode = nodeMap.get(edge.sourceKey);
    const targetNode = nodeMap.get(edge.targetKey);
    const relationLabel = edge.relationType === 'mentioned_in'
      ? `Participant ${sourceNode?.value || edge.sourceKey} is linked to fact ${targetNode?.value || edge.targetKey}`
      : `${sourceNode?.value || edge.sourceKey} ${edge.relationType} ${targetNode?.value || edge.targetKey}`;
    const text = `${relationLabel}. Summary: ${summaryText || ''}`.trim();
    const nodeIdsForEntry = [resolveNodeId(db, edge.sourceKey, nodeIds), resolveNodeId(db, edge.targetKey, nodeIds)]
      .filter((v: any) => v !== null);
    addEntryRecord({
      entryKey: sha1(`edge|${mid}|${edge.relationType}|${edge.sourceKey}|${edge.targetKey}|${text}`),
      memoryId: mid,
      sessionId,
      personaId,
      entryType: 'edge',
      relationType: edge.relationType,
      content: text,
      metadata: baseEntryMetadata(mid, sessionId, personaId, importanceValue, summaryText, edge.confidence),
      edgeId,
      nodeIds: nodeIdsForEntry,
    });
  }

  return {
    memoryId: mid,
    nodeIds,
    edgeIds,
    entryIds,
    nodes: [...nodeMap.values()],
    edges,
    entries,
  };
}

function baseEntryMetadata(memoryId: any, sessionId: any, personaId: any, importance: any, summary: any, confidence: any) {
  return {
    source_memory_id: memoryId,
    session_id: sessionId || null,
    persona_id: personaId || null,
    importance,
    canonical_summary: summary || '',
    summary_schema_version: 'v2',
    graph_confidence: clamp01(confidence),
  };
}

// ── 删除 / 孤儿清理（事务内辅助）───────────────────────────

function chunked(items: any, size: any = SQL_CHUNK) {
  const out: any = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * 删掉一组记忆的条目（含 FTS、条目-节点关联）与边，**不提交也不清节点**。
 *
 * 返回的 candidateNodeIds 就是「本次涉及」的节点集合：这些记忆的条目挂过的节点
 * 加上这些记忆的边两端 —— 只有它们可能因为这批删除变成孤儿。
 *
 * @returns {{entryIds:number[], vectorDocIds:number[], candidateNodeIds:Set<number>, deletedEdges:number}}
 */
function removeMemoryRows(db: any, memoryIds: any) {
  const ids: any = [...new Set(memoryIds.map(Number).filter(Number.isFinite))];
  const entryIds: any = [];
  const vectorDocIds: any = [];
  const candidateNodeIds = new Set();
  let deletedEdges = 0;
  if (!ids.length) return { entryIds, vectorDocIds, candidateNodeIds, deletedEdges };

  for (const batch of chunked(ids)) {
    const placeholders = batch.map(() => '?').join(',');

    // 1) 先把边两端收进候选集（边删掉之后就查不到了）
    const edges = db.prepare(`SELECT source_node_id, target_node_id FROM graph_edges
        WHERE source_memory_id IN (${placeholders})`).all(...batch);
    for (const row of edges) {
      candidateNodeIds.add(Number(row.source_node_id));
      candidateNodeIds.add(Number(row.target_node_id));
    }

    // 2) 条目：id + vector_doc_id（后者交调用方在提交后清向量层）
    const entries = db.prepare(`SELECT id, vector_doc_id FROM graph_entries
        WHERE source_memory_id IN (${placeholders}) ORDER BY id`).all(...batch);
    for (const row of entries) {
      entryIds.push(Number(row.id));
      if (row.vector_doc_id !== null && row.vector_doc_id !== undefined) {
        vectorDocIds.push(Number(row.vector_doc_id));
      }
    }

    // 3) 条目-节点关联也要先收进候选集，然后按条目批量删
    const freshEntries = entries.map((row: any) => Number(row.id));
    for (const entryBatch of chunked(freshEntries)) {
      const ph = entryBatch.map(() => '?').join(',');
      const linked = db.prepare(`SELECT DISTINCT node_id FROM graph_entry_nodes WHERE entry_id IN (${ph})`)
        .all(...entryBatch);
      for (const row of linked) candidateNodeIds.add(Number(row.node_id));
      db.prepare(`DELETE FROM graph_entries_fts WHERE entry_id IN (${ph})`).run(...entryBatch);
      db.prepare(`DELETE FROM graph_entry_nodes WHERE entry_id IN (${ph})`).run(...entryBatch);
      db.prepare(`DELETE FROM graph_entries WHERE id IN (${ph})`).run(...entryBatch);
    }

    // 4) 边
    preserveSharedEdges(db, batch);
    deletedEdges += Number(
      db.prepare(`DELETE FROM graph_edges WHERE source_memory_id IN (${placeholders})`).run(...batch).changes || 0,
    );
  }

  return { entryIds, vectorDocIds, candidateNodeIds, deletedEdges };
}

/**
 * 给旧版本留下的跨记忆共享边补齐独立所有权。
 *
 * graph_entries.edge_id → graph_edges.id 是 ON DELETE CASCADE。历史实现曾把同一
 * 语义边跨记忆合并，直接删除属主边会把其他记忆的条目一起带走。当前 addEdge 已
 * 按 source_memory_id 隔离新写入，但旧库仍可能携带这种错属引用，所以删除前必须
 * 把幸存条目重挂到各自记忆的边上。对应上游 2.16.2 #525。
 *
 * 旧边的 weight/confidence 可能混合了多个来源，不能整份复制；新边只从幸存条目
 * 自己的 metadata 重建证据。已存在标准 edge_key 时原样复用，避免重复修复。
 */
function preserveSharedEdges(db: any, memoryIds: any) {
  const ids: any = [...new Set(memoryIds.map(Number).filter(Number.isFinite))];
  if (!ids.length) return;
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT
      edge.id AS old_edge_id, entry.source_memory_id AS owner_id,
      source.node_key AS source_key, target.node_key AS target_key,
      edge.relation_type, edge.source_node_id, edge.target_node_id,
      entry.metadata AS entry_metadata
    FROM graph_edges AS edge
    JOIN graph_entries AS entry ON entry.edge_id = edge.id
    LEFT JOIN graph_nodes AS source ON source.id = edge.source_node_id
    LEFT JOIN graph_nodes AS target ON target.id = edge.target_node_id
    WHERE edge.source_memory_id IN (${placeholders})
    ORDER BY entry.id`).all(...ids);
  const moving = new Set(ids);
  const moved = new Set();

  for (const row of rows) {
    const oldEdgeId = Number(row.old_edge_id);
    const ownerId = Number(row.owner_id);
    // 正常调用时本批条目已经删完；保留这个条件让辅助函数自身也不误搬待删数据。
    if (moving.has(ownerId)) continue;
    const moveKey = `${oldEdgeId}:${ownerId}`;
    if (moved.has(moveKey)) continue;
    moved.add(moveKey);

    const sourceKey = String(row.source_key || '');
    const targetKey = String(row.target_key || '');
    const relationType = String(row.relation_type || 'related_to');
    if (!sourceKey || !targetKey) {
      throw new Error(`无法保留历史共享边 ${oldEdgeId}：端点节点缺失`);
    }
    const metadata = jsonOf(row.entry_metadata, {});
    const rawConfidence = Number(metadata.graph_confidence);
    const confidence = Number.isFinite(rawConfidence) && rawConfidence >= 0 && rawConfidence <= 1
      ? rawConfidence
      : 0.8;
    const summary = typeof metadata.canonical_summary === 'string' ? metadata.canonical_summary : '';
    const edgeKey = `${sourceKey}|${relationType}|${targetKey}|${ownerId}`;

    // 已经修复过的边不能被幸存条目的旧元数据覆盖。
    const existing = db.prepare('SELECT id FROM graph_edges WHERE edge_key = ?').get(edgeKey);
    const edgeId = existing
      ? Number(existing.id)
      : addEdge(db, {
        edgeKey,
        sourceNodeId: Number(row.source_node_id),
        targetNodeId: Number(row.target_node_id),
        relationType,
        memoryId: ownerId,
        weight: 1.0,
        confidence,
        status: 'active',
        metadata: summary ? { summary } : {},
      });
    if (edgeId === null || edgeId === undefined) {
      throw new Error(`无法为记忆 ${ownerId} 保留历史共享边 ${oldEdgeId}`);
    }
    db.prepare(`UPDATE graph_entries SET edge_id = ?
      WHERE edge_id = ? AND source_memory_id = ?`).run(edgeId, oldEdgeId, ownerId);
  }
}

/**
 * 只删候选集里「已经没有任何引用」的节点并返回被删的 id。
 *
 * 三个 NOT EXISTS 分别对应边的出/入和条目关联（三处都有索引，
 * graph_entry_nodes(node_id) 见 src/db.js 的 GRAPH_INDEX_DDL）。
 */
function pruneOrphanNodes(db: any, candidateNodeIds: any) {
  const ids: any = [...new Set([...candidateNodeIds].filter(Number.isFinite))];
  const removed: any = [];
  for (const batch of chunked(ids)) {
    const ph = batch.map(() => '?').join(',');
    const orphans = db.prepare(`SELECT id FROM graph_nodes AS gn
        WHERE gn.id IN (${ph})
          AND NOT EXISTS (SELECT 1 FROM graph_edges WHERE source_node_id = gn.id)
          AND NOT EXISTS (SELECT 1 FROM graph_edges WHERE target_node_id = gn.id)
          AND NOT EXISTS (SELECT 1 FROM graph_entry_nodes WHERE node_id = gn.id)
        ORDER BY gn.id`).all(...batch).map((row: any) => Number(row.id));
    if (!orphans.length) continue;
    const oph = orphans.map(() => '?').join(',');
    db.prepare(`DELETE FROM graph_nodes WHERE id IN (${oph})`).run(...orphans);
    removed.push(...orphans);
  }
  return removed;
}

/**
 * 原子替换一个记忆的图谱：删旧痕迹 + 清旧孤儿 + 写新结构，一个事务。
 *
 * 供「正文变更后重建图谱」使用（resummarize 路径）：旧实现是
 * deleteMemoryGraph 与 upsertEntities 两个独立事务，中间失败会让这条记忆
 * 在图谱里彻底消失。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} o - 同 upsertEntities 的参数（必填 memoryId）
 * @returns {{removed:{vectorDocIds:number[],entryIds:number[],nodes:number,edges:number},
 *            result:ReturnType<typeof upsertEntitiesInTx>}}
 */
function replaceMemoryGraph(db: any, o: any = {}) {
  const mid = Number((o as any)?.memoryId);
  if (!Number.isFinite(mid)) throw new TypeError('replaceMemoryGraph: memoryId 必须是数字');
  return dbm.transaction(db, () => {
    const { entryIds, vectorDocIds, candidateNodeIds, deletedEdges } = removeMemoryRows(db, [mid]);
    const removedNodes = pruneOrphanNodes(db, candidateNodeIds);
    const result = upsertEntitiesInTx(db, { ...o, memoryId: mid });
    return {
      removed: {
        vectorDocIds, entryIds, nodes: removedNodes.length, edges: deletedEdges,
      },
      result,
    };
  });
}

function resolveEndpointKey(endpoint: any, nodeMap: any, nodeIds: any) {
  if (endpoint === null || endpoint === undefined) return '';
  if (typeof endpoint === 'object') {
    const key = endpoint.nodeKey || endpoint.key;
    if (key && nodeIds.has(String(key))) return String(key);
    const type = normalizeNodeType(endpoint.type || endpoint.node_type || 'topic');
    const canonical = canonicalize(endpoint.value ?? endpoint.node_value ?? endpoint.label);
    if (!canonical) return '';
    const candidate = `${type}:${canonical}`;
    if (nodeIds.has(candidate) || nodeMap.has(candidate)) return candidate;
    // 类型不匹配时按 canonical 兜底匹配（实体值唯一即可连边）
    for (const existing of nodeIds.keys()) {
      if (existing.split(':').slice(1).join(':') === canonical) return existing;
    }
    return '';
  }
  const text = String(endpoint);
  if (nodeIds.has(text) || nodeMap.has(text)) return text;
  const canonical = canonicalize(text);
  if (!canonical) return '';
  for (const existing of nodeIds.keys()) {
    if (existing.split(':').slice(1).join(':') === canonical) return existing;
  }
  for (const existing of nodeMap.keys()) {
    if (existing.split(':').slice(1).join(':') === canonical) return existing;
  }
  return '';
}

/**
 * 删除一个记忆在图谱里的全部痕迹（同 upstream delete_memory）：
 * 条目 + FTS + 条目节点关联 + 边，最后清理**本次涉及**的孤立节点。
 *
 * R05 的三条约束：
 *   1. 全程一个写事务：半删会留下「边没了、条目还在」这类不可自愈的残骸；
 *   2. 孤儿清理只看候选集（本记忆条目挂过的节点 + 本记忆边的两端），不再做
 *      全表 NOT IN —— 旧实现一次删除要扫全库，且会把别的记忆误删的节点一起带走；
 *   3. 返回被删条目挂过的 vector_doc_id，交给调用方在图谱事务**提交后**找向量层
 *      清理，避免把外部调用塞进写事务。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} memoryId
 * @returns {{deletedEntries:number,deletedEdges:number,deletedNodes:number,
 *            vectorDocIds:number[],entryIds:number[]}}
 */
function deleteMemoryGraph(db: any, memoryId: any) {
  const mid = Number(memoryId);
  if (!Number.isFinite(mid)) return {
    deletedEntries: 0, deletedEdges: 0, deletedNodes: 0, vectorDocIds: [], entryIds: [],
  };
  return dbm.transaction(db, () => {
    const { entryIds, vectorDocIds, candidateNodeIds, deletedEdges } = removeMemoryRows(db, [mid]);
    const deletedNodes = pruneOrphanNodes(db, candidateNodeIds);
    return {
      deletedEntries: entryIds.length,
      deletedEdges,
      deletedNodes: deletedNodes.length,
      vectorDocIds,
      entryIds,
    };
  });
}

// ── 查询 ─────────────────────────────────────────────────

/**
 * 构建「排除非召回态记忆」的 SQL 片段（O23：归档过滤下沉到 SQL）。
 *
 * 用**排除式**判定（同 upstream `_archived_memory_exclusion`）：只剔除
 * 「memories 里有行、且 status ∉ statuses」的源记忆；
 * 记忆表里查不到的 source_memory_id **不排除**（重建影子库、部分迁移、
 * 老库缺 memories 行时，图谱条目照样可召回）。
 *
 * 注意这里用的是「允许集合」而不是「归档状态黑名单」：dormant 这类可逆状态
 * 不在黑名单里，但只召回 active 时同样必须被排除。
 *
 * 为什么不用白名单 `IN (SELECT ... WHERE status IN ...)`：那会把「查不到记忆行」
 * 一起排除，图谱直接退化；而且与召回链路其它路「找不到行就跳过这一路」的口径
 * 不一致，会出现「图里有条目却永远召不回」的死角。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} column - 源记忆 id 列（如 'ge.source_memory_id'）
 * @param {string[]|null} statuses - 允许的记忆状态；空数组 = 不过滤
 * @returns {string} 形如 ` AND <col> NOT IN (SELECT ...)`，无需过滤时返回 ''
 */
function archiveFilterSql(db: any, column: any, statuses: any) {
  const allowed = normalizeStatuses(statuses);
  if (!allowed.length) return '';
  const placeholders = allowed.map(() => '?').join(',');
  // 必须用 NOT EXISTS 而不是 `NOT IN (SELECT ...)`：
  // 子查询一旦出现 NULL（LEFT JOIN 出来的源记忆、或 memories.id 为 NULL 的行），
  // `x NOT IN (...)` 就退化成 UNKNOWN 而把所有行都过滤掉 —— 归档过滤会变成「全空召回」。
  return ` AND NOT EXISTS (SELECT 1 FROM memories m
      WHERE m.id = ${column} AND COALESCE(m.status, 'active') NOT IN (${placeholders}))`;
}

function archiveFilterParams(statuses: any): string[] {
  return normalizeStatuses(statuses);
}

/** 统一成「非空字符串数组」；null/空 → []（= 不过滤）。 */
function normalizeStatuses(statuses: any) {
  const list = (Array.isArray(statuses) ? statuses : (statuses === null || statuses === undefined ? [] : [statuses]))
    .map((s: any) => String(s || '').trim())
    .filter(Boolean);
  return [...new Set(list)];
}

/**
 * 把查询词展开成 bigram FTS 的 MATCH 表达式：长词按相邻二字组展开
 * （同上游 GraphKeywordRetriever 的展开思路 —— 词元是按二字组建的，
 * 3 字以上的词必须拆开才命中），单字/含标点的词直接引号包裹。
 * @param {string[]} tokens
 * @returns {string|null}
 */
function toEntryFtsQuery(tokens: any) {
  const terms: any = [];
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const token = String(raw || '').trim();
    if (!token) continue;
    const groups = token.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) || [];
    const cjk = groups.join('');
    if (cjk && cjk.length === token.length && cjk.length > 2) {
      for (let i = 0; i + 1 < cjk.length; i++) terms.push(cjk.slice(i, i + 2));
      continue;
    }
    terms.push(token);
  }
  const unique = [...new Set(terms)].filter((t: any) => /[\p{L}\p{N}]/u.test(t));
  if (!unique.length) return null;
  return unique.map((t: any) => '"' + t.replace(/"/g, '""') + '"').join(' OR ');
}

/**
 * 按查询词匹配图谱节点（同 upstream search_nodes_by_tokens）。
 *
 * 召回优先走 FTS（graph_entries_fts 的 bigram 词元，R06）：中文短词（人名、
 * 地名、两字实体）在 unicode61 下的 LIKE 只能全表扫，且旧库回填前命中不了。
 * FTS 命中不足 limit 时才用 LIKE 兜底（同上游的降级路径），两者按
 * (canonical 长度, node_key) 稳定排序 —— 顺序与物理 id / 插入顺序无关（R04）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} tokens
 * @param {{limit?:number, statuses?:string[]|null}} [opts]
 * @returns {Array<{id:number,nodeKey:string,nodeType:string,value:string,canonicalValue:string,metadata:Record<string, any>}>}
 */
function matchNodeIds(db: any, tokens: any, { limit = 24, statuses = null }: any = {}) {
  const maxItems = Math.max(1, Number(limit) || 24);
  const normalized = [...new Set((Array.isArray(tokens) ? tokens : [])
    .map((t: any) => String(t || '').trim())
    .filter(Boolean))].slice(0, 16);
  if (!normalized.length) return [];

  const rowsById = new Map();
  const collect = (rows: any) => {
    for (const row of rows) rowsById.set(Number(row.id), row);
  };

  // (a) FTS：节点 -> 条目 -> 条目节点（同上游的 bigram 节点索引意图）
  const ftsQuery = toEntryFtsQuery(normalized);
  // FTS 命中的是条目；不能让关系另一端也冒充查询节点。
  // canonical_value 自身仍须匹配查询词，LIKE 回退也复用同一组条件。
  const nodeClauses: any[] = [];
  const nodeParams: any[] = [];
  for (const token of normalized) {
    const escaped = token.replace(/[%_\\]/g, (m: any) => `\\${m}`);
    nodeClauses.push("gn.canonical_value LIKE ? ESCAPE '\\'");
    nodeParams.push(`%${escaped}%`);
  }
  if (ftsQuery) {
    const archiveSql = archiveFilterSql(db, 'ge.source_memory_id', statuses);
    try {
      collect(db.prepare(`SELECT DISTINCT gn.id, gn.node_key, gn.node_type, gn.node_value,
            gn.canonical_value, gn.metadata
          FROM graph_entries_fts f
          JOIN graph_entries ge ON ge.id = f.entry_id
          JOIN graph_entry_nodes gen ON gen.entry_id = ge.id
          JOIN graph_nodes gn ON gn.id = gen.node_id
          WHERE graph_entries_fts MATCH ? AND (${nodeClauses.join(' OR ')})${archiveSql}`)
        .all(ftsQuery, ...nodeParams, ...archiveFilterParams(statuses)));
    } catch { /* FTS 表达式异常不阻断召回，退回 LIKE */ }
  }

  // (b) LIKE 兜底（旧库回填前、以及 FTS 覆盖不到的构造词）
  if (rowsById.size < maxItems) {
    const clauses = nodeClauses;
    const params = nodeParams;
    const archiveSql = archiveFilterSql(db, 'ge.source_memory_id', statuses);
    // 有归档过滤时，LIKE 也按「该节点的至少一条条目满足过滤」判断。
    // 参数按 SQL 出现顺序拼接：WHERE(...LIKE...) 在前，子查询参数在后。
    const archiveJoin = archiveSql
      ? ` AND gn.id IN (SELECT gen.node_id FROM graph_entry_nodes gen
            JOIN graph_entries ge ON ge.id = gen.entry_id
            WHERE 1 = 1${archiveSql})`
      : '';
    const sql = `SELECT gn.id, gn.node_key, gn.node_type, gn.node_value, gn.canonical_value, gn.metadata
        FROM graph_nodes gn
        WHERE (${clauses.join(' OR ')})${archiveJoin}
        ORDER BY LENGTH(gn.canonical_value) ASC, gn.node_key ASC
        LIMIT ?`;
    const likeParams: any = [...params, ...archiveFilterParams(statuses), maxItems];
    collect(db.prepare(sql).all(...likeParams));
  }

  return [...rowsById.values()]
    .sort((a: any, b: any) => String(a.canonical_value).length - String(b.canonical_value).length
      || String(a.node_key).localeCompare(String(b.node_key), 'en'))
    .slice(0, maxItems)
    .map((row: any) => ({
    id: Number(row.id),
    nodeKey: row.node_key,
    nodeType: row.node_type,
    value: row.node_value,
    canonicalValue: row.canonical_value,
    metadata: jsonOf(row.metadata, {}),
  }));
}

/**
 * 命中节点 -> 关联条目 -> 源记忆（同 upstream get_entries_for_node_ids）。
 *
 * 排序：命中节点数降序 → 源记忆 id 降序 → 内容降序（业务键，稳定）；
 * 物理 entry.id 只用于最后兜底等价，不参与主序（R04）。
 *
 * @returns {Array<{entryId:number,memoryId:number,score:number,hitCount:number,
 *                  entryType:string,relationType:string|null,content:string,metadata:object}>}
 */
function entriesForNodeIds(db: any, nodeIds: any, { limit = 36, sessionId = null, statuses = null }: any = {}) {
  const ids: any = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const filters: string[] = [];
  const params: any[] = [...ids];
  if (sessionId) { filters.push('ge.session_id = ?'); params.push(sessionId); }
  const archiveSql = archiveFilterSql(db, 'ge.source_memory_id', statuses);
  if (archiveSql) {
    filters.push(archiveSql.replace(/^\s*AND\s*/, ''));
    // 必须无条件 push：filter 里只要有 `?`，位次就不能因为「参数为空」而整体前移
    params.push(...archiveFilterParams(statuses));
  }
  const where = filters.length ? `AND ${filters.join(' AND ')}` : '';

  const rows = db.prepare(`SELECT ge.id, ge.source_memory_id, ge.content, ge.metadata,
        ge.entry_type, ge.relation_type, COUNT(DISTINCT gen.node_id) AS hit_count
      FROM graph_entry_nodes gen
      JOIN graph_entries ge ON ge.id = gen.entry_id
      WHERE gen.node_id IN (${placeholders}) ${where}
      GROUP BY ge.id
      ORDER BY hit_count DESC, ge.source_memory_id DESC, ge.content DESC
      LIMIT ?`).all(...params, Math.max(1, Number(limit) || 36));

  return rows.map((row: any) => {
    const hitCount = Number(row.hit_count || 1);
    return {
      entryId: Number(row.id),
      memoryId: Number(row.source_memory_id),
      score: Math.min(1, 0.35 + 0.15 * hitCount),
      hitCount,
      entryType: row.entry_type,
      relationType: row.relation_type,
      content: row.content,
      metadata: jsonOf(row.metadata, {}),
    };
  });
}

/**
 * 一跳邻居节点（双向、按权重和降序，同 upstream get_neighbor_node_ids）。
 * 并列项按 node_key 排序（业务键），不按物理 node id —— 邻接集合在
 * 重建/迁移后必须一致（R04）。
 * @returns {number[]}
 */
function neighbourNodeIds(db: any, nodeIds: any, { limit = 48, statuses = null }: any = {}) {
  const ids: any = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  // 边的归档过滤只能看「边自己的来源记忆」：边的源记忆归档后整条边不再参与扩散
  const archiveSql = archiveFilterSql(db, 'source_memory_id', statuses);
  const archiveParams = archiveSql ? archiveFilterParams(statuses) : [];
  const rows = db.prepare(`SELECT agg.neighbor_id, agg.total_weight, COALESCE(gn.node_key, '') AS node_key
      FROM (
        SELECT neighbor_id, SUM(edge_weight) AS total_weight
        FROM (
          SELECT target_node_id AS neighbor_id, weight AS edge_weight
          FROM graph_edges WHERE source_node_id IN (${placeholders}) AND status = 'active'${archiveSql}
          UNION ALL
          SELECT source_node_id AS neighbor_id, weight AS edge_weight
          FROM graph_edges WHERE target_node_id IN (${placeholders}) AND status = 'active'${archiveSql}
        )
        WHERE neighbor_id NOT IN (${placeholders})
        GROUP BY neighbor_id
      ) agg
      LEFT JOIN graph_nodes gn ON gn.id = agg.neighbor_id
      ORDER BY agg.total_weight DESC, node_key ASC
      LIMIT ?`)
    .all(...ids, ...archiveParams, ...ids, ...archiveParams, ...ids, Math.max(1, Number(limit) || 48));
  return rows.map((row: any) => Number(row.neighbor_id));
}

/**
 * 有偏 PageRank（Personalized PageRank）：以种子节点为重启分布，
 * 在种子附近的有界子图上做幂迭代。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<number|string>} seedNodeIds - 节点 id 或 node_key
 * @param {{damping?:number, iters?:number, limit?:number}} [opts]
 * @returns {Map<number, number>} nodeId -> 分数（降序插入）
 */
function personalizedPageRank(db: any, seedNodeIds: any, {
  damping = DEFAULT_DAMPING,
  iters = DEFAULT_ITERS,
  limit = DEFAULT_PPR_LIMIT,
  statuses = null,
}: any = {}) {
  const seeds: any = [];
  for (const raw of Array.isArray(seedNodeIds) ? seedNodeIds : []) {
    if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))) {
      const row = db.prepare('SELECT id, node_key FROM graph_nodes WHERE id = ?').get(Number(raw));
      if (row) seeds.push({ id: Number(row.id), key: String(row.node_key || '') });
      continue;
    }
    if (typeof raw === 'string' && raw) {
      const row = db.prepare('SELECT id, node_key FROM graph_nodes WHERE node_key = ?').get(raw);
      if (row) seeds.push({ id: Number(row.id), key: String(row.node_key || '') });
    }
  }
  const byId = new Map();
  for (const seed of seeds) byId.set(seed.id, seed);
  // 种子按 node_key 排序：重启分布的求和顺序与物理 id 无关（R04）
  const uniqueSeeds = [...byId.values()]
    .sort((a: any, b: any) => a.key.localeCompare(b.key, 'en'))
    .map((seed: any) => seed.id);
  if (!uniqueSeeds.length) return new Map();

  const maxNodes = Math.max(2, Number(limit) || DEFAULT_PPR_LIMIT);
  const adjacency = new Map(); // nodeId -> Map<neighborId, weight>
  const visited = new Set(uniqueSeeds);
  let frontier = uniqueSeeds.slice();
  // 边按「边的来源记忆」过滤归档态（O23）：归档记忆产出的边不再参与扩散
  const archiveSql = archiveFilterSql(db, 'source_memory_id', statuses);
  const archiveParams = archiveSql ? archiveFilterParams(statuses) : [];
  const nodeKeyById = new Map();

  while (frontier.length && visited.size < maxNodes) {
    const placeholders = frontier.map(() => '?').join(',');
    const rows = db.prepare(`SELECT source_node_id AS s, target_node_id AS t, weight,
        (SELECT node_key FROM graph_nodes WHERE id = source_node_id) AS skey,
        (SELECT node_key FROM graph_nodes WHERE id = target_node_id) AS tkey
        FROM graph_edges
        WHERE status = 'active'${archiveSql}
          AND (source_node_id IN (${placeholders}) OR target_node_id IN (${placeholders}))`)
      .all(...archiveParams, ...frontier, ...frontier);
    const next: any = [];
    for (const row of rows) {
      const s = Number(row.s);
      const t = Number(row.t);
      nodeKeyById.set(s, String(row.skey || ''));
      nodeKeyById.set(t, String(row.tkey || ''));
      const w = Math.max(0.0001, Number(row.weight) || 1);
      if (!adjacency.has(s)) adjacency.set(s, new Map());
      if (!adjacency.has(t)) adjacency.set(t, new Map());
      const outS = adjacency.get(s);
      outS.set(t, (outS.get(t) || 0) + w);
      const outT = adjacency.get(t);
      outT.set(s, (outT.get(s) || 0) + w);
      for (const id of [s, t]) {
        if (!visited.has(id) && visited.size < maxNodes) {
          visited.add(id);
          next.push(id);
        }
      }
    }
    frontier = [...new Set(next)];
  }

  // 迭代顺序按 node_key 固定：浮点累加顺序一致，分数才是可复现的
  for (const id of visited) {
    if (nodeKeyById.has(id)) continue;
    const row = db.prepare('SELECT node_key FROM graph_nodes WHERE id = ?').get(id);
    nodeKeyById.set(id, row ? String(row.node_key || '') : '');
  }
  const nodes = [...visited].sort(
    (a: any, b: any) => String(nodeKeyById.get(a)).localeCompare(String(nodeKeyById.get(b)), 'en'),
  );
  const n = nodes.length;
  const index = new Map(nodes.map((id: any, i: any) => [id, i]));
  const restart = new Float64Array(n);
  let seedMass = 0;
  for (const id of uniqueSeeds) {
    if (!index.has(id)) continue;
    restart[index.get(id)] += 1;
    seedMass += 1;
  }
  if (seedMass === 0) return new Map();
  for (let i = 0; i < n; i++) restart[i] /= seedMass;

  let p = Float64Array.from(restart);
  const d = Math.min(0.99, Math.max(0, Number(damping) || DEFAULT_DAMPING));
  const iterations = Math.max(1, Number(iters) || DEFAULT_ITERS);
  for (let it = 0; it < iterations; it++) {
    const next = new Float64Array(n);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      const mass = p[i];
      if (mass <= 0) continue;
      const out = adjacency.get(nodes[i]);
      if (!out || out.size === 0) { dangling += mass; continue; }
      let total = 0;
      for (const w of out.values()) total += w;
      if (total <= 0) { dangling += mass; continue; }
      for (const [neighbor, w] of out) {
        const j = index.get(neighbor);
        if (j === undefined) continue;
        next[j] += (d * mass * w) / total;
      }
    }
    for (let i = 0; i < n; i++) {
      next[i] += (1 - d) * restart[i] + d * dangling * restart[i];
    }
    p = next;
  }

  const scored: any = [];
  for (let i = 0; i < n; i++) {
    if (p[i] > 1e-12) scored.push([nodes[i], p[i]]);
  }
  scored.sort((a: any, b: any) => b[1] - a[1]
    || String(nodeKeyById.get(a[0])).localeCompare(String(nodeKeyById.get(b[0])), 'en'));
  return new Map(scored);
}

/**
 * 从「已命中的节点」出发，按跳数收集源记忆（同 graph_keyword_retriever 的多跳聚合思路）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} nodeIds - 种子节点 id
 * @param {{hops?:number, limit?:number, sessionId?:string|null, statuses?:string[]|null}} [opts]
 * @returns {Array<{memoryId:number, score:number, hop:number}>} 按分数降序
 */
function neighbourMemoryIds(db: any, nodeIds: any, {
  hops = 1,
  limit = 48,
  sessionId = null,
  statuses = null,
}: any = {}) {
  let frontier: any = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(Number).filter(Number.isFinite))];
  if (!frontier.length) return [];
  const maxHops = Math.min(3, Math.max(1, Number(hops) || 1));
  const seenNodes = new Set(frontier);
  const aggregated = new Map(); // memoryId -> {memoryId, score, hop}

  for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
    const hits = entriesForNodeIds(db, frontier, { limit: limit * EXPANSION_OVERFETCH, sessionId, statuses });
    const hopDecay = 1 / hop;
    for (const hit of hits) {
      const score = clamp01(hit.score * hopDecay);
      const current = aggregated.get(hit.memoryId);
      if (!current) {
        aggregated.set(hit.memoryId, { memoryId: hit.memoryId, score, hop });
        continue;
      }
      // 多条条目命中同一记忆：累加并留一点余量，但不超过 1
      current.score = Math.min(1, current.score + score * 0.35);
      if (hop < current.hop && score > 0) current.hop = hop;
    }
    if (hop === maxHops) break;
    const next = neighbourNodeIds(db, frontier, { limit, statuses }).filter((id: any) => !seenNodes.has(id));
    for (const id of next) seenNodes.add(id);
    frontier = next;
  }

  // 排序键全是业务键（分数 → 跳数 → memory_id），同分时结果与写入顺序无关（R04）
  return [...aggregated.values()]
    .sort((a: any, b: any) => b.score - a.score || a.hop - b.hop || a.memoryId - b.memoryId)
    .slice(0, Math.max(1, Number(limit) || 48));
}

/**
 * 看板用图谱快照。字段名对齐 upstream storage/graph_store_snapshot.py
 * （nodes: id/key/type/label/canonical_value/metadata/entry_count/memory_count/degree/weight；
 *  edges: id/key/source/target/relation_type/memory_id/weight/confidence/status/metadata；
 *  entries: id/memory_id/entry_type/relation_type/content/node_ids/metadata）。
 * 额外提供 value/type 别名，方便前端直接画图。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{limit?:number, status?:string|null, sessionId?:string|null}} [opts]
 * @returns {{nodes:Record<string, any>[], edges:Record<string, any>[], entries:Record<string, any>[]}}
 */
function graphSnapshot(db: any, { limit = 500, status = 'active', sessionId = null }: any = {}) {
  const maxItems = Math.max(1, Number(limit) || 500);
  const nodeRows = db.prepare(`SELECT gn.id, gn.node_key, gn.node_type, gn.node_value,
        gn.canonical_value, gn.metadata,
        COUNT(DISTINCT gen.entry_id) AS entry_count,
        COUNT(DISTINCT ge.source_memory_id) AS memory_count
      FROM graph_nodes gn
      LEFT JOIN graph_entry_nodes gen ON gen.node_id = gn.id
      LEFT JOIN graph_entries ge ON ge.id = gen.entry_id
      GROUP BY gn.id
      ORDER BY entry_count DESC, gn.node_key ASC
      LIMIT ?`).all(maxItems);

  const edgeFilters: any = [];
  const edgeParams: any = [];
  if (status) { edgeFilters.push('status = ?'); edgeParams.push(status); }
  const edgeRows = db.prepare(`SELECT id, edge_key, source_node_id, target_node_id, relation_type,
        source_memory_id, weight, confidence, status, metadata
      FROM graph_edges
      ${edgeFilters.length ? `WHERE ${edgeFilters.join(' AND ')}` : ''}
      ORDER BY weight DESC, edge_key ASC
      LIMIT ?`).all(...edgeParams, maxItems);

  const entryFilters: any = [];
  const entryParams: any = [];
  if (sessionId) { entryFilters.push('session_id = ?'); entryParams.push(sessionId); }
  const entryRows = db.prepare(`SELECT id, source_memory_id, session_id, persona_id, entry_type,
        relation_type, content, metadata, edge_id
      FROM graph_entries
      ${entryFilters.length ? `WHERE ${entryFilters.join(' AND ')}` : ''}
      ORDER BY source_memory_id DESC, entry_key ASC
      LIMIT ?`).all(...entryParams, maxItems);

  const degree = new Map();
  const edges = edgeRows.map((row: any) => {
    const source = Number(row.source_node_id);
    const target = Number(row.target_node_id);
    degree.set(source, (degree.get(source) || 0) + 1);
    degree.set(target, (degree.get(target) || 0) + 1);
    return {
      id: Number(row.id),
      key: row.edge_key,
      source,
      target,
      type: row.relation_type,
      relation_type: row.relation_type,
      memory_id: Number(row.source_memory_id),
      weight: Number(row.weight),
      confidence: Number(row.confidence),
      status: row.status,
      metadata: jsonOf(row.metadata, {}),
    };
  });

  const nodes = nodeRows.map((row: any) => {
    const id = Number(row.id);
    const entryCount = Number(row.entry_count || 0);
    const memoryCount = Number(row.memory_count || 0);
    const deg = Number(degree.get(id) || 0);
    const weight = entryCount * NODE_WEIGHT_ENTRY
      + memoryCount * NODE_WEIGHT_MEMORY
      + deg * NODE_WEIGHT_DEGREE;
    return {
      id,
      key: row.node_key,
      type: row.node_type,
      label: row.node_value,
      value: row.node_value,
      canonical_value: row.canonical_value,
      metadata: jsonOf(row.metadata, {}),
      entry_count: entryCount,
      memory_count: memoryCount,
      degree: deg,
      weight: Math.round(weight * 10000) / 10000,
    };
  }).sort((a: any, b: any) => b.weight - a.weight || String(a.key).localeCompare(String(b.key), 'en'));

  const nodeIdsOfEntry = new Map();
  const entryNodeRows = db.prepare(`SELECT gen.entry_id, gen.node_id FROM graph_entry_nodes gen
      WHERE gen.entry_id IN (${entryRows.length ? entryRows.map(() => '?').join(',') : 'NULL'})`)
    .all(...entryRows.map((row: any) => Number(row.id)));
  for (const row of entryNodeRows) {
    const key = Number(row.entry_id);
    if (!nodeIdsOfEntry.has(key)) nodeIdsOfEntry.set(key, []);
    nodeIdsOfEntry.get(key).push(Number(row.node_id));
  }

  const entries = entryRows.map((row: any) => ({
    id: Number(row.id),
    memory_id: Number(row.source_memory_id),
    entry_type: row.entry_type,
    relation_type: row.relation_type,
    content: row.content,
    node_ids: nodeIdsOfEntry.get(Number(row.id)) || [],
    edge_id: row.edge_id === null || row.edge_id === undefined ? null : Number(row.edge_id),
    session_id: row.session_id,
    persona_id: row.persona_id,
    metadata: jsonOf(row.metadata, {}),
  }));

  return { nodes, edges, entries };
}

/**
 * 只连一条边（节点不存在则按 node_key 建出来），不写条目。
 * 供整理/补齐语义边使用：同实体邻居连边不应重复生成条目。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{memoryId:number, sourceKey:string, targetKey:string, relationType?:string,
 *          confidence?:number, weight?:number, metadata?:object}} o
 * @returns {number|null} edge id
 */
function linkNodes(db: any, {
  memoryId,
  sourceKey,
  targetKey,
  relationType = 'related_to',
  confidence = 0.6,
  weight = 1.0,
  metadata = {},
}: any = {}) {
  const mid = Number(memoryId);
  if (!Number.isFinite(mid)) throw new TypeError('linkNodes: memoryId 必须是数字');
  if (!sourceKey || !targetKey || sourceKey === targetKey) return null;
  return dbm.transaction(db, () => linkNodesInTx(db, {
    memoryId: mid, sourceKey, targetKey, relationType, confidence, weight, metadata,
  }));
}

/** linkNodes 的事务内实现：补节点 + 连边必须一起生效。 */
function linkNodesInTx(db: any, {
  memoryId, sourceKey, targetKey, relationType, confidence, weight, metadata,
}: any) {
  const mid = Number(memoryId);
  const now = nowIso();
  const ensureNode = (key: any) => {
    const existing = db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(key);
    if (existing) return Number(existing.id);
    const idx = key.indexOf(':');
    const type = idx > 0 ? normalizeNodeType(key.slice(0, idx)) : 'topic';
    const canonical = idx > 0 ? key.slice(idx + 1) : canonicalize(key);
    if (!canonical) return null;
    return upsertNode(db, {
      nodeKey: `${type}:${canonical}`, type, value: canonical, canonicalValue: canonical, metadata: {},
    }, now);
  };
  const sourceNodeId = ensureNode(sourceKey);
  const targetNodeId = ensureNode(targetKey);
  if (sourceNodeId === null || targetNodeId === null) return null;
  return addEdge(db, {
    edgeKey: `${sourceKey}|${relationType}|${targetKey}|${mid}`,
    sourceNodeId,
    targetNodeId,
    relationType,
    memoryId: mid,
    weight,
    confidence: clamp01(confidence),
    status: 'active',
    metadata,
  }, now);
}

module.exports = {
  // 工具
  canonicalize,
  dedupePreserveOrder,
  makeNodeKey,
  normalizeNodeType,
  nodesOfMemory,
  nowIso,
  archiveFilterSql,
  toEntryFtsQuery,
  // 写入
  upsertNodes: (db: any, nodes: any) => (Array.isArray(nodes) ? nodes.map((n: any) => upsertNode(db, n)) : []),
  upsertEntities,
  replaceMemoryGraph,
  linkNodes,
  deleteMemoryGraph,
  // 查询
  matchNodeIds,
  entriesForNodeIds,
  neighbourNodeIds,
  personalizedPageRank,
  neighbourMemoryIds,
  graphSnapshot,
};
