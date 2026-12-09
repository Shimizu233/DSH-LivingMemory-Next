'use strict';
// 测试一律离线：屏蔽向量/重排序通道，避免命中本机 secrets.json 里的真实 key
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';
/**
 * src/api.js（看板后端）单元测试。
 *
 * 用假 webServer（只收集注册项 + 模拟 exact/prefix 匹配）＋ 临时 SQLite 跑通：
 *   - 静态资产 200 / 404、MIME
 *   - /api/stats 结构、/api/memories 分页、详情/更新/删除
 *   - 目录穿越被拒（403/404）
 *   - 未知路由 404、方法不支持 405
 *   - 路由注册幂等 + dispose 注销
 *   - web/ 里没有残留的上游接口前缀
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const dbm = require('../dist/src/db');
const graph = require('../dist/src/graph');
const { resolveConfig } = require('../dist/src/config');
const { tokenizeForIndex } = require('../dist/src/jieba');
const api = require('../dist/src/api');

const BASE = '/livingmemory';

// ── 假 webServer ────────────────────────────────────────────

class FakeWebServer {
  constructor() {
    this.routes = [];
  }

  register(route) {
    if (this.routes.some((r) => r.kind === route.kind && r.path === route.path)) {
      throw new Error(`duplicate route ${route.kind} ${route.path}`);
    }
    this.routes.push(route);
    return () => {
      this.routes = this.routes.filter((r) => r !== route);
    };
  }

  /** 对齐宿主语义：exact 优先，其次最长 prefix（p 与 p/<任意> 命中）。 */
  match(rawUrl) {
    const pathname = rawUrl.split('?')[0];
    const exact = this.routes.find((r) => r.kind === 'exact' && r.path === pathname);
    if (exact) return exact;
    const prefixes = this.routes
      .filter((r) => r.kind === 'prefix' && (pathname === r.path || pathname.startsWith(`${r.path}/`)))
      .sort((a, b) => b.path.length - a.path.length);
    return prefixes[0] || null;
  }
}

function makeRes() {
  const chunks = [];
  return {
    statusCode: 0,
    headers: {},
    headersSent: false,
    ended: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
      this.headersSent = true;
      return this;
    },
    setHeader(key, value) {
      this.headers[String(key).toLowerCase()] = value;
    },
    getHeader(key) {
      return this.headers[String(key).toLowerCase()];
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.ended = true;
      return this;
    },
    get raw() {
      return Buffer.concat(chunks);
    },
    get text() {
      return Buffer.concat(chunks).toString('utf8');
    },
    get json() {
      return JSON.parse(this.text);
    },
  };
}

