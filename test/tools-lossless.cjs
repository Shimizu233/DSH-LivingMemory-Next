'use strict';
/**
 * 工具输出「无损 JSON」回归测试：node --test test/tools-lossless.cjs
 *
 * `memories.vector` 是二进制数据，例如 1024 维 float32 的 Uint8Array（4096B）。
 * DSH 的 dsh-tools 在收结果前做 snapshotJsonValue 校验，不可无损往返的值会让
 * **整条工具结果作废**，模型只看到：
 *   tool "memory" returned invalid output: value is not lossless JSON
 *
 * 工具边界统一走 toolSafeValue（二进制 → 可读摘要），get 分支把 vector
 * 渲染成 "1024d float32 (4096B)"。
 */

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbmod = require('../dist/src/db');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');

/** 与 DSH dsh-tools 的判据同构：序列化后能原样还原才算无损。 */
function isLosslessJson(value) {
  try {
    const roundTrip = JSON.parse(JSON.stringify(value));
    return JSON.stringify(roundTrip) === JSON.stringify(value);
  } catch {
    return false;
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-lossless-'));
const plugin = require('../dist/index.js');

function boot(dbPath) {
  const { ctx, reg, createAgent } = makeFakeCtx({ apiKey: '' });
  plugin.apply(ctx, {
    dataDir: tmpDir,
    dbPath,
    capture: false,
    autoRecall: false,
    dashboard: false,
  });
  createAgent('sess-lossless');
  const tool = (name) => reg.tools.find((t) => t.name === name && typeof t.execute === 'function');
  return { tool };
}

test('get 返回带向量记忆时，输出仍是可无损往返的 JSON', async () => {
  const dbPath = path.join(tmpDir, 'a.sqlite3');
  const { tool } = boot(dbPath);

  // 1) 先用工具写一条记忆（手写路径不写向量）
  const write = await tool('memory_write').execute(
    { content: '无损 JSON 回归测试：带向量的记忆也要能按 id 取出来', type: 'factual', importance: 0.5 },
    {},
  );
  assert.strictEqual(write.ok, true, `memory_write 失败: ${JSON.stringify(write)}`);
  assert.ok(isLosslessJson(write), 'memory_write 的输出必须无损');

  // 2) 直接补一条向量（模拟自动抽取链路写入的 BLOB）
  const { db, close } = dbmod.openDb(dbPath);
  const probe = new Float32Array(1024);
  for (let i = 0; i < probe.length; i++) probe[i] = Math.sin(i / 7);
  dbmod.updateMemory(db, Number(write.id), { vector: new Uint8Array(probe.buffer) });
  const stored = db.prepare('SELECT vector FROM memories WHERE id = ?').get(Number(write.id));
  assert.ok(stored.vector && stored.vector.byteLength === 4096, '向量应已写入 4096B');
  close();

  // 3) get 必须成功，且结果可无损往返
  const got = await tool('memory').execute({ action: 'get', id: Number(write.id) }, {});
  assert.strictEqual(got.ok, true, `memory get 失败: ${JSON.stringify(got).slice(0, 300)}`);
  assert.ok(isLosslessJson(got), 'memory get 的输出必须无损（不能带 Uint8Array）');

  const item = got.items[0];
  assert.ok(item, 'items 里应有该条记忆');
  assert.strictEqual(item.id, Number(write.id));
  assert.match(String(item.content), /无损 JSON 回归测试/, '正文不能丢');
  assert.strictEqual(typeof item.vector, 'string', 'vector 应被换成字符串摘要');
  assert.match(item.vector, /1024d float32 \(4096B\)/, `vector 摘要格式不对: ${item.vector}`);
  assert.strictEqual(typeof got.text, 'string');
  assert.doesNotThrow(() => JSON.parse(got.text), 'text 应是可解析的 JSON');
  assert.match(got.text, /1024d float32/, 'text 里也应带向量摘要');
});

test('get 无向量的记忆行为不变（vector 为 null）', async () => {
  const dbPath = path.join(tmpDir, 'b.sqlite3');
  const { tool } = boot(dbPath);
  const write = await tool('memory_write').execute({ content: '没有向量的手写记忆', type: 'factual' }, {});
  const got = await tool('memory').execute({ action: 'get', id: Number(write.id) }, {});
  assert.strictEqual(got.ok, true);
  assert.ok(isLosslessJson(got));
  assert.strictEqual(got.items[0].vector, null);
  assert.match(String(got.items[0].content), /没有向量的手写记忆/);
});

test('其余 action 的输出同样无损', async () => {
  const dbPath = path.join(tmpDir, 'c.sqlite3');
  const { tool } = boot(dbPath);
  await tool('memory_write').execute({ content: '检索用记忆：PowerShell 路径 C:/workspace/workmenu', type: 'factual' }, {});
  for (const args of [
    { action: 'timeline', limit: 5 },
    { action: 'stats' },
    { action: 'search', query: 'PowerShell', limit: 5 },
    { action: 'get', id: 999999 },
    { action: 'forget', id: 999999 },
  ]) {
    const out = await tool('memory').execute(args, {});
    assert.ok(isLosslessJson(out), `${args.action} 的输出必须无损: ${JSON.stringify(out).slice(0, 200)}`);
  }
});

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});
