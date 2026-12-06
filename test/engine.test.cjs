'use strict';
// 测试一律离线：屏蔽向量/重排序通道，避免命中本机 secrets.json 里的真实 key
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';
/**
 * 记忆引擎测试（node:test + node:assert）。
 *
 * 覆盖：schema 打开 / insertMemory + searchFts 往返 / RRF 排序 / 图谱 upsert + PPR /
 *      decay sweep 状态迁移 / consolidate 合并与矛盾 / extract 的 LLM 失败降级与成功落库。
 *
 * 全程离线：所有 LLM 调用都用注入的假客户端（不读 API key、不联网）。
 * 数据库落在系统临时目录下的独立文件，测试结束整体删除。
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbm = require('../dist/src/db');
const llm = require('../dist/src/llm');
const { tokenizeForIndex, tokenizeQuery, toFtsQuery } = require('../dist/src/jieba');
const graph = require('../dist/src/graph');
const atom = require('../dist/src/atom');
const recall = require('../dist/src/recall');
const decay = require('../dist/src/decay');
const consolidateModule = require('../dist/src/consolidate');
const extractModule = require('../dist/src/extract');
const prompts = require('../dist/src/prompts');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-livingmemory-next-engine-'));
let dbSeq = 0;
const openDbs = [];

/** 每个测试用独立 sqlite 文件，避免相互污染。 */
function freshDb() {
  const handle = dbm.openDb(path.join(tmpRoot, `case-${++dbSeq}.sqlite3`));
  openDbs.push(handle);
  return handle;
}

