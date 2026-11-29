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
