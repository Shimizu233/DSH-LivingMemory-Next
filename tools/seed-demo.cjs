'use strict';
/**
 * 给看板灌一批演示记忆。默认写入临时目录，不要对正式数据库执行。
 *
 *   node tools/seed-demo.cjs [dbPath]
 *
 * 默认写 %TEMP%/lm-demo.sqlite3，并打印统计。
 */

const os = require('node:os');
const path = require('node:path');
const { openDb, insertMemory, stats } = require('../dist/src/db');
const graph = require('../dist/src/graph');
const { tokenizeForIndex } = require('../dist/src/jieba');
const { ttlConfigFor } = require('../dist/src/atom');

const DEFAULT_DEMO_DB = path.join(os.tmpdir(), 'lm-demo.sqlite3');

const ROWS = [
  ['factual', '用户的 LivingMemory 插件使用本地 SQLite 保存长期记忆', ['DSH', 'LivingMemory', 'SQLite'], 0.95, 'sess-1'],
  ['preference', '用户偏好中文回答，习惯用 PowerShell 而不是 bash', ['PowerShell', '中文'], 0.9, 'sess-1'],
  ['planned', '明天把记忆看板的 3D 图谱接上 PPR 排序', ['看板', '3D图谱', 'PPR'], 0.85, 'sess-2'],
  ['relational', 'LivingMemory 的记忆工具与看板共享同一个本地数据库', ['记忆工具', '看板', '数据库'], 0.8, 'sess-2'],
  ['factual', '记忆检索走四路召回：FTS5+jieba、向量、时间衰减、图谱 PPR，RRF k=60 融合', ['召回', 'RRF', 'FTS5', 'jieba'], 0.9, 'sess-3'],
  ['episodic', '用户上周完成了看板召回测试，并确认本地关键词通道可用', ['看板', '召回测试', 'FTS5'], 0.7, 'sess-3'],
  ['preference', '用户不喜欢寒暄，喜欢直接给结论和依据', ['沟通偏好'], 0.85, 'sess-1'],
  ['factual', 'SQLite 用 node:sqlite 内建驱动，不需要原生编译；FTS5 可用', ['node:sqlite', 'FTS5', 'SQLite'], 0.8, 'sess-4'],
  ['planned', '下周把 consolidate 的矛盾检测接到看板的手动整理按钮上', ['consolidate', '看板'], 0.6, 'sess-4'],
  ['factual', 'DSH 插件通过 cordis.patch.yml 的 insert 行挂载，配置走 config.role = host/write', ['DSH', 'cordis', '插件'], 0.75, 'sess-5'],
];

async function main() {
  const dbPath = process.argv[2] || DEFAULT_DEMO_DB;
  const { db, close } = openDb(dbPath);
  const { resolveConfig } = require('../dist/src/config');
  const llm = require('../dist/src/llm');
  const cfg = resolveConfig({});
  const wantEmbed = cfg.embedding === 'full';
  const embedKey = wantEmbed ? await llm.resolveKey(cfg.embeddingApiKeyRef, null, { dataDir: cfg.dataDir }) : '';
  let n = 0;
  for (const [type, content, entities, importance, sessionId] of ROWS) {
    const ttl = ttlConfigFor(type);
    const id = insertMemory(db, {
      atom_type: type,
      content,
      content_tokens: tokenizeForIndex(content),
      entities,
      importance,
      confidence: 0.85,
      decay_type: ttl.decayType,
      base_ttl_days: ttl.baseTtl,
      status: 'active',
      session_id: sessionId,
      scope: 'global',
    });
    try {
      // 用相邻实体连成一条关系链，让看板的图谱有边可画
      const relationEdges = entities.slice(0, -1).map((src, i) => ({
        source: src,
        target: entities[i + 1],
        relationType: 'related_to',
        confidence: 0.8,
        weight: 1,
      }));
      graph.upsertEntities(db, { memoryId: id, entities, sessionId, content, relationEdges, importance, atomType: type });
    } catch (e) {
      console.warn(`graph 写入失败 #${id}: ${e.message}`);
    }
    if (embedKey) {
      try {
        const [vec] = await llm.embed({ baseUrl: cfg.embeddingBaseUrl, model: cfg.embeddingModel, apiKey: embedKey, input: [content] });
        db.prepare('UPDATE memories SET vector = ? WHERE id = ?').run(llm.toBlob(vec), id);
      } catch (e) {
        console.warn(`embedding 失败 #${id}: ${e.message}`);
      }
    }
    n++;
  }
  const s = stats(db);
  const withVec = db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c;
  close();
  console.log(`已灌 ${n} 条演示记忆 → ${dbPath}`);
  console.log(`stats: memories=${s.total} nodes=${s.graphNodes} edges=${s.graphEdges} 向量=${withVec}`);
}

main().catch((e) => { console.error('失败:', e.message); process.exitCode = 1; });
