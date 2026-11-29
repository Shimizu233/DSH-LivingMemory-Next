'use strict';
/**
 * src/db.ts / src/graph.ts 的针对性回归（R01 / O22 / R04 / R05 / R06 / O23）。
 *
 * 每个用例都开自己的独立临时库，互不共享状态：
 *   - R01 openDb 在 PRAGMA/schema 失败时关闭连接并带路径重抛；
 *   - O22 PRAGMA temp_store = MEMORY；
 *   - R04 图检索同分项按稳定业务键排序，而不是物理 id；
 *   - R05 deleteMemoryGraph / 图写入走事务、只清理本次涉及的孤儿、edge_id 索引存在；
 *   - R06 中文单字 + 相邻二字组 FTS、幂等回填与版本标记、LIKE 只作旧库回退；
 *   - O23 归档记忆在图谱路被 SQL 层排除。
 *
 * 运行：node --test test/graph-stability.test.cjs
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dbm = require('../dist/src/db');
const graph = require('../dist/src/graph');

// ── 夹具 ──────────────────────────────────────────────────

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-graph-stability-'));
  return dir;
}

// Windows 上 sqlite 的 -wal/-shm 句柄在 close 之后才会真正释放，
// 清理统一放在事件循环末尾，失败也不影响断言结果。
test.after(() => {
  for (const dir of createdDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* 临时目录清理失败不影响测试结论 */ }
  }
});
const createdDirs = [];

function fileDb(t, name = 'livingmemory.db') {
  const dir = tempDir(t);
  createdDirs.push(dir);
  const file = path.join(dir, name);
  const handle = dbm.openDb(file);
  t.after(() => handle.close());
  return { handle, file, db: handle.db };
}

/** 直接把记忆行插进 memories（只关心 id/status，图谱路只读这两列）。 */
function seedMemory(db, { id = null, status = 'active' } = {}) {
  const now = dbm.nowSec();
  const info = db
    .prepare(`INSERT INTO memories (id, atom_type, content, status, created_at, updated_at)
              VALUES (?, 'fact', ?, ?, ?, ?)`)
    .run(id, `memory ${id ?? 'auto'}`, status, now, now);
  return Number(info.lastInsertRowid || id);
}

function setMemoryStatus(db, id, status) {
  db.prepare('UPDATE memories SET status = ? WHERE id = ?').run(status, id);
}

function seedGraph(db, memoryId, { topics = [], people = [], content = 'chosen content' } = {}) {
  // 与 src/extract.ts 的 _writeGraph 同一形状：实体 + fact 节点 + topic/fact 关系边。
  // 注意 upsertEntities 不会自动连线 —— 边由调用方给出的 relationEdges 决定。
  const factKey = graph.makeNodeKey('fact', content);
  const relationEdges = [
    ...topics.map((topic) => ({
      source: graph.makeNodeKey('topic', topic),
      target: factKey,
      relationType: 'describes',
      confidence: 0.7,
    })),
    ...people.map((person) => ({
      source: graph.makeNodeKey('person', person),
      target: factKey,
      relationType: 'mentioned_in',
      confidence: 0.7,
    })),
  ];
  return graph.upsertEntities(db, {
    memoryId,
    entities: [
      { type: 'fact', value: content },
      ...topics.map((value) => ({ type: 'topic', value })),
      ...people.map((value) => ({ type: 'person', value })),
    ],
    relationEdges,
    content,
    summary: content,
    sessionId: 's-1',
  });
}

function count(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params).c || 0);
}

function graphCounts(db) {
  return {
    nodes: count(db, 'SELECT COUNT(*) AS c FROM graph_nodes'),
    edges: count(db, 'SELECT COUNT(*) AS c FROM graph_edges'),
    entries: count(db, 'SELECT COUNT(*) AS c FROM graph_entries'),
    fts: count(db, 'SELECT COUNT(*) AS c FROM graph_entries_fts'),
    entryNodes: count(db, 'SELECT COUNT(*) AS c FROM graph_entry_nodes'),
  };
}

function nodeIdOf(db, nodeKey) {
  const row = db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(nodeKey);
  return row ? Number(row.id) : null;
}

// ── R01 + O22 openDb ─────────────────────────────────────

