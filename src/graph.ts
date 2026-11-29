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
 * 与上游的差异（受本仓库 src/db.js 的 DDL 约束）：
 *   1. FTS 表名为 graph_entries_fts(content, entry_id UNINDEXED)，不是上游的
 *      livingmemory_graph_entries_fts；两列顺序也不同，这里按本仓库 DDL 写入。
 *   2. graph_entries_fts 里存的是 jieba 分词后的文本（同 memories_fts 的做法）。
 *      上游用 trigram tokenizer 直接存原文即可匹配中文，本仓库 schema 是
 *      unicode61，中文整句会变成一个 token，只有先分词才能被 MATCH 命中。
 *      原文仍完整保存在 graph_entries.content。
 *   3. 上游的 trigram 节点 FTS 表（livingmemory_graph_nodes_fts）与影子库重建未移植：
 *      节点匹配用 canonical_value/node_value 的 LIKE 扫描（同上游的降级路径）。
 *   4. upstram 的 Personalized PageRank 并不存在于 Python 版（那是本移植新增的
 *      图通道打分器），语义沿用「以种子节点为重启分布的有偏随机游走」。
 *
 * 上游为 AGPL-3.0，本仓库同为 AGPL-3.0。
 */

const crypto = require('node:crypto');
const { tokenizeForIndex } = require('./jieba');

const DEFAULT_DAMPING = 0.85;
const DEFAULT_ITERS = 20;
const DEFAULT_PPR_LIMIT = 5000;
const NODE_WEIGHT_ENTRY = 1;
const NODE_WEIGHT_MEMORY = 0.75;
const NODE_WEIGHT_DEGREE = 0.35;

// 首尾标点（同 upstream EntityResolver._edge_punctuation_re）
const EDGE_PUNCT_CLASS = '\\s,.;:!?\'"，。；：！？、（）()[\\]{}<>《》';
const EDGE_PUNCT_RE = new RegExp(`^[${EDGE_PUNCT_CLASS}]+|[${EDGE_PUNCT_CLASS}]+$`, 'gu');

