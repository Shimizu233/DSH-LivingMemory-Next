'use strict';
/**
 * 夜间整理：近重复合并 / 矛盾检测 / 语义边补齐。
 *
 * 移植自 upstream：
 *   - core/managers/consolidation_manager.py（候选筛选、按作用域分组、合并后旧记忆处理）
 *   - core/managers/memory_engine.py（archive_memories / batch_delete_memories 的语义，
 *     本仓库用 status='superseded' + merged_into 表达「归档」）
 *   - core/managers/atom_lifecycle_manager.py（run_manual_reinforcement 的
 *     词面/字符二元组 Jaccard 相似度思路）
 *   - core/processors/graph_extractor.py（同实体连边的 relation_type 口径）
 *
 * 与上游的差异：
 *   1. 上游合并需要再调一次 LLM（merge_memories）生成精炼摘要；DSH 侧夜间整理
 *      默认不联网，改为「保留高 importance 的那条原文 + 合并元数据」，因此
 *      consolidate() 是纯本地函数（同步、无网络）。
 *   2. 上游按 granularity=session/semantic 分组；DSH 单用户形态统一按 session_id
 *      分组（避免跨会话作用域串味，不再保留 persona 维度）。
 *   3. 旧记忆不物理删除：status='superseded' + meta.superseded_by 保留审计，
 *      召回默认只取 active，所以不会污染结果。
 *
 * 上游为 AGPL-3.0，本仓库同为 AGPL-3.0。
 */

const dbm = require('./db');
const graph = require('./graph');
const llm = require('./llm');
const { tokenizeForIndex } = require('./jieba');
const { writePatrolLog } = require('./decay');

const DEDUPE_STATUSES: readonly any[] = Object.freeze(['active', 'dormant']);
let consolidationRunning = false;
const DEFAULT_SCAN_LIMIT = 500;
// 数值冲突只在「量词/时间语境」下成立：3点 vs 4点算矛盾，第3条 vs 第4条不算
// （序号/工单号这类标识符不构成事实冲突）。
const NUMERIC_CONTEXT = /[点时秒分日月年天号岁元块个人次楼层座米度折%]|分钟|小时|公里|千克|公斤|千米/u;
// details 只留前若干条，避免一次整理把上百条明细带进响应/日志
const DETAIL_LIMIT = 50;
// 矛盾检测的极性词（按「概念」分组：同一概念上出现相反极性即视为冲突）
const POLARITY_CONCEPTS: Record<string, any> = Object.freeze({
  like: { positive: ['喜欢', '爱吃', '爱喝', '爱'], negative: ['不喜欢', '不爱', '讨厌', '讨厌吃', '讨厌去'] },
  want: { positive: ['想要', '要'], negative: ['不要', '不想', '不想要'] },
  approve: { positive: ['同意', '支持'], negative: ['反对'] },
  exist: { positive: ['是', '在'], negative: ['不是', '不在'] },
  ability: { positive: ['会'], negative: ['不会'] },
});
const ALL_POLARITY_MARKERS: readonly string[] = Object.freeze(
  Object.values(POLARITY_CONCEPTS).flatMap((group: any) => [...group.negative, ...group.positive]),
);
// 负向标记优先匹配并从句子里剔除，避免「不喜欢」又被算成「喜欢」
const NEGATIVE_MARKERS: readonly string[] = Object.freeze(
  Object.values(POLARITY_CONCEPTS).flatMap((group: any) => group.negative),
);
// 宾语级偏好判定的修饰词：主语侧只剔时间/语气修饰，保留「谁」；宾语侧只剥
// 频率副词和摄入动词/冷热修饰，保留「对什么」。这些不是穷举的 NLP 模型，只把
// 常见的口语改写（平时/每天早上/饮用/享用/热茶）归一到同一主语和同一宾语。
const PREFERENCE_SUBJECT_NOISE: readonly string[] = Object.freeze([
  '一直以来', '现在', '现如今', '如今', '目前', '当前', '平时', '平常', '平素', '平日', '往常',
  '通常', '一般', '向来', '一向', '一直', '始终', '过去', '以前', '之前', '从前', '原来', '原本',
  '本来', '曾经', '最近', '近来', '当下', '今天', '昨天', '明天', '每天', '每日', '天天', '每周',
  '每月', '每年', '早上', '早晨', '上午', '中午', '下午', '傍晚', '晚上', '夜里', '深夜', '凌晨',
  '白天', '周末', '工作日', '节假日', '小时候', '长大后', '其实', '实际上', '事实上', '说实话',
  '老实说', '总的来说', '总体而言', '一般来说', '依然', '仍然', '依旧', '照样', '总是', '经常',
  '常常', '十分', '非常', '特别', '比较', '相当', '超级', '格外', '确实', '的确', '但是', '不过',
  '可是', '而且', '并且', '本人', '也', '都', '还', '又', '很', '挺', '太', '总', '常', '再',
  '就', '才', '只', '偏', '却', '竟', '倒', '真', '蛮', '最', '更', '但', '而',
]);
const PREFERENCE_OBJECT_ADVERBS: readonly string[] = Object.freeze([
  '经常', '常常', '总是', '通常', '一般', '平时', '平常', '每天', '一直', '还是', '不再', '也', '都',
  '再', '又', '还', '很', '非常', '特别', '比较',
]);
const INGESTION_VERB_RE = /^(?:饮用|享用|品饮|品尝|食用|喝|饮|吃)/u;
const OBJECT_TEMPERATURE_RE = /^(?:滚烫|热乎乎|热腾腾|冰凉|温热|热|冷|冰|凉|温|烫)+/u;
const OBJECT_TAIL_PARTICLE_RE = /(?:了|啦|吧|呢|啊|呀|哦|嘛|咯|喽|哈|喔|的)+$/u;