async function call(ws, method, url, body) {
  const route = ws.match(url);
  if (!route) return { status: 404, json: null, text: '', headers: {} };
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  const req = Readable.from(payload);
  req.url = url;
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await route.handler(req, res);
  return {
    status: res.statusCode,
    headers: res.headers,
    text: res.text,
    json: res.text ? safeJson(res.text) : null,
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ── 夹具 ────────────────────────────────────────────────────

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dashboard-'));
const dbHandle = dbm.openDb(path.join(tmpDir, 'memory.sqlite3'));
const cfg = resolveConfig({
  dataDir: tmpDir,
  dbPath: path.join(tmpDir, 'memory.sqlite3'),
  dashboard: true,
  dashboardBasePath: BASE,
});
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const ws = new FakeWebServer();

function seedMemory(overrides = {}) {
  const content = overrides.content || '用户喜欢在深夜写代码';
  return dbm.insertMemory(dbHandle.db, {
    atom_type: 'preference',
    content,
    content_tokens: tokenizeForIndex(content),
    entities: ['用户'],
    importance: 0.8,
    status: 'active',
    session_id: 'sess-1',
    ...overrides,
  });
}

function seedGraph(memoryId) {
  const now = new Date().toISOString();
  const nodeA = dbHandle.db.prepare(
    `INSERT INTO graph_nodes(node_key, node_type, node_value, canonical_value, metadata, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?)`,
  ).run('person:user', 'person', '用户', '用户', '{}', now, now);
  const nodeB = dbHandle.db.prepare(
    `INSERT INTO graph_nodes(node_key, node_type, node_value, canonical_value, metadata, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?)`,
  ).run('topic:night-coding', 'topic', '深夜写代码', '深夜写代码', '{}', now, now);
  const idA = Number(nodeA.lastInsertRowid);
  const idB = Number(nodeB.lastInsertRowid);
  const edge = dbHandle.db.prepare(
    `INSERT INTO graph_edges(edge_key, source_node_id, target_node_id, relation_type, source_memory_id,
       weight, confidence, status, metadata, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('edge:user-night', idA, idB, 'prefers', memoryId, 1.5, 0.9, 'active', '{}', now, now);
  const entry = dbHandle.db.prepare(
    `INSERT INTO graph_entries(entry_key, source_memory_id, session_id, entry_type, relation_type, content,
       metadata, edge_id, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run('entry:1', memoryId, 'sess-1', 'relation', 'prefers', '用户偏爱深夜写代码', '{}',
    Number(edge.lastInsertRowid), now, now);
  const entryId = Number(entry.lastInsertRowid);
  const link = dbHandle.db.prepare('INSERT INTO graph_entry_nodes(entry_id, node_id) VALUES(?,?)');
  link.run(entryId, idA);
  link.run(entryId, idB);
  return { nodeIds: [idA, idB], entryId };
}

const dispose = api.registerRoutes(ws, null, { db: dbHandle, cfg, logger });

let memoryIds = [];
let graphSeed = null;

test.before(() => {
  const first = seedMemory({ content: '用户喜欢在深夜写代码', importance: 0.9 });
  const second = seedMemory({
    content: '用户的猫叫团子',
    atom_type: 'factual',
    importance: 0.6,
    session_id: 'sess-2',
  });
  const third = seedMemory({
    content: '下周三要交迁移方案',
    atom_type: 'planned',
    importance: 0.5,
    status: 'dormant',
  });
  memoryIds = [first, second, third];
  graphSeed = seedGraph(first);
});

test.after(() => {
  try {
    if (typeof dispose === 'function') dispose();
  } catch {
    /* ignore */
  }
  try {
    dbHandle.close();
  } catch {
    /* ignore */
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── 注册 / 幂等 / dispose ───────────────────────────────────

test('registerRoutes 注册 prefix 路由且幂等', () => {
  assert.equal(typeof api.registerRoutes, 'function');
  assert.equal(typeof dispose, 'function');
  assert.equal(ws.routes.length, 1, '应当只注册一条 prefix 路由');
  assert.equal(ws.routes[0].kind, 'prefix');
  assert.equal(ws.routes[0].path, BASE);

  // 重复应用不应重复注册
  const again = api.registerRoutes(ws, null, { db: dbHandle, cfg, logger });
  assert.equal(ws.routes.length, 1);
  assert.equal(typeof again, 'function');
});

test('webServer 缺失时 registerRoutes 不抛错', () => {
  const noop = api.registerRoutes(undefined, null, { db: dbHandle, cfg, logger });
  assert.equal(typeof noop, 'function');
  noop();
});

// ── 静态资产 ────────────────────────────────────────────────

test('GET /livingmemory/ 返回看板首页', async () => {
  const res = await call(ws, 'GET', `${BASE}/`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /text\/html/);
  assert.match(res.text, /LivingMemory/);
  assert.equal(res.headers['cache-control'], 'no-cache');
});

test('GET /livingmemory 也能拿到首页', async () => {
  const res = await call(ws, 'GET', BASE);
  assert.equal(res.status, 200);
  assert.match(res.text, /<!DOCTYPE html>/i);
});

test('静态资产 MIME 正确', async () => {
  const js = await call(ws, 'GET', `${BASE}/assets/base.min.js`);
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type']), /javascript/);

  const css = await call(ws, 'GET', `${BASE}/assets/styles.min.css`);
  assert.equal(css.status, 200);
  assert.match(String(css.headers['content-type']), /text\/css/);

  const appJs = await call(ws, 'GET', `${BASE}/assets/app.min.js`);
  assert.equal(appJs.status, 200);
  assert.match(String(appJs.headers['content-type']), /javascript/);
});

test('不存在的静态资源返回 404', async () => {
  const res = await call(ws, 'GET', `${BASE}/nope-does-not-exist.js`);
  assert.equal(res.status, 404);
  assert.equal(res.json.ok, false);
});

test('目录穿越被拒绝', async () => {
  for (const url of [
    `${BASE}/../../etc/passwd`,
    `${BASE}/..%2f..%2fetc/passwd`,
    `${BASE}/assets/../../../../../../etc/passwd`,
    `${BASE}/%2e%2e/%2e%2e/windows/win.ini`,
  ]) {
    const res = await call(ws, 'GET', url);
    assert.ok([403, 404, 400].includes(res.status), `${url} → ${res.status}`);
    assert.equal(res.json && res.json.ok, false);
    assert.doesNotMatch(res.text, /root:x:/);
  }
});

// ── 统计 ────────────────────────────────────────────────────

test('GET /api/stats 返回看板统计结构', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/stats`);
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const data = res.json.data;
  assert.equal(data.total_memories, 3);
  assert.equal(typeof data.graph_nodes, 'number');
  assert.equal(data.graph_nodes, 2);
  assert.equal(data.graph_edges, 1);
  assert.equal(data.graph_entries, 1);
  assert.equal(typeof data.status_breakdown, 'object');
  assert.equal(data.status_breakdown.active, 2);
  assert.equal(data.status_breakdown.archived, 1);
  assert.equal(typeof data.importance_distribution, 'object');
  assert.equal(Object.keys(data.importance_distribution).length, 10);
  assert.equal(data.atom_breakdown.preference, 1);
  assert.equal(typeof data.sessions, 'object');
  assert.ok(Array.isArray(data.recent_sessions));
});

test('GET /api/diag 返回只读诊断与备份概览', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/diag`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.data.readOnly, true);
  assert.equal(res.json.data.quickCheck.ok, true);
  assert.equal(res.json.data.references.readOnly, true);
  assert.equal(res.json.data.references.autoCleanup, false);
  assert.ok(res.json.data.backups);
});

// ── 记忆列表 / 分页 ─────────────────────────────────────────

test('GET /api/memories 分页与总数正确', async () => {
  const page1 = await call(ws, 'GET', `${BASE}/api/memories?page=1&page_size=2`);
  assert.equal(page1.status, 200);
  assert.equal(page1.json.data.total, 3);
  assert.equal(page1.json.data.items.length, 2);
  assert.equal(page1.json.data.has_more, true);
  assert.equal(page1.json.data.page, 1);
  assert.equal(page1.json.data.page_size, 2);
  const item = page1.json.data.items[0];
  assert.equal(typeof item.id, 'number');
  assert.equal(typeof item.text, 'string');
  assert.equal(typeof item.metadata.memory_type, 'string');
  assert.equal(typeof item.created_at, 'string');

  const page2 = await call(ws, 'GET', `${BASE}/api/memories?page=2&page_size=2`);
  assert.equal(page2.json.data.items.length, 1);
  assert.equal(page2.json.data.has_more, false);
});

test('GET /api/memories 支持 status/type/q 过滤', async () => {
  const active = await call(ws, 'GET', `${BASE}/api/memories?status=active&page_size=50`);
  assert.equal(active.json.data.total, 2);

  const archived = await call(ws, 'GET', `${BASE}/api/memories?status=archived&page_size=50`);
  assert.equal(archived.json.data.total, 1);

  const factual = await call(ws, 'GET', `${BASE}/api/memories?type=FACTUAL&page_size=50`);
  assert.equal(factual.json.data.total, 1);
  assert.equal(factual.json.data.items[0].id, memoryIds[1]);

  const searched = await call(ws, 'GET', `${BASE}/api/memories?q=${encodeURIComponent('深夜写代码')}&page_size=50`);
  assert.ok(searched.json.data.total >= 1);
  assert.ok(searched.json.data.items.some((it) => it.id === memoryIds[0]));

  const badType = await call(ws, 'GET', `${BASE}/api/memories?type=NOPE`);
  assert.equal(badType.status, 400);
  assert.equal(badType.json.ok, false);
});

// ── 详情 / 更新 / 删除 ──────────────────────────────────────

test('GET /api/memories/:id 返回详情（含图谱上下文）', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/memories/${memoryIds[0]}`);
  assert.equal(res.status, 200);
  const data = res.json.data;
  assert.equal(data.memory_id, memoryIds[0]);
  assert.equal(data.text, '用户喜欢在深夜写代码');
  assert.equal(data.memory_type, 'PREFERENCE');
  assert.equal(data.status, 'active');
  assert.ok(Array.isArray(data.topics));
  assert.ok(Array.isArray(data.key_facts));
  assert.ok(data.graph_context);
  assert.ok(data.graph_context.nodes.length >= 2);
  assert.ok(data.graph_context.edges.length >= 1);
});

test('GET /api/memories/detail?memory_id= 上游别名等价', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/memories/detail?memory_id=${memoryIds[0]}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.data.memory_id, memoryIds[0]);

  const missing = await call(ws, 'GET', `${BASE}/api/memories/detail`);
  assert.equal(missing.status, 400);

  const notFound = await call(ws, 'GET', `${BASE}/api/memories/999999`);
  assert.equal(notFound.status, 404);
});

test('POST /api/memories/:id 修改 importance/status/content', async () => {
  const target = memoryIds[1];
  const imp = await call(ws, 'POST', `${BASE}/api/memories/${target}`, {
    field: 'importance',
    value: 7.5,
    value_scale: 'display',
  });
  assert.equal(imp.status, 200);
  assert.ok(imp.json.data.updated_fields.includes('importance'));

  const detail = await call(ws, 'GET', `${BASE}/api/memories/${target}`);
  assert.ok(Math.abs(detail.json.data.importance - 0.75) < 1e-6);

  const status = await call(ws, 'POST', `${BASE}/api/memories/${target}`, {
    field: 'status',
    value: 'archived',
  });
  assert.equal(status.status, 200);
  const afterStatus = await call(ws, 'GET', `${BASE}/api/memories/${target}`);
  assert.equal(afterStatus.json.data.status, 'archived');
  assert.equal(afterStatus.json.data.atom_status, 'dormant');

  const content = await call(ws, 'POST', `${BASE}/api/memories/${target}`, {
    field: 'content',
    value: '用户的猫叫团子（三岁）',
  });
  assert.equal(content.status, 200);
  const afterContent = await call(ws, 'GET', `${BASE}/api/memories/${target}`);
  assert.equal(afterContent.json.data.text, '用户的猫叫团子（三岁）');
  assert.ok(afterContent.json.data.update_history.length >= 2);

  // 上游别名：POST /api/memories/update
  const alias = await call(ws, 'POST', `${BASE}/api/memories/update`, {
    memory_id: memoryIds[2],
    field: 'status',
    value: 'active',
  });
  assert.equal(alias.status, 200);

  const bad = await call(ws, 'POST', `${BASE}/api/memories/${target}`, {
    field: 'nope',
    value: 1,
  });
  assert.equal(bad.status, 400);
});

test('DELETE /api/memories/:id 删除记忆', async () => {
  const res = await call(ws, 'DELETE', `${BASE}/api/memories/${memoryIds[2]}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.data.deleted_count, 1);
  const gone = await call(ws, 'GET', `${BASE}/api/memories/${memoryIds[2]}`);
  assert.equal(gone.status, 404);
  memoryIds = memoryIds.slice(0, 2);
});

test('批量删除也保护旧库里的跨记忆共享边', async () => {
  const owner = seedMemory({ content: '历史共享边属主' });
  const survivor = seedMemory({ content: '历史共享边幸存记忆' });
  const sourceKey = `topic:legacy-api-${owner}`;
  const targetKey = `fact:legacy-api-${survivor}`;
  const sharedEdge = graph.linkNodes(dbHandle.db, {
    memoryId: owner, sourceKey, targetKey, relationType: 'describes',
  });
  const now = graph.nowIso();
  const entryId = Number(dbHandle.db.prepare(`INSERT INTO graph_entries(
      entry_key, source_memory_id, session_id, entry_type, relation_type,
      content, metadata, edge_id, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    `legacy-api-entry-${survivor}`, survivor, 'sess-1', 'edge', 'describes',
    'survivor entry', JSON.stringify({ graph_confidence: 0.6, canonical_summary: 'survivor' }),
    sharedEdge, now, now,
  ).lastInsertRowid);

  const deleted = await call(ws, 'POST', `${BASE}/api/memories/batch-delete`, { memory_ids: [owner] });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.data.deleted_count, 1);
  const row = dbHandle.db.prepare(`SELECT entry.id, entry.source_memory_id, edge.source_memory_id AS edge_owner
    FROM graph_entries entry JOIN graph_edges edge ON edge.id = entry.edge_id WHERE entry.id = ?`).get(entryId);
  assert.ok(row, '看板删除不能级联删掉其他记忆的条目');
  assert.equal(row.source_memory_id, survivor);
  assert.equal(row.edge_owner, survivor);

  // 清掉本条测试的幸存数据，避免影响后续统计与分页用例。
  const cleanup = await call(ws, 'POST', `${BASE}/api/memories/batch-delete`, { memory_ids: [survivor] });
  assert.equal(cleanup.status, 200);
});

test('单删失败不会误报成功，共享边保护也随之回滚', async () => {
  const owner = seedMemory({ content: '删除回滚属主' });
  const survivor = seedMemory({ content: '删除回滚幸存记忆' });
  const sourceKey = `topic:rollback-api-${owner}`;
  const targetKey = `fact:rollback-api-${survivor}`;
  const sharedEdge = graph.linkNodes(dbHandle.db, {
    memoryId: owner, sourceKey, targetKey, relationType: 'describes',
  });
  const now = graph.nowIso();
  const entryId = Number(dbHandle.db.prepare(`INSERT INTO graph_entries(
      entry_key, source_memory_id, session_id, entry_type, relation_type,
      content, metadata, edge_id, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    `rollback-api-entry-${survivor}`, survivor, 'sess-1', 'edge', 'describes',
    'rollback survivor', JSON.stringify({ graph_confidence: 0.6, canonical_summary: 'rollback' }),
    sharedEdge, now, now,
  ).lastInsertRowid);
  dbHandle.db.exec(`CREATE TRIGGER reject_api_edge_delete BEFORE DELETE ON graph_edges
    WHEN OLD.id = ${Number(sharedEdge)} BEGIN SELECT RAISE(ABORT, 'reject api delete'); END`);

  const failed = await call(ws, 'DELETE', `${BASE}/api/memories/${owner}`);
  assert.equal(failed.status, 500);
  assert.equal(failed.json.ok, false);
  assert.ok(dbm.getMemory(dbHandle.db, owner), '失败的单删不能把属主记忆删掉');
  assert.equal(
    dbHandle.db.prepare('SELECT edge_id FROM graph_entries WHERE id = ?').get(entryId).edge_id,
    sharedEdge,
    '失败时幸存条目仍指向旧边，不能留下半修复状态',
  );

  dbHandle.db.exec('DROP TRIGGER reject_api_edge_delete');
  const cleanup = await call(ws, 'POST', `${BASE}/api/memories/batch-delete`, { memory_ids: [owner, survivor] });
  assert.equal(cleanup.status, 200);
  assert.equal(cleanup.json.data.deleted_count, 2);
});

// ── 召回 / 图谱 ────────────────────────────────────────────

test('GET /api/recall 召回测试（混合召回或 FTS 兜底）', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/recall?q=${encodeURIComponent('深夜写代码')}&k=5`);
  assert.equal(res.status, 200);
  const data = res.json.data;
  // src/recall.js 可用时是混合召回（hybrid），不可用时退回 FTS 单通道
  assert.ok(['hybrid', 'fts-fallback'].includes(data.engine), `engine=${data.engine}`);
  assert.ok(Array.isArray(data.results));
  assert.ok(data.results.length >= 1);
  assert.equal(typeof data.elapsed_time_ms, 'number');
  assert.ok(data.results[0].similarity_score > 0);
  assert.equal(typeof data.results[0].score_breakdown, 'object');

  const alias = await call(ws, 'POST', `${BASE}/api/recall/test`, { query: '深夜写代码', k: 3 });
  assert.equal(alias.status, 200);
  assert.equal(alias.json.data.k, 3);

  const empty = await call(ws, 'GET', `${BASE}/api/recall`);
  assert.equal(empty.status, 400);
});

test('GET /api/graph 返回节点/边快照', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/graph?limit=10`);
  assert.equal(res.status, 200);
  const data = res.json.data;
  assert.equal(data.enabled, true);
  assert.equal(data.mode, 'overview');
  assert.ok(Array.isArray(data.snapshot.nodes));
  assert.ok(Array.isArray(data.snapshot.edges));
  assert.ok(Array.isArray(data.snapshot.entries));
  assert.ok(Array.isArray(data.snapshot.memories));
  assert.equal(data.snapshot.nodes.length, 2);
  assert.equal(data.snapshot.edges.length, 1);
  assert.equal(typeof data.summary.visible_node_count, 'number');
  assert.equal(typeof data.summary.node_type_breakdown, 'object');
  assert.ok(Array.isArray(data.top_nodes));
});

test('GET /api/graph/overview 与 POST /api/graph/query', async () => {
  const overview = await call(ws, 'GET', `${BASE}/api/graph/overview?limit_memories=5`);
  assert.equal(overview.status, 200);
  assert.equal(overview.json.data.mode, 'overview');

  const query = await call(ws, 'POST', `${BASE}/api/graph/query`, {
    query: '深夜写代码',
    limit_memories: 5,
  });
  assert.equal(query.status, 200);
  assert.equal(query.json.data.mode, 'query');
  assert.ok(query.json.data.retrieval.total >= 1);
  assert.ok(query.json.data.matched_memory_ids.length >= 1);
  // 默认解析：src/graph.js 提供 personalizedPageRank 时走 PPR，否则回落 LIKE
  const graphMod = require('../dist/src/graph');
  const hasPpr = typeof graphMod.personalizedPageRank === 'function';
  assert.equal(query.json.data.summary.ranking, hasPpr && query.json.data.snapshot.nodes.length ? 'ppr' : 'like');

  const focus = await call(ws, 'POST', `${BASE}/api/graph/query`, { memory_id: memoryIds[0] });
  assert.equal(focus.status, 200);
  assert.equal(focus.json.data.mode, 'memory_focus');
});
test('GET /api/graph/entry/:id 返回条目与关联节点', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/graph/entry/${graphSeed.entryId}`);
  assert.equal(res.status, 200);
  const data = res.json.data;
  assert.equal(data.entry.id, graphSeed.entryId);
  assert.equal(data.entry.memory_id, memoryIds[0]);
  assert.equal(data.nodes.length, 2);
  assert.equal(data.edge.relation_type, 'prefers');
  assert.equal(data.memory.memory_id, memoryIds[0]);

  const missing = await call(ws, 'GET', `${BASE}/api/graph/entry/987654`);
  assert.equal(missing.status, 404);
});

// ── 提示词 ──────────────────────────────────────────────────

test('prompts 读写（存 meta 表）', async () => {
  const list = await call(ws, 'GET', `${BASE}/api/prompts`);
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.json.data.prompts));
  assert.ok(list.json.data.prompts.length >= 3);
  assert.ok(Array.isArray(list.json.data.categories));
  assert.equal(list.json.data.prompts.some((entry) => entry.id === 'group_chat_prompt'), false);
  const first = list.json.data.prompts[0];
  assert.equal(first.id, 'private_chat_prompt');
  assert.equal(first.name, '对话记忆总结 Prompt');
  assert.equal(first.is_custom, false);

  const saved = await call(ws, 'POST', `${BASE}/api/prompts`, {
    id: first.id,
    content: '自定义模板内容',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.data.is_custom, true);

  const detail = await call(ws, 'GET', `${BASE}/api/prompts/detail?id=${encodeURIComponent(first.id)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.content, '自定义模板内容');
  assert.equal(detail.json.data.is_custom, true);
  assert.equal(typeof detail.json.data.default_content, 'string');

  const reset = await call(ws, 'POST', `${BASE}/api/prompts/reset`, { id: first.id });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.data.is_custom, false);

  const missing = await call(ws, 'GET', `${BASE}/api/prompts/detail?id=unknown-id`);
  assert.equal(missing.status, 404);
  const removedGroup = await call(ws, 'GET', `${BASE}/api/prompts/detail?id=group_chat_prompt`);
  assert.equal(removedGroup.status, 404);
});

