'use strict';
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';
/**
 * 工具注册去重回归测试：node --test test/tools-registration.cjs
 *
 * 背景：agent/created 可能对同一个 agent 触发多次（resume / HMR 重载）。
 * 若每次都注册，请求头里会出现两条同名 schema，DSH 的自动审查（auto-review）在
 * 解析工具 schema 时会报 "pending native tool schema is missing or ambiguous"，
 * 导致 memory / memory_write 全部无法执行。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-tools-'));
const plugin = require('../dist/index.js');

test('同一 agent 被 created 多次时，工具只保留一份注册', () => {
  const { ctx, reg, createAgent, reCreateAgent } = makeFakeCtx({ apiKey: '' });
  plugin.apply(ctx, { dataDir: tmpDir, dbPath: path.join(tmpDir, 'a.sqlite3'), capture: false, autoRecall: false, dashboard: false });

  const { agent } = createAgent('sess-dup');
  const first = reg.tools.filter((t) => t.name === 'memory' || t.name === 'memory_write').length;
  assert.strictEqual(first, 2, '首次应注册 memory + memory_write');

  reCreateAgent(agent);
  reCreateAgent(agent);
  const after = reg.tools.filter((t) => t.name === 'memory' || t.name === 'memory_write').length;
  assert.strictEqual(after, 2, `重复 created 后仍应只有 2 个，实际 ${after}`);
});

test('不同 agent 各自注册一份（互不影响）', () => {
  const { ctx, reg, createAgent } = makeFakeCtx({ apiKey: '' });
  plugin.apply(ctx, { dataDir: tmpDir, dbPath: path.join(tmpDir, 'b.sqlite3'), capture: false, autoRecall: false, dashboard: false });
  createAgent('sess-a');
  createAgent('sess-b');
  const names = reg.tools.map((t) => t.name);
  assert.strictEqual(names.filter((n) => n === 'memory').length, 2);
  assert.strictEqual(names.filter((n) => n === 'memory_write').length, 2);
});

test('tools.log 记录了 agent-created 的重复计数（诊断可用）', () => {
  const logPath = path.join(os.homedir(), '.dsh', 'dsh-livingmemory', 'tools.log');
  assert.ok(fs.existsSync(logPath), `应生成 ${logPath}`);
  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.some((l) => l.includes('"ev":"agent-created"')), '缺少 agent-created 记录');
});

test('volatile 配置在工具调用前重新解析，旧实例立即使用新值', async () => {
  const { ctx, reg, createAgent } = makeFakeCtx({ apiKey: '' });
  let recallTopK = 1;
  plugin.apply(ctx, {
    dataDir: tmpDir, dbPath: path.join(tmpDir, 'volatile.sqlite3'), capture: false,
    autoRecall: false, dashboard: false, recallScope: 'global', recallMinScore: 0,
    recallTopK: { get: () => recallTopK },
  });
  const { agentReg } = createAgent('sess-volatile');
  const write = agentReg.tools.find((tool) => tool.name === 'memory_write');
  const search = agentReg.tools.find((tool) => tool.name === 'memory');
  await write.execute({ content: '配置热重载第一条', type: 'factual' }, {});
  await write.execute({ content: '配置热重载第二条', type: 'factual' }, {});
  const first = await search.execute({ action: 'search', query: '配置热重载' }, {});
  assert.strictEqual(first.items.length, 1);
  recallTopK = 2;
  const second = await search.execute({ action: 'search', query: '配置热重载' }, {});
  assert.strictEqual(second.items.length, 2);
});

test.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });
