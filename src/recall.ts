'use strict';
/**
 * 混合召回：FTS5(jieba) / 向量 / 衰减权重 / 图谱 PPR 四路 → RRF 融合 → 加权排序。
 *
 * 移植自 upstream：
 *   - core/retrieval/hybrid_retriever.py（多路召回 + RRF/分数融合 + 重要性/新鲜度加权 + 退化）
 *   - core/retrieval/rrf_fusion.py（rank-level RRF：score = Σ 1/(k+rank+1)，k=60）
 *   - core/retrieval/dual_route_retriever.py（文档路 × 图谱路加权合并 + 跨路共识奖励）
 *   - core/retrieval/graph_keyword_retriever.py（节点命中 → 条目 → 源记忆的多跳聚合）
 *   - core/retrieval/graph_retriever.py（图谱结果的时间/置信度加权）
 *   - core/retrieval/vector_search.py（向量路候选窗口与去重）
 *   - core/retrieval/bm25_retriever.py（中文走 jieba + FTS5，见本仓库 src/jieba.js）
 *
 * 与上游的差异：
 *   1. 上游用 FAISS + BM25 文档库；本仓库的记忆即 FTS/向量载体（memories /
 *      memories_fts / memories.vector），所以四路都直接对 memories 打分。
 *   2. 上游 hybrid/dual-route 的分层结构被压成一次融合：四路各自排名 →
 *      RRF 融合 → 文档路加权（重要性/新鲜度/原子权重）→ 与图谱路按权重合并
 *      （documentRoute 0.85 / graphRoute 0.15）；无图谱证据时退化为纯文档路。
 *      图谱权重比上游 dual_route 的 0.35 低：PPR 在共享实体枢纽下会让多条
 *      记忆同时拿满分，权重过高会把最终分顶到 1.0 并抹平相关性差异。
 *   3. RRF 的 k 可配（cfg.rrfK，默认 60）；衰减路权重默认压低到 0.35，
 *      避免无关记忆仅凭新鲜度挤掉真正命中的结果。
 *   4. 新增 **rerank 精排通道**（移植 upstream hybrid_retriever._apply_rerank）：
 *      融合排序后取前 cfg.rerankCandidateK 条交给 rerank 模型重打分，
 *      final = cfg.rerankWeight × rerankScore + (1-权重) × 融合分归一化值。
 *      全链路 fail-open：没有 key / 抛错 / 超时都保持融合顺序，并在
 *      diagnostics.rerank 记录原因，不改动已有 hit 的字段语义。
 *
 * 上游为 AGPL-3.0，本仓库同为 AGPL-3.0。
 */

const dbm = require('./db');
const graph = require('./graph');
const llm = require('./llm');
const { tokenizeQuery, toFtsQuery, singleCjkQueryChar } = require('./jieba');
const { computeDecayScore, rankingWeightOf } = require('./atom');
const { finiteNumber, normalizeTimestampSeconds } = require('./time');
const { assertEmbeddingDimension, inspectVectorSpace, MIGRATION_REQUIRED } = require('./vector');
const { applyEmbeddingPrefix } = require('./embedding');

const DEFAULT_RRF_K = 60;
const DEFAULT_STATUSES: readonly any[] = Object.freeze(['active']);
const DEFAULT_HOPS = 1;
const DEFAULT_VECTOR_SCAN_LIMIT = 5000;
const DEFAULT_DECAY_POOL = 300;
const DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT = 8;
const FOLLOWUP_ANCHOR_STATUSES: readonly string[] = Object.freeze(['active', 'dormant']);
// 衰减路是「全库按权重排名」，不是相关性召回；权重压低到 0.35，
// 避免无关记忆仅凭新鲜度挤掉 FTS/向量/图谱真正命中项。
const DEFAULT_ROUTE_WEIGHTS: Record<string, any> = Object.freeze({ fts: 1, vector: 1, graph: 1, decay: 0.35 });

// rerank（精排）默认值：SiliconFlow / Cohere 风格 /rerank 接口。
// cfg.config.js 里的同名键（rerank/rerankBaseUrl/rerankModel/rerankApiKeyRef/
// rerankTopN/rerankCandidateK/rerankWeight）优先，未提供时用这里的兜底。
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
const DEFAULT_RERANK_BASE_URL = 'https://api.siliconflow.cn/v1';
const DEFAULT_RERANK_KEY_REF = 'LM_RERANK_KEY';
const DEFAULT_RERANK_TOP_N = 20;
const DEFAULT_RERANK_CANDIDATE_K = 30;
const DEFAULT_RERANK_WEIGHT = 0.65;
const DEFAULT_RERANK_TIMEOUT_MS = 15000;

const noopLogger: any = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * 把 cfg.embedding 归一化成三态：'off' | 'query' | 'full'。
 * 兼容 true/false/'on'/'true'/'full'/'query' 等写法（config.js 的 ENV 可能是字符串）。
 */
function embeddingMode(cfg: any = {}) {
  const raw = cfg.embedding;
  if (raw === true) return 'full';
  if (raw === false || raw === undefined || raw === null) return 'off';
  const s = String(raw).trim().toLowerCase();
  if (['full', 'write', 'all', 'on', 'true', '1', 'yes'].includes(s)) return 'full';
  if (['query', 'read'].includes(s)) return 'query';
  return 'off';
}

function num(value: any, fallback: any) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(n: any) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function normalizeStatuses(statuses: any) {
  const list = Array.isArray(statuses) ? statuses : (statuses ? [statuses] : DEFAULT_STATUSES);
  const out = list.map((s: any) => String(s || '').trim()).filter(Boolean);
  return out.length ? [...new Set(out)] : [...DEFAULT_STATUSES];
}

// ── 作用域过滤（同 memory_recall.py 的 recallScope 语义）─────────────

/**
 * 记忆是否在本次召回作用域内。
 * - session-only：必须同会话；
 * - global：不看会话；
 * - session-first（默认）：同会话 / 全局（scope='global' 或无 session_id）都算。
 */
