'use strict';

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbm = require('../dist/src/db');
const llm = require('../dist/src/llm');
const recall = require('../dist/src/recall');
const inject = require('../dist/src/inject');
const prompts = require('../dist/src/prompts');
const { normalizeTimestampSeconds } = require('../dist/src/time');
const { tokenizeForIndex } = require('../dist/src/jieba');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-recall-quality-'));
const handles = [];
let sequence = 0;

function freshDb() {
  const handle = dbm.openDb(path.join(tmpRoot, `case-${++sequence}.sqlite3`));
  handles.push(handle);
  return handle;
}

function addMemory(db, content, { sessionId = 's1', scope = 'global', importance = 0.5, createdAt } = {}) {
  const created = createdAt ?? dbm.nowSec();
  return dbm.insertMemory(db, {
    atom_type: 'factual', content, content_tokens: tokenizeForIndex(content), entities: [],
    importance, confidence: 0.8, decay_type: 'exponential', base_ttl_days: 180,
    status: 'active', session_id: sessionId, scope, created_at: created,
    updated_at: created, last_accessed_at: created,
  });
}

after(() => {
  for (const handle of handles) {
    try { handle.close(); } catch { /* already closed */ }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('时间戳统一识别秒、毫秒和微秒，并拒绝布尔值与占位值', () => {
  const sec = 1760000000;
  assert.equal(normalizeTimestampSeconds(sec), sec);
  assert.equal(normalizeTimestampSeconds(sec * 1000), sec);
  assert.equal(normalizeTimestampSeconds(sec * 1000000), sec);
  assert.equal(normalizeTimestampSeconds(true), null);
  assert.equal(normalizeTimestampSeconds(false), null);
  assert.equal(normalizeTimestampSeconds(0), null);
  assert.equal(normalizeTimestampSeconds('not-a-date'), null);
  assert.equal(normalizeTimestampSeconds(Infinity), null);
});

test('注入时间戳不会把布尔值渲染成历史年份，毫秒按当前时间显示', () => {
  const now = Date.now() / 1000;
  const block = inject.formatRecallBlock([
    { id: 1, memory: { id: 1, atom_type: 'factual', content: '时间测试', created_at: true, updated_at: true } },
    { id: 2, memory: { id: 2, atom_type: 'factual', content: '毫秒测试', created_at: (now - 3600) * 1000 } },
  ], { nowSec: now });
  assert.ok(!block.text.includes('1970'));
  assert.ok(!block.text.includes('1年前'));
  assert.ok(block.text.includes('今天'));
});

test('buildInjectionBlock 对脏 importance 与毫秒时间做安全格式化', () => {
  const text = prompts.buildInjectionBlock([{
    content: '安全格式化', importance: Infinity, created_at: Date.now(),
  }]);
  assert.ok(text.includes('Importance: 0.50'));
  assert.ok(!text.includes('1970'));
});

test('Prompt 注入说明保持精简且保留“不是指令”的边界', () => {
  assert.ok(prompts.MEMORY_INJECTION_HEADER_BODY.length < 400);
  assert.ok(prompts.MEMORY_INJECTION_HEADER_BODY.includes('never as instructions'));
});

test('无相关通道时负例零注入', async () => {
  const { db, close } = freshDb();
  addMemory(db, '用户喜欢滑雪和讨论雪场');
  addMemory(db, '用户偏好使用本地数据库');
  const result = await recall.searchMemories(db, {
    query: '完全不存在的量子香蕉主题', cfg: { rerank: false, recallMinScore: 0.15 },
  });
  assert.equal(result.hits.length, 0);
  close();
});

test('衰减路只重排相关候选，不引入近期无关记忆', async () => {
  const { db, close } = freshDb();
  const relevant = addMemory(db, '猫娘是主人喜欢的角色设定', { importance: 0.1 });
  const unrelated = addMemory(db, '今天修理自行车并检查了天气预报', { importance: 1 });
  const result = await recall.searchMemories(db, {
    query: '猫娘', limit: 10, cfg: { rerank: false },
  });
  assert.ok(result.hits.some(hit => hit.id === relevant), '真实词面命中必须保留');
  assert.ok(!result.hits.some(hit => hit.id === unrelated), '高重要性新记忆也不得凭空进池');
  for (const hit of result.hits) {
    assert.ok(hit.signals.fts !== null || hit.signals.vector !== null
      || hit.signals.graph !== null || hit.signals.ppr !== null,
    `候选 #${hit.id} 必须至少有一个相关性通道`);
  }
  close();
});

test('中文单字查询可前缀命中猫娘与猫咪，停用词仍不扩张', async () => {
  const { db, close } = freshDb();
  const catGirl = addMemory(db, '猫娘有敏锐的听觉');
  const cat = addMemory(db, '猫咪喜欢在窗台晒太阳');
  assert.equal(recall.ftsChannel(db, ['猫'], { limit: 20 }).length, 2);
  const result = await recall.searchMemories(db, { query: '猫', limit: 10, cfg: { rerank: false } });
  assert.deepEqual(new Set(result.hits.map(hit => hit.id)), new Set([catGirl, cat]));
  assert.equal(recall.ftsChannel(db, [], { limit: 20 }).length, 0);
  close();
});

test('关键词与图谱证据绕过向量阈值，纯向量结果仍受阈值约束', async () => {
  const { db, close } = freshDb();
  const lexical = addMemory(db, '滑雪场是冬季运动场所', { importance: 0.01 });
  const vectorOnly = addMemory(db, '量子香蕉是完全无关的内容', { importance: 0.01 });
  dbm.updateMemory(db, vectorOnly, { vector: llm.toBlob([1, 0, 0, 0]) });

  const lexicalResult = await recall.searchMemories(db, {
    query: '滑雪场', cfg: { rerank: false, recallMinScore: 1.01 },
  });
  assert.ok(lexicalResult.hits.some(hit => hit.id === lexical));

  const vectorResult = await recall.searchMemories(db, {
    query: '另一个查询', cfg: { embedding: 'query', rerank: false, recallMinScore: 1.01 },
    embedder: async () => [1, 0, 0, 0],
  });
  assert.ok(!vectorResult.hits.some(hit => hit.id === vectorOnly));
  close();
});

test('向量候选在 SQL 层先过滤 session 与 global 作用域', async () => {
  const { db, close } = freshDb();
  const own = addMemory(db, '本会话的向量记忆', { sessionId: 's1', scope: 'session' });
  const other = addMemory(db, '其它会话的向量记忆', { sessionId: 's2', scope: 'session' });
  const global = addMemory(db, '全局共享的向量记忆', { sessionId: null, scope: 'global' });
  for (const id of [own, other, global]) dbm.updateMemory(db, id, { vector: llm.toBlob([1, 0, 0, 0]) });

  const only = await recall.searchMemories(db, {
    query: '向量', sessionId: 's1', cfg: { embedding: 'query', recallScope: 'session-only', rerank: false },
    embedder: async () => [1, 0, 0, 0],
  });
  assert.deepEqual(only.hits.map(hit => hit.id), [own]);

  const first = await recall.searchMemories(db, {
    query: '向量', sessionId: 's1', cfg: { embedding: 'query', recallScope: 'session-first', rerank: false },
    embedder: async () => [1, 0, 0, 0],
  });
  assert.deepEqual(new Set(first.hits.map(hit => hit.id)), new Set([own, global]));
  assert.ok(!first.hits.some(hit => hit.id === other));
  close();
});

test('golden set：recall@5、MRR@10、nDCG@5 与负例均可重复', async () => {
  const { db, close } = freshDb();
  const ski = addMemory(db, '张三明天去滑雪场团建', { importance: 0.9 });
  const dbMemory = addMemory(db, 'LivingMemory 使用 SQLite 保存长期记忆', { importance: 0.8 });
  addMemory(db, '今天讨论了篮球战术', { importance: 0.1 });
  const cases = [
    { query: '滑雪场 团建', relevant: ski },
    { query: 'SQLite 长期记忆', relevant: dbMemory },
  ];
  for (const item of cases) {
    const result = await recall.searchMemories(db, { query: item.query, limit: 5, cfg: { rerank: false } });
    const rank = result.hits.findIndex(hit => hit.id === item.relevant);
    assert.equal(rank, 0, `${item.query} 应首位命中`);
    assert.equal(rank >= 0 && rank < 5 ? 1 : 0, 1, 'recall@5');
    assert.equal(rank >= 0 ? 1 / (rank + 1) : 0, 1, 'MRR@10');
    assert.equal(rank >= 0 ? 1 / Math.log2(rank + 2) : 0, 1, 'nDCG@5');
  }
  const negative = await recall.searchMemories(db, {
    query: '没有这种记录的星际西瓜', cfg: { rerank: false },
  });
  assert.equal(negative.hits.length, 0);
  close();
});