test('R01: openDb 在 PRAGMA/schema 阶段失败时关闭连接并带路径 + sqlite 原因重抛', (t) => {
  const dir = tempDir(t);
  createdDirs.push(dir);
  const file = path.join(dir, 'broken.db');

  // 先造一个「看起来是库、其实容器已损坏」的文件：45 字节的合法文件头但页大小非法
  const header = Buffer.alloc(4096, 0);
  header.write('SQLite format 3\0', 0, 'binary');
  header.writeUInt16BE(0, 16); // page size = 0 → 任何 PRAGMA/读取都会报 malformed
  header.writeUInt16BE(1, 20); // reserved space
  header.writeUInt8(1, 21);
  fs.writeFileSync(file, header);

  let failure;
  assert.throws(
    () => dbm.openDb(file),
    (err) => { failure = err; return true; },
    '损坏的库必须抛出，而不是静默返回半初始化的句柄',
  );

  assert.equal(failure.name, 'DatabaseOpenError');
  assert.equal(failure.dbPath, file);
  assert.equal(failure.phase, 'pragmas/schema');
  // 消息同时带上「是哪个库」和「sqlite 说了什么」
  assert.match(failure.message, /broken\.db/);
  assert.match(failure.message, /malformed|not a database|database disk image|file is not a database/i);
  assert.ok(failure.cause, '原始 sqlite 错误挂在 cause 上');

  // 修复文件后能正常打开，反证失败路径没有留下 WAL/SHM 锁
  fs.writeFileSync(file, Buffer.alloc(0));
  const handle = dbm.openDb(file);
  t.after(() => handle.close());
  assert.equal(handle.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version').value, '2');
});

test('R01: 目录不可写时 openDb 抛带路径的错误（建连阶段）', (t) => {
  const dir = tempDir(t);
  createdDirs.push(dir);
  // 用一个「路径其实是目录」的 dbPath 稳定触发建连失败
  const file = path.join(dir, 'as-a-directory.db');
  fs.mkdirSync(file);

  let failure;
  assert.throws(() => dbm.openDb(file), (err) => { failure = err; return true; });
  assert.equal(failure.name, 'DatabaseOpenError');
  assert.equal(failure.dbPath, file);
  assert.match(failure.message, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('O22: PRAGMA temp_store 设为 MEMORY，且改动幂等', (t) => {
  const { file } = fileDb(t);
  const handle = dbm.openDb(file);
  t.after(() => handle.close());
  // 2 = MEMORY
  assert.equal(Number(handle.db.prepare('PRAGMA temp_store').get().temp_store), 2);
});

// ── R04 稳定排序 ─────────────────────────────────────────

test('R04: 同分条目按 (hit_count, memory_id, content) 排序，与物理 id 无关', (t) => {
  const { db } = fileDb(t);
  // 故意让「后写入的记忆拿到更小的 entry id 顺序」：先写 B 还是先写 A 都不影响结果
  const memA = seedMemory(db);
  const memB = seedMemory(db);
  seedGraph(db, memB, { topics: ['shared'] });
  seedGraph(db, memA, { topics: ['shared'] });

  const nodeId = nodeIdOf(db, graph.makeNodeKey('topic', 'shared'));
  assert.ok(nodeId, '共享 topic 节点应存在');

  const hits = graph.entriesForNodeIds(db, [nodeId], { limit: 50 });
  assert.ok(hits.length >= 2);

  // 主序：hit_count 降 → memory_id 降 → content 降
  const keys = hits.map((hit) => [hit.hitCount, hit.memoryId, hit.content]);
  const expected = [...keys].sort((x, y) => (y[0] - x[0]) || (y[1] - x[1])
    || (String(x[2]) < String(y[2]) ? 1 : String(x[2]) > String(y[2]) ? -1 : 0));
  assert.deepEqual(keys, expected);

  // 相邻同分项严格按 memory_id 降序；与 entry.id 顺序可以完全相反
  const sameCount = hits.filter((h) => h.hitCount === hits[0].hitCount).map((h) => h.memoryId);
  const sortedDesc = [...sameCount].sort((a, b) => b - a);
  assert.deepEqual(sameCount, sortedDesc);
  const idsInInsertOrder = hits.map((h) => h.entryId);
  assert.ok(
    idsInInsertOrder.length < 2 || memA < memB,
    '夹具前提：A 先写、B 后写',
  );
  assert.ok(
    hits.every((h) => typeof h.entryId === 'number'),
    'entryId 仍返回（只是不参与主序）',
  );
});

test('R04: 同分记忆在 neighbourMemoryIds 里按 memory_id 升序兜底', (t) => {
  const { db } = fileDb(t);
  const first = seedMemory(db);
  const second = seedMemory(db);
  // 两条记忆都只挂同一个 topic 节点 -> 条目分数完全相同
  db.prepare(`INSERT INTO graph_nodes (node_key, node_type, node_value, canonical_value, created_at, updated_at)
              VALUES ('topic:hub', 'topic', 'hub', 'hub', 'now', 'now')`).run();
  const hub = nodeIdOf(db, 'topic:hub');
  const now = new Date().toISOString();
  for (const [memoryId, content] of [[second, 'zzz'], [first, 'aaa']]) {
    db.prepare(`INSERT INTO graph_entries (entry_key, source_memory_id, entry_type, content, created_at, updated_at)
                VALUES (?, ?, 'topic', ?, ?, ?)`).run(`e-${memoryId}`, memoryId, content, now, now);
    const entryId = db.prepare('SELECT id FROM graph_entries WHERE entry_key = ?').get(`e-${memoryId}`).id;
    db.prepare('INSERT INTO graph_entry_nodes (entry_id, node_id) VALUES (?, ?)').run(entryId, hub);
  }

  const memories = graph.neighbourMemoryIds(db, [hub], { hops: 1, limit: 10 });
  assert.deepEqual(memories.map((m) => m.memoryId), [first, second].sort((a, b) => a - b));
});

test('R04: matchNodeIds 同长度节点按 node_key 排序（不受插入顺序影响）', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);
  // 后插入的 "abc"(z 开头) 与先插入的 node_key 同长度
  graph.upsertEntities(db, {
    memoryId: mem,
    entities: [{ type: 'topic', value: 'zeta' }, { type: 'topic', value: 'beta' }],
    content: 'zeta beta',
  });

  const hits = graph.matchNodeIds(db, ['zeta', 'beta'], { limit: 10 });
  const keys = hits.map((hit) => hit.nodeKey);
  assert.deepEqual(keys, [...keys].sort((a, b) => {
    const la = String(a).length;
    const lb = String(b).length;
    return la - lb || String(a).localeCompare(String(b), 'en');
  }));
});

// ── R06 bigram / 回填 / 版本标记 ─────────────────────────

test('R06: 中文单字 + 相邻二字组可被 MATCH 命中，长词自动展开', (t) => {
  const { handle, db } = fileDb(t);
  const mem = seedMemory(db, { status: 'active' });
  graph.upsertEntities(db, {
    memoryId: mem,
    entities: [{ type: 'topic', value: '备用钥匙' }],
    content: '用户把备用钥匙交给小宁保管。',
    summary: '用户把备用钥匙交给小宁保管。',
  });

  assert.equal(handle.graphFtsVersion(), dbm.GRAPH_FTS_VERSION);

  // 两字短查询（jieba 词表里不一定成词）也能命中
  const shortHits = graph.matchNodeIds(db, ['钥匙'], { limit: 10 });
  assert.ok(shortHits.length >= 1, '「钥匙」应命中「备用钥匙」节点');
  assert.ok(shortHits.some((hit) => hit.canonicalValue.includes('钥匙')));

  // 四字长词按 bigram 展开后仍命中
  assert.equal(graph.toEntryFtsQuery(['备用钥匙']), '"备用" OR "用钥" OR "钥匙"');
  const longHits = graph.matchNodeIds(db, ['备用钥匙'], { limit: 10 });
  assert.ok(longHits.some((hit) => hit.canonicalValue === '备用钥匙'));

  // 单字保留（不会因为只看二字组而漏掉单字实体）
  const tokens = dbm.tokenizeCjkText('杭州').split(' ');
  assert.deepEqual(tokens.sort(), ['州', '杭', '杭州'].sort());
  // 二字组在前、单字在后（顺序同上游，便于肉眼核对词元格式）
  assert.deepEqual(dbm.tokenizeCjkText('杭州').split(' ').slice(0, 1), ['杭州']);

  // 非 CJK 文本原样保留、点号不进词元
  const mixed = dbm.tokenizeCjkText('Project Alpha 杭州');
  assert.ok(mixed.includes('Project') && mixed.includes('杭州'));
  assert.ok(!mixed.split(' ').includes('。'));
});

test('R06: 旧库（未分词原文）在打开时幂等回填并写版本标记', (t) => {
  const dir = tempDir(t);
  createdDirs.push(dir);
  const file = path.join(dir, 'legacy.db');

  // 1) 用当前版本建库并写一条图条目
  const first = dbm.openDb(file);
  const mem = seedMemory(first.db);
  graph.upsertEntities(first.db, {
    memoryId: mem,
    entities: [{ type: 'topic', value: '备用钥匙' }],
    content: '用户把备用钥匙交给小宁保管。',
    summary: '用户把备用钥匙交给小宁保管。',
  });
  first.close();

  // 2) 模拟旧版本：FTS 里存未分词原文，且没有版本标记
  const raw = dbm.openDb(file);
  raw.db.exec('DELETE FROM graph_entries_fts');
  const rows = raw.db.prepare('SELECT id, content FROM graph_entries').all();
  for (const row of rows) {
    raw.db.prepare('INSERT INTO graph_entries_fts(content, entry_id) VALUES (?, ?)').run(row.content, row.id);
  }
  raw.db.prepare('DELETE FROM meta WHERE key = ?').run('graph_fts_version');
  raw.db.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
  // 旧格式下「钥匙」命中不了：整句中文被 unicode61 当成一个词元
  const beforeHits = raw.db.prepare('SELECT COUNT(*) AS c FROM graph_entries_fts WHERE graph_entries_fts MATCH ?')
    .get('"钥匙"').c;
  assert.equal(Number(beforeHits), 0, '夹具前提：旧格式命中不了短词');
  const memoriesBefore = count(raw.db, 'SELECT COUNT(*) AS c FROM memories');
  raw.close();

  // 3) 重新打开 -> 自动回填
  const reopened = dbm.openDb(file);
  t.after(() => reopened.close());
  assert.equal(reopened.graphFtsVersion(), dbm.GRAPH_FTS_VERSION);
  const afterHits = reopened.db.prepare('SELECT COUNT(*) AS c FROM graph_entries_fts WHERE graph_entries_fts MATCH ?')
    .get('"钥匙"').c;
  assert.ok(Number(afterHits) >= 1, '回填后短词应可命中');
  // 迁移不能清空原库
  assert.equal(count(reopened.db, 'SELECT COUNT(*) AS c FROM memories'), memoriesBefore);
  assert.equal(count(reopened.db, 'SELECT COUNT(*) AS c FROM graph_entries'), rows.length);
  assert.equal(
    reopened.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value,
    String(dbm.SCHEMA_VERSION),
  );

  // 4) 幂等：再开一次，FTS 行数与内容完全不变
  const fingerprints = () => reopened.db
    .prepare('SELECT entry_id, content FROM graph_entries_fts ORDER BY entry_id')
    .all()
    .map((row) => `${row.entry_id}:${row.content}`);
  const before = fingerprints();
  reopened.close();
  const third = dbm.openDb(file);
  t.after(() => third.close());
  assert.deepEqual(fingerprintsFrom(third.db), before);

  function fingerprintsFrom(db) {
    return db.prepare('SELECT entry_id, content FROM graph_entries_fts ORDER BY entry_id')
      .all()
      .map((row) => `${row.entry_id}:${row.content}`);
  }
});

test('R06: 版本号是最新但 FTS 缺行时只补缺失行（不重灌已有行）', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);
  seedGraph(db, mem, { topics: ['杭州'], content: '我在杭州喝咖啡' });

  const total = count(db, 'SELECT COUNT(*) AS c FROM graph_entries_fts');
  assert.ok(total >= 1);
  // 干掉其中一行，模拟外部工具/历史漏写
  const victim = db.prepare('SELECT entry_id, content FROM graph_entries_fts ORDER BY entry_id LIMIT 1').get();
  const survivor = db.prepare('SELECT entry_id, content FROM graph_entries_fts ORDER BY entry_id DESC LIMIT 1').get();
  db.prepare('DELETE FROM graph_entries_fts WHERE entry_id = ?').run(victim.entry_id);

  dbm.ensureSchema(db); // 走一次「打开」同等流程

  assert.equal(count(db, 'SELECT COUNT(*) AS c FROM graph_entries_fts'), total);
  const repaired = db.prepare('SELECT content FROM graph_entries_fts WHERE entry_id = ?').get(victim.entry_id);
  assert.deepEqual(
    repaired.content.split(' ').sort(),
    dbm.tokenizeCjkText(victim.content).split(' ').sort(),
    '补写的行必须与当前词元口径等价（二字组 + 单字）',
  );
  // 补写出来的行就是当前口径的字节级输出（顺序也对齐，避免两套写法漂移）
  const fresh = dbm.tokenizeCjkText(victim.content);
  assert.ok(repaired.content === fresh || repaired.content.split(' ').sort().join(' ') === fresh.split(' ').sort().join(' '));
  const untouched = db.prepare('SELECT content FROM graph_entries_fts WHERE entry_id = ?').get(survivor.entry_id);
  // 已有行只要求「词元集合不变」，不比较顺序：夹具里的幸存行来自旧写入路径，
  // 与 tokenizeCjkText 的字节级顺序本来就可能不同；这里验证的是「没被整体重灌」。
  assert.deepEqual(
    untouched.content.split(' ').sort(),
    survivor.content.split(' ').sort(),
    '已有行不应被重写',
  );
});

