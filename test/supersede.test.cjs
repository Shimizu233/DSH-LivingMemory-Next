'use strict';

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dbm = require('../dist/src/db');
const extract = require('../dist/src/extract');
const recall = require('../dist/src/recall');
const prompts = require('../dist/src/prompts');
const { detectContradiction } = require('../dist/src/consolidate');
const { tokenizeForIndex } = require('../dist/src/jieba');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-supersede-'));
const handle = dbm.openDb(path.join(tmp, 'memory.sqlite3'));

test.after(() => {
  handle.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('模型明确替代的旧记忆保留血缘且不再召回，重复处理不重复计数', async () => {
  const { db } = handle;
  const now = dbm.nowSec();
  const oldId = dbm.insertMemory(db, {
    atom_type: 'factual', content: '旧结论：项目使用旧存储方案', content_tokens: tokenizeForIndex('旧结论 存储'),
    importance: 0.5, confidence: 0.8, status: 'active', decay_type: 'exponential', base_ttl_days: 180,
    session_id: 's1', created_at: now, updated_at: now,
  });
  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'global' } });
  const parsed = extract.normalizeParsedSummary({
    summary: '用户已经确认项目切换到新的存储方案，旧结论不再适用。',
    key_facts: ['项目改用新的存储方案'],
    importance: 0.8,
    atoms: [{ content: '项目改用新的存储方案', type: 'factual', importance: 0.8 }],
    superseded_memory_ids: [String(oldId), oldId, -1, 'bad'],
  });
  assert.deepEqual(parsed.superseded_memory_ids, [oldId]);

  const result = await extractor._persist({ parsed, sessionId: 's1', source: 'test', messages: [] });
  assert.equal(result.created, 1);
  assert.equal(result.superseded, 1);
  const old = dbm.getMemory(db, oldId);
  assert.equal(old.status, 'superseded');
  assert.equal(old.merged_into, result.ids[0]);
  assert.equal(old.meta.superseded_by, result.ids[0]);
  assert.equal(old.meta.supersede_reason, 'model_supersede');

  const hits = await recall.searchMemories(db, {
    query: '旧存储方案', cfg: { rerank: false }, limit: 10,
  });
  assert.ok(!hits.hits.some(hit => hit.id === oldId));

  const repeated = await extractor._persist({ parsed, sessionId: 's1', source: 'test', messages: [] });
  assert.equal(repeated.superseded, 0);
});

function addMemory(db, content, {
  sessionId = 's1', personaId = null, scope = 'global', status = 'active', importance = 0.5,
} = {}) {
  const now = dbm.nowSec();
  return dbm.insertMemory(db, {
    atom_type: 'preference', content, content_tokens: tokenizeForIndex(content), entities: [],
    importance, confidence: 0.8, status, decay_type: 'exponential', base_ttl_days: 180,
    session_id: sessionId, persona_id: personaId, scope, created_at: now, updated_at: now,
  });
}

test('抽取提示只提供同会话同人格同 scope 的可取代记忆及真实 ID', () => {
  const { db } = handle;
  const active = addMemory(db, '当前作用域的旧偏好', { sessionId: 'prompt-s', personaId: 'p1' });
  const dormant = addMemory(db, '休眠但仍可纠正的偏好', { sessionId: 'prompt-s', personaId: 'p1', status: 'dormant' });
  addMemory(db, '其它会话的偏好', { sessionId: 'other', personaId: 'p1' });
  addMemory(db, '其它人格的偏好', { sessionId: 'prompt-s', personaId: 'p2' });
  addMemory(db, '其它作用域的偏好', { sessionId: 'prompt-s', personaId: 'p1', scope: 'session' });
  addMemory(db, '已经过期的偏好', { sessionId: 'prompt-s', personaId: 'p1', status: 'expired' });

  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'global' } });
  const existing = extractor._recentMemoriesForPrompt('prompt-s', 'p1');
  assert.deepEqual(new Set(existing.map(row => row.id)), new Set([active, dormant]));
  const rendered = prompts.renderExistingMemories(existing);
  assert.ok(rendered.includes(`#${active} `));
  assert.ok(rendered.includes(`#${dormant} `));
  assert.ok(!rendered.includes('其它会话'));
});