// ── 整合 / 备份 / 配置 ──────────────────────────────────────

test('GET /api/consolidation/status 返回配置与计数', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/consolidation/status`);
  assert.equal(res.status, 200);
  const data = res.json.data;
  assert.equal(typeof data.config, 'object');
  assert.equal(typeof data.config.enabled, 'boolean');
  assert.equal(typeof data.consolidated_count, 'number');
  assert.equal(typeof data.archived_count, 'number');
});

test('GET /api/backup/status 与 /api/backups', async () => {
  const status = await call(ws, 'GET', `${BASE}/api/backup/status`);
  assert.equal(status.status, 200);
  assert.ok(Array.isArray(status.json.data.backups));
  assert.equal(typeof status.json.data.total, 'number');

  const list = await call(ws, 'GET', `${BASE}/api/backups`);
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.json.data.backups));
});

test('GET /api/config 只读配置视图', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/config?lang=zh`);
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.data.sections));
  assert.ok(res.json.data.sections.some((section) => section.key === 'recall'));
  const field = res.json.data.sections.find((s) => s.key === 'recall').fields[0];
  assert.equal(typeof field.path, 'string');
  assert.equal(typeof field.type, 'string');
});

// ── 批量 / 导出 / 导入 ─────────────────────────────────────

test('导出 / 导入 / 批量操作', async () => {
  const exported = await call(ws, 'POST', `${BASE}/api/memories/export`, { format: 'json' });
  assert.equal(exported.status, 200);
  assert.equal(exported.json.data.format, 'json');
  assert.match(exported.json.data.filename, /\.json$/);
  assert.ok(exported.json.data.memory_count >= 1);
  const parsed = JSON.parse(exported.json.data.content);
  assert.ok(Array.isArray(parsed.memories));

  const csv = await call(ws, 'POST', `${BASE}/api/memories/export`, { format: 'csv' });
  assert.equal(csv.status, 200);
  assert.match(csv.json.data.mime_type, /text\/csv/);

  const dry = await call(ws, 'POST', `${BASE}/api/memories/import`, {
    format: 'json',
    dry_run: true,
    content: JSON.stringify([{ content: '导入的一条新记忆', memory_type: 'FACT' }]),
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.data.valid_count, 1);
  assert.equal(dry.json.data.planned_import_count, 1);
  assert.equal(dry.json.data.invalid_count, 0);

  const imported = await call(ws, 'POST', `${BASE}/api/memories/import`, {
    format: 'json',
    dry_run: false,
    content: JSON.stringify([{ content: '导入的一条新记忆', memory_type: 'FACT' }]),
  });
  assert.equal(imported.status, 200);
  assert.equal(imported.json.data.imported_count, 1);

  const batch = await call(ws, 'POST', `${BASE}/api/memories/batch-update`, {
    memory_ids: [memoryIds[0]],
    field: 'importance',
    value: 3,
    value_scale: 'display',
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.data.updated_count, 1);

  const badBatch = await call(ws, 'POST', `${BASE}/api/memories/batch-update`, {
    memory_ids: [memoryIds[0]],
    field: 'content',
    value: 'x',
  });
  assert.equal(badBatch.status, 400);

  const list = await call(ws, 'GET', `${BASE}/api/memories?page_size=100`);
  const importedItem = list.json.data.items.find((it) => it.text === '导入的一条新记忆');
  assert.ok(importedItem);
  const del = await call(ws, 'POST', `${BASE}/api/memories/batch-delete`, {
    memory_ids: [importedItem.id],
  });
  assert.equal(del.status, 200);
  assert.equal(del.json.data.deleted_count, 1);
});

// ── 错误路径 ────────────────────────────────────────────────

test('未知接口/未知静态路径返回 404', async () => {
  const api404 = await call(ws, 'GET', `${BASE}/api/unknown-endpoint`);
  assert.equal(api404.status, 404);
  assert.equal(api404.json.ok, false);

  const static404 = await call(ws, 'GET', `${BASE}/missing.html`);
  assert.equal(static404.status, 404);
});

test('方法不支持返回 405 + Allow', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/consolidation/run`);
  assert.equal(res.status, 405);
  assert.match(String(res.headers.allow || ''), /POST/);
});

test('手动整合可执行（复用 src/consolidate.js）', async () => {
  const res = await call(ws, 'POST', `${BASE}/api/consolidation/run`, {});
  assert.equal(res.status, 200);
  const data = res.json.data;
  assert.equal(typeof data.candidates, 'number');
  assert.equal(typeof data.groups, 'number');
  assert.equal(typeof data.merged, 'number');
  assert.equal(typeof data.archived, 'number');

  const status = await call(ws, 'GET', `${BASE}/api/consolidation/status`);
  assert.equal(status.json.data.runnable, true);
});

// ── 能力缺失 / 不可用时的 501（用 deps 显式禁用，避免依赖引擎模块是否已落地）──

function makeServer(extraDeps = {}) {
  const server = new FakeWebServer();
  const stop = api.registerRoutes(server, null, { db: dbHandle, cfg, logger, ...extraDeps });
  return { server, stop };
}

test('能力缺失时返回 501 而不是 500', async () => {
  const { server, stop } = makeServer({ resummarizeMemory: false });
  try {
    const resummarize = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { memory_id: 1 });
    assert.equal(resummarize.status, 501);
    assert.equal(resummarize.json.ok, false);
    assert.match(resummarize.json.error, /resummarizeMemory|重新总结/);
  } finally {
    stop();
  }

  const configUpdate = await call(ws, 'POST', `${BASE}/api/config/update`, { values: {} });
  assert.equal(configUpdate.status, 501);
  assert.equal(configUpdate.json.ok, false);
  assert.match(configUpdate.json.error, /cordis\.patch\.yml/);
});

test('POST body 非法 JSON 返回 400', async () => {
  const route = ws.match(`${BASE}/api/prompts`);
  const req = Readable.from([Buffer.from('{not json', 'utf8')]);
  req.url = `${BASE}/api/prompts`;
  req.method = 'POST';
  const res = makeRes();
  await route.handler(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.text, /JSON/);
});

// ── dispose ────────────────────────────────────────────────

test('dispose 注销路由，之后可重新注册', () => {
  const localWs = new FakeWebServer();
  const stop = api.registerRoutes(localWs, null, { db: dbHandle, cfg, logger });
  assert.equal(localWs.routes.length, 1);
  assert.equal(typeof stop.dispose, 'function');
  stop();
  assert.equal(localWs.routes.length, 0);

  const again = api.registerRoutes(localWs, null, { db: dbHandle, cfg, logger });
  assert.equal(localWs.routes.length, 1);
  again();
  assert.equal(localWs.routes.length, 0);
});

// ── 前端资产自检 ────────────────────────────────────────────

test('web/ 资产就位且无上游接口前缀残留', () => {
  const webRoot = api.WEB_ROOT;
  const sourceRoot = path.join(__dirname, '..', 'web');
  const htmlPath = path.join(webRoot, 'index.html');
  assert.ok(fs.existsSync(htmlPath), 'web/index.html 必须存在');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const referenced = new Set();
  for (const match of html.matchAll(/(?:src|href)="\.\/([^"?#]+)"/g)) referenced.add(match[1]);
  // 动态 import、Worker 和按需样式不直接出现在 index.html，从 TS 源码提取引用。
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(sourceRoot, entry.name), 'utf8');
    for (const match of text.matchAll(/["'`]\.\/(assets\/[A-Za-z0-9._-]+\.(?:js|css))(?:\?[^"'`]*)?["'`]/g)) {
      referenced.add(match[1]);
    }
  }
  for (const required of ['assets/app.min.js', 'assets/graph-3d.min.js', 'assets/graph-layout-worker.min.js']) {
    assert.ok(referenced.has(required), `资产引用提取遗漏: ${required}`);
  }
  for (const rel of referenced) {
    assert.ok(fs.existsSync(path.join(webRoot, rel)), `缺失资产: ${rel}`);
  }
  for (const legacy of ['modules/api-client.js', 'modules/index.js', 'i18n.js']) {
    assert.equal(fs.existsSync(path.join(webRoot, legacy)), false, `干净构建不应携带旧资产: ${legacy}`);
  }

  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const text = fs.readFileSync(full, 'utf8');
      if (text.includes('astrbot_plugin_livingmemory/page')) offenders.push(path.relative(webRoot, full));
    }
  };
  walk(webRoot);
  assert.deepEqual(offenders, [], `仍有上游接口前缀: ${offenders.join(', ')}`);
});