after(() => {
  for (const handle of openDbs) {
    try {
      handle.close();
    } catch { /* 已关闭 */ }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function nowSec() {
  return Date.now() / 1000;
}

/**
 * 插入一条记忆（含 FTS 语料与可控时间）。
 */
function addMemory(db, content, {
  importance = 0.5,
  confidence = 0.7,
  atomType = 'episodic',
  status = 'active',
  sessionId = 's1',
  personaId = null,
  daysOld = 0,
  entities = [],
  meta = {},
} = {}) {
  const created = nowSec() - daysOld * 86400;
  return dbm.insertMemory(db, {
    atom_type: atomType,
    content,
    content_tokens: tokenizeForIndex(content),
    entities,
    importance,
    confidence,
    status,
    session_id: sessionId,
    persona_id: personaId,
    decay_type: atomType === 'planned' ? 'step' : 'exponential',
    base_ttl_days: atomType === 'episodic' ? 7 : 30,
    created_at: created,
    last_accessed_at: created,
    meta,
  });
}

/** 追加一条原始对话消息。 */
function addMessage(db, sessionId, role, content, { senderId = 'u1', senderName = '张三', offset = 0 } = {}) {
  dbm.appendMessage(db, {
    session_id: sessionId,
    role,
    content,
    sender_id: senderId,
    sender_name: senderName,
    timestamp: nowSec() + offset,
  });
}

/** 假 LLM：resolveKey 返回假 key，chatJson 由传入函数决定。 */
function fakeLlm(chatJsonImpl, { resolveKey = async () => 'test-key' } = {}) {
  return {
    resolveKey,
    chatJson: chatJsonImpl,
  };
}

// ── 1. schema ────────────────────────────────────────────

test('schema：openDb 建出全部表并给出空统计', () => {
  const { db, close } = freshDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  for (const name of [
    'memories', 'memories_fts',
    'graph_nodes', 'graph_edges', 'graph_entries', 'graph_entry_nodes', 'graph_entries_fts',
    'sessions', 'messages', 'write_ops', 'recall_log', 'patrol_log', 'meta',
  ]) {
    assert.ok(tables.includes(name), `缺少表 ${name}`);
  }
  const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  assert.equal(Number(version.value), dbm.SCHEMA_VERSION);
  assert.equal(dbm.countMemories(db), 0);
  assert.equal(dbm.stats(db).total, 0);
  close();
});

// ── 2. insertMemory + searchFts 往返 ─────────────────────

test('FTS 往返：插入可检索、更新后索引同步、删除后不可检索', () => {
  const { db, close } = freshDb();
  const content = '张三明天去滑雪场团建';
  const id = addMemory(db, content, { importance: 0.8 });

  const query = toFtsQuery(tokenizeQuery('滑雪场'));
  assert.ok(query, '查询表达式不应为空');
  const hits = dbm.searchFts(db, query, 10);
  assert.ok(hits.some((hit) => hit.id === id), '应命中刚插入的记忆');
  assert.ok(hits[0].score > 0 && hits[0].score <= 1, 'FTS 分数应归一到 (0,1]');

  // 更新内容 → FTS 同步替换
  dbm.updateMemory(db, id, {
    content: '改成篮球比赛了',
    content_tokens: tokenizeForIndex('改成篮球比赛了'),
  });
  const afterSki = dbm.searchFts(db, toFtsQuery(tokenizeQuery('滑雪场')), 10);
  assert.ok(!afterSki.some((hit) => hit.id === id), '旧词不应再命中');
  const afterBasketball = dbm.searchFts(db, toFtsQuery(tokenizeQuery('篮球')), 10);
  assert.ok(afterBasketball.some((hit) => hit.id === id), '新词应命中');

  // 删除 → 索引与主表都不再有
  dbm.deleteMemory(db, id);
  assert.equal(dbm.searchFts(db, toFtsQuery(tokenizeQuery('篮球')), 10).length, 0);
  assert.equal(dbm.getMemory(db, id), null);
  close();
});

test('recordAccess：累加 access_count 并刷新 last_accessed_at', () => {
  const { db, close } = freshDb();
  const id = addMemory(db, '张三喜欢滑雪', { daysOld: 5 });
  const before = dbm.getMemory(db, id);
  assert.equal(recall.recordAccess(db, [id, id, id]), 1, '重复 id 应去重');
  const afterRow = dbm.getMemory(db, id);
  assert.equal(afterRow.access_count, 1);
  assert.ok(afterRow.last_accessed_at >= before.last_accessed_at);
  assert.equal(afterRow.updated_at, before.updated_at, '读取不得伪装成内容更新');
  assert.equal(recall.recordAccess(db, []), 0);
  close();
});

test('检索排序权重不受访问时间影响，生命周期权重仍保留访问语义', () => {
  const now = dbm.nowSec();
  const row = {
    atom_type: 'factual', decay_type: 'exponential', base_ttl_days: 30,
    importance: 0.8, confidence: 0.9, created_at: now - 20 * 86400,
    updated_at: now - 10 * 86400, last_accessed_at: now - 10 * 86400,
    reinforced_count: 0,
  };
  assert.equal(
    atom.rankingWeightOf({ ...row, last_accessed_at: now }, now),
    atom.rankingWeightOf(row, now),
    '刚被读取不应抬高检索排序分',
  );
  assert.ok(atom.weightOf({ ...row, last_accessed_at: now }, now) > atom.weightOf(row, now),
    '生命周期的活跃保留语义不变');
});

// ── 3. RRF ──────────────────────────────────────────────

test('RRF：多路共识文档排第一，单路命中随后', () => {
  const fused = recall.rrfFuse({
    fts: [{ id: 1, score: 0.9 }, { id: 2, score: 0.5 }],
    vector: [{ id: 1, score: 0.8 }, { id: 3, score: 0.4 }],
    graph: [{ id: 1, score: 0.7 }],
    decay: [{ id: 4, score: 1 }],
  }, { k: 60 });

  const ordered = [...fused.values()].sort((a, b) => b.rrf - a.rrf);
  assert.equal(ordered[0].id, 1, '三路都命中的 1 应排第一');
  assert.equal(ordered[0].rank.fts, 0);
  assert.equal(ordered[0].rank.vector, 0);
  assert.equal(ordered[0].rank.graph, 0);
  // RRF 公式校验：1/(60+0+1) × 3 路
  assert.ok(Math.abs(ordered[0].rrf - 3 / 61) < 1e-9, `rrf=${ordered[0].rrf}`);
  // 只有单路命中的文档分数更低
  const single = fused.get(4);
  assert.ok(single.rrf < ordered[0].rrf);
  assert.equal(single.rank.decay, 0);
  assert.equal(recall.rrfFuse({}).size, 0);
});

test('searchMemories：相关记忆排第一，signals 记录各路证据', async () => {
  const { db, close } = freshDb();
  const target = addMemory(db, '张三明天去滑雪场团建', { importance: 0.85, sessionId: 's1' });
  const unrelated = addMemory(db, '昨天讨论了篮球比赛的战术安排', { importance: 0.3, daysOld: 60, sessionId: 's1' });

  graph.upsertEntities(db, {
    memoryId: target,
    content: '张三明天去滑雪场团建',
    entities: [{ type: 'person', value: '张三' }, { type: 'topic', value: '滑雪场' }],
    sessionId: 's1',
  });

  const result = await recall.searchMemories(db, {
    query: '滑雪场 团建',
    // rerank:false → 本用例只验证融合通道，且保证不碰网络（生产默认开 rerank）
    cfg: { recallTopK: 5, recallScope: 'session-first', rerank: false },
    sessionId: 's1',
    limit: 5,
  });

  assert.ok(result.hits.length >= 1);
  assert.equal(result.hits[0].id, target, '相关记忆应排第一');
  assert.ok(typeof result.elapsedMs === 'number');
  const signals = result.hits[0].signals;
  assert.ok(signals.fts > 0, 'FTS 信号应命中');
  assert.ok(signals.graph !== null && signals.graph > 0, '图谱信号应命中');
  assert.equal(signals.vector, null, '未开向量时不产生向量信号');
  assert.ok(Math.abs(signals.decay - 1) < 1e-3, 'decay 只表示纯时间衰减');
  assert.ok(Math.abs(signals.weight - 0.85 * 0.7) < 1e-3, 'weight 单独表示综合原子权重');
  // 分数单调递减
  for (let i = 1; i < result.hits.length; i++) {
    assert.ok(result.hits[i - 1].score >= result.hits[i].score);
  }
  // 退役状态不参与召回
  dbm.updateMemory(db, unrelated, { status: 'superseded' });
  const again = await recall.searchMemories(db, {
    query: '战术', sessionId: 's1', limit: 5, cfg: { rerank: false },
  });
  assert.ok(!again.hits.some((hit) => hit.id === unrelated));
  close();
});

test('searchMemories：可选向量通道（注入 embedder，不联网）', async () => {
  const { db, close } = freshDb();
  const vecA = [1, 0, 0, 0];
  const vecB = [0, 1, 0, 0];
  const a = addMemory(db, '张三喜欢滑雪', { sessionId: 's1' });
  const b = addMemory(db, '李四喜欢吃火锅', { sessionId: 's1' });
  dbm.updateMemory(db, a, { vector: llm.toBlob(vecA) });
  dbm.updateMemory(db, b, { vector: llm.toBlob(vecB) });

  const result = await recall.searchMemories(db, {
    query: '随便问问',
    cfg: { embedding: 'query', recallTopK: 3, rerank: false },
    sessionId: 's1',
    limit: 3,
    embedder: async () => vecA,
  });
  assert.ok(result.diagnostics.embedding === 'query');
  const hit = result.hits.find((item) => item.id === a);
  assert.ok(hit, '向量相近的记忆应被召回');
  assert.ok(hit.signals.vector > 0.9, `vector=${hit.signals.vector}`);
  close();
});

test('searchMemories：图谱路能召回关键词不命中的邻居记忆，分数不饱和', async () => {
  const { db, close } = freshDb();
  const direct = addMemory(db, '张三约我周六去滑雪场', { importance: 0.7, sessionId: 's5' });
  const linked = addMemory(db, '那家雪场的初级道教练很靠谱', { importance: 0.6, sessionId: 's5' });
  const bridge = addMemory(db, '桥接节点记录', { importance: 0.9, sessionId: 's5' });
  const far = addMemory(db, '3D 位置 NaN 根因是 home 坐标', { importance: 0.9, sessionId: 's5' });
  graph.upsertEntities(db, {
    memoryId: direct,
    content: '张三约我周六去滑雪场',
    entities: [{ type: 'person', value: '张三' }, { type: 'topic', value: '滑雪场' }],
    sessionId: 's5',
  });
  graph.upsertEntities(db, {
    memoryId: linked,
    content: '那家雪场的初级道教练很靠谱',
    entities: [{ type: 'topic', value: '滑雪场' }],
    sessionId: 's5',
  });
  // 桥接记忆同时连接查询主题与遥远的 3D 主题；远端记忆本身只挂在 3D 节点上。
  graph.upsertEntities(db, {
    memoryId: bridge,
    content: '桥接记录',
    entities: [{ type: 'topic', value: '滑雪场' }, { type: 'topic', value: '3D渲染' }],
    relationEdges: [{ source: 'topic:滑雪场', target: 'topic:3D渲染', relationType: 'related' }],
    sessionId: 's5',
  });
  graph.upsertEntities(db, {
    memoryId: far,
    content: '3D 位置 NaN 根因是 home 坐标',
    entities: [{ type: 'topic', value: '3D渲染' }],
    sessionId: 's5',
  });

  const result = await recall.searchMemories(db, {
    query: '滑雪场', cfg: { rerank: false }, sessionId: 's5', limit: 5,
  });
  const linkedHit = result.hits.find((hit) => hit.id === linked);
  assert.ok(linkedHit, '图谱路应召回关键词未命中的邻居记忆');
  assert.equal(linkedHit.signals.fts, null, '该记忆的词面确实没有命中「滑雪场」');
  assert.ok(linkedHit.signals.graph > 0, '图谱路应给出证据');
  assert.equal(result.hits[0].id, direct, '直接命中关键词的记忆仍排第一');
  assert.ok(!result.hits.some(hit => hit.id === far), '只有远端扩散节点的无关记忆不得进池');
  for (const hit of result.hits) {
    assert.ok(hit.score > 0 && hit.score <= 1, `分数应在 (0,1]，实际 ${hit.score}`);
    assert.ok(hit.score < 1, '最终分不应饱和到 1');
    if (hit.signals.graph !== null) assert.ok(hit.signals.graph < 1, '图谱结构信号不应被池内归一化顶满');
    if (hit.signals.ppr !== null) assert.ok(hit.signals.ppr < 1, 'PPR 应保留绝对概率而非池内第一名满分');
  }
  close();
});

// ── 4. 图谱 upsert + PPR ────────────────────────────────

test('graph：upsertEntities 写节点/边/条目，PPR 与邻居记忆可用', () => {
  const { db, close } = freshDb();
  const memoryId = addMemory(db, '张三明天去滑雪场团建', { importance: 0.8 });

  const written = graph.upsertEntities(db, {
    memoryId,
    content: '张三明天去滑雪场团建',
    sessionId: 's1',
    personaId: 'p1',
    entities: [{ type: 'person', value: '张三' }, { type: 'topic', value: '滑雪场' }, '团建'],
    relationEdges: [
      { source: 'person:张三', target: 'topic:滑雪场', relationType: 'mentioned_in', confidence: 0.9 },
      { source: 'topic:团建', target: 'topic:滑雪场', relationType: 'describes', confidence: 0.8 },
    ],
  });

  assert.equal(written.nodeIds.size, 4, '3 个实体 + 1 个 fact 节点');
  assert.equal(written.edgeIds.size, 2);
  assert.equal(written.entries.length, written.nodeIds.size + written.edgeIds.size);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get().c >= 4);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM graph_entries_fts').get().c >= 4, '条目 FTS 应写入');

  // 幂等：同一记忆重写不新增节点
  const again = graph.upsertEntities(db, {
    memoryId,
    content: '张三明天去滑雪场团建',
    sessionId: 's1',
    entities: [{ type: 'person', value: '张三' }, { type: 'topic', value: '滑雪场' }, '团建'],
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get().c, 4);
  assert.equal(again.nodeIds.size, 4);

  const seed = written.nodeIds.get('person:张三');
  const hub = written.nodeIds.get('topic:滑雪场');
  const far = written.nodeIds.get('topic:团建');
  const ppr = graph.personalizedPageRank(db, [seed]);
  assert.ok(ppr.size >= 3, 'PPR 应覆盖种子、邻居与二跳节点');
  assert.ok(ppr.get(seed) > 0, '种子节点必须有分数');
  assert.ok(ppr.get(hub) > ppr.get(far), '直线相连的节点应比二跳节点分数高');
  const total = [...ppr.values()].reduce((sum, score) => sum + score, 0);
  assert.ok(Math.abs(total - 1) < 1e-6, `PPR 应归一化，total=${total}`);
  // 空种子安全返回空 Map
  assert.equal(graph.personalizedPageRank(db, [], {}).size, 0);

  const neighbours = graph.neighbourMemoryIds(db, [seed], { hops: 1 });
  assert.ok(neighbours.some((item) => item.memoryId === memoryId));
  assert.equal(neighbours[0].hop, 1);
  assert.ok(neighbours[0].score > 0 && neighbours[0].score <= 1);

  // 快照字段与 upstream graph_store_snapshot.py 对齐
  const snapshot = graph.graphSnapshot(db, { limit: 50 });
  assert.ok(snapshot.nodes.length >= 4);
  for (const key of ['id', 'key', 'type', 'label', 'canonical_value', 'entry_count', 'memory_count', 'degree', 'weight']) {
    assert.ok(key in snapshot.nodes[0], `节点缺字段 ${key}`);
  }
  assert.ok('value' in snapshot.nodes[0], '额外提供 value 别名');
  for (const key of ['id', 'key', 'source', 'target', 'relation_type', 'memory_id', 'weight', 'confidence', 'status']) {
    assert.ok(key in snapshot.edges[0], `边缺字段 ${key}`);
  }
  for (const key of ['id', 'memory_id', 'entry_type', 'relation_type', 'content', 'node_ids']) {
    assert.ok(key in snapshot.entries[0], `条目缺字段 ${key}`);
  }

  // 删除记忆的图谱痕迹
  graph.deleteMemoryGraph(db, memoryId);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM graph_edges').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM graph_entries').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get().c, 0, '孤立节点应被清理');
  close();
});

test('graph：canonicalize 与 node_key 口径（同 upstream entity_resolver）', () => {
  assert.equal(graph.canonicalize('  张三， '), '张三');
  assert.equal(graph.canonicalize('Ski Resort'), 'ski resort');
  assert.equal(graph.canonicalize(''), '');
  assert.equal(graph.makeNodeKey('Person', '张三'), 'person:张三');
  assert.deepEqual(graph.dedupePreserveOrder(['张三', '张三 ', '李四']), ['张三', '李四']);
});

// ── 5. decay sweep ──────────────────────────────────────

test('decay：sweep 按权重迁移 active/dormant/expired 并写 patrol_log', () => {
  const { db, close } = freshDb();
  const fresh = addMemory(db, '最近的高价值记忆', { importance: 0.9, daysOld: 0 });
  const middle = addMemory(db, '中等衰减的记忆', { importance: 0.3, daysOld: 3.5 });
  const stale = addMemory(db, '非常老的记忆', { importance: 0.2, daysOld: 200 });
  const dormantRow = addMemory(db, '已是休眠态但刚被访问', { importance: 0.9, daysOld: 0, status: 'dormant' });

  const inspected = decay.inspect(db, {});
  const byId = new Map(inspected.map((row) => [row.id, row]));
  assert.equal(byId.get(fresh).nextStatus, 'active');
  assert.equal(byId.get(middle).nextStatus, 'dormant');
  assert.equal(byId.get(stale).nextStatus, 'expired');
  assert.equal(byId.get(dormantRow).nextStatus, 'active');

  const result = decay.sweep(db, {});
  assert.equal(result.scanned, 4);
  assert.equal(result.dormant, 1);
  assert.equal(result.expired, 1);
  assert.equal(result.reactivated, 1);
  assert.equal(result.unchanged, 1);
  assert.equal(dbm.getMemory(db, middle).status, 'dormant');
  assert.equal(dbm.getMemory(db, stale).status, 'expired');
  assert.equal(dbm.getMemory(db, dormantRow).status, 'active');
  assert.equal(dbm.getMemory(db, fresh).status, 'active');

  const patrol = db.prepare("SELECT kind, detail FROM patrol_log WHERE kind = 'decay_sweep'").all();
  assert.equal(patrol.length, 1);
  const detail = JSON.parse(patrol[0].detail);
  assert.equal(detail.scanned, 4);

  // 幂等：再跑一次不应重复迁移
  const second = decay.sweep(db, {});
  assert.equal(second.dormant, 0);
  assert.equal(second.expired, 0);
  assert.equal(second.reactivated, 0);
  close();
});

test('decay：reinforce 提升 importance/计数并把 expired 拉回 active', () => {
  const { db, close } = freshDb();
  const stale = addMemory(db, '非常老的记忆', { importance: 0.2, daysOld: 200 });
  decay.sweep(db, {});
  assert.equal(dbm.getMemory(db, stale).status, 'expired');

  const updated = decay.reinforce(db, [stale, stale, 99999], { reinforcementBoost: 0.18 });
  assert.equal(updated, 1, '不存在的 id 与重复 id 应被忽略');
  const row = dbm.getMemory(db, stale);
  assert.equal(row.status, 'active', '命中强化应把 expired 拉回 active');
  assert.equal(row.reinforced_count, 1);
  assert.ok(row.importance > 0.2 && row.importance <= 1);
  assert.ok(row.last_reinforced_at >= row.created_at);

  // 反复强化 importance 收敛到 1，不越界
  for (let i = 0; i < 50; i++) decay.reinforce(db, [stale], { reinforcementBoost: 0.5 });
  assert.ok(dbm.getMemory(db, stale).importance <= 1);
  close();
});

// ── 6. consolidate ──────────────────────────────────────

test('consolidate：近重复合并保留高 importance、旧条标 superseded', () => {
  const { db, close } = freshDb();
  const keeperCandidate = addMemory(db, '张三喜欢滑雪，周末常去崇礼的雪场', {
    importance: 0.7, sessionId: 's2', atomType: 'preference', entities: ['张三'], daysOld: 10,
  });
  const loser = addMemory(db, '张三喜欢滑雪，周末常去崇礼的雪场', {
    importance: 0.4, sessionId: 's2', atomType: 'preference', entities: ['张三'], daysOld: 9,
  });

  const result = consolidateModule.consolidate(db, { dedupeCosine: 0.92, mergeCosine: 0.88 });
  assert.equal(result.merged, 1);
  assert.equal(result.scanned, 2);

  const keeperRow = dbm.getMemory(db, keeperCandidate);
  const loserRow = dbm.getMemory(db, loser);
  assert.equal(keeperRow.status, 'active', '高 importance 的一条应保留');
  assert.equal(loserRow.status, 'superseded');
  assert.equal(loserRow.merged_into, keeperCandidate, 'merged_into 应指向保留者');
  assert.equal(loserRow.meta.superseded_by, keeperCandidate);
  assert.equal(loserRow.meta.supersede_reason, 'near_duplicate');
  assert.ok(Array.isArray(keeperRow.meta.merged_from) && keeperRow.meta.merged_from.length === 1);
  assert.equal(keeperRow.importance, 0.7);

  const patrol = db.prepare("SELECT detail FROM patrol_log WHERE kind = 'consolidate'").all();
  assert.equal(patrol.length, 1);
  assert.equal(JSON.parse(patrol[0].detail).merged, 1);
  close();
});

test('consolidate：矛盾检测让旧记忆 superseded 并留 superseded_by，同实体补语义边', () => {
  const { db, close } = freshDb();
  const oldLike = addMemory(db, '张三喜欢滑雪', {
    importance: 0.6, sessionId: 's3', atomType: 'preference', entities: ['张三'], daysOld: 20,
  });
  const newDislike = addMemory(db, '张三讨厌滑雪', {
    importance: 0.7, sessionId: 's3', atomType: 'preference', entities: ['张三'], daysOld: 1,
  });
  // 时间点冲突：除数字外完全相同 + 有时间量词 → 数值矛盾
  const threeOClock = addMemory(db, '明天下午3点在会议室A开会', {
    importance: 0.6, sessionId: 's3', atomType: 'planned', entities: ['会议室A'], daysOld: 6,
  });
  const fourOClock = addMemory(db, '明天下午4点在会议室A开会', {
    importance: 0.6, sessionId: 's3', atomType: 'planned', entities: ['会议室A'], daysOld: 1,
  });
  // 这两个共享实体「王五」但不重复也不矛盾 → 只补一条语义边
  const wangA = addMemory(db, '王五负责周末的班车安排', {
    importance: 0.5, sessionId: 's3', atomType: 'factual', entities: ['王五'], daysOld: 6,
  });
  const wangB = addMemory(db, '王五上个月完成了场地布置', {
    importance: 0.5, sessionId: 's3', atomType: 'factual', entities: ['王五'], daysOld: 5,
  });

  const verdict = consolidateModule.detectContradiction(dbm.getMemory(db, oldLike), dbm.getMemory(db, newDislike));
  assert.equal(verdict.contradicts, true);
  assert.ok(String(verdict.reason).startsWith('polarity'));
  assert.equal(verdict.entity, '张三');
  const numericVerdict = consolidateModule.detectContradiction(
    dbm.getMemory(db, threeOClock),
    dbm.getMemory(db, fourOClock),
  );
  assert.equal(numericVerdict.contradicts, true);
  assert.equal(numericVerdict.reason, 'numeric');

  const result = consolidateModule.consolidate(db, {});
  assert.equal(result.merged, 0, '内容不同不应被判为重复');
  assert.equal(result.superseded, 2, '极性冲突 + 时间点冲突各淘汰一条旧记忆');
  assert.ok(result.edgesAdded >= 1, '同实体邻居应补语义边');

  const oldRow = dbm.getMemory(db, oldLike);
  const newRow = dbm.getMemory(db, newDislike);
  assert.equal(oldRow.status, 'superseded', '旧的取值应被标 superseded');
  assert.equal(oldRow.meta.superseded_by, newDislike);
  assert.equal(newRow.status, 'active', '新的取值保留 active（新旧并存）');
  assert.equal(dbm.getMemory(db, threeOClock).status, 'superseded');
  assert.equal(dbm.getMemory(db, threeOClock).meta.superseded_by, fourOClock);
  assert.equal(dbm.getMemory(db, fourOClock).status, 'active');
  assert.equal(dbm.getMemory(db, wangA).status, 'active');
  assert.equal(dbm.getMemory(db, wangB).status, 'active');

  const edges = db.prepare("SELECT relation_type, metadata FROM graph_edges WHERE relation_type = 'same_entity'").all();
  assert.ok(edges.length >= 1);
  const metadata = JSON.parse(edges[0].metadata);
  assert.equal(metadata.kind, 'consolidate');
  assert.ok(typeof metadata.entity === 'string' && metadata.entity.length > 0);
  // 模拟历史库里同一语义边属于另一条记忆：重复整理也不能再补一条。
  db.prepare("UPDATE graph_edges SET edge_key = 'legacy:other-memory', source_memory_id = ? WHERE relation_type = 'same_entity'").run(wangB);
  const repeated = consolidateModule.consolidate(db, {});
  assert.equal(repeated.edgesAdded, 0, '相同事实节点与关系不得跨记忆重复加边');
  close();
});

test('consolidate：序号差异不算矛盾（数值冲突需要量词/时间语境）', () => {
  const { db, close } = freshDb();
  addMemory(db, '张三负责的工单第1条已经全部处理完了', {
    importance: 0.5, sessionId: 's4', atomType: 'factual', entities: ['张三'], daysOld: 5,
  });
  addMemory(db, '张三负责的工单第2条已经全部处理完了', {
    importance: 0.5, sessionId: 's4', atomType: 'factual', entities: ['张三'], daysOld: 4,
  });
  const result = consolidateModule.consolidate(db, {});
  assert.equal(result.superseded, 0, '序号差异不是事实冲突');
  assert.equal(result.details.contradictions.length, 0);
  close();
});

// ── 7. extract ──────────────────────────────────────────

test('prompts：抽取模板填充与注入块构造', () => {
  const built = prompts.buildExtractionPrompt({
    persona: '你是一只活泼的猫娘',
    recentTurns: '[张三 | ID: 1 | 2026-01-01 10:00:00] 明天去滑雪场',
    existing: ['张三喜欢滑雪'],
    kind: 'group',
  });
  assert.ok(built.system.includes('你的人格设定'));
  assert.ok(built.system.includes('你是一只活泼的猫娘'));
  assert.ok(built.user.includes('# 对话历史'));
  assert.ok(built.user.includes('明天去滑雪场'));
  assert.ok(built.user.includes('已有相关记忆'));
  assert.ok(!built.user.includes('{conversation}'), '占位符应被替换');
  assert.ok(!built.user.includes('群聊'), '兼容传入 kind=group 时也必须使用单用户对话模板');
  assert.equal(prompts.PROMPT_REGISTRY.group_chat_prompt, undefined);
  assert.equal(prompts.BUILTIN_PROMPTS.group_chat_prompt, undefined);
  assert.equal(prompts.PROMPT_REGISTRY.private_chat_prompt.name, '对话记忆总结 Prompt');

  assert.equal(prompts.buildInjectionBlock([]), '');
  const block = prompts.buildInjectionBlock([{ content: '张三喜欢滑雪', meta: { importance: 0.8 } }]);
  assert.ok(block.startsWith(prompts.MEMORY_INJECTION_HEADER_TAG));
  assert.ok(block.includes('张三喜欢滑雪'));
  assert.ok(block.endsWith(prompts.MEMORY_INJECTION_FOOTER_TAG));
  assert.equal(prompts.fillTemplate('a{ x }b', {}), 'a{ x }b');
  assert.equal(prompts.fillTemplate('a{x}b', { x: 1 }), 'a1b');
});

test('extract：规则分类与 TTL 计算（同 upstream atom_classifier/memory_atom）', () => {
  const planned = extractModule.classifyAtom('明天下午3点开会讨论团建');
  assert.equal(planned.type, 'planned');
  assert.ok(planned.eventTime !== null, 'planned 原子应解析出事件时间');

  assert.equal(extractModule.classifyAtom('张三喜欢滑雪').type, 'preference');
  assert.equal(extractModule.classifyAtom('李四是我的同事').type, 'relational');
  assert.equal(extractModule.classifyAtom('公司位于海淀区').type, 'factual');
  assert.equal(extractModule.classifyAtom('随便写点什么').type, 'unknown');

  const episodic = extractModule.computeTtl('episodic', 0.5, 0);
  assert.equal(episodic.decayType, 'exponential');
  const plannedTtl = extractModule.computeTtl('planned', 1, 0, nowSec() + 3 * 86400);
  assert.ok(plannedTtl.ttlDays > 2, 'planned 原子应把事件时间顺延进 TTL');
  const reinforced = extractModule.computeTtl('episodic', 0.5, 4);
  assert.ok(reinforced.ttlDays > episodic.ttlDays, '强化次数应放大 TTL');
});

test('extract：消息不足触发阈值时跳过，force 可绕过', async () => {
  const { db, close } = freshDb();
  addMessage(db, 's-trigger', 'user', '我们明天去滑雪场吧');
  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 6 },
    llm: fakeLlm(async () => ({ value: { summary: '不该被调用' } })),
  });
  const skipped = await extractor.run('s-trigger');
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'below-trigger');
  assert.equal(skipped.messages, 1);
  assert.equal(dbm.pendingMessages(db, 's-trigger').length, 1);

  const missing = await extractor.run('');
  assert.equal(missing.reason, 'missing-session');
  const none = await extractor.run('s-nothing');
  assert.equal(none.reason, 'no-pending');
  close();
});