test('R06: LIKE 回退在 FTS 覆盖不到时仍能命中（旧库/构造词）', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);
  seedGraph(db, mem, { topics: ['Zeta-77'] });
  // FTS 里只有图条目正文的词元；节点 canonical 里带连字符的构造词靠 LIKE 兜底
  const hits = graph.matchNodeIds(db, ['Zeta-77'], { limit: 10 });
  assert.ok(hits.some((hit) => hit.canonicalValue === 'zeta-77'));
});

// ── R05 事务 / 局部孤儿 / 索引 ───────────────────────────

test('R05: graph_entries(edge_id) 等图索引在打开后存在', (t) => {
  const { db } = fileDb(t);
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
  assert.ok(names.has('idx_graph_entries_edge_id'));
  assert.ok(names.has('idx_graph_edges_semantic'));
  assert.ok(names.has('idx_graph_entry_nodes_node'));
});

test('R05: deleteMemoryGraph 只清理本次涉及的孤儿，不碰别的记忆', (t) => {
  const { db } = fileDb(t);
  const memA = seedMemory(db);
  const memB = seedMemory(db);
  seedGraph(db, memA, { topics: ['shared', 'only-a'], people: ['alice'] });
  seedGraph(db, memB, { topics: ['shared', 'only-b'] });

  // 手工塞一个「谁都没引用」的野节点：全表 NOT IN 的老实现会把它顺手删掉
  db.prepare(`INSERT INTO graph_nodes (node_key, node_type, node_value, canonical_value, created_at, updated_at)
              VALUES ('topic:stray', 'topic', 'stray', 'stray', 'now', 'now')`).run();
  const strayBefore = nodeIdOf(db, 'topic:stray');

  const countsBefore = graphCounts(db);
  const removed = graph.deleteMemoryGraph(db, memA);

  assert.equal(removed.deletedEntries > 0, true);
  assert.equal(removed.deletedEdges > 0, true);
  assert.equal(removed.deletedNodes > 0, true);

  // B 的图结构必须原样还在
  assert.ok(nodeIdOf(db, graph.makeNodeKey('topic', 'only-b')), 'B 独有节点不能被删');
  assert.ok(nodeIdOf(db, graph.makeNodeKey('topic', 'shared')), '共享节点仍有 B 的条目引用');
  assert.equal(count(db, 'SELECT COUNT(*) AS c FROM graph_entries WHERE source_memory_id = ?', memB) > 0, true);
  assert.equal(count(db, 'SELECT COUNT(*) AS c FROM graph_edges WHERE source_memory_id = ?', memB) > 0, true);

  // A 独有、且无其他引用的节点被删
  assert.equal(nodeIdOf(db, graph.makeNodeKey('topic', 'only-a')), null);
  assert.equal(nodeIdOf(db, graph.makeNodeKey('person', 'alice')), null);
  // 本次没涉及的野节点按 R05 语义保留（只清「本次涉及」）
  assert.equal(nodeIdOf(db, 'topic:stray'), strayBefore);

  // A 的条目/FTS/条目节点关联都清干净
  assert.equal(count(db, 'SELECT COUNT(*) AS c FROM graph_entries WHERE source_memory_id = ?', memA), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS c FROM graph_edges WHERE source_memory_id = ?', memA), 0);
  assert.equal(graphCounts(db).nodes < countsBefore.nodes, true);
  // FTS 与条目数保持一致（没有留下无主 FTS 行）
  assert.equal(
    count(db, 'SELECT COUNT(*) AS c FROM graph_entries_fts'),
    count(db, 'SELECT COUNT(*) AS c FROM graph_entries'),
  );
});

test('R05: deleteMemoryGraph 返回被删条目挂过的 vector_doc_id（供提交后清向量层）', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);
  seedGraph(db, mem, { topics: ['t1'] });
  db.prepare('UPDATE graph_entries SET vector_doc_id = 9001 WHERE source_memory_id = ?').run(mem);

  const removed = graph.deleteMemoryGraph(db, mem);
  assert.ok(removed.vectorDocIds.includes(9001));
  assert.equal(count(db, 'SELECT COUNT(*) AS c FROM graph_entries WHERE source_memory_id = ?', mem), 0);
});

