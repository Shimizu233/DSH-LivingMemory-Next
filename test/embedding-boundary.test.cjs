'use strict';

process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dbm = require('../dist/src/db');
const llm = require('../dist/src/llm');
const extract = require('../dist/src/extract');
const recall = require('../dist/src/recall');
const { tokenizeForIndex } = require('../dist/src/jieba');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-embedding-boundary-'));
const handles = [];
let sequence = 0;
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function freshDb() {
  const handle = dbm.openDb(path.join(tmpRoot, `case-${++sequence}.sqlite3`));
  handles.push(handle);
  return handle;
}

function addMemory(db, content, sessionId = 's1') {
  const now = dbm.nowSec();
  return dbm.insertMemory(db, {
    atom_type: 'factual', content, content_tokens: tokenizeForIndex(content), entities: [],
    importance: 0.5, confidence: 0.8, status: 'active', decay_type: 'exponential', base_ttl_days: 180,
    session_id: sessionId, scope: 'session', created_at: now, updated_at: now,
  });
}

function cfgOf(extra = {}) {
  return {
    embedding: 'full', embeddingModel: 'boundary-model', embeddingDim: 4,
    embeddingDocumentPrefix: 'passage: ', embeddingQueryPrefix: 'query: ',
    rerank: false, ...extra,
  };
}