test('看板仅保留 DSH 单用户功能，源码、构建产物与导航完整', () => {
  const webRoot = api.WEB_ROOT;
  const sourceRoot = path.join(__dirname, '..', 'web');
  const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  assert.ok(html.includes('src="./assets/app.min.js"'), '入口必须使用构建后的 app.min.js');
  assert.ok(!html.includes('data-page="settings"'));
  assert.ok(!html.includes('id="page-settings"'));
  assert.ok(!fs.existsSync(path.join(webRoot, 'modules', 'settings-page.js')));
  assert.ok(!fs.existsSync(path.join(sourceRoot, 'modules', 'settings-page.ts')));
  const forbidden = [
    'SettingsPage', 'settings-page', 'nav.settings', 'nav.profile', 'nav.diagnostics',
    'settings.group', 'settings.adapter', 'AstrBotPlugin', 'detail.personaId',
    'detail.botMessage', 'group_chat_prompt', '群聊记忆总结', '私聊记忆总结',
  ];
  const assertFrontendClean = (root) => {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) {
        assertFrontendClean(full);
        continue;
      }
      if (!/\.(?:ts|js|css|html)$/i.test(entry.name)) continue;
      const rel = path.relative(sourceRoot, full);
      const text = fs.readFileSync(full, 'utf8');
      for (const marker of forbidden) assert.ok(!text.includes(marker), `${rel} 仍有平台/废弃配置残留: ${marker}`);
    }
  };
  assertFrontendClean(sourceRoot);
  assertFrontendClean(webRoot);
  for (const match of html.matchAll(/data-page="([^"]+)"/g)) {
    assert.ok(html.includes(`id="page-${match[1]}"`), `导航缺少对应页面: ${match[1]}`);
  }
});