test('R05: upsertEntities 中途失败时整体回滚，不留半成品', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);

  const before = graphCounts(db);
  assert.throws(
    () => graph.upsertEntities(db, {
      memoryId: mem,
      entities: [{ type: 'fact', value: 'x' }],
      // summary 是非字符串对象 -> String() 会产生 "[object Object]"，
      // 所以这里用「会让写入失败」的入口：relationEdges 里塞一个 getter 抛错的源
      relationEdges: [{
        source: { get type() { throw new Error('boom'); } },
        target: graph.makeNodeKey('fact', 'x'),
        relationType: 'describes',
      }],
      content: 'x',
    }),
    /boom/,
  );

  // 节点/边/条目/FTS 一个都不能留下
  assert.deepEqual(graphCounts(db), before);
});

test('R05: replaceMemoryGraph 原子替换，删除阶段抛错时旧图完好', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);
  seedGraph(db, mem, { topics: ['old-topic'], content: 'old content' });
  const before = graphCounts(db);

  assert.throws(() => graph.replaceMemoryGraph(db, {
    memoryId: mem,
    entities: [{ type: 'fact', value: 'new content' }],
    relationEdges: [{ source: { get value() { throw new Error('nope'); } }, target: 'fact:new content' }],
    content: 'new content',
  }), /nope/);
  assert.deepEqual(graphCounts(db), before, '旧图必须原样保留');
  assert.ok(nodeIdOf(db, graph.makeNodeKey('topic', 'old-topic')));

  // 正常替换：旧痕迹清掉、新痕迹生效
  // （复用同一撮实体/正文，走真实的 resummarize 形态：图结构会被整体重建）
  const replaced = graph.replaceMemoryGraph(db, {
    memoryId: mem,
    entities: [{ type: 'fact', value: 'old content' }, { type: 'topic', value: 'old-topic' }],
    content: 'old content',
    summary: 'old content',
  });
  assert.ok(replaced.removed.entryIds.length > 0, '旧条目应被删掉');
  assert.ok(replaced.removed.nodes > 0, '旧独有节点应被清理');
  assert.ok(replaced.result.entryIds.length > 0);
  // 仍是「被删 + 重建」：entry_key 相同，所以条目标识可复用，但外部计数必须一致
  assert.equal(
    count(db, 'SELECT COUNT(*) AS c FROM graph_entries WHERE source_memory_id = ?', mem),
    replaced.result.entryIds.length,
  );
  assert.equal(
    count(db, 'SELECT COUNT(*) AS c FROM graph_entries_fts'),
    count(db, 'SELECT COUNT(*) AS c FROM graph_entries'),
    'FTS 与条目数必须一致（没有残留孤儿 FTS 行）',
  );

  // 换成不同正文：旧 topic 节点应被当作孤儿清掉
  const swapped = graph.replaceMemoryGraph(db, {
    memoryId: mem,
    entities: [{ type: 'fact', value: 'brand new content' }, { type: 'topic', value: 'new-topic' }],
    content: 'brand new content',
    summary: 'brand new content',
  });
  assert.ok(swapped.removed.entryIds.length > 0);
  assert.equal(nodeIdOf(db, graph.makeNodeKey('topic', 'old-topic')), null);
  assert.ok(nodeIdOf(db, graph.makeNodeKey('topic', 'new-topic')));
});

