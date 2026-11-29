'use strict';
/**
 * 模型通道自检：node tools/probe-models.cjs
 *
 * 依次验证（只读、不发任何记忆数据）：
 *   1. 解析 embedding / rerank 的 key（凭据管理器 → 环境变量 → secrets.json）
 *   2. embedding 端点可用性 + 维度是否与 cfg.embeddingDim 一致
 *   3. rerank 端点可用性 + 打分是否合理（相关文档应排第一）
 *   4. LLM（抽取用）端点是否可解析 key（不发请求，除非加 --llm）
 */

const llm = require('../dist/src/llm');
const { resolveConfig } = require('../dist/src/config');

const PROBE_TEXTS = ['LivingMemory 的本地混合召回', '今天天气不错'];
const PROBE_DOCS = [
  'LivingMemory 使用本地数据库提供混合召回与看板',
  '今天天气不错',
  'SQLite 使用 node:sqlite 内建驱动，不需要原生编译',
];

async function main() {
  const cfg = resolveConfig({});
  console.log('== 配置 ==');
  console.log(`embedding: ${cfg.embedding} | ${cfg.embeddingModel} @ ${cfg.embeddingBaseUrl} (dim ${cfg.embeddingDim}) ref=${cfg.embeddingApiKeyRef}`);
  console.log(`rerank:    ${cfg.rerank} | ${cfg.rerankModel} @ ${cfg.rerankBaseUrl} ref=${cfg.rerankApiKeyRef}`);
  console.log(`llm:       ${cfg.llmModel} @ ${cfg.llmBaseUrl} ref=${cfg.llmApiKeyRef}`);

  console.log('\n== key 解析 ==');
  const embedKey = await llm.resolveKey(cfg.embeddingApiKeyRef, null, { dataDir: cfg.dataDir });
  const rerankKey = await llm.resolveKey(cfg.rerankApiKeyRef, null, { dataDir: cfg.dataDir });
  const mask = (k) => (k ? `****${String(k).slice(-4)} (len ${String(k).length})` : 'MISSING');
  console.log('embed key :', mask(embedKey));
  console.log('rerank key:', mask(rerankKey));

  let failed = 0;

  console.log('\n== embedding ==');
  if (!embedKey) {
    console.log('SKIP 没有 key');
  } else {
    try {
      const t0 = Date.now();
      const vecs = await llm.embed({ baseUrl: cfg.embeddingBaseUrl, model: cfg.embeddingModel, apiKey: embedKey, input: PROBE_TEXTS });
      const dim = vecs?.[0]?.length || 0;
      console.log(`OK   ${vecs.length} 条向量，dim=${dim}，${Date.now() - t0}ms`);
      if (dim && dim !== cfg.embeddingDim) console.log(`WARN 维度与 cfg.embeddingDim(${cfg.embeddingDim}) 不一致，请改配置`);
      const sim = llm.cosine(vecs[0], vecs[1]);
      console.log(`    两段不相关文本余弦 = ${sim.toFixed(4)}（应明显 < 1）`);
    } catch (e) {
      failed++;
      console.log('FAIL', e.message);
    }
  }

  console.log('\n== rerank ==');
  if (!rerankKey) {
    console.log('SKIP 没有 key');
  } else {
    try {
      const t0 = Date.now();
      const out = await llm.rerank({ baseUrl: cfg.rerankBaseUrl, model: cfg.rerankModel, apiKey: rerankKey, query: '混合召回', documents: PROBE_DOCS, topN: PROBE_DOCS.length });
      console.log(`OK   ${out.length} 条结果，${Date.now() - t0}ms`);
      for (const r of out) console.log(`     #${r.index} score=${r.score.toFixed(4)}  ${PROBE_DOCS[r.index]?.slice(0, 30)}`);
      const best = out.slice().sort((a, b) => b.score - a.score)[0];
      if (best && best.index !== 0) console.log('WARN 最相关文档未排第一，检查 query/model');
    } catch (e) {
      failed++;
      console.log('FAIL', e.message);
    }
  }

  if (process.argv.includes('--llm')) {
    console.log('\n== llm（会真实调用一次，产生极小费用）==');
    try {
      const key = await llm.resolveKey(cfg.llmApiKeyRef, null, { dataDir: cfg.dataDir });
      if (!key) throw new Error('没有解析到 key');
      const r = await llm.chat({ baseUrl: cfg.llmBaseUrl, model: cfg.llmModel, apiKey: key, messages: [{ role: 'user', content: '只回复 OK' }], maxTokens: 8 });
      console.log('OK  ', JSON.stringify(r.content).slice(0, 60));
    } catch (e) {
      failed++;
      console.log('FAIL', e.message);
    }
  }

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  if (failed) process.exitCode = 1;
}

main();