test('高相似反义在没有显式 ID 时也不得被近重复强化吞掉', async () => {
  const { db } = handle;
  const oldId = addMemory(db, '用户喜欢喝茶', { sessionId: 'opposite', importance: 0.9 });
  const old = dbm.getMemory(db, oldId);
  const item = { content: '用户现在不喜欢喝茶了', atom_type: 'preference', entities: [] };
  assert.equal(detectContradiction(old, item).contradicts, true);
  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'global' } });
  assert.equal(extractor._findDuplicate(item, { sessionId: 'opposite' }), null);

  const parsed = extract.normalizeParsedSummary({
    summary: '用户现在不喜欢喝茶了', key_facts: ['用户现在不喜欢喝茶了'], importance: 0.4,
    atoms: [{ content: item.content, type: 'preference', importance: 0.4 }],
  });
  const result = await extractor._persist({ parsed, sessionId: 'opposite', source: 'test' });
  assert.equal(result.created, 1);
  assert.equal(result.merged, 0);
  assert.equal(dbm.getMemory(db, oldId).status, 'active');
  assert.equal(dbm.getMemory(db, result.ids[0]).content, item.content);
});

test('多原子纠错逐条绑定 replacement，不再统一指向 ids[0]', async () => {
  const { db } = handle;
  const tea = addMemory(db, '用户喜欢喝茶', { sessionId: 'multi', importance: 0.9 });
  const storage = addMemory(db, '项目使用旧存储方案', { sessionId: 'multi', importance: 0.8 });
  const parsed = extract.normalizeParsedSummary({
    summary: '用户纠正了偏好，项目也切换了存储', key_facts: [], importance: 0.6,
    atoms: [
      { content: '用户现在不喜欢喝茶了', type: 'preference', importance: 0.4, supersedes_memory_id: tea },
      { content: '项目改用新的存储方案', type: 'factual', importance: 0.7, supersedes_memory_id: storage },
      { content: '用户住在杭州', type: 'factual', importance: 0.5 },
    ],
  });
  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'global' } });
  const result = await extractor._persist({ parsed, sessionId: 'multi', source: 'test' });
  assert.equal(result.created, 3);
  assert.equal(result.superseded, 2);
  const newTea = dbm.getMemory(db, result.ids[0]);
  const newStorage = dbm.getMemory(db, result.ids[1]);
  assert.deepEqual(newTea.meta.supersedes_memory_ids, [tea]);
  assert.deepEqual(newStorage.meta.supersedes_memory_ids, [storage]);
  assert.equal(dbm.getMemory(db, tea).merged_into, newTea.id);
  assert.equal(dbm.getMemory(db, storage).merged_into, newStorage.id);
  assert.equal(dbm.getMemory(db, tea).importance, 0.9, '取代不得被重要性高低反转');
});

test('跨会话与终态旧 ID 不生效，新证据仍独立保留', async () => {
  const { db } = handle;
  const other = addMemory(db, '其它会话喜欢喝茶', { sessionId: 'other-owner' });
  const expired = addMemory(db, '已经过期的旧偏好', { sessionId: 'scope-guard', status: 'expired' });
  const parsed = extract.normalizeParsedSummary({
    summary: '当前会话形成新偏好', key_facts: [], importance: 0.5,
    atoms: [{ content: '当前会话现在不喝茶', type: 'preference', supersedes_memory_id: other }],
    superseded_memory_ids: [expired],
  });
  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'global' } });
  const result = await extractor._persist({ parsed, sessionId: 'scope-guard', source: 'test' });
  assert.equal(result.created, 1);
  assert.equal(result.superseded, 0);
  assert.equal(dbm.getMemory(db, other).status, 'active');
  assert.equal(dbm.getMemory(db, expired).status, 'expired');
});