test.after(() => {
  for (const handle of handles) {
    try { handle.close(); } catch { /* already closed */ }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('真实写入与查询边界分别套 document/query 前缀，并建立可复用签名', async () => {
  const { db } = freshDb();
  const id = addMemory(db, '龙井茶礼盒售价两百元');
  const cfg = cfgOf();
  const documentInputs = [];
  const ok = await extract.writeMemoryVector(db, {
    memoryId: id, text: '龙井茶礼盒售价两百元', cfg, logger,
    embedder: async (text) => {
      documentInputs.push(text);
      return [1, 0, 0, 0];
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(documentInputs, ['passage: 龙井茶礼盒售价两百元']);
  assert.ok(dbm.getMemory(db, id).vector);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), {
    model: 'boundary-model', dim: 4, documentPrefix: 'passage: ',
  });

  const queryInputs = [];
  const result = await recall.vectorChannel(db, cfg, '龙井茶', {
    limit: 5, statuses: ['active'], sessionId: 's1', scope: 'session-first', logger,
    embedder: async (text) => {
      queryInputs.push(text);
      return [1, 0, 0, 0];
    },
  });
  assert.equal(result.skipped, null);
  assert.deepEqual(queryInputs, ['query: 龙井茶']);
  assert.deepEqual(result.ranked.map(hit => hit.id), [id]);

  const changedQuery = await recall.vectorChannel(db, { ...cfg, embeddingQueryPrefix: 'new-query: ' }, '龙井茶', {
    limit: 5, statuses: ['active'], sessionId: 's1', scope: 'session-first', logger,
    embedder: async (text) => {
      assert.equal(text, 'new-query: 龙井茶');
      return [1, 0, 0, 0];
    },
  });
  assert.equal(changedQuery.ranked.length, 1, '只改查询前缀不要求重嵌文档');
});

test('自动批量写向量只套一次文档前缀', async () => {
  const { db } = freshDb();
  const first = addMemory(db, '第一条记忆');
  const second = addMemory(db, '第二条记忆');
  const inputs = [];
  const extractor = new extract.MemoryExtractor({
    db, cfg: cfgOf({ embeddingDocumentPrefix: 'D:' }), logger,
    embedder: async (text) => {
      inputs.push(text);
      return [1, 0, 0, 0];
    },
  });
  const written = await extractor._writeVectors([
    { id: first, content: '第一条记忆' },
    { id: second, content: '第二条记忆' },
  ]);
  assert.equal(written, 2);
  assert.deepEqual(inputs, ['D:第一条记忆', 'D:第二条记忆']);
  assert.ok(dbm.getMemory(db, first).vector);
  assert.ok(dbm.getMemory(db, second).vector);
});

test('旧向量需要迁移时，写入与查询都在联网前拒绝并给出诊断', async () => {
  const { db } = freshDb();
  const id = addMemory(db, '旧空间记忆');
  const oldBlob = llm.toBlob([1, 0, 0, 0]);
  dbm.updateMemory(db, id, { vector: oldBlob });
  const cfg = cfgOf({ embeddingDocumentPrefix: 'new-space: ' });
  let calls = 0;
  const embedder = async () => {
    calls += 1;
    return [1, 0, 0, 0];
  };
  const ok = await extract.writeMemoryVector(db, {
    memoryId: id, text: '旧空间记忆', cfg, logger, embedder,
  });
  assert.equal(ok, false);
  assert.equal(calls, 0);
  assert.deepEqual([...dbm.getMemory(db, id).vector], [...oldBlob]);

  const channel = await recall.vectorChannel(db, cfg, '另一个查询', {
    limit: 5, statuses: ['active'], sessionId: 's1', scope: 'session-first', logger, embedder,
  });
  assert.equal(channel.skipped, 'migration_required');
  assert.equal(channel.diagnostics.reason, 'legacy_vectors_require_reembed');
  assert.match(channel.diagnostics.diagnostic, /migration_required/);
  assert.equal(calls, 0);

  const searched = await recall.searchMemories(db, {
    query: '完全不同且无词面命中', cfg: { ...cfg, embedding: 'query' }, embedder, logger,
  });
  assert.equal(searched.diagnostics.vectorSkipped, 'migration_required');
  assert.equal(searched.diagnostics.vectorSpace.reason, 'legacy_vectors_require_reembed');
  assert.equal(calls, 0);
});

test('无签名旧向量遇同维新 model + 空 documentPrefix：写入与查询仍在联网前拒绝（legacy_space_unverified）', async () => {
  const { db } = freshDb();
  const id = addMemory(db, '无签名旧模型记忆');
  const oldBlob = llm.toBlob([1, 0, 0, 0]);
  dbm.updateMemory(db, id, { vector: oldBlob });
  // 维度与旧向量完全相同（4 维），只换模型、保持空前缀：不能因同维就 legacy 兼容混库。
  const cfg = cfgOf({
    embeddingModel: 'new-boundary-model',
    embeddingDim: 4,
    embeddingDocumentPrefix: '',
    embeddingQueryPrefix: 'query: ',
  });
  let calls = 0;
  const embedder = async () => {
    calls += 1;
    return [1, 0, 0, 0];
  };

  const ok = await extract.writeMemoryVector(db, {
    memoryId: id, text: '无签名旧模型记忆', cfg, logger, embedder,
  });
  assert.equal(ok, false);
  assert.equal(calls, 0, '写入在 embedding 请求前拒绝');
  assert.deepEqual([...dbm.getMemory(db, id).vector], [...oldBlob], '旧向量保持不变');
  assert.equal(dbm.readEmbeddingSpaceSignature(db), null, '拒绝时不能落新签名');

  const channel = await recall.vectorChannel(db, cfg, '另一个查询', {
    limit: 5, statuses: ['active'], sessionId: 's1', scope: 'session-first', logger, embedder,
  });
  assert.equal(channel.skipped, 'migration_required');
  assert.equal(channel.diagnostics.reason, 'legacy_space_unverified');
  assert.match(channel.diagnostics.diagnostic, /^migration_required:/);
  assert.match(channel.diagnostics.diagnostic, /BAAI\/bge-m3/);
  assert.match(channel.diagnostics.diagnostic, /1024/);
  assert.match(channel.diagnostics.diagnostic, /new-boundary-model/);
  assert.equal(channel.ranked.length, 0);
  assert.equal(calls, 0, '向量查询在 embedding 请求前跳过');

  const searched = await recall.searchMemories(db, {
    query: '完全不同且无词面命中', cfg: { ...cfg, embedding: 'query' }, embedder, logger,
  });
  assert.equal(searched.diagnostics.vectorSkipped, 'migration_required');
  assert.equal(searched.diagnostics.vectorSpace.reason, 'legacy_space_unverified');
  assert.equal(calls, 0, '完整召回也不得为同维新模型花查询 embedding');
  assert.deepEqual([...dbm.getMemory(db, id).vector], [...oldBlob]);
  assert.equal(dbm.readEmbeddingSpaceSignature(db), null);
});