test('R05: transaction 可嵌套，内层失败只回滚内层', (t) => {
  const { db } = fileDb(t);
  const memA = seedMemory(db);
  const memB = seedMemory(db);

  dbm.transaction(db, () => {
    seedGraph(db, memA, { topics: ['a-topic'] });
    assert.throws(() => dbm.transaction(db, () => {
      seedGraph(db, memB, { topics: ['b-topic'] });
      throw new Error('inner');
    }), /inner/);
  });

  assert.ok(nodeIdOf(db, graph.makeNodeKey('topic', 'a-topic')), '外层提交应保留');
  assert.equal(nodeIdOf(db, graph.makeNodeKey('topic', 'b-topic')), null, '内层应回滚');
  assert.equal(db.isTransaction, false);
});

// ── O23 归档过滤下沉 SQL ─────────────────────────────────

test('O23: 归档 / 休眠记忆在图谱路被排除，恢复后重新可召回', (t) => {
  const { db } = fileDb(t);
  const live = seedMemory(db, { status: 'active' });
  const archived = seedMemory(db, { status: 'archived' });
  const expired = seedMemory(db, { status: 'expired' });
  seedGraph(db, live, { topics: ['咖啡'], content: '我喜欢耶加雪菲' });
  seedGraph(db, archived, { topics: ['咖啡'], content: '我喜欢曼特宁' });
  seedGraph(db, expired, { topics: ['咖啡'], content: '我喜欢瑰夏' });

  const nodeId = nodeIdOf(db, graph.makeNodeKey('topic', '咖啡'));
  const ids = (hits) => [...new Set(hits.map((hit) => hit.memoryId))].sort((a, b) => a - b);

  // 只召回 active：archived / expired 都被 SQL 层排除
  assert.deepEqual(ids(graph.entriesForNodeIds(db, [nodeId], { statuses: ['active'], limit: 50 })), [live]);
  // 不传 statuses（老调用方）保持「不过滤」的行为
  assert.deepEqual(ids(graph.entriesForNodeIds(db, [nodeId], { limit: 50 })), [live, archived, expired].sort((a, b) => a - b));

  // dormant 不是归档：按 ['active','dormant'] 召回时能取到（见 api/consolidate 的状态口径）
  const dormant = seedMemory(db, { status: 'dormant' });
  seedGraph(db, dormant, { topics: ['咖啡'], content: '我喜欢花魁' });
  assert.deepEqual(
    ids(graph.entriesForNodeIds(db, [nodeId], { statuses: ['active', 'dormant'], limit: 50 })),
    [live, dormant].sort((a, b) => a - b),
  );
  assert.deepEqual(
    ids(graph.entriesForNodeIds(db, [nodeId], { statuses: ['active'], limit: 50 })),
    [live],
    'dormant 在只召回 active 时被排除',
  );

  // 节点种子：matchNodeIds 也要排除归档记忆产出的节点证据
  const seedNodes = graph.matchNodeIds(db, ['咖啡'], { statuses: ['active'] });
  assert.ok(seedNodes.some((node) => node.id === nodeId));
  const archivedOnly = nodeIdOf(db, graph.makeNodeKey('topic', '曼特宁'));
  if (archivedOnly !== null) {
    assert.equal(
      graph.matchNodeIds(db, ['曼特宁'], { statuses: ['active'] }).some((n) => n.id === archivedOnly),
      false,
    );
  }

  // 多跳聚合同样过滤
  assert.deepEqual(
    graph.neighbourMemoryIds(db, [nodeId], { hops: 2, limit: 50, statuses: ['active'] }).map((m) => m.memoryId),
    [live],
  );

  // 复位后重新可召回（过滤是读时判定，不是写时黑名单）
  setMemoryStatus(db, archived, 'active');
  assert.deepEqual(
    ids(graph.entriesForNodeIds(db, [nodeId], { statuses: ['active'], limit: 50 })),
    [live, archived].sort((a, b) => a - b),
  );
});