test('越权 persona 的显式纠错不得合并强化当前 persona 的同文旧条', async () => {
  const { db } = handle;
  const sessionId = 'invalid-persona-target';
  const own = addMemory(db, '项目使用旧存储方案', { sessionId, personaId: 'p1' });
  const other = addMemory(db, '项目使用旧存储方案', { sessionId, personaId: 'p2' });
  const parsed = extract.normalizeParsedSummary({
    summary: '项目使用旧存储方案', key_facts: [], importance: 0.6,
    atoms: [{ content: '项目使用旧存储方案', type: 'factual', supersedes_memory_id: other }],
  });
  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'global' } });
  const result = await extractor._persist({ parsed, sessionId, personaId: 'p1', source: 'test' });
  assert.equal(result.created, 1);
  assert.equal(result.merged, 0);
  assert.equal(result.superseded, 0);
  assert.equal(dbm.getMemory(db, own).reinforced_count, 0);
  assert.equal(dbm.getMemory(db, other).reinforced_count, 0);
  assert.equal(dbm.getMemory(db, result.ids[0]).persona_id, 'p1');
});

test('越权 scope 的显式纠错不得合并强化同会话其它 scope 旧条', async () => {
  const { db } = handle;
  const sessionId = 'invalid-scope-target';
  const sessionOld = addMemory(db, '工作目录在旧服务器', { sessionId, scope: 'session' });
  const globalOld = addMemory(db, '工作目录在旧服务器', { sessionId, scope: 'global' });
  const parsed = extract.normalizeParsedSummary({
    summary: '工作目录在旧服务器', key_facts: [], importance: 0.6,
    atoms: [{ content: '工作目录在旧服务器', type: 'factual', supersedes_memory_id: globalOld }],
  });
  const extractor = new extract.MemoryExtractor({ db, cfg: { embedding: 'off', memoryScope: 'session' } });
  const result = await extractor._persist({ parsed, sessionId, source: 'test' });
  assert.equal(result.created, 1);
  assert.equal(result.merged, 0);
  assert.equal(result.superseded, 0);
  assert.equal(dbm.getMemory(db, sessionOld).reinforced_count, 0);
  assert.equal(dbm.getMemory(db, globalOld).reinforced_count, 0);
  assert.equal(dbm.getMemory(db, result.ids[0]).scope, 'session');
});

test('向量等待期间切为只读也不会留下新旧双 active，恢复后重跑幂等', async () => {
  const { db } = handle;
  const oldId = addMemory(db, '用户喜欢咖啡', { sessionId: 'atomic', importance: 0.9 });
  let writable = true;
  const extractor = new extract.MemoryExtractor({
    db,
    cfg: { embedding: 'full', embeddingDim: 4, memoryScope: 'global' },
    canWrite: () => writable,
    embedder: async () => {
      writable = false;
      return [1, 0, 0, 0];
    },
  });
  const parsed = extract.normalizeParsedSummary({
    summary: '用户现在不喜欢咖啡了', key_facts: [], importance: 0.4,
    atoms: [{ content: '用户现在不喜欢咖啡了', type: 'preference', importance: 0.4, supersedes_memory_id: oldId }],
  });
  await assert.rejects(extractor._persist({ parsed, sessionId: 'atomic', source: 'test' }), /不是启用模式/);
  const old = dbm.getMemory(db, oldId);
  assert.equal(old.status, 'superseded');
  const replacement = dbm.getMemory(db, old.merged_into);
  assert.equal(replacement.status, 'active');
  assert.equal(replacement.content, '用户现在不喜欢咖啡了');

  writable = true;
  const repeated = await extractor._persist({ parsed, sessionId: 'atomic', source: 'test' });
  assert.equal(repeated.created, 0);
  assert.equal(repeated.superseded, 0);
  assert.equal(dbm.getMemory(db, oldId).merged_into, replacement.id);
});