test('看板初始化不依赖可选外观控件，缺件不会阻断其它页面', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'web', 'appearance.ts'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.ts'), 'utf8');
  assert.match(source, /if \(glass\) glass\.value/);
  assert.match(source, /if \(picker\) picker\.value/);
  assert.match(source, /const cssInput = document\.getElementById\("appearance-css"\) as HTMLTextAreaElement \| null/);
  assert.match(app, /if \(window\.LMAppearance\?\.init\)/);
  assert.match(app, /appearance init failed/);
});

test('3D Worker 兼容 d3-force-3d 改写的对象端点', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'web', 'graph-3d-core.ts'), 'utf8');
  assert.match(source, /sourceIndex\(link\)/);
  assert.match(source, /targetIndex\(link\)/);
  assert.match(source, /nodes\[sourceId\]\?\.community/);
  assert.match(source, /indices\[position \* 2\] = sourceIndex\(link\)/);
  assert.match(source, /graph\.adjacency\[sourceIndex\]\?\.length/);
});

// ════════════════════════════════════════════════════════════
// 第二轮：resummarize 真实现 + 图谱 PPR 排序
//   两个能力都通过 deps 注入假实现来离线验证（不依赖引擎模块是否已落地）
// ════════════════════════════════════════════════════════════

// ── A. POST api/memories/resummarize ────────────────────────