const noopLogger: any = { debug() {}, info() {}, warn() {}, error() {} };

function num(value: any, fallback: any) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(n: any) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function tokenSetOf(row: any) {
  if (row && typeof row.content_tokens === 'string' && row.content_tokens) {
    return new Set(row.content_tokens.split(' ').filter(Boolean));
  }
  return new Set(tokenizeForIndex(row?.content || '').split(' ').filter(Boolean));
}

/** 字符二元组（中文短文本的词面兜底，同 upstream 的 CJK bigram 思路）。 */
function bigramSet(text: any) {
  const chars = String(text || '').replace(/[\s\p{P}]/gu, '');
  const out = new Set();
  if (chars.length < 2) {
    if (chars) out.add(chars);
    return out;
  }
  for (let i = 0; i < chars.length - 1; i++) out.add(chars.slice(i, i + 2));
  return out;
}

function jaccard(a: any, b: any) {
  if (!a || !b || !a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * 两条记忆的相似度：向量余弦优先，词面 Jaccard 与字符二元组兜底，取最大。
 * @returns {{similarity:number, cosine:number, jaccard:number, bigram:number}}
 */
function pairSimilarity(a: any, b: any, precomputed: any) {
  let cosine = 0;
  if (a.vector && b.vector) {
    try {
      cosine = llm.cosine(llm.fromBlob(a.vector), llm.fromBlob(b.vector));
    } catch {
      cosine = 0;
    }
  }
  const tokensA = precomputed?.get(a.id)?.tokens || tokenSetOf(a);
  const tokensB = precomputed?.get(b.id)?.tokens || tokenSetOf(b);
  const bigramsA = precomputed?.get(a.id)?.bigrams || bigramSet(a.content);
  const bigramsB = precomputed?.get(b.id)?.bigrams || bigramSet(b.content);
  const lexical = jaccard(tokensA, tokensB);
  const bigram = jaccard(bigramsA, bigramsB);
  return {
    similarity: Math.max(clamp01(cosine), lexical, bigram),
    cosine,
    jaccard: lexical,
    bigram,
  };
}

/** 宽松 JSON 解析：兼容 hydrate 前后的行（entities/meta 可能是字符串）。 */
function parseJsonish(value: any) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return null;
}

/** 结构化属性（若调用方/上游在 meta 里存了 entity/attribute/value）。 */
function structuredAttribute(row: any) {
  const meta = parseJsonish(row?.meta) || {};
  const entity = meta.entity ?? meta.subject;
  const attribute = meta.attribute ?? meta.key ?? meta.predicate;
  const value = meta.value ?? meta.object;
  if (!entity || !attribute) return null;
  return { entity: graph.canonicalize(entity), attribute: String(attribute), value: String(value ?? '') };
}

/** 记忆的实体集合（entities 列 + meta.topics/participants 兜底）。 */
function entitiesOf(row: any) {
  const list: any = [];
  const entities = parseJsonish(row?.entities);
  if (Array.isArray(entities)) list.push(...entities);
  const meta = parseJsonish(row?.meta) || {};
  if (Array.isArray(meta.topics)) list.push(...meta.topics);
  if (Array.isArray(meta.participants)) list.push(...meta.participants);
  return graph.dedupePreserveOrder(list);
}

/**
 * 句子里的极性标记：先剔除负向标记（避免「不喜欢」又被算成「喜欢」），
 * 再在剩余文本里找正向标记。
 * @returns {{positive:string[], negative:string[]}}
 */
function polarityMarkers(text: any) {
  let rest = String(text || '');
  const negative: any = [];
  for (const marker of NEGATIVE_MARKERS) {
    if (!rest.includes(marker)) continue;
    negative.push(marker);
    rest = rest.split(marker).join('');
  }
  const positive: any = [];
  for (const marker of ALL_POLARITY_MARKERS) {
    if (NEGATIVE_MARKERS.includes(marker)) continue;
    if (rest.includes(marker)) positive.push(marker);
  }
  return { positive, negative };
}

function alternation(words: readonly string[]) {
  return [...words].sort((a: string, b: string) => b.length - a.length).join('|');
}

/** 极性词出现的位置：负向标记优先，且同一位置优先匹配更长的标记（「不喜欢」不拆成「喜欢」）。 */
function polarityHits(text: any) {
  const source = String(text || '');
  const hits: any[] = [];
  for (const [concept, group] of Object.entries(POLARITY_CONCEPTS)) {
    const entries: any[] = [];
    for (const marker of group.negative) entries.push({ marker, polarity: 'negative' });
    for (const marker of group.positive) entries.push({ marker, polarity: 'positive' });
    entries.sort((x: any, y: any) => y.marker.length - x.marker.length);
    const re = new RegExp(entries.map((entry: any) => entry.marker).join('|'), 'gu');
    let match: any;
    while ((match = re.exec(source)) !== null) {
      const entry = entries.find((item: any) => item.marker === match[0]);
      if (!entry) continue;
      hits.push({
        concept,
        polarity: entry.polarity,
        marker: match[0],
        index: match.index,
        end: re.lastIndex,
      });
    }
  }
  return hits;
}

/** 极性词左侧 → 主语：去掉时间、频率、语气修饰，不把「平时/每天早上」当成主体。 */
function normalizePreferenceSubject(left: any) {
  let rest = String(left || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  rest = rest.replace(new RegExp(alternation(PREFERENCE_SUBJECT_NOISE), 'gu'), '');
  return rest.replace(/^的+|的+$/gu, '');
}

/** 极性词右侧 → 宾语：截到当前分句，去掉句末语气/体标记、频率副词、摄入动词和冷热修饰。 */
function normalizePreferenceObject(right: any) {
  let rest = String(right || '').split(/[，,。.！!？?；;\n\r]|但是|不过|可是|而是|但|却/u)[0] || '';
  rest = rest.replace(/[\s\p{P}\p{S}]/gu, '');
  rest = rest.replace(OBJECT_TAIL_PARTICLE_RE, '');
  rest = rest.replace(new RegExp(`^(?:${alternation(PREFERENCE_OBJECT_ADVERBS)})+`, 'u'), '');
  rest = rest.replace(INGESTION_VERB_RE, '');
  rest = rest.replace(OBJECT_TEMPERATURE_RE, '');
  return rest.replace(OBJECT_TAIL_PARTICLE_RE, '');
}

/** 「喜欢/讨厌」等偏好极性的宾语归一化结果，用来比较两句话是不是在说同一件事。 */
function preferenceTargets(text: any) {
  const source = String(text || '');
  const out: any[] = [];
  for (const hit of polarityHits(source)) {
    if (hit.concept !== 'like') continue;
    const object = normalizePreferenceObject(source.slice(hit.end));
    if (!object) continue;
    out.push({
      polarity: hit.polarity,
      marker: hit.marker,
      subject: normalizePreferenceSubject(source.slice(0, hit.index)),
      object,
    });
  }
  return out;
}

/**
 * 提取文本里的数字及其「是否有量词/时间语境」。
 * @returns {Array<{value:string, contextual:boolean}>}
 */
function numbersWithContext(text: any) {
  const out: any = [];
  const re = /\d+(?:\.\d+)?/gu;
  let match: any;
  while ((match = re.exec(text)) !== null) {
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 2);
    const before = text.slice(Math.max(0, match.index - 1), match.index);
    out.push({
      value: match[0],
      contextual: NUMERIC_CONTEXT.test(after) || NUMERIC_CONTEXT.test(before),
    });
  }
  return out;
}

/**
 * 记忆的「比较特征」：词集、二元组、实体、极性标记、去极性去实体后的核心词。
 * 逐对比较时复用（缓存键为记忆 id），否则 500 条就是十几万次重复分词。
 *
 * @param {Record<string, any>} row
 * @param {Map<number, Record<string, any>>} [cache]
 * @returns {{tokens:Set<string>, bigrams:Set<string>, entities:string[], polarity:Record<string, any>,
 *            preferenceTargets:Array<{polarity:string,marker:string,subject:string,object:string}>,
 *            core:Set<string>, text:string, skeleton:string, numbers:string}}
 */
function rowFeatures(row: any, cache: any) {
  const id = row?.id === undefined ? null : Number(row.id);
  if (cache && id !== null && cache.has(id)) return cache.get(id);

  const text = String(row?.content || '');
  const tokens = tokenSetOf(row) as Set<string>;
  const entities: any[] = entitiesOf(row);
  const canonicalEntities: any[] = entities.map((entity: any) => graph.canonicalize(entity));
  const polarity = polarityMarkers(text);
  const core = new Set();
  for (const token of tokens) {
    if (ALL_POLARITY_MARKERS.some((marker: any) => marker === token || token.includes(marker))) continue;
    if (canonicalEntities.some((entity: any) => entity && (entity === token
      || entity.includes(token) || token.includes(entity)))) continue;
    core.add(token);
  }
  const features: any = {
    tokens,
    bigrams: bigramSet(text),
    entities,
    canonicalEntities,
    polarity,
    preferenceTargets: preferenceTargets(text),
    core,
    text,
    // 去掉数字与标点/空白后的骨架：只有骨架完全相同才允许判「数值冲突」
    skeleton: text.replace(/\d+(?:\.\d+)?/gu, '#').replace(/[\s\p{P}]/gu, ''),
    numbers: (text.match(/\d+(?:\.\d+)?/gu) || []).join(','),
    numberList: numbersWithContext(text),
  };
  if (cache && id !== null) cache.set(id, features);
  return features;
}

/** 去掉极性词与实体词后的「核心内容词」，用来判断两句话是否在说同一件事。 */
function coreTokens(row: any, cache: any) {
  return rowFeatures(row, cache).core;
}

/**
 * 矛盾判定（保守策略，宁可漏判也不误杀）：
 *   1) 结构化属性：meta 里同 entity + 同 attribute、不同 value；
 *   2) 极性冲突：同一概念上极性相反，且共享至少一个核心内容词；
 *   3) 数值冲突：数字不同，且去掉数字后的文本骨架**完全相同**。
 *
 * @param {Record<string, any>} a - 旧记忆
 * @param {Record<string, any>} b - 新记忆
 * @param {{minOverlap?:number, cache?:Map}} [opts]
 * @returns {{contradicts:boolean, reason:string|null, entity:string|null}}
 */
function detectContradiction(a: any, b: any, { minOverlap = 0.5, cache = null }: any = {}) {
  const minOverlapValue = clamp01(minOverlap);
  // 1) 结构化属性：同 entity + 同 attribute、不同 value
  const attrA = structuredAttribute(a);
  const attrB = structuredAttribute(b);
  if (attrA && attrB
    && attrA.entity === attrB.entity
    && attrA.attribute === attrB.attribute
    && attrA.value !== attrB.value) {
    return { contradicts: true, reason: 'attribute', entity: attrA.entity };
  }

  const fa = rowFeatures(a, cache);
  const fb = rowFeatures(b, cache);
  const sharedEntities = fa.canonicalEntities.filter((entity: any) => entity && fb.canonicalEntities.includes(entity));
  const sharedCore = [...fa.core].filter((token: any) => fb.core.has(token));

  // 2a) 偏好宾语的明确对撞：只看极性词后的宾语（以及归一化后的主语）。
  // 「用户平时喜欢饮用热茶」与「用户现在平时不喜欢喝茶了」的动词/冷热修饰不同，
  // 但去掉修饰后都是「用户 · 茶」；「用户·茶」和「用户·咖啡」、不同主语则不会命中。
  const preferenceConflict = fa.preferenceTargets.some((x: any) => fb.preferenceTargets.some(
    (y: any) => x.polarity !== y.polarity && x.subject === y.subject && x.object === y.object,
  ));
  if (preferenceConflict) {
    return { contradicts: true, reason: 'polarity:like', entity: sharedEntities[0] || null };
  }

  // 2) 极性冲突：同一概念相反极性 + 共享核心内容词（说明在说同一件事）。
  // 原始 tokens 里含有极性词本身（如两边都切出「喜欢」），词面 Jaccard 会偏高；
  // 这里再要求去掉极性词/实体后的核心词集合存在覆盖关系（同词或词面包含，容忍
  // 「喝茶」/「茶」这类切分差异）：若两边各有对方没有的核心内容（例如「喜欢喝茶」
  // 对「不喜欢喝咖啡」），说的是两件事，不算互斥。
  // 只收窄误判，不改变原有阈值语义。
  if (sharedCore.length) {
    const overlap = jaccard(fa.tokens, fb.tokens);
    const covers = (from: any, to: any) => [...from].every((token: any) => [...to].some(
      (other: any) => other === token || other.includes(token) || token.includes(other),
    ));
    const coreContained = covers(fa.core, fb.core) || covers(fb.core, fa.core);
    if (coreContained && (sharedEntities.length || overlap >= minOverlapValue)) {
      for (const [concept, group] of Object.entries(POLARITY_CONCEPTS)) {
        const aPositive = fa.polarity.positive.some((marker: any) => group.positive.includes(marker));
        const aNegative = fa.polarity.negative.some((marker: any) => group.negative.includes(marker));
        const bPositive = fb.polarity.positive.some((marker: any) => group.positive.includes(marker));
        const bNegative = fb.polarity.negative.some((marker: any) => group.negative.includes(marker));
        if ((aPositive && bNegative) || (aNegative && bPositive)) {
          return { contradicts: true, reason: `polarity:${concept}`, entity: sharedEntities[0] || null };
        }
      }
    }
  }

  // 3) 数值冲突：除数字外完全相同 + 数字带量词/时间语境（避免把序号差异当矛盾）
  if (fa.numbers && fb.numbers && fa.numbers !== fb.numbers && fa.skeleton === fb.skeleton) {
    const aligned = fa.numberList.length === fb.numberList.length
      && fa.numberList.every((item: any, index: any) => item.contextual && fb.numberList[index].contextual);
    if (aligned) return { contradicts: true, reason: 'numeric', entity: sharedEntities[0] || null };
  }

  return { contradicts: false, reason: null, entity: null };
}

/** 保留哪一条：importance 高者；相同则 last_accessed_at 新者；再退到 id 小者。 */
function pickKeeper(a: any, b: any) {
  const impA = clamp01(Number(a.importance) || 0);
  const impB = clamp01(Number(b.importance) || 0);
  if (Math.abs(impA - impB) > 1e-6) return impA > impB ? a : b;
  const accA = Number(a.last_accessed_at || a.created_at || 0);
  const accB = Number(b.last_accessed_at || b.created_at || 0);
  if (Math.abs(accA - accB) > 1e-6) return accA > accB ? a : b;
  return Number(a.id) <= Number(b.id) ? a : b;
}

/**
 * 夜间整理主入口。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} [cfg] - {dedupeCosine, mergeCosine, consolidateScanLimit, consolidateMaxEdges,
 *                          contradictMinOverlap}
 * @param {{nowSec?:number, limit?:number, logger?:Record<string, any>, dryRun?:boolean}} [opts]
 * @returns {{merged:number, superseded:number, edgesAdded:number, scanned:number,
 *            groups:number, totalSuperseded:number, details:object}}
 */
function consolidate(db: any, cfg: any = {}, { nowSec, limit, logger, dryRun = false }: any = {}) {
  if (consolidationRunning) return { skipped: true, reason: 'already_running' };
  consolidationRunning = true;
  try {
    return consolidateUnsafe(db, cfg, { nowSec, limit, logger, dryRun });
  } finally {
    consolidationRunning = false;
  }
}

function consolidateUnsafe(db: any, cfg: any = {}, { nowSec, limit, logger, dryRun = false }: any = {}) {
  const log = logger || noopLogger;
  const now = num(nowSec, dbm.nowSec());
  const maxRows = Math.max(1, num(limit, num(cfg.consolidateScanLimit, DEFAULT_SCAN_LIMIT)));
  const dedupeThreshold = clamp01(num(cfg.dedupeCosine, 0.92));
  const mergeThreshold = Math.min(dedupeThreshold, clamp01(num(cfg.mergeCosine, 0.88)));
  const minOverlap = clamp01(num(cfg.contradictMinOverlap, 0.5));
  const maxEdges = Math.max(0, num(cfg.consolidateMaxEdges, 200));

  const placeholders = DEDUPE_STATUSES.map(() => '?').join(',');
  let rows = db.prepare(`SELECT * FROM memories
      WHERE status IN (${placeholders})
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`).all(...DEDUPE_STATUSES, maxRows)
    .map((row: any) => dbm.hydrate(row));

  if (num(cfg.consolidateMinAgeDays, 0) > 0) {
    const cutoff = now - num(cfg.consolidateMinAgeDays, 0) * 86400;
    rows = rows.filter((row: any) => Number(row.created_at || 0) <= cutoff);
  }

  const precomputed = new Map();
  for (const row of rows) rowFeatures(row, precomputed);

  // 单用户作用域分组：只保留会话隔离。
  const groups = new Map();
  for (const row of rows) {
    const key = row.session_id || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const result: any = {
    merged: 0,
    superseded: 0,
    edgesAdded: 0,
    scanned: rows.length,
    groups: groups.size,
    totalSuperseded: 0,
    details: { duplicates: [], contradictions: [], similarPairs: [], edges: [] },
  };
  const supersededIds = new Set();
  const mergedInto = new Map(); // loserId -> keeperId
  const pairs: any = [];

  for (const [groupKey, groupRows] of groups) {
    for (let i = 0; i < groupRows.length; i++) {
      for (let j = i + 1; j < groupRows.length; j++) {
        const a = groupRows[i];
        const b = groupRows[j];
        const similarity = pairSimilarity(a, b, precomputed);
        if (similarity.similarity < mergeThreshold) continue;
        pairs.push({ a, b, similarity, groupKey });
      }
    }
  }
  // 相似度高的先处理，避免先把弱相似对合并掉、强重复反而留下两条
  pairs.sort((x: any, y: any) => y.similarity.similarity - x.similarity.similarity);

  const pairKeyOf = (a: any, b: any) => (Number(a.id) < Number(b.id)
    ? `${a.id}-${b.id}`
    : `${b.id}-${a.id}`);
  const resolvedContradictions = new Set<string>();

  // 先对候选对裁定矛盾，再谈近重复。向量完全相同、importance 又是旧条更高时，
  // 「不喜欢」会被 pickKeeper 当作重复里的低价值一方归档，所以矛盾必须优先。
  // 这里不能依赖后面的 entityIndex：没有 entities 的反义对根本不会进入索引。
  for (const pair of pairs) {
    pair.verdict = null;
    if (String(pair.a.atom_type) !== String(pair.b.atom_type)) continue;
    const verdict = detectContradiction(pair.a, pair.b, { minOverlap, cache: precomputed });
    if (verdict.contradicts) pair.verdict = verdict;
  }

  // 矛盾落账的唯一入口（候选对与后面的实体邻居扫描共用）：同一对只裁定一次，
  // 已归档的行不再写第二次；矛盾只标旧条 superseded、保留指向新条的血缘，不计入 merged。
  const applyContradiction = (a: any, b: any, verdict: any) => {
    const pairKey = pairKeyOf(a, b);
    if (resolvedContradictions.has(pairKey)) return;
    resolvedContradictions.add(pairKey);
    if (supersededIds.has(a.id) || supersededIds.has(b.id)) return;
    // 新的留下，旧的标 superseded（同需求：新旧并存但旧标 superseded）
    const older = Number(a.created_at || 0) <= Number(b.created_at || 0) ? a : b;
    const newer = older.id === a.id ? b : a;
    const meta = older.meta && typeof older.meta === 'object' ? { ...older.meta } : {};
    meta.superseded_by = newer.id;
    meta.superseded_at = now;
    meta.supersede_reason = verdict.reason || 'contradiction';
    if (verdict.entity) meta.superseded_entity = verdict.entity;
    supersededIds.add(older.id);
    result.superseded += 1;
    if (result.details.contradictions.length < DETAIL_LIMIT) {
      result.details.contradictions.push({
        old: older.id,
        new: newer.id,
        reason: verdict.reason,
        entity: verdict.entity,
      });
    }
    if (dryRun) return;
    try {
      dbm.updateMemory(db, older.id, { status: 'superseded', meta });
    } catch (e: any) {
      log.warn(`[consolidate] 矛盾标记失败 ${older.id}: ${e.message}`);
    }
  };

  for (const pair of pairs) {
    if (pair.verdict) applyContradiction(pair.a, pair.b, pair.verdict);
  }

  for (const { a, b, similarity, verdict } of pairs) {
    // 矛盾对已经由上面的分支处理（或一方已被更早的矛盾归档）：绝不进入 duplicate 合并。
    if (verdict) continue;
    const isDuplicate = similarity.similarity >= dedupeThreshold;
    if (!isDuplicate) {
      if (result.details.similarPairs.length < DETAIL_LIMIT) {
        result.details.similarPairs.push({ a: a.id, b: b.id, similarity: Number(similarity.similarity.toFixed(4)) });
      }
      continue;
    }
    if (supersededIds.has(a.id) || supersededIds.has(b.id)) continue;
    if (mergedInto.has(a.id) || mergedInto.has(b.id)) continue;

    const keeper = pickKeeper(a, b);
    const loser = keeper.id === a.id ? b : a;
    const keeperMeta = keeper.meta && typeof keeper.meta === 'object' ? { ...keeper.meta } : {};
    const mergedFrom = Array.isArray(keeperMeta.merged_from) ? [...keeperMeta.merged_from] : [];
    mergedFrom.push({ memory_id: loser.id, at: now, similarity: Number(similarity.similarity.toFixed(4)) });
    keeperMeta.merged_from = mergedFrom;

    const loserMeta = loser.meta && typeof loser.meta === 'object' ? { ...loser.meta } : {};
    loserMeta.superseded_by = keeper.id;
    loserMeta.superseded_at = now;
    loserMeta.supersede_reason = 'near_duplicate';
    loserMeta.similarity = Number(similarity.similarity.toFixed(4));

    supersededIds.add(loser.id);
    mergedInto.set(loser.id, keeper.id);
    result.merged += 1;
    if (result.details.duplicates.length < DETAIL_LIMIT) {
      result.details.duplicates.push({
        keeper: keeper.id,
        merged: loser.id,
        similarity: Number(similarity.similarity.toFixed(4)),
        method: similarity.cosine >= similarity.similarity ? 'vector' : 'lexical',
      });
    }

    if (dryRun) continue;
    try {
      dbm.updateMemory(db, keeper.id, {
        importance: Math.max(clamp01(Number(keeper.importance) || 0), clamp01(Number(loser.importance) || 0)),
        meta: keeperMeta,
      });
      dbm.updateMemory(db, loser.id, {
        status: 'superseded',
        merged_into: keeper.id,
        meta: loserMeta,
      });
    } catch (e: any) {
      log.warn(`[consolidate] 合并失败 ${loser.id} → ${keeper.id}: ${e.message}`);
    }
  }

  // 矛盾检测：剩下的（未被合并）记忆之间比较。
  // 大实体簇（例如所有人都提到同一个项目名）会退化成 O(n²)，所以按时间取最近
  // contradictMaxGroup 条并给总比较次数封顶，宁可漏判也不让夜间任务失控。
  const alive = rows.filter((row: any) => !supersededIds.has(row.id));
  const entityIndex = new Map();
  for (const row of alive) {
    for (const entity of entitiesOf(row)) {
      const canonical = graph.canonicalize(entity);
      if (!canonical) continue;
      if (!entityIndex.has(canonical)) entityIndex.set(canonical, []);
      entityIndex.get(canonical).push(row);
    }
  }

  const maxGroup = Math.max(2, num(cfg.contradictMaxGroup, 60));
  const maxPairs = Math.max(0, num(cfg.contradictMaxPairs, 5000));
  const contradictionPairs: any = [];
  const seenPair = new Set<string>(resolvedContradictions);
  let comparisons = 0;
  for (const [, allMembers] of entityIndex) {
    if (allMembers.length < 2) continue;
    const members = allMembers.length > maxGroup
      ? [...allMembers].sort((x: any, y: any) => Number(y.created_at || 0) - Number(x.created_at || 0)).slice(0, maxGroup)
      : allMembers;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        if (comparisons >= maxPairs) break;
        const a = members[i];
        const b = members[j];
        if (supersededIds.has(a.id) || supersededIds.has(b.id)) continue;
        const pairKey = pairKeyOf(a, b);
        if (seenPair.has(pairKey)) continue;
        seenPair.add(pairKey);
        if (String(a.atom_type) !== String(b.atom_type)) continue;
        comparisons += 1;
        const verdict = detectContradiction(a, b, { minOverlap, cache: precomputed });
        if (!verdict.contradicts) continue;
        contradictionPairs.push({ a, b, verdict });
      }
      if (comparisons >= maxPairs) break;
    }
    if (comparisons >= maxPairs) break;
  }

  for (const { a, b, verdict } of contradictionPairs) {
    applyContradiction(a, b, verdict);
  }

  // 语义边补齐：同实体邻居连边 + 「相近但不重复」连 similar_to
  const aliveById = new Map(alive.map((row: any) => [row.id, row]));
  const edgePairs = new Map(); // pairKey -> {a, b, relationType, entity}
  const addEdgePair = (a: any, b: any, relationType: any, entity: any) => {
    if (a.id === b.id) return;
    if (supersededIds.has(a.id) || supersededIds.has(b.id)) return;
    const key = `${Math.min(a.id, b.id)}-${Math.max(a.id, b.id)}-${relationType}`;
    if (edgePairs.has(key)) return;
    edgePairs.set(key, { a, b, relationType, entity });
  };
  for (const [entity, members] of entityIndex) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        addEdgePair(members[i], members[j], 'same_entity', entity);
      }
    }
  }
  for (const pair of result.details.similarPairs) {
    const a = aliveById.get(pair.a);
    const b = aliveById.get(pair.b);
    if (a && b) addEdgePair(a, b, 'similar_to', null);
  }

  for (const { a, b, relationType, entity } of edgePairs.values()) {
    if (result.edgesAdded >= maxEdges) break;
    const sourceKey = graph.makeNodeKey('fact', a.content);
    const targetKey = graph.makeNodeKey('fact', b.content);
    if (!sourceKey || !targetKey) continue;
    const edgeKey = `${sourceKey}|${relationType}|${targetKey}|${a.id}`;
    let exists = true;
    try {
      // 整合是幂等操作：同一对事实节点、同一关系跨记忆也只留一条边。
      exists = Boolean(db.prepare(`SELECT ge.id FROM graph_edges ge
        JOIN graph_nodes gs ON gs.id = ge.source_node_id
        JOIN graph_nodes gt ON gt.id = ge.target_node_id
        WHERE (ge.edge_key = ? OR (gs.node_key = ? AND gt.node_key = ? AND ge.relation_type = ?))
        LIMIT 1`).get(edgeKey, sourceKey, targetKey, relationType));
    } catch {
      exists = false;
    }
    if (exists) continue;
    if (dryRun) {
      result.edgesAdded += 1;
      continue;
    }
    try {
      graph.linkNodes(db, {
        memoryId: a.id,
        sourceKey,
        targetKey,
        relationType,
        confidence: relationType === 'similar_to' ? 0.55 : 0.6,
        metadata: {
          kind: 'consolidate',
          entity: entity || null,
          source_memory_id: a.id,
          target_memory_id: b.id,
          at: now,
        },
      });
      result.edgesAdded += 1;
      if (result.details.edges.length < DETAIL_LIMIT) {
        result.details.edges.push({ source: a.id, target: b.id, relationType, entity });
      }
    } catch (e: any) {
      log.warn(`[consolidate] 语义边写入失败 ${a.id}→${b.id}: ${e.message}`);
    }
  }

  result.totalSuperseded = result.merged + result.superseded;
  if (!dryRun) {
    writePatrolLog(db, 'consolidate', {
      at: now,
      scanned: result.scanned,
      groups: result.groups,
      merged: result.merged,
      superseded: result.superseded,
      edgesAdded: result.edgesAdded,
      dedupeCosine: dedupeThreshold,
      mergeCosine: mergeThreshold,
    });
  }
  log.info(
    `[consolidate] 整理完成 scanned=${result.scanned} merged=${result.merged} `
    + `superseded=${result.superseded} edgesAdded=${result.edgesAdded}`,
  );
  return result;
}

module.exports = {
  DEDUPE_STATUSES,
  POLARITY_CONCEPTS,
  pairSimilarity,
  polarityMarkers,
  detectContradiction,
  entitiesOf,
  pickKeeper,
  consolidate,
};
