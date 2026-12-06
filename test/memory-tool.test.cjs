'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatMemorySearchResults, memoryFailure } = require('../dist/src/memory-tool');

test('显式检索使用独立可读格式，保留分数与全部通道', () => {
  const text = formatMemorySearchResults({
    query: '猫娘', elapsedMs: 12.34,
    hits: [{
      id: 101, score: 0.812345,
      memory: {
        id: 101, atom_type: 'preference', content: '主人喜欢猫娘角色',
        created_at: 1760000000, updated_at: 1760000000,
      },
      signals: { fts: 0.75, vector: null, graph: 0.25, ppr: null, decay: 0.5, weight: 0.16, rerank: 0.8 },
      ranks: { fts: 0, graph: 1, rerank: 0 },
      rrf: 0.025,
    }],
  });
  assert.doesNotMatch(text, /<RAG-Faiss-Memory>/);
  assert.match(text, /action=search/);
  assert.match(text, /猫娘/);
  assert.match(text, /返回 1 条/);
  assert.match(text, /12ms/);
  assert.match(text, /#101/);
  assert.match(text, /score=0\.8123/);
  assert.match(text, /fts=0\.750/);
  assert.match(text, /vector=-/);
  assert.match(text, /graph=0\.250/);
  assert.match(text, /decay=0\.500/);
  assert.match(text, /weight=0\.160/);
  assert.match(text, /rerank=0\.800/);
  assert.match(text, /主人喜欢猫娘角色/);
});

test('空命中和错误结果都带明确语义', () => {
  const empty = formatMemorySearchResults({ query: '不存在', hits: [], elapsedMs: 0 });
  assert.match(empty, /返回 0 条/);
  assert.match(empty, /没有命中/);
  const failure = memoryFailure('search', 'SESSION_DISABLED', '当前会话已完全禁用记忆功能');
  assert.equal(failure.ok, false);
  assert.equal(failure.action, 'search');
  assert.equal(failure.errorCode, 'SESSION_DISABLED');
  assert.deepEqual(failure.error, { code: 'SESSION_DISABLED', message: '当前会话已完全禁用记忆功能' });
  assert.equal(failure.text, '[SESSION_DISABLED] 当前会话已完全禁用记忆功能');
});