function inScope(row: any, { sessionId = null, scope = 'session-first' }: any = {}) {
  if (!row) return false;
  const rowSession = row.session_id || null;
  if (scope === 'global') return true;
  if (scope === 'session-only') return !sessionId || rowSession === sessionId;
  if (!sessionId) return true;
  if (rowSession === sessionId) return true;
  return !rowSession || row.scope === 'global';
}

/** 批量取记忆行（含 entities/meta 反序列化）。 */
function loadRows(db: any, ids: any) {
  const unique: any = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite))];
  const out = new Map();
  if (!unique.length) return out;
  const placeholders = unique.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM memories WHERE id IN (${placeholders})`).all(...unique);
  for (const row of rows) out.set(Number(row.id), dbm.hydrate(row));
  return out;
}

/** 用行级条件过滤一路候选（[{id, score}]）。 */
function filterRanked(db: any, ranked: any, { statuses, sessionId, scope }: any) {
  if (!ranked.length) return [];
  const rows = loadRows(db, ranked.map((r: any) => r.id));
  const statusSet = new Set(statuses);
  const out: any = [];
  for (const hit of ranked) {
    const row = rows.get(Number(hit.id));
    if (!row) continue;
    if (!statusSet.has(row.status)) continue;
    if (!inScope(row, { sessionId, scope })) continue;
    out.push(hit);
  }
  return out;
}

// ── RRF ──────────────────────────────────────────────────

/**
 * Reciprocal Rank Fusion（同 upstream rrf_fusion.py 的排名级融合）。
 * score(d) = Σ_route weight_route / (k + rank_route(d) + 1)，rank 从 0 开始。
 *
 * @param {Record<string, Array<{id:number, score:number}>>} routeRanks
 * @param {{k?:number, weights?:Record<string,number>}} [opts]
 * @returns {Map<number, {id:number, rrf:number, rank:Record<string,number>, raw:Record<string,number>}>}
 */
function rrfFuse(routeRanks: any, { k = DEFAULT_RRF_K, weights = {} }: any = {}) {
  const effectiveK = Math.max(1, num(k, DEFAULT_RRF_K));
  const fused = new Map();
  for (const [route, list] of Object.entries(routeRanks || {})) {
    if (!Array.isArray(list) || !list.length) continue;
    const weight = num(weights[route], 1);
    if (weight <= 0) continue;
    list.forEach((hit: any, rank: any) => {
      const id = Number(hit && (hit.id ?? hit.memoryId));
      if (!Number.isFinite(id)) return;
      let entry = fused.get(id);
      if (!entry) {
        entry = { id, rrf: 0, rank: {}, raw: {} };
        fused.set(id, entry);
      }
      entry.rrf += weight / (effectiveK + rank + 1);
      entry.rank[route] = rank;
      entry.raw[route] = num(hit.score, 0);
    });
  }
  return fused;
}

// ── 各路召回 ─────────────────────────────────────────────

/** 仅单 CJK 字：cfg.recallSingleCjkSubstring 默认开启，只识别明确关闭值。 */
function singleCjkSubstringEnabled(cfg: any = {}) {
  const raw = cfg?.recallSingleCjkSubstring;
  if (raw === undefined || raw === null || raw === '') return true;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'none', 'disabled'].includes(s);
}

/**
 * 单 CJK 字的词中命中兜底（如“茶”→“喝茶”）。
 *
 * 只扫描已分词 FTS 索引列里的子串，结果恒受总 limit 与独立的 8 条上限约束；
 * 有 statuses/sessionId/scope 时在 SQL 与 JS 两侧过滤，绝不扩大到别的会话/退役状态。
 * 返回 {id, score}，分数仅作为 FTS 路内的低权重补充，不参与任何新排序公式。
 */
function singleCjkSubstringChannel(db: any, char: any, {
  limit = DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT,
  statuses,
  sessionId = null,
  scope = 'session-first',
  excludeIds = null,
}: any = {}) {
  if (typeof char !== 'string' || char.length !== 1) return [];
  const cap = Math.max(0, Math.min(DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT, Math.floor(num(limit, 0))));
  if (!cap) return [];
  const excluded: Set<number> = excludeIds instanceof Set ? excludeIds : new Set();
  const where: string[] = ['instr(f.content_tokens, ?) > 0'];
  const params: any[] = [];
  if (Array.isArray(statuses) && statuses.length) {
    where.push(`m.status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (scope === 'session-only' && sessionId) {
    where.push('m.session_id = ?');
    params.push(sessionId);
  } else if (scope === 'session-first' && sessionId) {
    where.push("(m.session_id = ? OR m.session_id IS NULL OR m.session_id = '' OR m.scope = 'global')");
    params.push(sessionId);
  }
  const fetchLimit = cap + excluded.size;
  const rows = db.prepare(`SELECT f.memory_id AS id, instr(f.content_tokens, ?) AS hit_pos,
      m.session_id AS session_id, m.scope AS scope
    FROM memories_fts f
    JOIN memories m ON m.id = f.memory_id
    WHERE ${where.join(' AND ')}
    ORDER BY hit_pos ASC, m.updated_at DESC, f.memory_id ASC
    LIMIT ?`).all(char, char, ...params, fetchLimit);
  const out: Array<{ id: number; score: number }> = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isFinite(id) || excluded.has(id)) continue;
    if (!inScope({ session_id: row.session_id, scope: row.scope }, { sessionId, scope })) continue;
    out.push({ id, score: 0.5 / (1 + out.length * 0.1) });
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * 受控 FTS 主查询：在 SQL 内先按 statuses/scope 过滤再 LIMIT，保留原 bm25 分数映射。
 * 不能先取原始 top-N 再过滤：否则 expired/越 scope 行会占满 limit，令合法候选（含单字兜底）饥饿。
 */
