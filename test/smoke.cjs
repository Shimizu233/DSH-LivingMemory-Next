'use strict';
// 测试一律离线：屏蔽向量/重排序通道，避免命中本机 secrets.json 里的真实 key
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

/**
 * 冒烟测试：插件骨架 + 存储 + 分词 + 注入（不依赖网络、不依赖引擎子模块全部就绪）。
 * 运行：node test/smoke.cjs
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbmod = require('../dist/src/db');
const atom = require('../dist/src/atom');
const { tokenizeForIndex, toFtsQuery, tokenizeQuery } = require('../dist/src/jieba');
const { formatRecallBlock, InjectLedger, pickUserInputs, makeContextMessage } = require('../dist/src/inject');
const { parseJsonLoose, cosine, toBlob, fromBlob } = require('../dist/src/llm');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (e) {
    results.push([false, name, e]);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-smoke-'));
const dbPath = path.join(tmpDir, 'memory.sqlite3');

test('数据库可建表并往返一条记忆', () => {
  const { db, close } = dbmod.openDb(dbPath);
  const content = '用户偏好用 PowerShell 而不是 bash，仓库在 C:/workspace/workmenu';
  const id = dbmod.insertMemory(db, {
    atom_type: 'preference',
    content,
    content_tokens: tokenizeForIndex(content),
    entities: ['PowerShell'],
    importance: 0.8,
    confidence: 0.9,
    decay_type: 'exponential',
    base_ttl_days: 60,
    session_id: 's1',
  });
  assert.ok(id > 0, 'id 应为正数');
  const got = dbmod.getMemory(db, id);
  assert.strictEqual(got.content, content);
  assert.deepStrictEqual(got.entities, ['PowerShell']);
  close();
});

test('FTS5 中文召回（jieba 分词后）', () => {
  const { db, close } = dbmod.openDb(dbPath);
  const q = toFtsQuery(tokenizeQuery('用户的 shell 偏好是什么'));
  assert.ok(q, 'FTS 查询表达式不应为空');
  const rows = dbmod.searchFts(db, q, 5);
  assert.ok(rows.length >= 1, `应命中至少一条，实际 ${rows.length}（query=${q}）`);
  assert.ok(rows[0].score > 0);
  close();
});

test('统计可用', () => {
  const { db, close } = dbmod.openDb(dbPath);
  const s = dbmod.stats(db);
  assert.ok(s.total >= 1);
  assert.ok(s.byType.preference >= 1, JSON.stringify(s.byType));
  close();
});

test('原子衰减：exponential/linear/step 行为正确', () => {
  const e0 = atom.computeDecayScore('exponential', 10, 0);
  const e5 = atom.computeDecayScore('exponential', 10, 5);
  assert.ok(e0 > 0.99 && e5 <= 0.51, `exp: ${e0} / ${e5}`);
  assert.strictEqual(atom.computeDecayScore('linear', 10, 10), 0);
  assert.strictEqual(atom.computeDecayScore('step', 2, 5), 0.05);
  const ttl = atom.ttlConfigFor('planned');
  assert.strictEqual(ttl.baseTtl, 2);
  const w = atom.weightOf({ decay_type: 'exponential', base_ttl_days: 30, importance: 1, confidence: 1, created_at: Date.now() / 1000 }, Date.now() / 1000);
  assert.ok(w > 0.9 && w <= 1.5, `weight=${w}`);
});

test('注入块：预算裁剪 + 头尾标记', () => {
  const hits = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    score: 1 - i * 0.01,
    memory: { id: i + 1, atom_type: 'factual', content: '很长的记忆内容'.repeat(20), updated_at: Date.now() / 1000 - i * 86400, status: 'active' },
  }));
  const block = formatRecallBlock(hits, { tokenBudget: 300 });
  assert.ok(block.text.startsWith('<RAG-Faiss-Memory>'));
  assert.ok(block.text.endsWith('</RAG-Faiss-Memory>'));
  assert.ok(block.used <= 300, `used=${block.used}`);
  assert.ok(block.text.split('\n').length < 32, '应被预算裁剪');
});

test('注入去重账本按轮次淘汰', () => {
  const l = new InjectLedger(2);
  l.record('s1', 1, [1, 2]);
  l.record('s1', 2, [3]);
  assert.deepStrictEqual([...l.recentIds('s1')].sort(), [1, 2, 3]);
  l.record('s1', 3, [4]);
  assert.deepStrictEqual([...l.recentIds('s1')].sort(), [3, 4], '第 1 轮应被淘汰');
});

test('只挑真实用户输入，跳过插件注入上下文', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: '真实提问' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '召回块' }], source: { kind: 'livingmemory', form: 'recall' } },
    { role: 'assistant', content: [{ type: 'text', text: '回答' }] },
  ];
  assert.deepStrictEqual(pickUserInputs(msgs), ['真实提问']);
});

test('注入消息结构合法', () => {
  const m = makeContextMessage('x', { kind: 'livingmemory' });
  assert.strictEqual(m.role, 'user');
  assert.ok(m.id);
  assert.ok(Array.isArray(m.content));
  assert.strictEqual(m.source.kind, 'livingmemory');
});

test('LLM 辅助：宽松 JSON 解析 + 向量往返', () => {
  assert.deepStrictEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepStrictEqual(parseJsonLoose('前缀 {"a":[1,2],"b":"}"} 后缀'), { a: [1, 2], b: '}' });
  const v = [0.1, 0.2, 0.3];
  const back = fromBlob(toBlob(v));
  assert.ok(Math.abs(cosine(v, Array.from(back)) - 1) < 1e-6);
});

test('插件 inject 只声明根作用域真实存在的服务（boot 回归防线）', () => {
  const plugin = require('../dist/index.js');
  assert.deepStrictEqual(plugin.inject, [], `根作用域不应硬依赖任何服务（会卡 loading）：${JSON.stringify(plugin.inject)}`);
  assert.ok(!plugin.inject.includes('tools'), 'tools 是 agent 作用域服务，不能出现在根 inject 里');
});

test('apply 在根作用域不注册工具；agent/created 后才有 memory / memory_write', () => {
  const plugin = require('../dist/index.js');
  const { ctx, reg, createAgent } = makeFakeCtx({ apiKey: '' });
  const altDb = path.join(tmpDir, 'plugin.sqlite3');
  plugin.apply(ctx, { dbPath: altDb, dataDir: tmpDir, capture: true, autoRecall: true, dashboard: true });

  assert.strictEqual(reg.tools.length, 0, '根作用域不应有工具注册');

  const { agentReg } = createAgent('sess-smoke');
  const names = agentReg.tools.map((t) => t.name);
  assert.ok(names.includes('memory'), names.join(','));
  assert.ok(names.includes('memory_write'), names.join(','));

  assert.ok(reg.sections.some((s) => s.name === 'livingmemory'), '应注册系统提示段');
  assert.ok(reg.events.some((e) => e.evt === 'agent/pre-step'), '应注册自动召回钩子');
  assert.ok(reg.events.some((e) => e.evt === 'session/event'), '应注册采集钩子');
  assert.ok(reg.routes.length >= 1, 'webServer 可选注入后应注册看板路由');

  const injected = reg.injections.map((d) => d.join('+'));
  assert.ok(injected.includes('credentials'), injected.join(','));
  assert.ok(injected.includes('webServer'), injected.join(','));
});

// 异步：工具真的能写入
setTimeout(() => {
  const plugin = require('../dist/index.js');
  const { ctx, createAgent } = makeFakeCtx({});
  const dbFile = path.join(tmpDir, 'plugin2.sqlite3');
  plugin.apply(ctx, { dbPath: dbFile, dataDir: tmpDir, capture: false, autoRecall: false, dashboard: false });
  const { agentReg } = createAgent('sess-write');
  const tool = agentReg.tools.find((t) => t.name === 'memory_write');
  if (!tool) {
    results.push([false, '插件工具写入落库', new Error('没有注册 memory_write')]);
    finish();
    return;
  }
  tool.execute({ content: '冒烟写入：偏好使用本地混合召回', type: 'factual', entities: ['livingmemory'] }, {})
    .then(() => {
      const { db, close } = dbmod.openDb(dbFile);
      const rows = dbmod.listMemories(db, { limit: 10 });
      close();
      results.push(rows.length >= 1 ? [true, '插件工具写入落库'] : [false, '插件工具写入落库', new Error('没有写入任何记忆')]);
    })
    .catch((e) => results.push([false, '插件工具写入落库', e]))
    .finally(finish);
}, 50);

function finish() {
  const failed = results.filter((r) => !r[0]);
  for (const [ok, nm, err] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${nm}${ok ? '' : '  → ' + (err && err.message)}`);
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}