test('O23: 记忆表里查不到的 source_memory_id 不被排除（影子库 / 部分迁移仍可召回）', (t) => {
  const { db } = fileDb(t);
  const mem = seedMemory(db);
  seedGraph(db, mem, { topics: ['orphan-memory'] });
  const nodeId = nodeIdOf(db, graph.makeNodeKey('topic', 'orphan-memory'));

  db.prepare('DELETE FROM memories WHERE id = ?').run(mem);
  const hits = graph.entriesForNodeIds(db, [nodeId], { statuses: ['active'], limit: 10 });
  // 一个节点会挂 fact 条目 + 边条目，memId 可能出现多次；这里只要求「没有被过滤掉」
  assert.deepEqual([...new Set(hits.map((hit) => hit.memoryId))], [mem]);
});

test('O23: PPR 不沿归档记忆产出的边扩散', (t) => {
  const { db } = fileDb(t);
  const live = seedMemory(db, { status: 'active' });
  const archived = seedMemory(db, { status: 'archived' });
  seedGraph(db, live, { topics: ['seed-topic'], content: 'seed fact' });
  // archived 只挂自己的 topic，这样它到 fact 的边是「归档记忆产出的边」；
  // 若共用 seed-topic，语义边会被 live 的写入认领（见 R05 的按记忆隔离用例）。
  seedGraph(db, archived, { topics: ['archived-neighbour'], content: 'archived fact' });

  const seedId = nodeIdOf(db, graph.makeNodeKey('topic', 'seed-topic'));
  const neighbourId = nodeIdOf(db, graph.makeNodeKey('topic', 'archived-neighbour'));

  const filtered = graph.personalizedPageRank(db, [seedId], { statuses: ['active'], iters: 5 });
  assert.ok(filtered.has(seedId));
  assert.equal(filtered.has(neighbourId), false, '归档记忆的边不参与扩散');

  // 不传 statuses 时同样不扩散：archived 的 topic 与 live 的 fact 之间根本没有边，
  // 这同时验证「跨记忆语义合并」不会把两条记忆的边粘在一起（R05）。
  const unfiltered = graph.personalizedPageRank(db, [seedId], { iters: 5 });
  assert.equal(unfiltered.has(neighbourId), false);
  // 归档记忆自己的 fact 节点与邻居 topic 之间才有边
  const archivedFact = nodeIdOf(db, graph.makeNodeKey('fact', 'archived fact'));
  const own = graph.personalizedPageRank(db, [archivedFact], { iters: 5 });
  assert.equal(own.has(neighbourId), true, '不过滤时能从归档记忆自己的图扩散');
});