test('extract：LLM 失败不崩、消息保持未抽取、write_ops 记 failed', async () => {
  const { db, close } = freshDb();
  addMessage(db, 's-fail', 'user', '我们明天去滑雪场团建吧');
  addMessage(db, 's-fail', 'assistant', '好的，明天滑雪场见');
  addMessage(db, 's-fail', 'user', '记得带装备');

  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 2, extractTimeoutMs: 2000 },
    llm: fakeLlm(async () => { throw new Error('network down'); }),
  });

  const result = await extractor.run('s-fail');
  assert.equal(result.skipped, false);
  assert.equal(result.failed, true);
  assert.equal(result.aborted, false);
  assert.equal(result.created, 0);
  assert.equal(result.merged, 0);
  assert.deepEqual(result.ids, []);
  assert.match(result.error, /network down/);
  assert.equal(result.retryable, true);

  assert.equal(dbm.countMemories(db), 0, '失败不应写入记忆');
  assert.equal(dbm.pendingMessages(db, 's-fail').length, 3, '消息应保持未抽取以便下轮重试');

  const op = db.prepare('SELECT * FROM write_ops ORDER BY id DESC LIMIT 1').get();
  assert.equal(op.op_type, 'extract');
  assert.equal(op.status, 'failed');
  assert.match(op.error, /network down/);
  assert.equal(op.retry_count, 1);
  close();
});

