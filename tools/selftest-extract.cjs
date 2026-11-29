'use strict';
/**
 * 抽取 + 召回 端到端自测（完全离线，不需要真实 key、不联网）。
 *
 *   node tools/selftest-extract.cjs
 *
 * 做法：起一个本地 OpenAI 兼容的假模型服务（chat / embeddings / rerank），
 * 然后用真实插件代码跑一遍：
 *   消息 → MemoryExtractor.run() → 记忆 + 向量 + 图谱 → 标记已抽取
 *        → searchMemories() 召回（含向量通道 + rerank 通道）
 * 覆盖抽取、向量、图谱与召回的完整链路。
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDb } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');
const extract = require('../dist/src/extract');
const recall = require('../dist/src/recall');

const DIM = 64; // 自测用小维度，逻辑与 1024 维一致

function embedText(text) {
  // 确定性哈希向量：同样的文本永远得到同样的向量
  const v = new Array(DIM).fill(0);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    v[i % DIM] += (c % 31) - 15;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

function startMockServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const json = (() => { try { return JSON.parse(body || '{}'); } catch { return {}; } })();
        const send = (obj) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (req.url.startsWith('/v1/chat/completions')) {
          const payload = {
            summary: '我与用户讨论了 LivingMemory 的仓库配置和看板偏好。',
            sentiment: 'positive',
            topics: ['LivingMemory', 'DSH', '看板'],
            key_facts: [
              '用户的 LivingMemory 插件仓库位于 C:/workspace/dsh-livingmemory-next',
              '看板默认视图已改成 3D 空间',
            ],
            atoms: [
              { content: '记忆插件仓库路径是 C:/workspace/dsh-livingmemory-next', type: 'factual', confidence: 0.9 },
              { content: '用户偏好看板默认打开 3D 空间', type: 'preference', confidence: 0.85 },
              { content: 'TA 在 2026-10-29 16:41 完成了看板配置，并询问后端记忆机制', type: 'episodic', confidence: 0.8 },
              { content: '以后一律称呼用户，禁止使用其它代称', type: 'preference', confidence: 0.95 },
              { content: '完成 3D 默认视图改动（web/index.html、graph-ui.js）', type: 'episodic', confidence: 0.8 },
            ],
          };
          send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
          return;
        }
        if (req.url.startsWith('/v1/embeddings')) {
          const input = Array.isArray(json.input) ? json.input : [json.input || ''];
          send({ data: input.map((t) => ({ embedding: embedText(String(t)) })) });
          return;
        }
        if (req.url.startsWith('/v1/rerank')) {
          const q = String(json.query || '');
          const docs = Array.isArray(json.documents) ? json.documents : [];
          // 粗糙但方向正确的相关度：与 query 共享的中文字符比例
          const qChars = new Set([...q]);
          const results = docs.map((d, i) => {
            const chars = [...String(d)];
            const hit = chars.filter((c) => qChars.has(c)).length;
            return { index: i, relevance_score: chars.length ? hit / chars.length : 0 };
          });
          results.sort((a, b) => b.relevance_score - a.relevance_score);
          send({ results: results.slice(0, Number(json.top_n) || results.length) });
          return;
        }
        res.writeHead(404); res.end('not found');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const results = [];
function check(name, cond, detail) {
  results.push([!!cond, name, detail]);
}

(async () => {
  const { server, port } = await startMockServer();
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  // 环境变量给假 key（llm.resolveKey 会读它）
  process.env.LM_SELFTEST_KEY = 'selftest-key';
  process.env.LM_EMBEDDING = 'full';
  process.env.LM_RERANK = '1';

  const cfg = resolveConfig({
    embedding: 'full',
    embeddingBaseUrl: baseUrl,
    embeddingModel: 'mock-embed',
    embeddingDim: DIM,
    embeddingApiKeyRef: 'LM_SELFTEST_KEY',
    rerank: true,
    rerankBaseUrl: baseUrl,
    rerankModel: 'mock-rerank',
    rerankApiKeyRef: 'LM_SELFTEST_KEY',
    llmBaseUrl: baseUrl,
    llmModel: 'mock-chat',
    llmApiKeyRef: 'LM_SELFTEST_KEY',
    extractTimeoutMs: 10000,
    extractTriggerTurns: 2,
  });

  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lm-selftest-')), 'memory.sqlite3');
  const { db, close } = openDb(dbPath);
  const sid = 'session-selftest';

  // 造 4 条对话
  const msgs = [
    ['user', '我们的 LivingMemory 插件仓库位于 C:/workspace/dsh-livingmemory-next'],
    ['assistant', '好的，我来确认一下仓库配置。'],
    ['user', '看板默认视图帮我改成 3D 空间，别的地方不要动'],
    ['assistant', '已经改成默认 3D 空间了。'],
  ];
  const t0 = Date.now() / 1000 - 600;
  msgs.forEach(([role, content], i) => {
    db.prepare('INSERT INTO messages(session_id, role, content, timestamp, metadata, extracted) VALUES(?,?,?,?,?,0)')
      .run(sid, role, content, t0 + i, '{}');
  });

  // ── 1) 抽取 ─────────────────────────────────────────────
  const ex = new extract.MemoryExtractor({ db, cfg, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const runResult = await ex.run(sid, { force: true });
  check('抽取成功（未失败）', runResult.failed !== true, JSON.stringify(runResult).slice(0, 200));
  check('落库记忆数 > 0', (runResult.created ?? 0) > 0, `created=${runResult.created}`);
  check('写入向量数 > 0', (runResult.embedded ?? 0) > 0, `embedded=${runResult.embedded}`);

  const memCount = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
  const vecCount = db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c;
  const nodeCount = db.prepare('SELECT COUNT(*) c FROM graph_nodes').get().c;
  const pending = db.prepare('SELECT COUNT(*) c FROM messages WHERE extracted = 0').get().c;
  const ops = db.prepare("SELECT status FROM write_ops WHERE op_type='extract' ORDER BY id DESC LIMIT 1").get();
  check('记忆表非空', memCount > 0, `memories=${memCount}`);
  check('每条记忆都有向量', vecCount === memCount && vecCount > 0, `vec=${vecCount}/${memCount}`);
  check('图谱节点已建立', nodeCount > 0, `graph_nodes=${nodeCount}`);
  check('消息已标记为已抽取', pending === 0, `pending=${pending}`);
  check('write_ops 记录为 done', ops && ops.status === 'done', JSON.stringify(ops));

  // ── 1b) 短化 + meta 瘦身 ─────────────────────────────────
  const rows = db.prepare('SELECT id, content, length(content) len, meta FROM memories').all();
  const maxChars = cfg.atomMaxChars;
  const tooLong = rows.filter((r) => r.len > maxChars + 2);
  check('每条原子都被压短（≤ atomMaxChars+…）', tooLong.length === 0, tooLong.map((r) => r.len).join(',') || `max=${Math.max(...rows.map((r) => r.len))}`);
  const noTimePrefix = rows.filter((r) => /^(TA|用户|对方)\s*(在|于)?\s*\d{4}[-/年]/.test(r.content));
  check('原子的「TA 在 <时间>」前缀已去掉', noTimePrefix.length === 0, noTimePrefix.map((r) => r.content.slice(0, 20)).join(' | '));
  let metaBad = [];
  for (const r of rows) {
    let m = {};
    try { m = JSON.parse(r.meta || '{}'); } catch { /* ignore */ }
    if (m.key_facts || m.persona_summary || m.canonical_summary) metaBad.push('#' + r.id);
    if (JSON.stringify(m).length > 600) metaBad.push('#' + r.id + '(meta>600B)');
  }
  check('meta 已瘦身（不再复制整段 summary/key_facts）', metaBad.length === 0, metaBad.join(',') || 'ok');

  // ── 1c) 称呼 & 评分 ──────────────────────────────────────
  const styled = db.prepare('SELECT id, content, importance FROM memories').all();
  const withTA = styled.filter((r) => /(^|[^A-Za-z])TA([^A-Za-z]|$)/.test(r.content) || /对方/.test(r.content));
  check('称呼统一为「用户」（不再出现 TA/对方）', withTA.length === 0, withTA.map((r) => r.content.slice(0, 18)).join(' | ') || 'ok');
  check('至少一条用了「用户」', styled.some((r) => r.content.includes('用户')), styled.map((r) => r.content.slice(0, 14)).join(' | '));
  const imps = styled.map((r) => Number(r.importance));
  check('评分有区分度（不是全部同分）', new Set(imps).size >= 2, imps.join(','));
  check('评分不虚高（max ≤ 0.92）', Math.max(...imps) <= 0.92, 'max=' + Math.max(...imps));

  // ── 1d) 评分口径：长期规则 > 过程记录 ────────────────────
  const ruleRows = styled.filter((r) => /称呼|一律|禁止|要求/.test(r.content));
  const procRows = styled.filter((r) => /完成|已改|修了|新增|删了|重启/.test(r.content));
  if (ruleRows.length && procRows.length) {
    const maxRule = Math.max(...ruleRows.map((r) => Number(r.importance)));
    const maxProc = Math.max(...procRows.map((r) => Number(r.importance)));
    check('长期要求得分高于过程记录', maxRule > maxProc, `rule=${maxRule} proc=${maxProc}`);
    check('过程记录不超过 0.35', maxProc <= 0.35, 'procMax=' + maxProc);
  } else {
    check('长期要求得分高于过程记录', false, '样本不足（缺少规则/过程原子）');
  }

  // ── 2) 召回（向量 + FTS + rerank）─────────────────────────
  const res = await recall.searchMemories(db, { query: '记忆插件仓库路径在哪', cfg, limit: 5, statuses: ['active'] });
  const hits = res.hits || [];
  check('召回有命中', hits.length > 0, `hits=${hits.length}`);
  const topText = hits[0] ? hits[0].memory.content : '';
  check('召回命中内容相关（提到仓库路径）', /dsh-livingmemory-next/.test(topText) || /仓库/.test(topText), topText.slice(0, 60));
  check('向量通道参与', Number(res.diagnostics?.vector ?? 0) > 0, JSON.stringify(res.diagnostics?.vector));
  check('rerank 通道参与', res.diagnostics?.rerank?.used === true || !!res.diagnostics?.rerank?.error, JSON.stringify(res.diagnostics?.rerank));

  // ── 3) 跨会话可见性（同一库、另一个 session 也能查到）──────────
  const res2 = await recall.searchMemories(db, { query: '看板默认视图', cfg, sessionId: 'session-other', limit: 5, statuses: ['active'] });
  check('跨会话可见（scope=global）', (res2.hits || []).length > 0, `hits=${res2.hits?.length}`);

  close();
  server.close();

  for (const [ok, name, detail] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '   [' + detail + ']' : ''}`);
  }
  const failed = results.filter((r) => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  try { fs.rmSync(path.dirname(dbPath), { recursive: true, force: true }); } catch { /* ignore */ }
  if (failed.length) process.exitCode = 1;
})().catch((e) => {
  console.error('自测异常:', e);
  process.exitCode = 1;
});