function searchFtsControlled(db: any, ftsQuery: any, {
  limit = 30,
  statuses,
  sessionId = null,
  scope = 'session-first',
}: any = {}) {
  const totalLimit = Math.max(0, Math.floor(num(limit, 30)));
  if (!ftsQuery || !totalLimit) return [];
  const where: string[] = ['memories_fts MATCH ?'];
  const params: any[] = [ftsQuery];
  if (Array.isArray(statuses) && statuses.length) {
    where.push(`m.status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (sessionId && scope !== 'global') {
    if (scope === 'session-only') {
      where.push('m.session_id = ?');
      params.push(sessionId);
    } else {
      where.push("(m.session_id = ? OR m.session_id IS NULL OR m.session_id = '' OR m.scope = 'global')");
      params.push(sessionId);
    }
  }
  const rows = db.prepare(`SELECT memories_fts.memory_id AS id, bm25(memories_fts) AS b
    FROM memories_fts
    JOIN memories m ON m.id = memories_fts.memory_id
    WHERE ${where.join(' AND ')}
    ORDER BY b LIMIT ?`).all(...params, totalLimit);
  // 与 db.searchFts 完全相同的 bm25 负值 → (0,1] 映射，再压到 [0.5,1]。
  return rows.map((r: any) => ({ id: Number(r.id), score: 1 / (1 + Math.max(0, -Number(r.b))) }))
    .map((r: any) => ({ id: r.id, score: Math.min(1, 0.5 + r.score / 2) }));
}

/**
 * FTS5(jieba) 路：同 bm25_retriever.py，保留单字前缀主查询；
 * 仅当查询归约为单个 CJK 字、开关开启且主查询未占满 limit 时，补少量词中子串候选。
 */
function ftsChannel(db: any, tokens: any, {
  limit = 30,
  statuses,
  sessionId = null,
  scope = 'session-first',
  singleCjkSubstring = true,
}: any = {}) {
  const totalLimit = Math.max(0, Math.floor(num(limit, 30)));
  if (!totalLimit) return [];
  const ftsQuery = toFtsQuery(tokens);
  if (!ftsQuery) return [];
  const ranked: Array<{ id: number; score: number }> = searchFtsControlled(db, ftsQuery, {
    limit: totalLimit,
    statuses,
    sessionId,
    scope,
  });
  const char = singleCjkSubstring ? singleCjkQueryChar(tokens) : null;
  if (!char) return ranked;
  const remaining = totalLimit - ranked.length;
  if (remaining <= 0) return ranked;
  const seen = new Set(ranked.map((hit: any) => hit.id));
  const fallback = singleCjkSubstringChannel(db, char, {
    limit: Math.min(DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT, remaining),
    statuses,
    sessionId,
    scope,
    excludeIds: seen,
  });
  return [...ranked, ...fallback];
}

/** 衰减/权重路：用 atom.weightOf 给「当前仍有效」的记忆重算权重并排名。 */
function decayChannel(db: any, cfg: any, { statuses, sessionId, scope, pool }: any) {
  const placeholders = statuses.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT * FROM memories WHERE status IN (${placeholders}) ORDER BY updated_at DESC LIMIT ?`)
    .all(...statuses, pool)
    .map((row: any) => dbm.hydrate(row));
  const now = dbm.nowSec();
  const scored: any = [];
  for (const row of rows) {
    if (!inScope(row, { sessionId, scope })) continue;
    scored.push({ id: Number(row.id), score: rankingWeightOf(row, now), row });
  }
  scored.sort((a: any, b: any) => b.score - a.score || a.id - b.id);
  return scored;
}

/** 向量路：查询向量 × memories.vector 余弦（同 vector_search.py 的候选窗口思路）。 */
async function vectorChannel(db: any, cfg: any, query: any, {
  limit, statuses, sessionId, scope, embedder, credentials, signal, logger, llm: llmClient,
}: any) {
  const mode = embeddingMode(cfg);
  if (mode === 'off') return { ranked: [] as any[], skipped: 'embedding off' };
  const space = inspectVectorSpace(db, cfg);
  if (!space.compatible) {
    logger.warn(`[recall] ${space.diagnostic}`);
    return { ranked: [] as any[], skipped: MIGRATION_REQUIRED, diagnostics: space };
  }
  const getVector = embedder || makeDefaultEmbedder(cfg, credentials, llmClient);
  let queryVector: any;
  try {
    queryVector = await getVector(applyEmbeddingPrefix(query, 'query', cfg), { signal });
  } catch (e: any) {
    logger.warn(`[recall] 查询向量获取失败，已跳过向量路: ${e.message}`);
    return { ranked: [], skipped: 'embedding failed' };
  }
  if (!queryVector || !queryVector.length) return { ranked: [], skipped: 'empty embedding' };

  const scanLimit = Math.max(1, num(cfg.vectorScanLimit, DEFAULT_VECTOR_SCAN_LIMIT));
  const where: any = ['vector IS NOT NULL'];
  const params: any = [];
  if (statuses.length) {
    where.push(`status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (scope === 'session-only' && sessionId) {
    where.push('session_id = ?');
    params.push(sessionId);
  } else if (scope === 'session-first' && sessionId) {
    where.push("(session_id = ? OR session_id IS NULL OR session_id = '' OR scope = 'global')");
    params.push(sessionId);
  }
  params.push(scanLimit);
  const rows = db.prepare(`SELECT id, vector, status, session_id, persona_id, scope FROM memories
    WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...params);
  const statusSet = new Set(statuses);
  const scored: any = [];
  for (const row of rows) {
    if (!statusSet.has(row.status)) continue;
    if (!inScope(row, { sessionId, scope })) continue;
    let vec: any;
    try {
      vec = llm.fromBlob(row.vector);
    } catch {
      continue;
    }
    if (!vec || !vec.length) continue;
    const similarity = llm.cosine(queryVector, vec);
    if (!Number.isFinite(similarity)) continue;
    scored.push({ id: Number(row.id), score: similarity });
  }
  scored.sort((a: any, b: any) => b.score - a.score || a.id - b.id);
  return { ranked: scored.slice(0, limit), skipped: null as string | null };
}

function makeDefaultEmbedder(cfg: any, credentials: any, llmClient: any = llm) {
  const client = llmClient && typeof llmClient.embed === 'function' ? llmClient : llm;
  return async (text: any, { signal }: any = {}) => {
    const apiKey = await (typeof client.resolveKey === 'function' ? client.resolveKey : llm.resolveKey)(
      cfg.embeddingApiKeyRef,
      credentials,
    );
    if (!apiKey) throw new Error('缺少 embedding API key（cfg.embeddingApiKeyRef 未解析到值）');
    const vectors = await client.embed({
      baseUrl: cfg.embeddingBaseUrl,
      model: cfg.embeddingModel,
      apiKey,
      input: [String(text)],
      timeoutMs: num(cfg.embeddingTimeoutMs, 30000),
      signal,
    });
    assertEmbeddingDimension(vectors, cfg.embeddingDim);
    if (!vectors || !vectors.length) throw new Error('embedding 响应为空');
    return vectors[0];
  };
}

// ── rerank 精排通道（移植 upstream hybrid_retriever._apply_rerank）──────────

/** Promise 超时保护：超时即 reject，保证 rerank 不会挂死召回。 */
function withTimeout(promise: any, ms: any, message: any) {
  let timer: any = null;
  const timeout = new Promise((resolve: any, reject: any) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(1, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 解析 rerank key：注入的客户端优先，其次本模块 llm（凭据管理器 → 环境变量 → secrets.json）。 */
async function resolveKeySafe(llmClient: any, ref: any, credentials: any) {
  const resolver = llmClient && typeof llmClient.resolveKey === 'function'
    ? llmClient.resolveKey
    : llm.resolveKey;
  try {
    return await resolver(ref, credentials);
  } catch {
    return '';
  }
}

/** cfg.rerank 归一化成开关：false/'false'/'off'/'0'/'no' 视为关闭。 */
function rerankEnabled(cfg: any) {
  const raw = cfg?.rerank;
  if (raw === false) return false;
  if (raw === undefined || raw === null || raw === '') return true; // 默认开启（fail-open 兜底）
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'none', 'disabled'].includes(s);
}

/**
 * 精排：对融合后的前 N 条候选调 rerank 模型重打分。
 *
 * final = rerankWeight × rerankScore + (1-rerankWeight) × 融合分归一化值
 * （在归一化空间等价于 `rerankWeight × rerank + (1-w) × (score/maxScore)`，
 *  实现上写回原量纲：`w × rerank × maxScore + (1-w) × score`，未参与精排的
 *  尾部记忆保持原分，避免量纲混用）。
 *
 * **fail-open**：关闭/候选不足/无 key/抛错/超时 → 原样返回 hits（顺序与字段都不动），
 * 只在 diagnostics 里记录原因。
 *
 * @param {Array<Record<string, any>>} hits - 已按融合分降序的命中
 * @param {Record<string, any>} o
 * @param {string} o.query
 * @param {Record<string, any>} [o.cfg]
 * @param {Function} [o.reranker] - 注入的 rerank 实现（测试/自定义网关用）
 * @param {Record<string, any>} [o.credentials]
 * @param {AbortSignal} [o.signal]
 * @param {Record<string, any>} [o.logger]
 * @param {Record<string, any>} [o.llmClient]
 * @returns {Promise<{hits:Array<Record<string, any>>, diagnostics:{used:boolean, model:string,
 *           candidates:number, ms:number, error?:string}}>}
 */
async function applyRerank(hits: any, {
  query = '',
  cfg = {},
  reranker = null,
  credentials = null,
  signal = null,
  logger,
  llmClient = llm,
}: any = {}) {
  const log = logger || noopLogger;
  const startedAt = Date.now();
  const model = String(cfg.rerankModel || DEFAULT_RERANK_MODEL);
  const diagnostics: Record<string, any> = { used: false, model, candidates: 0, ms: 0 };
  const passThrough = () => {
    diagnostics.ms = Date.now() - startedAt;
    return { hits, diagnostics };
  };

  if (!rerankEnabled(cfg)) {
    diagnostics.error = 'disabled';
    return passThrough();
  }
  if (!Array.isArray(hits) || hits.length < 2) {
    if (!Array.isArray(hits) || hits.length < 1) return passThrough();
    diagnostics.error = 'too_few_candidates';
    return passThrough();
  }

  const take = Math.max(2, Math.min(num(cfg.rerankCandidateK, DEFAULT_RERANK_CANDIDATE_K), hits.length));
  const pool = hits.slice(0, take);
  diagnostics.candidates = pool.length;

  const injected = typeof reranker === 'function';
  if (!injected && (!llmClient || typeof llmClient.rerank !== 'function')) {
    diagnostics.error = 'llm.rerank 不可用';
    return passThrough();
  }

  const documents = pool.map((hit: any) => String(hit?.memory?.content ?? ''));
  // topN 按上游语义只限制「让模型重打分的候选数」；超出的候选保留融合分，
  // 但不会有 signals.rerank（避免用未评分候选冒充精排结果）。
  const topN = Math.max(1, Math.min(num(cfg.rerankTopN, DEFAULT_RERANK_TOP_N), pool.length));
  const timeoutMs = Math.max(50, num(cfg.rerankTimeoutMs, DEFAULT_RERANK_TIMEOUT_MS));

  let raw: any;
  try {
    if (signal && signal.aborted) throw new Error('aborted');
    if (injected) {
      raw = await withTimeout(
        reranker({ query, documents, topN, model, signal }),
        timeoutMs,
        'rerank timeout',
      );
    } else {
      const keyRef = cfg.rerankApiKeyRef || DEFAULT_RERANK_KEY_REF;
      const apiKey = await resolveKeySafe(llmClient, keyRef, credentials);
      if (!apiKey) throw new Error(`缺少 rerank API key（${keyRef} 未解析到值）`);
      raw = await withTimeout(
        llmClient.rerank({
          baseUrl: cfg.rerankBaseUrl || DEFAULT_RERANK_BASE_URL,
          model,
          apiKey,
          query,
          documents,
          topN,
          timeoutMs,
          signal,
        }),
        timeoutMs + 1000,
        'rerank timeout',
      );
    }

    const scoreByIndex = new Map();
    for (const item of Array.isArray(raw) ? raw : []) {
      const index = Number(item?.index);
      const score = num(item?.score ?? item?.relevance_score, NaN);
      if (!Number.isFinite(index) || !Number.isFinite(score)) continue;
      if (index < 0 || index >= pool.length) continue;
      scoreByIndex.set(index, clamp01(score));
    }
    if (!scoreByIndex.size) throw new Error('rerank 返回结果为空');

    const rerankRankByIndex = new Map(
      [...scoreByIndex.entries()]
        .sort((a: any, b: any) => b[1] - a[1] || a[0] - b[0])
        .map(([index]: any, rank: any) => [index, rank]),
    );
    const weight = clamp01(num(cfg.rerankWeight, DEFAULT_RERANK_WEIGHT));
    const maxFused = Math.max(1e-9, ...hits.map((hit: any) => Number(hit.score) || 0));

    // rerank 模型的原始分尺度因供应商而异（bge-reranker 常见 1e-3 量级），
    // 直接与融合分（0..1）混合会把分数整体压到 0.3 上下并让精排几乎不起作用。
    // 因此先在本窗口内按 max 归一化成相对分（不改变排序，只对齐量纲），再参与融合：
    //   final = weight × (rerank / maxRerank) × maxFused + (1-weight) × fused
    const maxRerank = Math.max(0, ...scoreByIndex.values());
    const rerankDiscriminative = maxRerank >= 1e-4;
    const normRerank = (s: any) => (rerankDiscriminative ? clamp01(s / maxRerank) : 0);
    diagnostics.rerankMax = Number(maxRerank.toFixed(6));
    diagnostics.rerankDiscriminative = rerankDiscriminative;

    const rescoredPool = pool.map((hit: any, index: any) => {
      const rerankScore = scoreByIndex.get(index);
      if (rerankScore === undefined) return hit;
      const score = Math.min(1, weight * normRerank(rerankScore) * maxFused + (1 - weight) * (Number(hit.score) || 0));
      return {
        ...hit,
        score,
        signals: { ...(hit.signals || {}), rerank: rerankScore },
        ranks: { ...(hit.ranks || {}), rerank: rerankRankByIndex.get(index) ?? null },
      };
    });
    const rest = hits.slice(pool.length).map((hit: any) => (
      // 未进精排窗口：明确标记未参与，不改变其分数与语义
      { ...hit, signals: { ...(hit.signals || {}), rerank: null } }
    ));
    const rescored = [...rescoredPool, ...rest]
      .sort((a: any, b: any) => b.score - a.score || b.rrf - a.rrf || a.id - b.id);

    diagnostics.used = true;
    diagnostics.ms = Date.now() - startedAt;
    return { hits: rescored, diagnostics };
  } catch (e: any) {
    // fail-open：保持融合顺序与字段不变
    diagnostics.error = String(e?.message || e || 'rerank failed');
    diagnostics.ms = Date.now() - startedAt;
    const timedOut = /timeout/i.test(String(e?.message || e));
    diagnostics.timedOut = timedOut;
    log.warn(`[recall] rerank ${timedOut ? '超时' : '失败'}，保持融合顺序: ${diagnostics.error}（ms=${diagnostics.ms}, timeoutMs=${timeoutMs}, candidates=${pool.length}）`);
    return { hits, diagnostics };
  }
}

/**
 * 图谱路：查询词 → 节点种子 → PPR 扩散 → 邻居条目 → 源记忆。
 * 同 graph_keyword_retriever.py 的多跳聚合，但用 PPR 取代纯 LIKE 命中排序。
 */
function graphChannel(db: any, cfg: any, tokens: any, { sessionId, statuses, logger }: any) {
  if (!tokens.length) return { ranked: [], pprByMemory: new Map(), seeds: [] };
  const nodes = graph.matchNodeIds(db, tokens, { limit: num(cfg.graphSeedLimit, 40), statuses });
  if (!nodes.length) return { ranked: [], pprByMemory: new Map(), seeds: [] };

  const seeds = nodes.map((node: any) => node.id);
  const ppr = graph.personalizedPageRank(db, seeds, {
    damping: num(cfg.graphPprDamping, 0.85),
    iters: num(cfg.graphPprIters, 20),
    limit: num(cfg.graphPprLimit, 5000),
    statuses,
  });
  if (!ppr.size) return { ranked: [], pprByMemory: new Map(), seeds };

  const expandNodeIds = [...ppr.keys()].slice(0, num(cfg.graphExpandNodes, 60));
  const hops = Math.min(3, Math.max(1, num(cfg.graphExpansionHops, DEFAULT_HOPS)));
  const memories = graph.neighbourMemoryIds(db, expandNodeIds, {
    hops,
    limit: num(cfg.graphExpansionLimit, 48),
    sessionId,
    statuses,
  });
  if (!memories.length) return { ranked: [], pprByMemory: new Map(), seeds };

  // 只有直接匹配查询的节点才能提供候选与结构证据。
  // 扩展节点仅用于 PPR 扩散；若把远邻也计入 hitCount，生产图里的 fact+topic
  // 会让每条记忆都拿满结构分，和查询是否相关无关。
  const pprByMemory = new Map();
  const seedSet = new Set(seeds.map(Number));
  const directNodesByMemory = new Map<number, Set<number>>();
  const memoryIds = memories.map((m: any) => m.memoryId);
  const placeholders = memoryIds.map(() => '?').join(',');
  try {
    const rows = db.prepare(`SELECT ge.source_memory_id AS mid, gen.node_id AS nid
        FROM graph_entry_nodes gen
        JOIN graph_entries ge ON ge.id = gen.entry_id
        WHERE ge.source_memory_id IN (${placeholders})`).all(...memoryIds);
    for (const row of rows) {
      const mid = Number(row.mid);
      const nid = Number(row.nid);
      if (!seedSet.has(nid)) continue;
      let directNodes = directNodesByMemory.get(mid);
      if (!directNodes) { directNodes = new Set(); directNodesByMemory.set(mid, directNodes); }
      directNodes.add(nid);
      const score = ppr.get(nid);
      if (score === undefined) continue;
      if (!pprByMemory.has(mid) || pprByMemory.get(mid) < score) pprByMemory.set(mid, score);
    }
  } catch (e: any) {
    logger.warn(`[recall] PPR 归属统计失败，图谱 ppr 信号缺失: ${e.message}`);
  }

  const ranked = memories
    .filter((m: any) => directNodesByMemory.has(Number(m.memoryId)))
    .map((m: any) => {
      const hitCount = directNodesByMemory.get(Number(m.memoryId))?.size || 0;
      return { id: Number(m.memoryId), score: Math.min(1, 0.35 + 0.15 * hitCount) };
    })
    .sort((a: any, b: any) => b.score - a.score || a.id - b.id);
  return { ranked, pprByMemory, seeds };
}

// ── 主入口 ───────────────────────────────────────────────

/**
 * 混合召回。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} o
 * @param {string} o.query
 * @param {Record<string, any>} [o.cfg] - resolveConfig 结果（只用其中召回相关项）
 * @param {string|null} [o.sessionId]
 * @param {number} [o.limit]
 * @param {string[]} [o.statuses] - 参与召回的记忆状态，默认 ['active']
 * @param {number} [o.minScore] - 低于该分数的结果被丢弃（默认不过滤）
 * @param {(text:string, opts?:Record<string, any>)=>Promise<number[]>} [o.embedder] - 注入查询向量器
 * @param {Function} [o.reranker] - 注入精排实现（`{query, documents, topN, signal} -> [{index, score}]`），
 *   不注入时走 `llm.rerank`（缺失/无 key/报错一律 fail-open）
 * @param {Record<string, any>} [o.llm] - 注入的 LLM 客户端（默认 src/llm.js；用于 rerank 与查询向量）
 * @param {Record<string, any>} [o.credentials] - DSH 凭据管理器
 * @param {AbortSignal} [o.signal]
 * @param {{warn:Function,debug?:Function,info?:Function,error?:Function}} [o.logger]
 * @returns {Promise<{hits:Array<{id:number,memory:Record<string, any>,score:number,signals:Record<string, any>,rrf:number,
 *            ranks:object}>, elapsedMs:number, diagnostics:object}>}
 */
async function searchMemories(db: any, {
  query,
  cfg = {},
  sessionId = null,
  limit,
  statuses,
  minScore,
  embedder,
  reranker,
  llm: llmClient = llm,
  credentials,
  signal,
  logger,
}: any = {}) {
  const started = Date.now();
  const log = logger || noopLogger;
  const text = String(query || '').trim();
  const topK = Math.max(1, num(limit, num(cfg.recallTopK, 12)));
  const statusList = normalizeStatuses(statuses);
  const scope = cfg.recallScope || 'session-first';
  const candidateK = Math.max(topK * Math.max(1, num(cfg.recallCandidateMultiplier, 3)), 24);
  const idleRerank: any = { used: false, model: String(cfg.rerankModel || DEFAULT_RERANK_MODEL), candidates: 0, ms: 0 };
  const empty: any = {
    hits: [],
    elapsedMs: 0,
    diagnostics: { fts: 0, vector: 0, decay: 0, graph: 0, candidateK, rerank: idleRerank },
  };
  if (!text) {
    empty.elapsedMs = Date.now() - started;
    return empty;
  }
  if (signal && signal.aborted) {
    empty.elapsedMs = Date.now() - started;
    return empty;
  }

  const tokens = tokenizeQuery(text);
  const scopeOpts: any = { sessionId, scope };

  // 1) FTS5 路
  let ftsRanked: any = [];
  try {
    ftsRanked = filterRanked(db, ftsChannel(db, tokens, {
      limit: candidateK * 2,
      statuses: statusList,
      ...scopeOpts,
      singleCjkSubstring: singleCjkSubstringEnabled(cfg),
    }), { statuses: statusList, ...scopeOpts });
  } catch (e: any) {
    log.warn(`[recall] FTS 路失败，已跳过: ${e.message}`);
  }

  // 2) 向量路（可选）
  let vectorRanked: any = [];
  let vectorSkipped: string | null = null;
  let vectorSpace: any = null;
  if (signal && signal.aborted) {
    empty.elapsedMs = Date.now() - started;
    return empty;
  }
  try {
    const vectorResult = await vectorChannel(db, cfg, text, {
      limit: candidateK, statuses: statusList, ...scopeOpts, embedder, credentials, signal, logger: log, llm: llmClient,
    });
    vectorRanked = vectorResult.ranked;
    vectorSkipped = vectorResult.skipped || null;
    vectorSpace = vectorResult.diagnostics || null;
  } catch (e: any) {
    vectorSkipped = 'embedding failed';
    log.warn(`[recall] 向量路失败，已跳过: ${e.message}`);
  }

  // 3) 衰减/权重路
  let decayScored: any = [];
  try {
    decayScored = decayChannel(db, cfg, {
      statuses: statusList, ...scopeOpts, pool: Math.max(candidateK * 4, num(cfg.decayPool, DEFAULT_DECAY_POOL)),
    });
  } catch (e: any) {
    log.warn(`[recall] 衰减路失败，已跳过: ${e.message}`);
  }
  const decayRanked = decayScored.slice(0, candidateK).map((item: any) => ({ id: item.id, score: item.score }));
  const weightById = new Map(decayScored.map((item: any) => [item.id, item.score]));

  // 4) 图谱路
  let graphRanked: any = [];
  let pprByMemory = new Map();
  try {
    const graphResult = graphChannel(db, cfg, tokens, { sessionId, statuses: statusList, logger: log });
    graphRanked = graphResult.ranked;
    pprByMemory = graphResult.pprByMemory;
  } catch (e: any) {
    log.warn(`[recall] 图谱路失败，已跳过: ${e.message}`);
  }

  // 5) RRF 融合
  const rrfK = num(cfg.rrfK, DEFAULT_RRF_K);
  const routeWeights: any = { ...DEFAULT_ROUTE_WEIGHTS, ...(cfg.routeWeights || {}) };
  const relatedIds = new Set([...ftsRanked, ...vectorRanked, ...graphRanked].map((hit: any) => Number(hit.id)));
  // 衰减只是相关候选的附加证据，不是独立候选来源；无关记忆再新、再重要也不能进池。
  const decayRelevant = decayRanked.filter((hit: any) => relatedIds.has(Number(hit.id)));
  const routeLists: any = { fts: ftsRanked, vector: vectorRanked, decay: decayRelevant, graph: graphRanked };
  const fused = rrfFuse(routeLists, { k: rrfK, weights: routeWeights });
  // 衰减路只补充相关结果；词面、向量、图谱都没有命中时不注入无关记忆。
  if (!ftsRanked.length && !vectorRanked.length && !graphRanked.length) {
    empty.elapsedMs = Date.now() - started;
    empty.diagnostics = {
      fts: 0, vector: 0, decay: 0, decayScanned: decayRanked.length, graph: 0,
      candidateK, rerank: idleRerank, vectorSkipped, vectorSpace,
    };
    return empty;
  }
  if (!fused.size) {
    empty.elapsedMs = Date.now() - started;
    empty.diagnostics = {
      fts: ftsRanked.length, vector: vectorRanked.length, decay: decayRelevant.length, decayScanned: decayRanked.length, graph: graphRanked.length,
      candidateK, rerank: idleRerank, vectorSkipped, vectorSpace,
    };
    return empty;
  }

  const candidates = [...fused.values()].sort((a: any, b: any) => b.rrf - a.rrf || a.id - b.id);
  const pool = candidates.slice(0, Math.max(topK * 5, 60));
  const rows = loadRows(db, pool.map((item: any) => item.id));
  const statusSet = new Set(statusList);
  const now = dbm.nowSec();
  // RRF 归一化基准取「理论最大共识」：所有非空路都排第一时能拿到的分数。
  // 这样 rrfNormalized 表达的是「跨路共识强度」，而不是池内相对名次。
  const activeRouteWeight = Object.entries(routeLists)
    .filter(([, list]: any) => list.length)
    .reduce((sum: any, [route]: any) => sum + Math.max(0, num(routeWeights[route], 1)), 0);
  const maxRrf = activeRouteWeight > 0 ? activeRouteWeight / (rrfK + 1) : (candidates[0].rrf || 1);
  const maxFts = Math.max(0, ...ftsRanked.map((h: any) => h.score)) || 1;
  const maxVector = Math.max(0, ...vectorRanked.map((h: any) => h.score)) || 1;
  const decayRate = Math.max(0, num(cfg.decayRate, 0.01));
  const wRel = Math.max(0, num(cfg.scoreAlpha, 0.45));
  const wImp = Math.max(0, num(cfg.scoreBeta, 0.20));
  const wRec = Math.max(0, num(cfg.scoreGamma, 0.20));
  const wDecay = Math.max(0, num(cfg.scoreDelta, 0.15));
  const weightTotal = wRel + wImp + wRec + wDecay || 1;
  // 图谱路权重（同 upstream dual_route 的 document/graph 权重，但压低图谱分量：
  // PPR 在共享实体枢纽下会让多条记忆同时满分，权重过高会把最终分顶到 1.0）
  const docRouteWeight = Math.max(0, num(cfg.documentRouteWeight, 0.85));
  const graphRouteWeight = Math.max(0, num(cfg.graphRouteWeight, 0.15));
  const routeTotal = docRouteWeight + graphRouteWeight || 1;
  const crossRouteBonus = Math.max(0, num(cfg.crossRouteBonus, 0));
  const threshold = num(minScore, num(cfg.recallMinScore, NaN));

  const hits: any = [];
  for (const item of pool) {
    const row = rows.get(item.id);
    if (!row) continue;
    if (!statusSet.has(row.status)) continue;
    if (!inScope(row, scopeOpts)) continue;

    const rrfNormalized = Math.min(1, item.rrf / maxRrf);
    const importance = clamp01(row.importance ?? 0.5);
    const anchor = normalizeTimestampSeconds(row.updated_at || row.created_at) ?? now;
    const daysOld = Math.max(0, (now - anchor) / 86400);
    const recency = Math.exp(-decayRate * daysOld);
    const atomWeight = weightById.has(item.id)
      ? weightById.get(item.id)
      : rankingWeightOf(row, now);
    // 综合权重参与排序；signals.decay 只展示纯衰减，signals.weight 才展示综合权重。
    // 两者都不做池内归一化，避免池中任意一条被顶到 1.0。
    const weightSignal = clamp01(atomWeight);
    const decaySignal = clamp01(computeDecayScore(row.decay_type, row.base_ttl_days, daysOld));

    const ftsSignal = item.raw.fts === undefined ? null : clamp01(item.raw.fts / maxFts);
    const vectorSignal = item.raw.vector === undefined ? null : clamp01(item.raw.vector / maxVector);
    // 两者都是绝对证据：不做池内 max 归一化，否则总有一个无关候选被顶到 1。
    const graphSignal = item.raw.graph === undefined ? null : clamp01(item.raw.graph);
    const pprSignal = pprByMemory.has(item.id) ? clamp01(pprByMemory.get(item.id)) : null;

    // 文档路：相关性 + 重要性 + 新鲜度 + 原子权重（上游 hybrid_retriever 的加权求和）
    const documentRoute = (wRel * rrfNormalized
      + wImp * importance
      + wRec * recency
      + wDecay * weightSignal) / weightTotal;

    const graphRoute = 1 - (1 - (graphSignal ?? 0)) * (1 - (pprSignal ?? 0));
    let score: any;
    if (graphRoute > 0 && (ftsSignal !== null || vectorSignal !== null)) {
      // 图谱可独立发现邻居候选，但额外加分要求另一路独立确认，避免远邻固定吃 +0.15。
      score = (docRouteWeight * documentRoute + graphRouteWeight * graphRoute) / routeTotal;
      // 跨路共识奖励（默认 0，开启后 FTS/向量 与图谱同时命中的结果再加一点）
      if (crossRouteBonus > 0 && graphSignal !== null && (ftsSignal !== null || vectorSignal !== null)) {
        score += crossRouteBonus * graphRoute;
      }
      score = Math.min(1, score);
    } else {
      // 无图谱证据，或只有图谱发现而缺少词面/向量确认：保留候选，但不加图谱奖励。
      score = documentRoute;
    }

    const signals: any = {
      fts: ftsSignal,
      vector: vectorSignal,
      decay: decaySignal,
      weight: weightSignal,
      ppr: pprSignal,
      graph: graphSignal,
    };
    const safeScore = Math.min(1, Math.max(0, finiteNumber(score, 0)));
    hits.push({ id: item.id, memory: row, score: safeScore, signals, rrf: item.rrf, ranks: item.rank });
  }

  hits.sort((a: any, b: any) => b.score - a.score || b.rrf - a.rrf || a.id - b.id);

  // 6) rerank 精排（可选，fail-open：关闭/无 key/抛错/超时都保持融合顺序）
  const rerankResult = await applyRerank(hits, {
    query: text,
    cfg,
    reranker,
    credentials,
    signal,
    logger: log,
    llmClient,
  });
  const ordered = rerankResult.hits;
  const filtered = Number.isFinite(threshold)
    ? ordered.filter((hit: any) => {
      // 词面与图谱证据不是向量相似度，不能被向量阈值误杀。
      const lexicalOrGraph = hit.signals?.fts !== null || hit.signals?.graph !== null || hit.signals?.ppr !== null;
      return lexicalOrGraph || hit.score >= threshold;
    })
    : ordered;
  const finalHits = filtered.slice(0, topK);

  return {
    hits: finalHits,
    elapsedMs: Date.now() - started,
    diagnostics: {
      fts: ftsRanked.length,
      vector: vectorRanked.length,
      decay: decayRelevant.length,
      decayScanned: decayRanked.length,
      graph: graphRanked.length,
      candidateK,
      embedding: embeddingMode(cfg),
      vectorSkipped,
      vectorSpace,
      rerank: rerankResult.diagnostics,
    },
  };
}

/**
 * 追问锚点行的纯校验：只允许 active/dormant，且必须仍满足当前 scope 与 persona。
 * 明确排除 superseded/forgotten/expired 以及已有 merged_into 的归档行。
 */
function isFollowupAnchorRow(row: any, {
  sessionId = null,
  personaId = null,
  scope = 'session-first',
}: any = {}) {
  if (!row || !sessionId) return false;
  if (!FOLLOWUP_ANCHOR_STATUSES.includes(String(row.status || ''))) return false;
  if (row.merged_into !== null && row.merged_into !== undefined) return false;
  if (personaId !== null && personaId !== undefined && String(personaId) !== ''
    && row.persona_id !== null && row.persona_id !== undefined && String(row.persona_id) !== ''
    && String(row.persona_id) !== String(personaId)) return false;
  return inScope(row, { sessionId, scope });
}

/**
 * 只读地把上轮 anchor 重新取回为受控命中：
 * - 重新查当前 memories 行，不复用上轮快照；
 * - status/scope/persona 全部重新校验；
 * - InjectLedger.recentIds 只用于标注是否属于显式去重豁免，不拒绝这一条 anchor；
 * - 不调用 recordAccess、不写任何数据库状态。
 */
function resolveFollowupAnchor(db: any, {
  memoryId,
  identity,
  scope = 'session-first',
  recentIds = null,
}: any = {}) {
  const id = Number(memoryId);
  if (!identity || typeof identity.sessionId !== 'string' || !identity.sessionId) return null;
  if (!Number.isInteger(id) || id <= 0) return null;
  let row: any;
  try {
    row = dbm.getMemory(db, id);
  } catch {
    return null;
  }
  if (!isFollowupAnchorRow(row, { sessionId: identity.sessionId, personaId: identity.personaId, scope })) return null;
  const recentOverride = Boolean(recentIds && typeof recentIds.has === 'function' && recentIds.has(id));
  return {
    id,
    memory: row,
    score: 0,
    rrf: 0,
    signals: { fts: null, vector: null, decay: null, weight: null, ppr: null, graph: null, followupCarry: 1 },
    ranks: { followupCarry: 0 },
    followupCarry: true,
    ...(recentOverride ? { carriedFromRecent: true } : {}),
  };
}

/**
 * 命中反馈：只累加 access_count 与 last_accessed_at；updated_at 专属于内容变更。
 * @returns {number} 实际更新的行数
 */
function recordAccess(db: any, ids: any) {
  const unique: any = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite))];
  if (!unique.length) return 0;
  const now = dbm.nowSec();
  const stmt = db.prepare('UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?');
  let updated = 0;
  for (const id of unique) {
    updated += Number(stmt.run(now, id).changes || 0);
  }
  return updated;
}

module.exports = {
  DEFAULT_RRF_K,
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_CANDIDATE_K,
  DEFAULT_RERANK_WEIGHT,
  DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT,
  FOLLOWUP_ANCHOR_STATUSES,
  embeddingMode,
  inScope,
  rrfFuse,
  applyRerank,
  rerankEnabled,
  singleCjkSubstringEnabled,
  ftsChannel,
  singleCjkSubstringChannel,
  decayChannel,
  vectorChannel,
  graphChannel,
  searchMemories,
  isFollowupAnchorRow,
  resolveFollowupAnchor,
  recordAccess,
};
