'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveConfig } = require('../dist/src/config');

test('resolveConfig 解包 Cordis volatile 访问器并保留普通字段', () => {
  const cfg = resolveConfig({
    dashboardBasePath: { get: () => '/memory-panel' },
    recallTopK: { get: () => 7 },
    llmExtraBody: { get: () => ({ enable_thinking: false }) },
    role: 'host',
  });
  assert.equal(cfg.dashboardBasePath, '/memory-panel');
  assert.equal(cfg.recallTopK, 7);
  assert.deepEqual(cfg.llmExtraBody, { enable_thinking: false });
  assert.equal(cfg.role, 'host');
});

test('resolveConfig 保持默认路径与跨会话记忆语义', () => {
  const cfg = resolveConfig({});
  assert.equal(cfg.dashboardBasePath, '/livingmemory');
  assert.equal(cfg.memoryScope, 'global');
  assert.equal(cfg.userTitle, '用户');
});