const NODE_TYPE_ALIASES = Object.freeze({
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

const CONTENT_BUILDERS = Object.freeze({
  fact: (value, summary) => `Fact: ${value}. Summary: ${summary}`,
  topic: (value, summary) => `Topic: ${value}. Summary: ${summary}`,
  person: (value, summary) => `Participant: ${value}. Summary: ${summary}`,
  participant: (value, summary) => `Participant: ${value}. Summary: ${summary}`,
  summary: (value) => `Summary: ${value}`,
  edge: (label) => label,
});

// ── 基础工具 ──────────────────────────────────────────────

/** ISO 时间戳（同 upstream GraphStore._now_iso）。 */
function nowIso() {
  return new Date().toISOString();
}

/** 实体规范化：去首尾标点、压空白、纯 ASCII 转小写（同 EntityResolver.canonicalize）。 */
function canonicalize(value) {
  if (value === null || value === undefined) return '';
  let out = String(value).trim().replace(EDGE_PUNCT_RE, '');
  out = out.replace(/\s+/gu, ' ');
  // isascii() 语义：所有字符码点 < 128 时转小写
  if (/^[\u0000-\u007f]*$/u.test(out)) out = out.toLowerCase();
  return out;
}

/** 保序去重（同 EntityResolver.dedupe_preserve_order）。 */
function dedupePreserveOrder(values) {
  const seen = new Set();
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const canonical = canonicalize(value);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(String(value).trim());
  }
  return out;
}

/** node_key = `type:canonical`（同 upstream GraphNode.node_key）。 */
function makeNodeKey(nodeType, value) {
  const type = normalizeNodeType(nodeType);
  const canonical = canonicalize(value);
  if (!canonical) return '';
  return `${type}:${canonical}`;
}

function normalizeNodeType(type) {
  const key = String(type || 'topic').trim().toLowerCase();
  return NODE_TYPE_ALIASES[key] || 'topic';
}

function sha1(payload) {
  return crypto.createHash('sha1').update(payload, 'utf8').digest('hex');
}

function jsonOf(value, fallback = {}) {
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

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

// ── 节点 / 边 / 条目的底层写入 ─────────────────────────────

/**
 * 插入或更新一个节点并返回 id（同 upstream _upsert_node）。
 * 冲突时只更新 node_value/metadata/updated_at，canonical_value 由 node_key 保证。
 */
function upsertNode(db, node, now = nowIso()) {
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
 */
function addEdge(db, edge, now = nowIso()) {
  const exact = db.prepare('SELECT id FROM graph_edges WHERE edge_key = ?').get(edge.edgeKey);
  if (exact) {
    db.prepare(`UPDATE graph_edges
        SET weight = ?, confidence = ?, status = ?, metadata = ?, updated_at = ?
        WHERE id = ?`)
      .run(edge.weight, edge.confidence, edge.status, JSON.stringify(edge.metadata || {}), now, Number(exact.id));
    return Number(exact.id);
  }

  const semantic = db.prepare(`SELECT id, confidence, weight FROM graph_edges
      WHERE source_node_id = ? AND target_node_id = ? AND relation_type = ?
      ORDER BY id ASC LIMIT 1`).get(edge.sourceNodeId, edge.targetNodeId, edge.relationType);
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
 */
function addEntry(db, entry, now = nowIso()) {
  const existing = db.prepare('SELECT id FROM graph_entries WHERE entry_key = ?').get(entry.entryKey);
  let entryId;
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

  const tokens = tokenizeForIndex(entry.content);
  if (tokens) db.prepare('INSERT INTO graph_entries_fts(content, entry_id) VALUES (?, ?)').run(tokens, entryId);

  const stmt = db.prepare('INSERT OR IGNORE INTO graph_entry_nodes(entry_id, node_id) VALUES (?, ?)');
  for (const nodeId of entry.nodeIds || []) {
    if (nodeId === null || nodeId === undefined) continue;
    stmt.run(entryId, Number(nodeId));
  }
  return entryId;
}

function resolveNodeId(db, nodeKey, nodeKeyToId) {
  if (nodeKeyToId && nodeKeyToId.has(nodeKey)) return nodeKeyToId.get(nodeKey);
  const row = db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(nodeKey);
  return row ? Number(row.id) : null;
}

/** 找某记忆已有的全部节点 key（用于关系边只引用本记忆的节点）。 */
function nodesOfMemory(db, memoryId) {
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
function upsertEntities(db, {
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
  const now = nowIso();
  const summaryText = String(summary ?? content ?? '').trim();
  const importanceValue = Number.isFinite(Number(importance)) ? clamp01(importance) : 0.5;

  // 1) 收集节点：实体 + （可选）记忆正文的 fact 节点
  const nodeMap = new Map(); // nodeKey -> node
  const addNode = (type, value, metadata = {}) => {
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

  const entityNodes = [];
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
  const edgeEntries = [];
  const edgeIds = new Map();
  const edges = [];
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
    const edge = {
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
  const entries = [];
  const entryIds = [];
  const addEntryRecord = (entry) => {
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
      .filter((v) => v !== null);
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

function baseEntryMetadata(memoryId, sessionId, personaId, importance, summary, confidence) {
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

function resolveEndpointKey(endpoint, nodeMap, nodeIds) {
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
 * 条目 + FTS + 条目节点关联 + 边，最后清理孤立节点。
 *
 * @returns {{deletedEntries:number,deletedEdges:number,deletedNodes:number}}
 */
function deleteMemoryGraph(db, memoryId) {
  const mid = Number(memoryId);
  const entries = db.prepare('SELECT id FROM graph_entries WHERE source_memory_id = ?').all(mid);
  const entryIds = entries.map((r) => Number(r.id));
  for (const entryId of entryIds) {
    db.prepare('DELETE FROM graph_entries_fts WHERE entry_id = ?').run(entryId);
    db.prepare('DELETE FROM graph_entry_nodes WHERE entry_id = ?').run(entryId);
    db.prepare('DELETE FROM graph_entries WHERE id = ?').run(entryId);
  }
  const edges = db.prepare('DELETE FROM graph_edges WHERE source_memory_id = ?').run(mid);
  const nodes = db.prepare(`DELETE FROM graph_nodes
      WHERE id NOT IN (
        SELECT source_node_id FROM graph_edges
        UNION SELECT target_node_id FROM graph_edges
        UNION SELECT node_id FROM graph_entry_nodes
      )`).run();
  return {
    deletedEntries: entryIds.length,
    deletedEdges: Number(edges.changes || 0),
    deletedNodes: Number(nodes.changes || 0),
  };
}

// ── 查询 ─────────────────────────────────────────────────

/**
 * 按查询词匹配图谱节点（同 upstream search_nodes_by_tokens 的 LIKE 降级路径）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} tokens
 * @param {{limit?:number}} [opts]
 * @returns {Array<{id:number,nodeKey:string,nodeType:string,value:string,canonicalValue:string,metadata:Record<string, any>}>}
 */
function matchNodeIds(db, tokens, { limit = 24 }: any = {}) {
  const normalized = [...new Set((Array.isArray(tokens) ? tokens : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean))].slice(0, 16);
  if (!normalized.length) return [];

  const clauses = [];
  const params = [];
  for (const token of normalized) {
    const escaped = token.replace(/[%_\\]/g, (m) => `\\${m}`);
    clauses.push("canonical_value LIKE ? ESCAPE '\\'");
    params.push(`%${escaped}%`);
  }
  const rows = db.prepare(`SELECT id, node_key, node_type, node_value, canonical_value, metadata
      FROM graph_nodes
      WHERE ${clauses.join(' OR ')}
      ORDER BY LENGTH(canonical_value) ASC, id ASC
      LIMIT ?`).all(...params, Math.max(1, Number(limit) || 24));

  return rows.map((row) => ({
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
 * @returns {Array<{entryId:number,memoryId:number,score:number,hitCount:number,
 *                  entryType:string,relationType:string|null,content:string,metadata:object}>}
 */
function entriesForNodeIds(db, nodeIds, { limit = 36, sessionId = null }: any = {}) {
  const ids = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const filters = [];
  const params = [...ids];
  if (sessionId) { filters.push('ge.session_id = ?'); params.push(sessionId); }
  const where = filters.length ? `AND ${filters.join(' AND ')}` : '';

  const rows = db.prepare(`SELECT ge.id, ge.source_memory_id, ge.content, ge.metadata,
        ge.entry_type, ge.relation_type, COUNT(DISTINCT gen.node_id) AS hit_count
      FROM graph_entry_nodes gen
      JOIN graph_entries ge ON ge.id = gen.entry_id
      WHERE gen.node_id IN (${placeholders}) ${where}
      GROUP BY ge.id
      ORDER BY hit_count DESC, ge.id DESC
      LIMIT ?`).all(...params, Math.max(1, Number(limit) || 36));

  return rows.map((row) => {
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
 * @returns {number[]}
 */
function neighbourNodeIds(db, nodeIds, { limit = 48 }: any = {}) {
  const ids = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT neighbor_id, SUM(edge_weight) AS total_weight
      FROM (
        SELECT target_node_id AS neighbor_id, weight AS edge_weight
        FROM graph_edges WHERE source_node_id IN (${placeholders}) AND status = 'active'
        UNION ALL
        SELECT source_node_id AS neighbor_id, weight AS edge_weight
        FROM graph_edges WHERE target_node_id IN (${placeholders}) AND status = 'active'
      )
      WHERE neighbor_id NOT IN (${placeholders})
      GROUP BY neighbor_id
      ORDER BY total_weight DESC, neighbor_id ASC
      LIMIT ?`).all(...ids, ...ids, ...ids, Math.max(1, Number(limit) || 48));
  return rows.map((row) => Number(row.neighbor_id));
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
function personalizedPageRank(db, seedNodeIds, {
  damping = DEFAULT_DAMPING,
  iters = DEFAULT_ITERS,
  limit = DEFAULT_PPR_LIMIT,
}: any = {}) {
  const seeds = [];
  for (const raw of Array.isArray(seedNodeIds) ? seedNodeIds : []) {
    if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))) {
      seeds.push(Number(raw));
      continue;
    }
    if (typeof raw === 'string' && raw) {
      const row = db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(raw);
      if (row) seeds.push(Number(row.id));
    }
  }
  const uniqueSeeds = [...new Set(seeds.filter(Number.isFinite))];
  if (!uniqueSeeds.length) return new Map();

  const maxNodes = Math.max(2, Number(limit) || DEFAULT_PPR_LIMIT);
  const adjacency = new Map(); // nodeId -> Map<neighborId, weight>
  const visited = new Set(uniqueSeeds);
  let frontier = uniqueSeeds.slice();

  while (frontier.length && visited.size < maxNodes) {
    const placeholders = frontier.map(() => '?').join(',');
    const rows = db.prepare(`SELECT source_node_id AS s, target_node_id AS t, weight
        FROM graph_edges
        WHERE status = 'active' AND (source_node_id IN (${placeholders}) OR target_node_id IN (${placeholders}))`)
      .all(...frontier, ...frontier);
    const next = [];
    for (const row of rows) {
      const s = Number(row.s);
      const t = Number(row.t);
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

  const nodes = [...visited];
  const n = nodes.length;
  const index = new Map(nodes.map((id, i) => [id, i]));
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

  const scored = [];
  for (let i = 0; i < n; i++) {
    if (p[i] > 1e-12) scored.push([nodes[i], p[i]]);
  }
  scored.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  return new Map(scored);
}

/**
 * 从「已命中的节点」出发，按跳数收集源记忆（同 graph_keyword_retriever 的多跳聚合思路）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number[]} nodeIds - 种子节点 id
 * @param {{hops?:number, limit?:number, sessionId?:string|null}} [opts]
 * @returns {Array<{memoryId:number, score:number, hop:number}>} 按分数降序
 */
function neighbourMemoryIds(db, nodeIds, {
  hops = 1,
  limit = 48,
  sessionId = null,
}: any = {}) {
  let frontier = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(Number).filter(Number.isFinite))];
  if (!frontier.length) return [];
  const maxHops = Math.min(3, Math.max(1, Number(hops) || 1));
  const seenNodes = new Set(frontier);
  const aggregated = new Map(); // memoryId -> {memoryId, score, hop}

  for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
    const hits = entriesForNodeIds(db, frontier, { limit, sessionId });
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
    const next = neighbourNodeIds(db, frontier, { limit }).filter((id) => !seenNodes.has(id));
    for (const id of next) seenNodes.add(id);
    frontier = next;
  }

  return [...aggregated.values()].sort(
    (a, b) => b.score - a.score || a.hop - b.hop || a.memoryId - b.memoryId,
  );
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
function graphSnapshot(db, { limit = 500, status = 'active', sessionId = null }: any = {}) {
  const maxItems = Math.max(1, Number(limit) || 500);
  const nodeRows = db.prepare(`SELECT gn.id, gn.node_key, gn.node_type, gn.node_value,
        gn.canonical_value, gn.metadata,
        COUNT(DISTINCT gen.entry_id) AS entry_count,
        COUNT(DISTINCT ge.source_memory_id) AS memory_count
      FROM graph_nodes gn
      LEFT JOIN graph_entry_nodes gen ON gen.node_id = gn.id
      LEFT JOIN graph_entries ge ON ge.id = gen.entry_id
      GROUP BY gn.id
      ORDER BY entry_count DESC, gn.id ASC
      LIMIT ?`).all(maxItems);

  const edgeFilters = [];
  const edgeParams = [];
  if (status) { edgeFilters.push('status = ?'); edgeParams.push(status); }
  const edgeRows = db.prepare(`SELECT id, edge_key, source_node_id, target_node_id, relation_type,
        source_memory_id, weight, confidence, status, metadata
      FROM graph_edges
      ${edgeFilters.length ? `WHERE ${edgeFilters.join(' AND ')}` : ''}
      ORDER BY weight DESC, id ASC
      LIMIT ?`).all(...edgeParams, maxItems);

  const entryFilters = [];
  const entryParams = [];
  if (sessionId) { entryFilters.push('session_id = ?'); entryParams.push(sessionId); }
  const entryRows = db.prepare(`SELECT id, source_memory_id, session_id, persona_id, entry_type,
        relation_type, content, metadata, edge_id
      FROM graph_entries
      ${entryFilters.length ? `WHERE ${entryFilters.join(' AND ')}` : ''}
      ORDER BY id DESC
      LIMIT ?`).all(...entryParams, maxItems);

  const degree = new Map();
  const edges = edgeRows.map((row) => {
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

  const nodes = nodeRows.map((row) => {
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
  }).sort((a, b) => b.weight - a.weight || a.id - b.id);

  const nodeIdsOfEntry = new Map();
  const entryNodeRows = db.prepare(`SELECT gen.entry_id, gen.node_id FROM graph_entry_nodes gen
      WHERE gen.entry_id IN (${entryRows.length ? entryRows.map(() => '?').join(',') : 'NULL'})`)
    .all(...entryRows.map((row) => Number(row.id)));
  for (const row of entryNodeRows) {
    const key = Number(row.entry_id);
    if (!nodeIdsOfEntry.has(key)) nodeIdsOfEntry.set(key, []);
    nodeIdsOfEntry.get(key).push(Number(row.node_id));
  }

  const entries = entryRows.map((row) => ({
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
function linkNodes(db, {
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
  const now = nowIso();
  const ensureNode = (key) => {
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
  // 写入
  upsertNodes: (db, nodes) => (Array.isArray(nodes) ? nodes.map((n) => upsertNode(db, n)) : []),
  upsertEntities,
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