test('extract：LLM 恢复后重试成功，落库 + 图谱 + 游标推进', async () => {
  const { db, close } = freshDb();
  for (let i = 0; i < 6; i++) {
    addMessage(db, 's-ok', i % 2 ? 'assistant' : 'user', i % 2 ? `好的，明天滑雪场见 ${i}` : `我们明天去滑雪场团建吧 ${i}`, {
      senderId: 'u1',
      senderName: '张三',
      offset: i,
    });
  }

  let attempt = 0;
  let lastMessages = null;
  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 6, llmModel: 'fake', llmBaseUrl: 'http://127.0.0.1:1/v1' },
    llm: fakeLlm(async ({ messages }) => {
      attempt += 1;
      lastMessages = messages;
      if (attempt === 1) throw new Error('429 rate limited');
      return {
        value: {
          summary: '张三约我明天去滑雪场团建，我确认了时间',
          topics: ['团建', '滑雪'],
          key_facts: ['张三约我明天去滑雪场团建', '团建地点是滑雪场'],
          participants: ['张三'],
          sentiment: 'positive',
          importance: 0.8,
        },
      };
    }),
  });

  const first = await extractor.run('s-ok');
  assert.equal(first.failed, true);
  assert.equal(dbm.pendingMessages(db, 's-ok').length, 6);

  const second = await extractor.run('s-ok');
  assert.equal(second.skipped, false);
  assert.equal(second.created, 2, '两条 key_facts 各生成一个原子');
  assert.equal(second.atoms, 2);
  assert.equal(dbm.pendingMessages(db, 's-ok').length, 0, '成功后游标推进');

  // prompt 用了抽取模板（system=基础记忆提示词，user=对话历史）
  assert.equal(lastMessages.length, 2);
  assert.equal(lastMessages[0].role, 'system');
  assert.ok(lastMessages[0].content.includes('你正在总结对话记忆'));
  assert.equal(lastMessages[1].role, 'user');
  assert.ok(lastMessages[1].content.includes('我们明天去滑雪场团建吧 0'));
  assert.ok(lastMessages[1].content.includes('[Bot: 张三'));

  // 记忆字段：原子类型 / TTL / 衰减曲线 / 元数据
  const rows = db.prepare('SELECT * FROM memories ORDER BY id').all().map((row) => dbm.hydrate(row));
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(['planned', 'factual', 'episodic', 'preference', 'relational', 'unknown'].includes(row.atom_type));
    assert.ok(row.base_ttl_days >= 1);
    assert.ok(['exponential', 'linear', 'step'].includes(row.decay_type));
    assert.equal(row.session_id, 's-ok');
    assert.equal(row.meta.interaction_type, 'private_chat');
    assert.equal(row.meta.summary_schema_version, 'v2');
    assert.equal(row.meta.source, 'auto');
    assert.ok(row.content_tokens.length > 0, 'content_tokens 应写入 FTS 语料');
  }

  // FTS 可检索
  const hits = dbm.searchFts(db, toFtsQuery(tokenizeQuery('滑雪场')), 10);
  assert.ok(hits.length >= 1);

  // 图谱写入
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM graph_nodes').get().c >= 2);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM graph_entries').get().c >= 2);

  // write_ops 审计：失败 1 条 + 成功 1 条
  const ops = db.prepare('SELECT status FROM write_ops ORDER BY id').all().map((row) => row.status);
  assert.deepEqual(ops, ['failed', 'done']);
  close();
});

