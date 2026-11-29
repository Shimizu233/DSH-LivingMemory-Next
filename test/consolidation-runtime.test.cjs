'use strict';

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbm = require('../dist/src/db');
const atom = require('../dist/src/atom');
const consolidateModule = require('../dist/src/consolidate');
const recall = require('../dist/src/recall');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-consolidation-runtime-'));
const handle = dbm.openDb(path.join(tmp, 'memory.sqlite3'));

test.after(() => {
  handle.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('整合在重入时非阻塞返回 already_running，并在完成后释放锁', () => {
  const { db } = handle;
  const originalPrepare = db.prepare;
  let nested;
  db.prepare = function (sql, ...args) {
    if (!nested && String(sql).includes('SELECT * FROM memories')) {
      nested = consolidateModule.consolidate(db, {}, { dryRun: true });
    }
    return originalPrepare.call(this, sql, ...args);
  };
  try {
    consolidateModule.consolidate(db, {}, { dryRun: true });
  } finally {
    db.prepare = originalPrepare;
  }
  assert.deepEqual(nested, { skipped: true, reason: 'already_running' });
  const after = consolidateModule.consolidate(db, {}, { dryRun: true });
  assert.notEqual(after.skipped, true);
});

test('历史未知 atom_type 读侧归一并聚合，去重告警只出现一次', () => {
  atom.resetUnknownTypeWarnings();
  const warnings = [];
  const opts = { warn: message => warnings.push(message) };
  assert.equal(atom.normalizeAtomType('rule', opts), 'unknown');
  assert.equal(atom.normalizeAtomType('rule', opts), 'unknown');
  assert.equal(warnings.length, 1);

  handle.db.prepare("INSERT INTO memories(atom_type,content,status,created_at,updated_at) VALUES('rule','历史规则','active',1,1)").run();
  const row = handle.db.prepare('SELECT * FROM memories ORDER BY id DESC LIMIT 1').get();
  assert.equal(dbm.hydrate(row).atom_type, 'unknown');
  const stats = dbm.stats(handle.db);
  assert.equal(stats.byType.rule, undefined);
  assert.ok(stats.byType.unknown >= 1);
});

test('rerank 超时日志区分 timeout 并带耗时、配置与候选数', async () => {
  const warnings = [];
  const hits = [1, 2].map(id => ({ id, memory: { id, content: `记忆 ${id}` }, score: 0.5 }));
  const result = await recall.applyRerank(hits, {
    query: '测试',
    cfg: { rerank: true, rerankTimeoutMs: 50, rerankCandidateK: 10 },
    reranker: async () => { throw new Error('rerank timeout'); },
    logger: { warn: message => warnings.push(message), debug() {}, info() {}, error() {} },
  });
  assert.equal(result.hits, hits);
  assert.equal(result.diagnostics.timedOut, true);
  assert.equal(result.diagnostics.error, 'rerank timeout');
  assert.ok(result.diagnostics.ms >= 0);
  assert.ok(warnings.some(message => message.includes('timeoutMs=50') && message.includes('candidates=2')));
});