test('resummarize 单条：注入实现被调用、透传 deps、返回 items/updated/failed', async () => {
  const calls = [];
  const { server, stop } = makeServer({
    credentials: { resolve: async () => 'fake-key' },
    resummarizeMemory: async (args) => {
      calls.push(args);
      return { ok: true, id: args.memoryId, changed: true, memory: '重写后的记忆正文' };
    },
  });
  try {
    const res = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { id: memoryIds[0] });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    const data = res.json.data;
    assert.equal(data.updated, 1);
    assert.equal(data.failed, 0);
    assert.equal(data.requested, 1);
    assert.equal(data.processed, 1);
    assert.equal(data.truncated, false);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].id, memoryIds[0]);
    assert.equal(data.items[0].ok, true);
    assert.equal(data.items[0].changed, true);
    assert.equal(data.items[0].memory, '重写后的记忆正文');

    // 透传检查：db / cfg / logger / credentials 都到位
    assert.equal(calls.length, 1);
    assert.equal(calls[0].memoryId, memoryIds[0]);
    assert.equal(typeof calls[0].db.prepare, 'function');
    assert.equal(calls[0].cfg.dashboardBasePath, cfg.dashboardBasePath);
    assert.equal(typeof calls[0].logger.warn, 'function');
    assert.deepEqual(calls[0].credentials, { resolve: calls[0].credentials.resolve });
    assert.equal(await calls[0].credentials.resolve(), 'fake-key');
  } finally {
    stop();
  }
});

