'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { diagnoseEnvironment, resolveConfig } = require('../dist/src/config');
const { assertEmbeddingDimension } = require('../dist/src/vector');

test('doctor 报告非法环境变量而不输出任何密钥值', () => {
  const issues = diagnoseEnvironment({ LM_RECALL_TOPK: 'not-a-number', LM_CAPTURE: 'perhaps' });
  assert.equal(issues.length, 2);
  assert.ok(issues.every(issue => !('value' in issue)));
  assert.ok(issues.some(issue => issue.name === 'LM_RECALL_TOPK'));
  assert.ok(issues.some(issue => issue.name === 'LM_CAPTURE'));
});

test('配置刷新支持 Cordis volatile get() 与默认并发上限', () => {
  const cfg = resolveConfig({ recallTopK: { get: () => 5 }, llmModel: { get: () => 'next-model' } });
  assert.equal(cfg.recallTopK, 5);
  assert.equal(cfg.llmModel, 'next-model');
  assert.equal(cfg.extractMaxConcurrent, 2);
});

test('embedding 维度不匹配时明确拒绝，匹配维度原样返回', () => {
  assert.deepEqual(assertEmbeddingDimension([[1, 0, 0, 0]], 4), [[1, 0, 0, 0]]);
  assert.throws(() => assertEmbeddingDimension([[1, 0]], 4), /维度变化/);
  assert.throws(() => assertEmbeddingDimension([new Float32Array(2)], 4), /维度变化/);
});
