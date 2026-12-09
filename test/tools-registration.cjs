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

test('插件激活时会为已经存活的 agent 补注册工具', () => {
  const env = makeFakeCtx({ apiKey: '' });
  const { agentReg } = env.createAgent('sess-existing', { announce: false });
  assert.strictEqual(agentReg.tools.length, 0, '夹具应先存在一个没有收到 created 事件的 Agent');

  plugin.apply(env.ctx, { dataDir: tmpDir, dbPath: path.join(tmpDir, 'existing.sqlite3'), capture: false, autoRecall: false, dashboard: false });
  assert.deepStrictEqual(agentReg.tools.map((tool) => tool.name).sort(), ['memory', 'memory_write']);
  env.dispose();
});

test('插件重载清理后，同一批存活 agent 会重新获得工具', () => {
  const sharedAgents = [];
  const env = makeFakeCtx({ apiKey: '', sharedAgents });
  const config = { dataDir: tmpDir, dbPath: path.join(tmpDir, 'reload.sqlite3'), capture: false, autoRecall: false, dashboard: false };

  plugin.apply(env.ctx, config);
  const { agentReg } = env.createAgent('sess-reload');
  assert.strictEqual(agentReg.tools.length, 2);
  env.dispose();
  assert.strictEqual(agentReg.tools.length, 0, '旧卸载清理必须仍然生效');

  // 真实重载属于新 fiber：第二个上下文只继承仍存活的 Agent，不继承旧监听器。
  const reloaded = makeFakeCtx({ apiKey: '', sharedAgents });
  plugin.apply(reloaded.ctx, config);
  assert.deepStrictEqual(agentReg.tools.map((tool) => tool.name).sort(), ['memory', 'memory_write']);
  reloaded.dispose();
  const entries = fs.readFileSync(path.join(tmpDir, 'tools.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(entries.some((entry) => entry.ev === 'agent-created' && entry.sid === 'sess-reload' && entry.trigger === 'sweep' && entry.total === 2),
    '第二次激活应由 sweep 接回事件路径注册过的 Agent');
});

test('没有 agents 服务时，未来 agent/created 仍能注册工具', () => {
  const env = makeFakeCtx({ apiKey: '', hasAgents: false });
  plugin.apply(env.ctx, { dataDir: tmpDir, dbPath: path.join(tmpDir, 'no-agents.sqlite3'), capture: false, autoRecall: false, dashboard: false });
  const { agentReg } = env.createAgent('sess-no-agents');
  assert.deepStrictEqual(agentReg.tools.map((tool) => tool.name).sort(), ['memory', 'memory_write']);
  env.dispose();
});

test('tools.log 记录了 agent-created 的重复计数（诊断可用）', () => {
  const logPath = path.join(tmpDir, 'tools.log');
  assert.ok(fs.existsSync(logPath), `应生成 ${logPath}`);
  const entries = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const created = entries.filter((entry) => entry.ev === 'agent-created' && entry.sid === 'sess-dup');
  assert.ok(created.length >= 1, '缺少 agent-created 记录');
  assert.strictEqual(created.at(-1).total, 2, '诊断必须通过 getAll 读到真实的两个工具');
  assert.strictEqual(created.at(-1).dupMemory, 0);
  assert.strictEqual(created.at(-1).dupWrite, 0);
  assert.ok(entries.some((entry) => entry.ev === 'agents-reconciled' && entry.count >= 1), '应记录真实的非空激活扫尾');
});

test('工具诊断失败会写 diagnostic-error，不再静默吞掉同名冲突', () => {
  const env = makeFakeCtx({ apiKey: '' });
  const { agent } = env.createAgent('sess-diagnostic-error', { announce: false });
  agent.ctx.tools.getAll = () => { throw new Error('duplicate memory tools'); };
  plugin.apply(env.ctx, { dataDir: tmpDir, dbPath: path.join(tmpDir, 'diagnostic-error.sqlite3'), capture: false, autoRecall: false, dashboard: false });
  const entries = fs.readFileSync(path.join(tmpDir, 'tools.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const diagnostic = entries.find((entry) => entry.ev === 'diagnostic-error' && entry.sid === 'sess-diagnostic-error');
  assert.ok(diagnostic, 'getAll 抛错时必须留下诊断日志');
  assert.match(diagnostic.error, /duplicate memory tools/);
  assert.strictEqual(diagnostic.trigger, 'sweep');
  env.dispose();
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