test('extract：超时与取消都不会崩溃，且不推进游标', async () => {
  const { db, close } = freshDb();
  addMessage(db, 's-abort', 'user', '一条待抽取的消息');
  addMessage(db, 's-abort', 'user', '另一条待抽取的消息');

  const controller = new AbortController();
  controller.abort();
  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 2 },
    llm: fakeLlm(async () => ({ value: { summary: '不会走到这里' } })),
  });
  const aborted = await extractor.run('s-abort', { signal: controller.signal });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.created, 0);
  assert.equal(dbm.pendingMessages(db, 's-abort').length, 2);

  // 超时路径：fake 客户端始终不返回 → cfg.extractTimeoutMs 触发中止
  const slowLlm = {
    resolveKey: async () => 'test-key',
    chatJson: ({ signal }) => new Promise((resolve, reject) => {
      const fail = () => reject(Object.assign(new Error('aborted by timeout'), { name: 'AbortError' }));
      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener('abort', fail, { once: true });
    }),
  };
  const slow = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 2, extractTimeoutMs: 20 },
    llm: slowLlm,
  });
  const timedOut = await slow.run('s-abort');
  assert.equal(timedOut.failed || timedOut.aborted, true);
  assert.equal(dbm.pendingMessages(db, 's-abort').length, 2, '超时也不应推进游标');
  close();
});