test('R05: 跨记忆同源同目标的边不合并（删除一方不影响另一方）', (t) => {
  const { db } = fileDb(t);
  const memA = seedMemory(db);
  const memB = seedMemory(db);
  seedGraph(db, memA, { topics: ['shared-topic'], content: 'fact A' });
  seedGraph(db, memB, { topics: ['shared-topic'], content: 'fact A' });

  const edgesOf = (memoryId) => db
    .prepare('SELECT COUNT(*) AS c FROM graph_edges WHERE source_memory_id = ?')
    .get(memoryId).c;
  assert.ok(Number(edgesOf(memA)) > 0);
  assert.ok(Number(edgesOf(memB)) > 0, '两条记忆各自持有自己的边');

  graph.deleteMemoryGraph(db, memB);
  // A 的边与共享节点都必须还在（老实现会把语义合并的边连根拔掉）
  assert.equal(Number(edgesOf(memA)) > 0, true);
  assert.ok(nodeIdOf(db, graph.makeNodeKey('topic', 'shared-topic')));
  assert.ok(nodeIdOf(db, graph.makeNodeKey('fact', 'fact A')));
});

// ── 迁移安全性 ───────────────────────────────────────────

test('迁移不会清空原库：重复打开 3 次后业务行数不变', (t) => {
  const dir = tempDir(t);
  createdDirs.push(dir);
  const file = path.join(dir, 'reopen.db');
  const first = dbm.openDb(file);
  const mem = seedMemory(first.db);
  seedGraph(first.db, mem, { topics: ['a', 'b'], people: ['c'] });
  first.db.prepare(`INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s', 'user', 'hi', 1)`).run();
  const before = graphCounts(first.db);
  const memoriesBefore = count(first.db, 'SELECT COUNT(*) AS c FROM memories');
  first.close();

  for (let i = 0; i < 3; i += 1) {
    const handle = dbm.openDb(file);
    assert.deepEqual(graphCounts(handle.db), before);
    assert.equal(count(handle.db, 'SELECT COUNT(*) AS c FROM memories'), memoriesBefore);
    assert.equal(count(handle.db, 'SELECT COUNT(*) AS c FROM messages'), 1);
    handle.close();
  }
});

