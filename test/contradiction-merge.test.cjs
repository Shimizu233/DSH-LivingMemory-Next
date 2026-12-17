'use strict';

// 离线：不读取本机密钥，不触网；数据库只落在系统临时目录。
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbm = require('../dist/src/db');
const llm = require('../dist/src/llm');
const { tokenizeForIndex } = require('../dist/src/jieba');
const consolidateModule = require('../dist/src/consolidate');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-contradiction-merge-'));
const openHandles = [];
let dbSeq = 0;

function freshDb() {
  const handle = dbm.openDb(path.join(tmpRoot, `case-${++dbSeq}.sqlite3`));
  openHandles.push(handle);
  return handle.db;
}

test.after(() => {
  for (const handle of openHandles) {
    try { handle.close(); } catch { /* 已关闭 */ }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// 同一个非零单位向量：两条记忆的余弦相似度严格为 1，必定进入去重候选。
const SAME_VECTOR = llm.toBlob([1, 0, 0, 0]);
const NOW = 1800000000;

function addMemory(db, content, {
  importance = 0.5,
  atomType = 'preference',
  sessionId = 's-contradiction',
  daysOld = 0,
  entities = [],
  vector = SAME_VECTOR,
  meta = {},
  withTokens = true,
} = {}) {
  const created = NOW - daysOld * 86400;
  return dbm.insertMemory(db, {
    atom_type: atomType,
    content,
    content_tokens: withTokens ? tokenizeForIndex(content) : '',
    entities,
    vector,
    importance,
    confidence: 0.8,
    status: 'active',
    session_id: sessionId,
    decay_type: 'exponential',
    base_ttl_days: atomType === 'planned' ? 2 : 180,
    created_at: created,
    updated_at: created,
    last_accessed_at: created,
    meta,
  });
}

function rowOf(db, id) {
  return dbm.getMemory(db, id);
}

function plainRow(id, content, entities = []) {
  return {
    id,
    content,
    content_tokens: tokenizeForIndex(content),
    entities,
    atom_type: 'preference',
  };
}

test('consolidate：向量相同且旧条 importance 更高，相反偏好也不得归档新纠正为 near_duplicate', () => {
  const db = freshDb();
  const oldId = addMemory(db, '用户喜欢喝茶', { importance: 0.9, daysOld: 10 });
  const newId = addMemory(db, '用户现在不喜欢喝茶了', { importance: 0.4, daysOld: 1 });

  // 前提校验：这个 bug 只在「相似度够高、旧条又更值钱」时暴露。
  const oldRow = rowOf(db, oldId);
  const newRow = rowOf(db, newId);
  const similarity = consolidateModule.pairSimilarity(oldRow, newRow);
  assert.equal(similarity.cosine, 1);
  assert.equal(similarity.similarity, 1);
  assert.ok(similarity.similarity >= 0.92);
  const verdict = consolidateModule.detectContradiction(oldRow, newRow);
  assert.equal(verdict.contradicts, true);
  assert.equal(verdict.reason, 'polarity:like');
  assert.equal(verdict.entity, null, '反义对可以没有任何 entities');

  const result = consolidateModule.consolidate(db, {}, { nowSec: NOW });
  assert.equal(result.merged, 0, '矛盾不得进入近重复合并');
  assert.equal(result.superseded, 1);
  assert.equal(result.totalSuperseded, 1);
  assert.equal(result.details.duplicates.length, 0);
  assert.equal(result.details.similarPairs.length, 0);
  assert.equal(result.details.contradictions.length, 1);
  assert.deepEqual(result.details.contradictions[0], {
    old: oldId,
    new: newId,
    reason: 'polarity:like',
    entity: null,
  });

  const oldAfter = rowOf(db, oldId);
  const newAfter = rowOf(db, newId);
  assert.equal(oldAfter.status, 'superseded', '旧偏好退出默认召回');
  assert.equal(oldAfter.merged_into, null, '矛盾替代不是合并，不能写 merged_into');
  assert.equal(oldAfter.meta.superseded_by, newId, '保留了旧条指向新纠正的血缘');
  assert.equal(oldAfter.meta.supersede_reason, 'polarity:like');
  assert.equal(oldAfter.meta.superseded_at, NOW);
  assert.equal(oldAfter.meta.supersede_reason === 'near_duplicate', false);
  assert.equal(oldAfter.meta.merged_from, undefined);

  assert.equal(newAfter.status, 'active', '低 importance 的新纠正必须保留 active');
  assert.equal(newAfter.importance, 0.4, '矛盾替代不按 importance 挑赢家，也不抬高新条');
  assert.equal(newAfter.merged_into, null);
  assert.equal(newAfter.meta.superseded_by, undefined);
  assert.equal(newAfter.meta.merged_from, undefined, '新条不应把旧条记为已合并进自己的重复');

  // 重复执行幂等：旧条已 superseded 不在扫描范围，新条不会二次归档或追加血缘。
  const repeated = consolidateModule.consolidate(db, {}, { nowSec: NOW + 60 });
  assert.equal(repeated.merged, 0);
  assert.equal(repeated.superseded, 0);
  assert.equal(repeated.totalSuperseded, 0);
  assert.equal(repeated.edgesAdded, 0);
  assert.equal(repeated.details.contradictions.length, 0);
  assert.equal(repeated.details.duplicates.length, 0);
  assert.deepEqual(rowOf(db, oldId), oldAfter, '重复整理不得重写旧条状态或血缘');
  assert.deepEqual(rowOf(db, newId), newAfter, '重复整理不得改动新条');
});

test('consolidate：同一偏好的真实改写（饮用/享用热茶 → 不喜欢喝茶）仍识别为矛盾，低重要性新纠正不被合并', () => {
  const rewrites = [
    ['用户平时喜欢饮用热茶', '用户现在平时不喜欢喝茶了'],
    ['用户每天早上喜欢享用热茶', '用户现在每天早上不喜欢喝茶了'],
  ];
  for (const [oldText, newText] of rewrites) {
    const db = freshDb();
    const oldId = addMemory(db, oldText, { importance: 0.9, daysOld: 10 });
    const newId = addMemory(db, newText, { importance: 0.4, daysOld: 1 });
    const oldRow = rowOf(db, oldId);
    const newRow = rowOf(db, newId);

    const similarity = consolidateModule.pairSimilarity(oldRow, newRow);
    assert.equal(similarity.cosine, 1, `${oldText} / ${newText}：前提是同向量`);
    assert.equal(similarity.similarity, 1);
    const verdict = consolidateModule.detectContradiction(oldRow, newRow);
    assert.equal(verdict.contradicts, true, `${oldText} / ${newText}`);
    assert.equal(verdict.reason, 'polarity:like');
    assert.equal(verdict.entity, null);

    const result = consolidateModule.consolidate(db, {}, { nowSec: NOW });
    assert.equal(result.merged, 0, `${oldText} / ${newText}：禁止按 near_duplicate 合并`);
    assert.equal(result.superseded, 1);
    assert.equal(result.totalSuperseded, 1);
    assert.equal(result.details.duplicates.length, 0);
    assert.equal(result.details.contradictions.length, 1);
    assert.deepEqual(result.details.contradictions[0], {
      old: oldId,
      new: newId,
      reason: 'polarity:like',
      entity: null,
    });

    const oldAfter = rowOf(db, oldId);
    const newAfter = rowOf(db, newId);
    assert.equal(oldAfter.status, 'superseded');
    assert.equal(oldAfter.merged_into, null);
    assert.equal(oldAfter.meta.superseded_by, newId);
    assert.equal(oldAfter.meta.supersede_reason, 'polarity:like');
    assert.equal(oldAfter.meta.merged_from, undefined);
    assert.equal(newAfter.status, 'active', '新纠正是低 importance 也必须留下');
    assert.equal(newAfter.importance, 0.4);
    assert.equal(newAfter.merged_into, null);
    assert.equal(newAfter.meta.merged_from, undefined);

    const repeated = consolidateModule.consolidate(db, {}, { nowSec: NOW + 60 });
    assert.equal(repeated.merged, 0);
    assert.equal(repeated.superseded, 0);
    assert.deepEqual(rowOf(db, oldId), oldAfter);
    assert.deepEqual(rowOf(db, newId), newAfter);
  }
});

test('consolidate：未预存 content_tokens、没有 entities 的反义对仍由候选对矛盾分支兜住', () => {
  const db = freshDb();
  const oldId = addMemory(db, '用户喜欢喝茶', { importance: 0.9, daysOld: 8, withTokens: false });
  const newId = addMemory(db, '用户现在不喜欢喝茶了', { importance: 0.4, daysOld: 1, withTokens: false });

  const result = consolidateModule.consolidate(db, {}, { nowSec: NOW });
  assert.equal(result.merged, 0);
  assert.equal(result.superseded, 1);
  assert.equal(result.details.duplicates.length, 0);
  assert.equal(result.details.contradictions.length, 1);
  assert.equal(result.details.contradictions[0].old, oldId);
  assert.equal(result.details.contradictions[0].new, newId);

  const oldAfter = rowOf(db, oldId);
  const newAfter = rowOf(db, newId);
  assert.equal(oldAfter.status, 'superseded');
  assert.equal(oldAfter.merged_into, null);
  assert.equal(oldAfter.meta.superseded_by, newId);
  assert.equal(oldAfter.meta.supersede_reason, 'polarity:like');
  assert.equal(newAfter.status, 'active');
  assert.equal(newAfter.meta.merged_from, undefined);

  const repeated = consolidateModule.consolidate(db, {}, { nowSec: NOW + 60 });
  assert.equal(repeated.merged, 0);
  assert.equal(repeated.superseded, 0);
});

test('consolidate：普通近重复仍按 importance 保留高者并合并元数据，重复执行不重复记账', () => {
  const db = freshDb();
  const keeper = addMemory(db, '用户喜欢喝茶', { importance: 0.8, daysOld: 5 });
  const loser = addMemory(db, '用户喜欢喝茶', { importance: 0.3, daysOld: 1 });

  const result = consolidateModule.consolidate(db, {}, { nowSec: NOW });
  assert.equal(result.merged, 1);
  assert.equal(result.superseded, 0);
  assert.equal(result.totalSuperseded, 1);
  assert.equal(result.details.contradictions.length, 0);
  assert.equal(result.details.duplicates.length, 1);
  assert.equal(result.details.duplicates[0].keeper, keeper);
  assert.equal(result.details.duplicates[0].merged, loser);
  assert.equal(result.details.duplicates[0].method, 'vector');

  const keeperAfter = rowOf(db, keeper);
  const loserAfter = rowOf(db, loser);
  assert.equal(keeperAfter.status, 'active');
  assert.equal(keeperAfter.importance, 0.8);
  assert.equal(loserAfter.status, 'superseded');
  assert.equal(loserAfter.merged_into, keeper);
  assert.equal(loserAfter.meta.superseded_by, keeper);
  assert.equal(loserAfter.meta.supersede_reason, 'near_duplicate');
  assert.equal(keeperAfter.meta.merged_from.length, 1);
  assert.equal(keeperAfter.meta.merged_from[0].memory_id, loser);

  const repeated = consolidateModule.consolidate(db, {}, { nowSec: NOW + 60 });
  assert.equal(repeated.merged, 0);
  assert.equal(repeated.superseded, 0);
  assert.deepEqual(rowOf(db, keeper), keeperAfter);
  assert.deepEqual(rowOf(db, loser), loserAfter);
});

test('consolidate：量词数值冲突仍先于重复判定，旧取值 superseded、新取值 active', () => {
  const db = freshDb();
  const oldTime = addMemory(db, '明天下午3点在会议室A开会', {
    importance: 0.9, atomType: 'planned', daysOld: 10,
  });
  const newTime = addMemory(db, '明天下午4点在会议室A开会', {
    importance: 0.4, atomType: 'planned', daysOld: 1,
  });

  const verdict = consolidateModule.detectContradiction(rowOf(db, oldTime), rowOf(db, newTime));
  assert.equal(verdict.contradicts, true);
  assert.equal(verdict.reason, 'numeric');

  const result = consolidateModule.consolidate(db, {}, { nowSec: NOW });
  assert.equal(result.merged, 0);
  assert.equal(result.superseded, 1);
  assert.equal(result.details.duplicates.length, 0);
  assert.equal(result.details.contradictions.length, 1);
  assert.equal(result.details.contradictions[0].reason, 'numeric');

  const oldAfter = rowOf(db, oldTime);
  const newAfter = rowOf(db, newTime);
  assert.equal(oldAfter.status, 'superseded');
  assert.equal(oldAfter.merged_into, null);
  assert.equal(oldAfter.meta.superseded_by, newTime);
  assert.equal(oldAfter.meta.supersede_reason, 'numeric');
  assert.equal(newAfter.status, 'active');
  assert.equal(newAfter.meta.merged_from, undefined);

  const repeated = consolidateModule.consolidate(db, {}, { nowSec: NOW + 60 });
  assert.equal(repeated.merged, 0);
  assert.equal(repeated.superseded, 0);
});

test('consolidate：无关否定不误判为矛盾，仍按普通近重复规则处理', () => {
  const db = freshDb();
  // 否定的是另一件事（咖啡而非茶）。同向量只是为了让这对假相似也走候选对分支，
  // 证明是矛盾判定本身挡住了，而不是因为相似度不够才没被误伤。
  const oldId = addMemory(db, '用户喜欢喝茶', { importance: 0.9, daysOld: 10 });
  const newId = addMemory(db, '用户现在不喜欢喝咖啡了', { importance: 0.4, daysOld: 1 });

  const verdict = consolidateModule.detectContradiction(rowOf(db, oldId), rowOf(db, newId));
  assert.equal(verdict.contradicts, false, '不同对象的否定不构成相反偏好');

  const result = consolidateModule.consolidate(db, {}, { nowSec: NOW });
  assert.equal(result.details.contradictions.length, 0);
  assert.equal(result.superseded, 0);
  assert.equal(result.merged, 1, '不命中矛盾的候选对仍走原来的近重复合并');
  assert.equal(result.details.duplicates[0].keeper, oldId);
  assert.equal(result.details.duplicates[0].merged, newId);

  const oldAfter = rowOf(db, oldId);
  const newAfter = rowOf(db, newId);
  assert.equal(oldAfter.status, 'active');
  assert.equal(oldAfter.meta.merged_from.length, 1);
  assert.equal(newAfter.status, 'superseded');
  assert.equal(newAfter.meta.supersede_reason, 'near_duplicate');
  assert.equal(newAfter.merged_into, oldId);
});

test('detectContradiction：收窄只挡无关否定，不改变同一偏好的相反极性判定', () => {
  const unrelated = [
    ['用户喜欢喝茶', '用户现在不喜欢喝咖啡了'],
    ['用户喜欢吃苹果', '用户现在不喜欢吃香蕉了'],
    ['张三喜欢滑雪', '李四不喜欢滑雪'],
    ['用户平时喜欢饮用热茶', '用户现在平时不喜欢喝咖啡了'],
    ['用户每天早上喜欢享用热茶', '用户现在每天早上不喜欢喝热咖啡了'],
    ['用户喜欢喝茶', '用户今天不开心'],
  ];
  for (const [oldText, newText] of unrelated) {
    const verdict = consolidateModule.detectContradiction(
      plainRow(1, oldText),
      plainRow(2, newText),
    );
    assert.equal(verdict.contradicts, false, `${oldText} vs ${newText}`);
  }

  const opposite = consolidateModule.detectContradiction(
    plainRow(1, '张三喜欢滑雪', ['张三']),
    plainRow(2, '张三讨厌滑雪', ['张三']),
  );
  assert.equal(opposite.contradicts, true);
  assert.equal(opposite.reason, 'polarity:like');
  assert.equal(opposite.entity, '张三');

  const reversedOrRephrased = [
    ['用户喜欢喝茶', '用户现在讨厌喝茶了'],
    ['用户喜欢喝茶', '用户现在不爱喝茶了'],
    ['用户喜欢喝茶', '用户现在不喜欢茶了'],
    ['用户不喜欢喝茶', '用户现在喜欢喝茶了'],
  ];
  for (const [oldText, newText] of reversedOrRephrased) {
    const samePreference = consolidateModule.detectContradiction(
      plainRow(5, oldText),
      plainRow(6, newText),
    );
    assert.equal(samePreference.contradicts, true, `${oldText} vs ${newText}`);
    assert.equal(samePreference.reason, 'polarity:like');
  }

  // 序号/工单号差异仍不是量词语境下的数值冲突。
  const serial = consolidateModule.detectContradiction(
    { ...plainRow(3, '张三负责的工单第1条已经全部处理完了', ['张三']), atom_type: 'factual' },
    { ...plainRow(4, '张三负责的工单第2条已经全部处理完了', ['张三']), atom_type: 'factual' },
  );
  assert.equal(serial.contradicts, false);
});