test('extract：extractText 手动记忆落库（不涉及消息游标）', async () => {
  const { db, close } = freshDb();
  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { llmModel: 'fake' },
    llm: fakeLlm(async () => ({
      value: {
        summary: '王五喜欢喝美式咖啡',
        topics: ['咖啡'],
        key_facts: ['王五喜欢喝美式咖啡'],
        sentiment: 'neutral',
        importance: 0.6,
      },
    })),
  });

  const result = await extractor.extractText('王五说他只喝美式咖啡', { sessionId: 'manual-1' });
  assert.equal(result.skipped, false);
  assert.equal(result.created, 1);
  const row = dbm.getMemory(db, result.ids[0]);
  assert.equal(row.atom_type, 'preference');
  assert.equal(row.session_id, 'manual-1');
  assert.equal(row.meta.source, 'manual');
  assert.equal(dbm.pendingMessages(db, 'manual-1').length, 0);

  const empty = await extractor.extractText('   ');
  assert.equal(empty.reason, 'empty-text');
  close();
});

// ── 8. rerank 精排通道 ──────────────────────────────────

/** 造 3 条同一查询的相关记忆，返回 id（供 rerank 用例复用）。 */
function seedRecallSet(db, sessionId) {
  const a = addMemory(db, '张三约我周六去滑雪场团建', { importance: 0.8, sessionId });
  const b = addMemory(db, '滑雪场的初级道教练很靠谱', { importance: 0.6, sessionId });
  const c = addMemory(db, '滑雪场附近的装备店可以租雪板', { importance: 0.4, sessionId });
  return { a, b, c };
}

test('rerank：注入 reranker 后重排生效，signals/ranks/diagnostics 齐全', async () => {
  const { db, close } = freshDb();
  seedRecallSet(db, 'r1');

  const base = await recall.searchMemories(db, {
    query: '滑雪场', cfg: { rerank: false }, sessionId: 'r1', limit: 5,
  });
  assert.ok(base.hits.length >= 3, '至少三条候选');
  assert.equal(base.diagnostics.rerank.used, false);
  assert.equal(base.diagnostics.rerank.error, 'disabled');
  for (const hit of base.hits) assert.equal(hit.signals.rerank, undefined);

  const lastId = base.hits[base.hits.length - 1].id;
  const seen = [];
  const reranked = await recall.searchMemories(db, {
    query: '滑雪场',
    cfg: {},
    sessionId: 'r1',
    limit: 5,
    reranker: async ({ query, documents, topN }) => {
      seen.push({ query, count: documents.length, topN });
      // 故意把最后一条候选判为最相关 → 必须真的重排，而不是只加字段
      return documents.map((doc, index) => ({ index, score: index === documents.length - 1 ? 0.95 : 0.1 }));
    },
  });

  assert.equal(seen.length, 1, 'reranker 应被调用一次');
  assert.equal(seen[0].query, '滑雪场');
  assert.equal(seen[0].count, base.hits.length);
  assert.equal(seen[0].topN, base.hits.length);

  assert.equal(reranked.diagnostics.rerank.used, true);
  assert.equal(reranked.diagnostics.rerank.candidates, base.hits.length);
  assert.ok(reranked.diagnostics.rerank.ms >= 0);
  assert.match(reranked.diagnostics.rerank.model, /reranker/);
  assert.equal(reranked.hits[0].id, lastId, '被 rerank 判为最相关的候选应升到第一');
  const top = reranked.hits[0];
  assert.equal(top.signals.rerank, 0.95);
  assert.equal(top.ranks.rerank, 0);
  for (const hit of reranked.hits) {
    assert.ok('rerank' in hit.signals, '每个命中都应带 signals.rerank');
    assert.ok(hit.score > 0 && hit.score <= 1, `最终分应在 (0,1]，实际 ${hit.score}`);
  }
  // 融合分高的那条虽然被 rerank 压低，但仍高于其它 0.1 的候选（排序合理）
  const second = reranked.hits[1];
  assert.ok(second.score < top.score);
  close();
});

test('rerank：抛错/超时/无能力/关闭时 fail-open，顺序与不注入一致', async () => {
  const { db, close } = freshDb();
  seedRecallSet(db, 'r2');

  const base = await recall.searchMemories(db, {
    query: '滑雪场', cfg: { rerank: false }, sessionId: 'r2', limit: 5,
  });
  const baseOrder = base.hits.map((hit) => hit.id);
  const baseScores = base.hits.map((hit) => hit.score);
  assert.ok(baseOrder.length >= 3);

  // 1) reranker 抛错
  const thrown = await recall.searchMemories(db, {
    query: '滑雪场', cfg: {}, sessionId: 'r2', limit: 5,
    reranker: async () => { throw new Error('rerank gateway 500'); },
  });
  assert.deepEqual(thrown.hits.map((hit) => hit.id), baseOrder, 'fail-open 必须保持融合顺序');
  // 分数只会因时间片（recency）有浮点级抖动，语义上必须一致
  assert.equal(thrown.hits.length, baseScores.length);
  thrown.hits.forEach((hit, index) => {
    assert.ok(Math.abs(hit.score - baseScores[index]) < 1e-9, `fail-open 不得改动分数：${hit.score} vs ${baseScores[index]}`);
  });
  assert.equal(thrown.diagnostics.rerank.used, false);
  assert.match(thrown.diagnostics.rerank.error, /rerank gateway 500/);
  for (const hit of thrown.hits) assert.equal(hit.signals.rerank, undefined, '失败时不改动已有字段');

  // 2) LLM 客户端没有 rerank 能力（不注入 reranker）→ 直接降级，不联网
  const noAbility = await recall.searchMemories(db, {
    query: '滑雪场', cfg: {}, sessionId: 'r2', limit: 5, llm: {},
  });
  assert.deepEqual(noAbility.hits.map((hit) => hit.id), baseOrder);
  assert.equal(noAbility.diagnostics.rerank.used, false);
  assert.match(noAbility.diagnostics.rerank.error, /不可用/);

  // 3) 超时：reranker 永不返回 → 按 cfg.rerankTimeoutMs 放弃
  const timedOut = await recall.searchMemories(db, {
    query: '滑雪场', cfg: { rerankTimeoutMs: 60 }, sessionId: 'r2', limit: 5,
    reranker: () => new Promise(() => {}),
  });
  assert.deepEqual(timedOut.hits.map((hit) => hit.id), baseOrder);
  assert.equal(timedOut.diagnostics.rerank.used, false);
  assert.match(timedOut.diagnostics.rerank.error, /timeout/);

  // 4) 关闭时不调用 reranker
  let called = 0;
  const disabled = await recall.searchMemories(db, {
    query: '滑雪场', cfg: { rerank: false }, sessionId: 'r2', limit: 5,
    reranker: async ({ documents }) => {
      called += 1;
      return documents.map((doc, index) => ({ index, score: 1 }));
    },
  });
  assert.equal(called, 0);
  assert.equal(disabled.diagnostics.rerank.used, false);
  assert.deepEqual(disabled.hits.map((hit) => hit.id), baseOrder);
  close();
});

