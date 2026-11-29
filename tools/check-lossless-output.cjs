'use strict';
/**
 * 用 DSH 自己的校验器检查工具输出是否「无损 JSON」。
 *
 *   node tools/check-lossless-output.cjs [dbPath]
 *
 * 背景：DSH 的 dsh-tools 在收下工具结果前会调用 @deepseek-ai/dsh-util-values 的
 * `snapshotJsonValue`；不可无损往返的值（Uint8Array / NaN / -0 …）会返回 undefined，
 * 整条工具结果被丢弃，模型只看到 "value is not lossless JSON"。
 *
 * 这个脚本直接 import 那份实现，检查本插件 memory / memory_write 的输出。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dshImport } = require('./dsh-home.cjs');

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

(async () => {
  const { snapshotJsonValue } = await dshImport('@deepseek-ai/dsh-util-values');
  if (typeof snapshotJsonValue !== 'function') throw new Error('snapshotJsonValue 不可用');

  const { makeFakeCtx } = require('../test/helpers/fake-ctx.cjs');
  const dbmod = require('../dist/src/db');
  const plugin = require('../dist/index.js');

  const source = process.argv[2];
  const dir = source ? path.dirname(source) : fs.mkdtempSync(path.join(os.tmpdir(), 'lm-lossless-'));
  const dbPath = source || path.join(dir, 'memory.sqlite3');

  const { ctx, reg, createAgent } = makeFakeCtx({ apiKey: '' });
  plugin.apply(ctx, { dataDir: dir, dbPath, capture: false, autoRecall: false, dashboard: false });
  createAgent('lossless-check');
  const tool = (name) => reg.tools.find((t) => t.name === name && typeof t.execute === 'function');

  const { db, close } = dbmod.openDb(dbPath);
  const withVector = db.prepare('SELECT id FROM memories WHERE vector IS NOT NULL ORDER BY id LIMIT 10').all().map((r) => Number(r.id));
  const withoutVector = db.prepare('SELECT id FROM memories WHERE vector IS NULL ORDER BY id LIMIT 3').all().map((r) => Number(r.id));
  const total = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
  const vecTotal = db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c;
  close();
  console.log(`库: ${dbPath}\n总计 ${total} 条记忆，其中带向量 ${vecTotal} 条`);

  // 没有向量样本时自己造一条，保证覆盖 Uint8Array 分支
  let sampleId = withVector[0];
  if (sampleId === undefined) {
    const w = await tool('memory_write').execute({ content: '无损校验样例记忆', type: 'factual' }, {});
    sampleId = Number(w.id);
    const h = dbmod.openDb(dbPath);
    dbmod.updateMemory(h.db, sampleId, { vector: new Uint8Array(new Float32Array(1024).fill(0.5).buffer) });
    h.close();
  }

  const cases = [
    { label: 'memory.get(带向量)', run: () => tool('memory').execute({ action: 'get', id: sampleId }, {}) },
    { label: 'memory.timeline', run: () => tool('memory').execute({ action: 'timeline', limit: 5 }, {}) },
    { label: 'memory.stats', run: () => tool('memory').execute({ action: 'stats' }, {}) },
    { label: 'memory.search', run: () => tool('memory').execute({ action: 'search', query: '用户', limit: 5 }, {}) },
    ...withVector.slice(0, 5).map((id) => ({ label: `memory.get(#${id} 带向量)`, run: () => tool('memory').execute({ action: 'get', id }, {}) })),
    ...withoutVector.slice(0, 2).map((id) => ({ label: `memory.get(#${id} 无向量)`, run: () => tool('memory').execute({ action: 'get', id }, {}) })),
  ];

  let failed = 0;
  for (const c of cases) {
    const out = await c.run();
    const detached = snapshotJsonValue(out);
    const ok = detached !== undefined;
    if (!ok) failed += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.label}`);
  }
  console.log(`\n${cases.length - failed}/${cases.length} 通过（用 DSH 自己的 snapshotJsonValue 判定）`);
  process.exitCode = failed ? 1 : 0;
})();