test('resummarize 兼容 query 上的 ?id= 与 memory_id 字段', async () => {
  const seen = [];
  const { server, stop } = makeServer({
    resummarizeMemory: async ({ memoryId }) => {
      seen.push(memoryId);
      return { ok: true, id: memoryId, changed: false };
    },
  });
  try {
    const byQuery = await call(server, 'POST', `${BASE}/api/memories/resummarize?id=${memoryIds[0]}`, {});
    assert.equal(byQuery.status, 200);
    assert.equal(seen[0], memoryIds[0]);
    assert.equal(byQuery.json.data.items[0].changed, false);
    assert.equal(byQuery.json.data.updated, 1);

    const byField = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { memory_id: memoryIds[1] });
    assert.equal(byField.status, 200);
    assert.equal(seen[1], memoryIds[1]);

    const noId = await call(server, 'POST', `${BASE}/api/memories/resummarize`, {});
    assert.equal(noId.status, 400);
    assert.equal(noId.json.ok, false);
  } finally {
    stop();
  }
});

test('resummarize 批量：部分失败不整体 500', async () => {
  const { server, stop } = makeServer({
    resummarizeMemory: async ({ memoryId }) => {
      if (memoryId === 2) return { ok: false, error: '原文不足两条' };
      if (memoryId === 3) throw new Error('LLM 超时');
      return { ok: true, id: memoryId, changed: true };
    },
  });
  try {
    const res = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { ids: [1, 2, 3] });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    const data = res.json.data;
    assert.equal(data.updated, 1);
    assert.equal(data.failed, 2);
    assert.equal(data.items.length, 3);
    assert.deepEqual(data.items.map((i) => i.ok), [true, false, false]);
    assert.equal(data.items[1].error, '原文不足两条');
    assert.match(data.items[2].error, /LLM 超时/);
    // 失败的条目也要带上 id，前端按 id 回显
    assert.equal(data.items[1].id, 2);
  } finally {
    stop();
  }
});

test('resummarize 上限 20 条：超出部分截断并标记 truncated', async () => {
  const seen = [];
  const { server, stop } = makeServer({
    resummarizeMemory: async ({ memoryId }) => {
      seen.push(memoryId);
      return { ok: true, id: memoryId, changed: true };
    },
  });
  try {
    const ids = Array.from({ length: 25 }, (_, i) => i + 1);
    const res = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { ids });
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.equal(data.requested, 25);
    assert.equal(data.processed, 20);
    assert.equal(data.limit, 20);
    assert.equal(data.truncated, true);
    assert.equal(data.updated, 20);
    assert.equal(data.items.length, 20);
    assert.equal(seen.length, 20);
    assert.equal(seen[0], 1);
    assert.equal(seen[19], 20);
  } finally {
    stop();
  }
});

test('resummarize 传新 id 时回填 new_id', async () => {
  const { server, stop } = makeServer({
    resummarizeMemory: async ({ memoryId }) => ({ ok: true, id: memoryId + 100, changed: true }),
  });
  try {
    const res = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { id: 7 });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.items[0].id, 7);
    assert.equal(res.json.data.items[0].new_id, 107);
  } finally {
    stop();
  }
});

test('resummarize 默认解析到 src/extract.js 的真实实现（引擎缺失时仍 501）', async () => {
  const extract = require('../dist/src/extract');
  if (typeof extract.resummarizeMemory !== 'function') {
    // 引擎没提供该能力：后端必须回退 501（而不是 500）
    const res = await call(ws, 'POST', `${BASE}/api/memories/resummarize`, { id: 987654 });
    assert.equal(res.status, 501);
    return;
  }
  // 引擎已提供：不注入任何实现，走真实 resummarizeMemory。
  // 用「不存在的记忆 id」触碰引擎的早退分支（不发起 LLM 调用），验证接线 + 错误透传。
  const { server, stop } = makeServer({ credentials: { resolve: async () => '' } });
  try {
    const res = await call(server, 'POST', `${BASE}/api/memories/resummarize`, { id: 987654 });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.data.updated, 0);
    assert.equal(res.json.data.failed, 1);
    assert.equal(res.json.data.items[0].id, 987654);
    assert.equal(res.json.data.items[0].ok, false);
    assert.match(res.json.data.items[0].error, /不存在/);
  } finally {
    stop();
  }
});

// ── B. 图谱 PPR 排序 ────────────────────────────────────────

/**
 * 造一组「权重口径」与「PPR 口径」顺序相反的图数据：
 *   nodeA --9.0-- nodeC --1.0-- nodeB，nodeA --1.5-- nodeB
 * 权重和：A=10.5 > C=10.0 > B=2.5  →  LIKE 口径会把 A 排第一
 * 注入的 PPR 分：C=0.9 > B=0.5 > A=0.1  →  PPR 口径必须把 C 排第一
 */