test('rerank：走 llm.rerank 原生通道（校验入参），无 key 时直接降级', async () => {
  const { db, close } = freshDb();
  seedRecallSet(db, 'r3');

  // 注入带 rerank 的 llm 客户端：验证 baseUrl/model/apiKey/topN/documents 透传，不联网
  const calls = [];
  const llmWithRerank = {
    resolveKey: async () => 'rerank-key',
    rerank: async (args) => {
      calls.push(args);
      return args.documents.map((doc, index) => ({ index, score: 1 - index * 0.1 }));
    },
  };
  const cfg = {
    rerankBaseUrl: 'http://rerank.local/v1',
    rerankModel: 'fake-reranker-v9',
    rerankApiKeyRef: 'LM_RERANK_KEY',
    rerankTopN: 2,
  };
  const native = await recall.searchMemories(db, {
    query: '滑雪场', cfg, sessionId: 'r3', limit: 5, llm: llmWithRerank,
  });
  assert.equal(calls.length, 1, 'llm.rerank 应被调用一次');
  assert.equal(calls[0].baseUrl, 'http://rerank.local/v1');
  assert.equal(calls[0].model, 'fake-reranker-v9');
  assert.equal(calls[0].apiKey, 'rerank-key');
  assert.equal(calls[0].query, '滑雪场');
  assert.equal(calls[0].topN, 2, 'topN 应取 cfg.rerankTopN');
  assert.equal(calls[0].documents.length, native.diagnostics.rerank.candidates);
  assert.equal(native.diagnostics.rerank.used, true);
  assert.equal(native.diagnostics.rerank.model, 'fake-reranker-v9');

  // 没有 key：不应调用 rerank，直接 fail-open 并记录原因
  let rerankCalls = 0;
  const noKey = await recall.searchMemories(db, {
    query: '滑雪场',
    cfg: { rerankApiKeyRef: 'LM_RERANK_KEY_MISSING' },
    sessionId: 'r3',
    limit: 5,
    llm: {
      resolveKey: async () => '',
      rerank: async () => { rerankCalls += 1; return []; },
    },
  });
  assert.equal(rerankCalls, 0, '没有 key 时不应发起 rerank 请求');
  assert.equal(noKey.diagnostics.rerank.used, false);
  assert.match(noKey.diagnostics.rerank.error, /API key/);
  close();
});

// ── 9. 记忆重写提炼（resummarize）────────────────────────

test('prompts：buildResummarizePrompt 填充占位并强调硬信息', () => {
  const built = prompts.buildResummarizePrompt({
    memory: {
      id: 42, content: '张三 2025-11-20 15:00 在 /opt/app 改 timeout=5000', atom_type: 'planned', importance: 0.8,
    },
    relatedContext: ['李四负责部署'],
    existing: ['张三喜欢滑雪'],
  });
  assert.equal(typeof built.system, 'string');
  assert.equal(typeof built.user, 'string');
  assert.ok(built.system.includes('硬信息'));
  assert.ok(built.system.includes('数字'));
  assert.ok(built.user.includes('记忆 ID: 42'));
  assert.ok(built.user.includes('/opt/app'), 'prompt 必须带上原记忆全文');
  assert.ok(built.user.includes('李四负责部署'), '相关上下文应注入');
  assert.ok(built.user.includes('张三喜欢滑雪'), '已有记忆应注入');
  assert.ok(built.user.includes('atom_type'));
  assert.ok(!/\{(memory_id|atom_type|importance|content_length|memory_content|related_context|existing_memories)\}/.test(built.user));
  assert.ok(prompts.RESUMMARIZE_ATOM_TYPES.includes('factual'));
  assert.equal(typeof prompts.RESUMMARIZE_SYSTEM_PROMPT, 'string');
});

test('resummarize：重写正文/重要性，刷新 tokens/TTL/meta 并写 write_ops', async () => {
  const { db, close } = freshDb();
  const original = '张三说他明天下午3点要去 /opt/app/config.yaml 里把 timeout 改成 5000，然后顺便提醒李四也一起过去，务必带上工牌';
  const id = addMemory(db, original, {
    importance: 0.6, atomType: 'planned', sessionId: 'rs1', entities: ['张三', '李四'],
  });
  const newContent = '张三要求明天15:00把 /opt/app/config.yaml 的 timeout 改成 5000，并提醒李四同行且带工牌';

  let promptSeen = null;
  const fake = {
    resolveKey: async () => 'test-key',
    chatJson: async ({ messages }) => {
      promptSeen = messages;
      return { value: { content: newContent, importance: 0.75, atom_type: 'planned' } };
    },
  };
  const result = await extractModule.resummarizeMemory({
    db, memoryId: id, cfg: { llmModel: 'fake' }, llm: fake,
  });

  assert.equal(result.ok, true);
  assert.equal(result.id, id);
  assert.equal(result.changed, true);
  assert.equal(result.embedded, false);
  assert.equal(promptSeen.length, 2);
  assert.equal(promptSeen[0].role, 'system');
  assert.ok(promptSeen[0].content.includes('硬信息'));
  assert.ok(promptSeen[1].content.includes('/opt/app/config.yaml'), 'prompt 里必须带原记忆');

  const after = dbm.getMemory(db, id);
  assert.equal(after.content, newContent);
  assert.equal(after.content_tokens, tokenizeForIndex(newContent), 'content_tokens 列应与新正文一致');
  assert.equal(after.importance, 0.75);
  assert.equal(after.atom_type, 'planned');
  assert.equal(after.decay_type, 'step', 'planned 原子应为 step 衰减');
  assert.ok(after.base_ttl_days > 0);
  assert.ok(after.meta.resummarized_at > 0);
  assert.equal(after.meta.resummarize_count, 1);
  assert.ok(after.meta.previous_content.startsWith('张三说'), 'meta 应留旧正文摘要');
  assert.equal(after.meta.previous_content_length, original.length);
  assert.equal(after.meta.previous_importance, 0.6);
  assert.equal(result.memory.content, newContent);

  // FTS 同步：新词可搜、旧词不可搜
  assert.ok(dbm.searchFts(db, toFtsQuery(tokenizeQuery('同行')), 10).some((hit) => hit.id === id));
  assert.ok(!dbm.searchFts(db, toFtsQuery(tokenizeQuery('务必')), 10).some((hit) => hit.id === id));

  const op = db.prepare("SELECT * FROM write_ops WHERE op_type='resummarize' ORDER BY id DESC LIMIT 1").get();
  assert.equal(op.status, 'done');
  assert.equal(op.step, 'committed');
  assert.equal(op.memory_id, id);
  // 图谱条目也换成新正文（旧正文条目被清掉）
  const graphContents = db.prepare('SELECT content FROM graph_entries').all().map((row) => row.content).join('\n');
  assert.ok(graphContents.includes(newContent), '图谱条目应反映新正文');
  assert.ok(!graphContents.includes('务必带上工牌'), '旧正文条目应被清理');
  close();
});