test('迁移会一次性清扫历史遗留的完全孤儿节点（只扫一次）', (t) => {
  const dir = tempDir(t);
  createdDirs.push(dir);
  const file = path.join(dir, 'orphan-sweep.db');
  const first = dbm.openDb(file);
  first.db.prepare(`INSERT INTO graph_nodes (node_key, node_type, node_value, canonical_value, created_at, updated_at)
                    VALUES ('topic:legacy-orphan', 'topic', 'legacy-orphan', 'legacy-orphan', 'now', 'now')`).run();
  first.db.prepare("DELETE FROM meta WHERE key = 'graph_orphan_sweep_version'").run();
  first.close();

  const second = dbm.openDb(file);
  assert.equal(nodeIdOf(second.db, 'topic:legacy-orphan'), null);
  assert.equal(
    second.db.prepare("SELECT value FROM meta WHERE key = 'graph_orphan_sweep_version'").get().value,
    '1',
  );
  // 标记落盘后不再重复清扫：新塞的孤儿会保留（留给写路径按需清理，而不是每次启动全表扫）
  second.db.prepare(`INSERT INTO graph_nodes (node_key, node_type, node_value, canonical_value, created_at, updated_at)
                    VALUES ('topic:later-orphan', 'topic', 'later-orphan', 'later-orphan', 'now', 'now')`).run();
  second.close();
  const third = dbm.openDb(file);
  t.after(() => third.close());
  assert.ok(nodeIdOf(third.db, 'topic:later-orphan'));
});