function seedPprGraph(memoryId, entryId) {
  const now = new Date().toISOString();
  const insertNode = dbHandle.db.prepare(
    `INSERT INTO graph_nodes(node_key, node_type, node_value, canonical_value, metadata, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?)`,
  );
  const nodeC = Number(insertNode.run('topic:board-refactor', 'topic', '重构看板', '重构看板', '{}', now, now).lastInsertRowid);
  const nodeA = graphSeed.nodeIds[0];
  const nodeB = graphSeed.nodeIds[1];
  dbHandle.db.prepare('INSERT OR IGNORE INTO graph_entry_nodes(entry_id, node_id) VALUES(?,?)').run(entryId, nodeC);
  const insertEdge = dbHandle.db.prepare(
    `INSERT INTO graph_edges(edge_key, source_node_id, target_node_id, relation_type, source_memory_id,
       weight, confidence, status, metadata, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  );
  insertEdge.run('edge:ppr-a-c', nodeA, nodeC, 'mentions', memoryId, 9.0, 0.9, 'active', '{}', now, now);
  insertEdge.run('edge:ppr-c-b', nodeC, nodeB, 'mentions', memoryId, 1.0, 0.9, 'active', '{}', now, now);
  insertEdge.run('edge:ppr-a-b', nodeA, nodeB, 'prefers', memoryId, 1.5, 0.9, 'active', '{}', now, now);
  return { nodeA, nodeB, nodeC };
}

test('graph/query 走 PPR：ranking=ppr、节点/top_nodes 按 PPR 降序、种子来自命中记忆', async () => {
  const pprSeed = seedPprGraph(memoryIds[0], graphSeed.entryId);
  const pprCalls = [];
  const { server, stop } = makeServer({
    personalizedPageRank: (db, seedNodeIds, options) => {
      pprCalls.push({ seedNodeIds, options });
      return new Map([
        [pprSeed.nodeC, 0.9],
        [pprSeed.nodeB, 0.5],
        [pprSeed.nodeA, 0.1],
      ]);
    },
  });
  try {
    const res = await call(server, 'POST', `${BASE}/api/graph/query`, {
      query: '深夜写代码',
      limit_memories: 5,
      limit_nodes: 24,
    });
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.equal(data.summary.ranking, 'ppr');
    assert.equal(data.mode, 'query');
    // 节点按 PPR 分降序（与权重口径相反）
    assert.deepEqual(data.snapshot.nodes.map((n) => n.id), [pprSeed.nodeC, pprSeed.nodeB, pprSeed.nodeA]);
    assert.equal(data.top_nodes[0].id, pprSeed.nodeC);
    assert.deepEqual(data.matched_node_ids.slice(0, 3), [pprSeed.nodeC, pprSeed.nodeB, pprSeed.nodeA]);
    // 边/条目字段结构没变
    assert.ok(data.snapshot.edges.length >= 1);
    const edge = data.snapshot.edges[0];
    for (const key of ['id', 'key', 'source', 'target', 'relation_type', 'memory_id', 'weight', 'confidence', 'status', 'metadata']) {
      assert.ok(key in edge, `edge 缺字段 ${key}`);
    }
    for (const key of ['id', 'memory_id', 'entry_type', 'relation_type', 'content', 'metadata', 'session_id', 'persona_id', 'edge_id', 'node_ids']) {
      assert.ok(key in data.snapshot.entries[0], `entry 缺字段 ${key}`);
    }
    // PPR 调用参数：damping/iters/limit 固定，种子是命中记忆关联的节点
    assert.equal(pprCalls.length, 1);
    assert.equal(pprCalls[0].options.damping, 0.85);
    assert.equal(pprCalls[0].options.iters, 20);
    assert.equal(pprCalls[0].options.limit, 5000);
    assert.ok(pprCalls[0].seedNodeIds.includes(pprSeed.nodeC));
    assert.ok(pprCalls[0].seedNodeIds.includes(pprSeed.nodeA));
    assert.ok(data.summary.ppr_seed_count >= 3);
    // 召回命中记忆仍然是 matched_memory_ids 的主体
    assert.ok(data.matched_memory_ids.includes(memoryIds[0]));
  } finally {
    stop();
  }
});

test('GET /api/graph?q= 与 POST graph/query 同一 PPR 口径', async () => {
  const { server, stop } = makeServer({
    personalizedPageRank: () => new Map([[graphSeed.nodeIds[1], 0.7], [graphSeed.nodeIds[0], 0.2]]),
  });
  try {
    const res = await call(server, 'GET', `${BASE}/api/graph?q=${encodeURIComponent('深夜写代码')}&limit_memories=5`);
    assert.equal(res.status, 200);
    assert.equal(res.json.data.mode, 'query');
    assert.equal(res.json.data.summary.ranking, 'ppr');
    assert.equal(res.json.data.snapshot.nodes[0].id, graphSeed.nodeIds[1]);
  } finally {
    stop();
  }
});

test('PPR 抛错时 fail-open 回退 ranking=like', async () => {
  const { server, stop } = makeServer({
    personalizedPageRank: () => {
      throw new Error('ppr boom');
    },
  });
  try {
    const res = await call(server, 'POST', `${BASE}/api/graph/query`, { query: '深夜写代码', limit_memories: 5 });
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.equal(data.summary.ranking, 'like');
    assert.equal(data.mode, 'query');
    // LIKE 回退仍然给出节点（词面命中「深夜写代码」）
    assert.ok(data.snapshot.nodes.length >= 1, 'LIKE 回退也应有节点');
    assert.ok(data.matched_node_ids.length >= 1);
  } finally {
    stop();
  }
});

test('PPR 缺失 / 返回空表时回退 ranking=like', async () => {
  const disabled = makeServer({ personalizedPageRank: false });
  try {
    const res = await call(disabled.server, 'POST', `${BASE}/api/graph/query`, { query: '深夜写代码' });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.summary.ranking, 'like');
  } finally {
    disabled.stop();
  }

  const emptyRank = makeServer({ personalizedPageRank: () => new Map() });
  try {
    const res = await call(emptyRank.server, 'POST', `${BASE}/api/graph/query`, { query: '深夜写代码' });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.summary.ranking, 'like');
  } finally {
    emptyRank.stop();
  }
});

test('PPR 只保留存在的节点，且 limit_nodes 生效', async () => {
  const { server, stop } = makeServer({
    personalizedPageRank: () => new Map([
      [graphSeed.nodeIds[0], 0.9],
      [graphSeed.nodeIds[1], 0.8],
      [999999, 0.7], // 不存在的节点必须被丢掉
    ]),
  });
  try {
    const res = await call(server, 'POST', `${BASE}/api/graph/query`, {
      query: '深夜写代码',
      limit_nodes: 1,
    });
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.equal(data.summary.ranking, 'ppr');
    assert.equal(data.snapshot.nodes.length, 1);
    assert.equal(data.snapshot.nodes[0].id, graphSeed.nodeIds[0]);
    assert.ok(!data.snapshot.nodes.some((n) => n.id === 999999));
  } finally {
    stop();
  }
});

test('概览/记忆聚焦不涉及查询排序：ranking=none', async () => {
  const res = await call(ws, 'GET', `${BASE}/api/graph?limit=10`);
  assert.equal(res.status, 200);
  assert.equal(res.json.data.summary.ranking, 'none');

  const focus = await call(ws, 'POST', `${BASE}/api/graph/query`, { memory_id: memoryIds[0] });
  assert.equal(focus.status, 200);
  assert.equal(focus.json.data.summary.ranking, 'none');
  assert.equal(focus.json.data.mode, 'memory_focus');
});