test('resummarize：坏 JSON / 抛错 / 记忆不存在 → ok:false 且记忆不变', async () => {
  const { db, close } = freshDb();
  const original = '李四的工位在 3 楼东侧，钥匙在前台';
  const id = addMemory(db, original, { importance: 0.5, sessionId: 'rs2' });
  const snapshot = dbm.getMemory(db, id);

  const badShape = await extractModule.resummarizeMemory({
    db,
    memoryId: id,
    cfg: {},
    llm: { resolveKey: async () => 'k', chatJson: async () => ({ value: { foo: 'bar' } }) },
  });
  assert.equal(badShape.ok, false);
  assert.equal(badShape.id, id);
  assert.match(badShape.error, /content/);

  const thrown = await extractModule.resummarizeMemory({
    db,
    memoryId: id,
    cfg: { extractTimeoutMs: 2000 },
    llm: { resolveKey: async () => 'k', chatJson: async () => { throw new Error('network down'); } },
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /network down/);

  const missing = await extractModule.resummarizeMemory({
    db,
    memoryId: 987654,
    cfg: {},
    llm: { resolveKey: async () => 'k', chatJson: async () => ({ value: { content: 'x' } }) },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.id, 987654);

  const after = dbm.getMemory(db, id);
  assert.equal(after.content, snapshot.content, '失败不得改动记忆正文');
  assert.equal(after.importance, snapshot.importance);
  assert.equal(after.content_tokens, snapshot.content_tokens);
  assert.equal(after.meta.resummarized_at, undefined);

  const ops = db.prepare("SELECT status FROM write_ops WHERE op_type='resummarize'").all();
  assert.equal(ops.length, 3, '每次失败都应留 write_ops 审计');
  assert.ok(ops.every((op) => op.status === 'failed'));
  close();
});

test('resummarize：content 超长会截断（≤2000 字）且标记 truncated', async () => {
  const { db, close } = freshDb();
  const id = addMemory(db, '王五负责的部署脚本在 /srv/deploy.sh', { importance: 0.5, sessionId: 'rs3' });
  const result = await extractModule.resummarizeMemory({
    db,
    memoryId: id,
    cfg: {},
    llm: {
      resolveKey: async () => 'k',
      chatJson: async () => ({ value: { content: `王五的部署脚本：${'细节'.repeat(1200)}` } }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  const row = dbm.getMemory(db, id);
  assert.ok(row.content.length <= 2000, `正文应被截断，实际 ${row.content.length}`);
  assert.ok(row.content.endsWith('…'));
  close();
});

// ── 10. 向量写入接线（cfg.embedding === 'full'）──────────

test('extract：embedding=full 时给每个新原子写向量并统计 embedded', async () => {
  const { db, close } = freshDb();
  for (let i = 0; i < 4; i++) {
    addMessage(db, 's-emb', i % 2 ? 'assistant' : 'user', `第 ${i} 条：我们明天去滑雪场团建`, { senderId: 'u1', senderName: '张三', offset: i });
  }
  const fake = fakeLlm(async () => ({
    value: {
      summary: '张三约我明天去滑雪场团建',
      topics: ['团建'],
      key_facts: ['张三约我明天去滑雪场团建', '李四最近在学吉他'],
      participants: ['张三'],
      sentiment: 'positive',
      importance: 0.7,
    },
  }));
  const embedder = async (text) => [String(text).length, 1, 2, 3];
  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 2, embedding: 'full' },
    llm: fake,
    embedder,
  });

  const result = await extractor.run('s-emb', { force: true });
  assert.equal(result.skipped, false);
  assert.equal(result.created, 2);
  assert.equal(result.embedded, 2, '两个原子都应写入向量');

  const rows = db.prepare('SELECT id, vector FROM memories WHERE session_id = ?').all('s-emb');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.vector && row.vector.byteLength > 0, 'memories.vector 应非空');
    assert.equal(llm.fromBlob(row.vector).length, 4);
  }
  close();
});

test('extract：embedding 失败不影响落库（embedded=0，vector 为空）', async () => {
  const { db, close } = freshDb();
  for (let i = 0; i < 2; i++) {
    addMessage(db, 's-emb-fail', 'user', `第 ${i} 条：李四喜欢喝美式咖啡`, { senderId: 'u2', senderName: '李四', offset: i });
  }
  const extractor = new extractModule.MemoryExtractor({
    db,
    cfg: { extractTriggerTurns: 2, embedding: 'full' },
    llm: fakeLlm(async () => ({
      value: {
        summary: '李四喜欢喝美式咖啡',
        topics: ['咖啡'],
        key_facts: ['李四喜欢喝美式咖啡'],
        sentiment: 'neutral',
        importance: 0.6,
      },
    })),
    embedder: async () => { throw new Error('embedding service down'); },
  });

  const result = await extractor.run('s-emb-fail', { force: true });
  assert.equal(result.skipped, false);
  assert.equal(result.created, 1, '向量失败不影响记忆落库');
  assert.equal(result.embedded, 0);
  const row = db.prepare('SELECT vector FROM memories WHERE session_id = ?').get('s-emb-fail');
  assert.equal(row.vector, null);
  assert.equal(dbm.pendingMessages(db, 's-emb-fail').length, 0, '抽取成功的游标仍应推进');
  close();
});

// ── 公开接口自检 ────────────────────────────────────────

test('模块导出齐全（require 即用，无 CPU/网络副作用）', () => {
  for (const [name, mod, expected] of [
    ['prompts', prompts, ['buildExtractionPrompt', 'buildInjectionBlock', 'buildMergePrompt', 'buildResummarizePrompt']],
    ['graph', graph, ['upsertEntities', 'personalizedPageRank', 'neighbourMemoryIds', 'graphSnapshot']],
    ['recall', recall, ['searchMemories', 'recordAccess', 'rrfFuse', 'applyRerank']],
    ['extract', extractModule, ['MemoryExtractor', 'classifyAtom', 'computeTtl', 'resummarizeMemory']],
    ['decay', decay, ['sweep', 'reinforce']],
    ['consolidate', consolidateModule, ['consolidate']],
  ]) {
    for (const key of expected) {
      assert.equal(typeof mod[key], 'function', `${name}.${key} 应是可调用函数`);
    }
  }
  assert.equal(typeof new extractModule.MemoryExtractor({ db: { prepare() {} } }).run, 'function');
  assert.equal(typeof recall.rerankEnabled({}), 'boolean');
});
