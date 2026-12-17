'use strict';
/**
 * 抽取管道：把「未抽取的原始对话」变成「时间感知的记忆原子」。
 *
 * 移植自 upstream：
 *   - core/processors/memory_processor.py（对话格式化 / LLM 调用重试 / 语料拼装 /
 *     merge_memories）
 *   - core/processors/memory_processor_parse.py（JSON 解析容错、字段校验、质量校验）
 *   - core/processors/memory_processor_build.py（content = summary | key_facts，
 *     metadata 结构 v2，classify_atoms_from_metadata）
 *   - core/processors/atom_classifier.py（规则分类：planned/preference/relational/
 *     factual/episodic/unknown + 中文时间表达式解析）
 *   - core/models/memory_atom.py（compute_ttl：base_ttl × 重要性 × 强化次数，
 *     planned 原子按事件时间顺延）
 *   - core/event_handler_modules/memory_reflection.py（触发阈值、窗口、失败保留待重试）
 *   - core/managers/memory_engine.py / storage/schema.py（write_ops 可恢复写入日志）
 *   - core/processors/graph_extractor.py（原子 -> fact 节点 + 实体/关系边）
 *
 * 与上游的差异：
 *   1. 上游用「轮数」触发（unsummarized_rounds ≥ summary_trigger_rounds，一轮=2条消息）；
 *      本仓库按需求以「未抽取消息条数 ≥ cfg.extractTriggerTurns」触发，force 时忽略阈值。
 *   2. LLM 客户端不再是 AstrBot Provider，而是本仓库 src/llm.js（OpenAI 兼容），
 *      可注入（构造函数 llm 选项）以便测试完全不联网。
 *   3. 失败语义与上游一致：**不推进抽取游标**（messages.extracted 保持 0），
 *      只在 write_ops 记一条 failed，下一轮自动重试。
 *   4. 向量写入接线：cfg.embedding === 'full' 时给每个新原子写 memories.vector
 *      （注入的 embedder 优先，否则 llm.embed + llm.toBlob）；embedding 失败只记日志，
 *      不影响落库，run()/extractText() 用 `embedded` 计数暴露实际写入条数。
 *   5. 新增 `resummarizeMemory()`（DSH 新增能力，对应看板的「重新总结」）：
 *      让 LLM 重写单条记忆（压缩表达但保留硬信息），刷新 content/content_tokens/
 *      importance/atom_type/TTL 与 meta.previous_content，并重建该记忆的图谱条目。
 *      prompt 见 src/prompts.js 的 buildResummarizePrompt；失败只写 write_ops 不抛异常。
 *
 * 上游为 AGPL-3.0，本仓库同为 AGPL-3.0。
 */

const dbm = require('./db');
const atom = require('./atom');
const graph = require('./graph');
const llmModule = require('./llm');
const prompts = require('./prompts');
const { detectContradiction } = require('./consolidate');
const {
  assertEmbeddingDimension,
  assertVectorSpaceCompatible,
  inspectVectorSpace,
  commitMemoryVector,
} = require('./vector');
const { applyEmbeddingPrefix } = require('./embedding');
const { tokenizeForIndex, tokenizeQuery, toFtsQuery } = require('./jieba');

// ── 规则分类器（upstream core/processors/atom_classifier.py）──────────

const TIME_INDICATORS = /明天|后天|大后天|昨天|前天|今天|(?:上周|本周|下下周|下周)?周[一二三四五六日天]|上周|本周|下下周|下周|下个?月|上个?月|明年|后年|去年|前年|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{4}年\d{1,2}月(?:\d{1,2}[日号]?)?|\d{1,2}月\d{1,2}[日号]|上午|下午|晚上|凌晨|早上|中午|傍晚|\d{1,2}[点时：:]\d{1,2}/u;
const ACTION_VERBS = /开会|讨论|参加|组织|安排|举办|进行|执行|完成|提交|发送|发布|去|来|到|做|要|准备|计划|打算/u;
const STATIVE_PATTERNS = /是|有|属于|等于|代表|意味|包含|包括|位于/u;
const RELATION_PATTERNS = /同事|朋友|同学|家人|亲戚|队友|搭档|伙伴|老板|上司|下属|合作|合伙|夫妻|情侣|邻居|室友|老乡/u;
// 不使用单字「爱」「不爱」作关键词：姓名（如「爱丽丝」）会命中，导致误判为偏好。
// 只保留不会出现在常见姓名开头的明确表达（同 upstream 2.15.1）。
const PREFERENCE_PATTERNS = /喜欢|讨厌|偏好|偏爱|最爱|不喜欢|热衷于|沉迷|热爱|爱好|爱吃|爱喝|爱看|爱听|爱玩|爱去|爱读|不爱吃|不爱喝|不爱去|喜欢喝|喜欢去|讨厌吃|讨厌去/u;

// 过去/完成状态标记：与未来计划互斥，避免「昨天已经完成调试」被判为 PLANNED。
const PAST_STATE_PATTERNS = /昨天|前天|上周|去年|前年|上个?月|已经|曾经|刚刚|刚才|完成了|做过了|去过了|吃过了|看过了|结束了/u;

const WEEKDAY_INDEX: Record<string, any> = Object.freeze({ 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 });

// ── 泛称识别（O17；同 upstream memory_processor_parse._GENERIC_*）──────────
// 分两档，语境不同：
//   永远泛化：这些词本身就是「不知道是谁」的占位，出现在摘要里一定是模型偷懒。
//   语境泛化：「群成员 / 某人 / 有人」只有在**后面紧跟言语动词**时才是指代不清；
//     「有人敲门」「群里有人发了红包」这类叙述是正常内容，不该被判低质量。
const ALWAYS_GENERIC_NOUNS: readonly any[] = Object.freeze(['某群成员', '某用户']);
const CONTEXTUAL_GENERIC_NOUNS: readonly any[] = Object.freeze(['群成员', '某人', '某个人', '有人']);
const GENERIC_LABELS: readonly any[] = Object.freeze([
  ...ALWAYS_GENERIC_NOUNS, ...CONTEXTUAL_GENERIC_NOUNS, '用户', '对方',
]);
const GENERIC_SPEECH_VERBS = '(?:说|问|询问|表示|提到|提及|回复|指出|吐槽|告诉|讨论|聊|分享|认为|称|建议|提出|发了|发送)';
/**
 * 「含有实际文字」判定（对应上游 `re.search(r"\w")` 的**语义**）。
 *
 * Python 的 `\w` 匹配 Unicode 字母数字，JS 的 `\w` 只有 ASCII —— 直接照搬会把
 * 中文 key_fact 全判成纯标点，进而让整条质量校验链失效。这里用 Unicode 属性类。
 */
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const GENERIC_REFERENCE = new RegExp(
  [
    ...ALWAYS_GENERIC_NOUNS,
    `(?:${CONTEXTUAL_GENERIC_NOUNS.join('|')})(?=${GENERIC_SPEECH_VERBS})`,
    '(?:用户|对方)(?=说)',
  ].join('|'),
  'u',
);

/** 兼容旧导出：只保留「永远泛化」这一类，供不需要语境判断的调用方使用。 */
const GENERIC_SUMMARY_TERMS = ALWAYS_GENERIC_NOUNS;

const DEFAULT_TRIGGER_TURNS = 6;
const DEFAULT_MAX_BUFFER_CHARS = 12000;
const DEFAULT_TIMEOUT_MS = 120000;

function clamp01(n: any) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function num(value: any, fallback: any) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function pad(n: any) {
  return String(n).padStart(2, '0');
}

/** 本地时间 `YYYY-MM-DD HH:mm:ss`。 */
function stampFull(tsSec: any) {
  const d = new Date(Number(tsSec) * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 解析中文星期表达式（同 atom_classifier._parse_weekday_time）。
 * @returns {number|null} 秒级时间戳
 */
function parseWeekdayTime(text: any, nowSec: any) {
  const match = String(text || '').match(/(上周|本周|下下周|下周)?周([一二三四五六日天])/u);
  if (!match) return null;
  const prefix = match[1] || '';
  const targetWeekday = WEEKDAY_INDEX[match[2]];
  const nowDate = new Date(Number(nowSec) * 1000);
  const nowWeekday = (nowDate.getDay() + 6) % 7; // 周一=0
  let daysDelta: any;
  if (prefix === '上周') daysDelta = targetWeekday - nowWeekday - 7;
  else if (prefix === '本周') daysDelta = targetWeekday - nowWeekday;
  else if (prefix === '下周') daysDelta = targetWeekday - nowWeekday + 7;
  else if (prefix === '下下周') daysDelta = targetWeekday - nowWeekday + 14;
  else daysDelta = ((targetWeekday - nowWeekday) % 7 + 7) % 7;
  return Number(nowSec) + daysDelta * 86400;
}

/**
 * 从中文时间表达里尽量解析绝对时间戳（同 atom_classifier._parse_event_time）。
 * @returns {number|null} 秒级时间戳；解析不到返回 null
 */
function parseEventTime(text: any, nowSec: any = Date.now() / 1000) {
  const t = String(text || '');
  const now = Number(nowSec);
  const day = 86400;
  const offsets: any = { 前天: -2 * day, 昨天: -1 * day, 今天: 0, 明天: 1 * day, 后天: 2 * day, 大后天: 3 * day };
  for (const [word, offset] of Object.entries(offsets) as Array<[string, number]>) {
    if (t.includes(word)) return now + offset;
  }
  const weekday = parseWeekdayTime(t, now);
  if (weekday !== null) return weekday;

  const weekOffsets: any = { 上周: -7 * day, 本周: 0, 下下周: 14 * day, 下周: 7 * day };
  for (const [word, offset] of Object.entries(weekOffsets) as Array<[string, number]>) {
    if (t.includes(word)) return now + offset;
  }
  // 显式完整日期：2025-01-14 / 2025/01/14 / 2025年1月14日（同 upstream 2.15.1）
  const fullDate = t.match(/(?<!\d)(\d{4})(?:[-/年])(\d{1,2})(?:[-/月])(\d{1,2})(?:[日号])?(?!\d)/u);
  if (fullDate) {
    const year = Number(fullDate[1]);
    const month = Number(fullDate[2]);
    const date = Number(fullDate[3]);
    const parsed = new Date(year, month - 1, date, 0, 0, 0, 0);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.getTime() / 1000;
  }
  // 「5月30日」形式：今年已过则顺延到明年（同上游）
  const monthDay = t.match(/(\d{1,2})月(\d{1,2})[日号]/u);
  if (monthDay) {
    const month = Number(monthDay[1]) - 1;
    const date = Number(monthDay[2]);
    const nowDate = new Date(now * 1000);
    let target = new Date(nowDate.getFullYear(), month, date, 0, 0, 0, 0);
    if (Number.isNaN(target.getTime())) return null;
    // 按「日期」比较而不是按时刻：当天 00:00 早于 now 时不该顺延到明年
    if (target.getTime() / 1000 < new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime() / 1000) {
      target = new Date(nowDate.getFullYear() + 1, month, date, 0, 0, 0, 0);
    }
    return target.getTime() / 1000;
  }
  return null;
}

/**
 * 单条事实的规则分类（同 atom_classifier._classify_single）。
 *
 * 与上游 2.15.1 对齐的关键点：**过去/完成态的语句不能判成 planned**。
 * 「昨天已经完成调试」同时命中时间词与动作词，但事件已经发生，
 * 判成 planned 会让 TTL 顺延到未来、并在排序里被当成待办，所以先判过去态。
 *
 * @returns {{type:string, confidence:number, eventTime:number|null}}
 */
function classifyAtom(text: any, nowSec: any = Date.now() / 1000) {
  const t = String(text || '');
  const now = Number(nowSec);
  const hasTime = TIME_INDICATORS.test(t);
  const hasAction = ACTION_VERBS.test(t);
  const hasStative = STATIVE_PATTERNS.test(t);
  const hasRelation = RELATION_PATTERNS.test(t);
  const hasPreference = PREFERENCE_PATTERNS.test(t);
  const hasPastState = PAST_STATE_PATTERNS.test(t);
  const eventTime = hasTime ? parseEventTime(t, now) : null;
  const isPastEvent = hasPastState || (
    eventTime !== null && startOfLocalDay(eventTime) < startOfLocalDay(now)
  );

  // PLANNED 只认**未来**事件：过去完成态走下面 episodic 分支。
  if (hasTime && hasAction && !isPastEvent) return { type: atom.AtomType.PLANNED, confidence: 0.85, eventTime };
  if (hasPreference) return { type: atom.AtomType.PREFERENCE, confidence: 0.82, eventTime: null };
  if (hasRelation) return { type: atom.AtomType.RELATIONAL, confidence: 0.8, eventTime: null };
  if (hasStative) return { type: atom.AtomType.FACTUAL, confidence: 0.78, eventTime: null };
  if (hasAction) return { type: atom.AtomType.EPISODIC, confidence: 0.75, eventTime: null };
  return { type: atom.AtomType.UNKNOWN, confidence: 0.6, eventTime: null };
}

/** 本地日历日的零点（秒级时间戳），用于「按日期而不是按时刻」比较过去/未来。 */
function startOfLocalDay(tsSec: any) {
  const d = new Date(Number(tsSec) * 1000);
  if (Number.isNaN(d.getTime())) return Number.NaN;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
}

/**
 * TTL 与衰减类型（同 memory_atom.compute_ttl）。
 * @returns {{ttlDays:number, decayType:string}}
 */
function computeTtl(atomType: any, importance: any = 0.5, reinforcementCount: any = 0, eventTime: any = null, nowSec: any = Date.now() / 1000) {
  const config = atom.ttlConfigFor(atomType);
  let baseTtl = num(config.baseTtl, 30);
  if (atomType === atom.AtomType.PLANNED && eventTime !== null && eventTime !== undefined) {
    // 未来事件按「距离事件的天数 + 基础 TTL」保留（同上游）
    const daysUntilEvent = Math.max(0, (Number(eventTime) - Number(nowSec)) / 86400);
    baseTtl += daysUntilEvent;
  }
  const importanceFactor = 0.5 + clamp01(importance);
  const reinforcementFactor = 1 + Math.min(0.5, Math.max(0, Number(reinforcementCount) || 0) * 0.1);
  return {
    ttlDays: Math.max(1, baseTtl * importanceFactor * reinforcementFactor),
    decayType: config.decayType,
  };
}

/**
 * 把 f list/key_facts 规则分类成原子数组（同 MemoryProcessorBuildMixin.classify_atoms_from_metadata）。
 *
 * @param {Record<string, any>} o
 * @param {string[]} [o.keyFacts]
 * @param {string[]} [o.topics]
 * @param {string[]} [o.participants]
 * @param {number} [o.parentImportance]
 * @param {string|null} [o.sessionId]
 * @param {string|null} [o.personaId]
 * @param {number} [o.nowSec]
 * @returns {Array<Record<string, any>>}
 */
function classifyAtoms({
  keyFacts = [],
  topics = [],
  participants = [],
  parentImportance = 0.5,
  sessionId = null,
  personaId = null,
  nowSec = Date.now() / 1000,
}: any = {}) {
  const entities: any = [...graph.dedupePreserveOrder(topics), ...graph.dedupePreserveOrder(participants)];
  const importance = clamp01(parentImportance);
  const out: any = [];
  const seen = new Set();
  for (const rawFact of Array.isArray(keyFacts) ? keyFacts : []) {
    const fact = String(rawFact || '').trim();
    if (!fact) continue;
    const dedupeKey = fact.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const classified = classifyAtom(fact, nowSec);
    const { ttlDays, decayType } = computeTtl(classified.type, importance, 0, classified.eventTime, nowSec);
    out.push({
      content: fact,
      atom_type: classified.type,
      confidence: classified.confidence,
      importance,
      decay_type: decayType,
      base_ttl_days: ttlDays,
      event_time: classified.eventTime,
      entities,
      session_id: sessionId,
      persona_id: personaId,
    });
  }
  return out;
}

// ── LLM 输出解析（upstream memory_processor_parse.py）─────────────────

function ensureList(value: any) {
  if (Array.isArray(value)) return value.map((item: any) => String(item ?? '')).filter((item: any) => item.trim());
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  return [];
}

function validateSentiment(value: any) {
  const s = String(value || '').trim().toLowerCase();
  return ['positive', 'neutral', 'negative'].includes(s) ? s : 'neutral';
}

function validateImportance(value: any) {
  const n = Number(value);
  return Number.isFinite(n) ? clamp01(n) : 0.5;
}

/**
 * 总结质量拒收原因（同 memory_processor_parse.summary_quality_rejection）。
 *
 * 与旧实现的差别（R09）：
 *   1. 返回**具体原因**而不是布尔 —— 看板/日志能看出到底是「太短」还是「用了泛称」，
 *      否则「质量 low」这种结论没法定位。
 *   2. 纯标点条目（截断残片如「,」「；」）判为无效 key_fact（上游 #446）。
 *   3. 泛称判断区分语境：只有当泛称后面紧跟言语动词、或本身就是占位词时才算违规；
 *      并且**先按真实参与者昵称豁免** —— 群成员昵称里可能正好含「用户」「有人」，
 *      不能把「用户研究员小王说」判成泛化。
 *
 * @param {Record<string, any>} structuredData
 * @param {Iterable<string>} [participantNames] - 本段对话里出现过的真实昵称
 * @returns {string|null} 拒绝原因；通过时返回 null
 */
function summaryQualityRejection(structuredData: any, participantNames: any = []) {
  const summary = String(structuredData?.summary || '').trim();
  const keyFacts = ensureList(structuredData?.key_facts);
  if (!summary || summary.length < 10) return 'summary_too_short';
  if (!keyFacts.length) return 'missing_key_facts';
  // 截断残片：字段被截断时容易产出「,」「；」这类纯标点条目。
  // 注意 **不能** 照搬上游的 `\w`：Python 的 `\w` 默认匹配 Unicode 字母（中文算 word char），
  // 而 JS 的 `\w` 只匹配 [A-Za-z0-9_]，照搬会把所有中文 key_fact 判成无效。
  if (keyFacts.some((fact: any) => !WORD_CHAR.test(String(fact)))) return 'invalid_key_fact';
  const rawImportance = Number(structuredData?.importance ?? 0.5);
  if (!Number.isFinite(rawImportance) || rawImportance < 0 || rawImportance > 1) return 'invalid_importance';

  if (GENERIC_REFERENCE.test(summary)) {
    // 先把真实昵称挖掉，再判断剩下的部分是否还在用泛称。
    // 长昵称优先替换，避免「用户小王」被「用户」先切掉一半。
    let probe = summary;
    const names = [...new Set(
      [...(participantNames || [])].map((n: any) => String(n || '').trim()).filter(Boolean),
    )].sort((a: any, b: any) => b.length - a.length);
    for (const name of names) {
      // 昵称本身只是裸占位词（「用户」「有人」）时不豁免，否则等于取消这条规则
      if (GENERIC_LABELS.includes(name)) continue;
      if (!GENERIC_LABELS.some((term: any) => name.includes(term))) continue;
      probe = probe.split(name).join(' ');
    }
    const match = probe.match(GENERIC_REFERENCE);
    if (match) return `generic_term=${match[0]}`;
  }
  return null;
}

/**
 * 总结质量校验（同 memory_processor_parse.validate_summary_quality）。
 * @returns {'normal'|'low'} 契约保持不变；需要原因时用 summaryQualityRejection
 */
function validateSummaryQuality(data: any, participantNames: any = []) {
  return summaryQualityRejection(data, participantNames) ? 'low' : 'normal';
}

/**
 * 规范化 LLM 返回的结构化总结（同 memory_processor_parse._parse_llm_response）。
 * 缺字段补默认值，类型收口，并附 quality 标记。
 *
 * @param {unknown} raw
 * @param {{participantNames?:Iterable<string>}} [o]
 * @returns {Record<string, any>}
 */
function normalizeParsedSummary(raw: any, { participantNames = [] }: any = {}) {
  let data: any;
  if (Array.isArray(raw)) data = { atoms: raw };
  else if (raw && typeof raw === 'object') data = { ...raw };
  else if (typeof raw === 'string') data = { summary: raw };
  else data = {};

  data.summary = String(data.summary ?? '').trim();
  data.canonical_summary = String(data.canonical_summary ?? '').trim();
  data.topics = ensureList(data.topics).slice(0, 5);
  data.key_facts = ensureList(data.key_facts).slice(0, 5);
  data.participants = ensureList(data.participants);
  data.sentiment = validateSentiment(data.sentiment);
  data.importance = validateImportance(data.importance);
  data.atoms = Array.isArray(data.atoms)
    ? data.atoms.filter((item: any) => item && typeof item === 'object').map((item: any) => {
      const replacement = Number(item.supersedes_memory_id);
      return {
        ...item,
        supersedes_memory_id: Number.isInteger(replacement) && replacement > 0 ? replacement : null,
      };
    })
    : [];
  data.superseded_memory_ids = [...new Set(ensureList(data.superseded_memory_ids)
    .map(Number).filter((id: any) => Number.isInteger(id) && id > 0))];
  // DSH 是单用户 Agent；保留 participants 供图谱人物节点使用，不再按平台群聊分叉。
  data.interaction_type = 'private_chat';
  // 既有参与者（真实昵称）也要参与豁免判断：模型给的 participants 未必全
  const namesForQuality: any = [
    ...(participantNames || []),
    ...data.participants,
  ];
  data.quality_reason = summaryQualityRejection(data, namesForQuality);
  data.quality = data.quality_reason ? 'low' : 'normal';
  return data;
}

/**
 * 拼装记忆检索语料：summary | key_facts（同 memory_processor_build._build_storage_format）。
 */
function buildRichContent(summary: any, keyFacts: any, fallbackExcerpt: any = '') {
  const parts: any = [];
  const s = String(summary || '').trim();
  if (s) parts.push(s);
  const facts = ensureList(keyFacts).slice(0, 5);
  if (facts.length) parts.push(facts.join('；'));
  const rich = parts.join(' | ');
  return rich || String(fallbackExcerpt || '').trim();
}

/** 对话元信息前缀（「TA 在 2026-10-29 16:41 说」这类），原子正文里不需要。 */
const DIALOG_META_PREFIX = /^\s*((?:TA|ta|Ta|用户|对方|他|她|我))\s*(?:在|于)?\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:[ T]?\d{1,2}[:：]\d{2})?\s*(?:时|那天|当天)?\s*[，,。；;：:]?\s*/u;

/**
 * 把对用户的代称统一成配置的称呼（默认「用户」）。
 * 只改人称代词，正文里的其它词不动。
 */
function applyAddressStyle(text: any, userTitle: any = '用户') {
  const title = String(userTitle || '用户').trim() || '用户';
  let out = String(text || '');
  // 句子开头或标点后的代称
  // 先处理「禁用 TA / 别用用户」这类**在谈论这个称呼本身**的片段，改成中性说法
  out = out.replace(/(?:禁用|禁止|别用|不要用|不用|不再用|别说)\s*(?:TA|ta|Ta|用户|对方)/gu, (m: any) => m.replace(/(?:TA|ta|Ta|用户|对方)/u, '其它称呼'));
  out = out.replace(/(?:^|[，,。；;：:！!？?\s])(?:TA|ta|Ta)(?=[\s\u4e00-\u9fff，,。；;：:！!？?]|$)/gu, (m: any) => (m.length > 2 ? m[0] : '') + title);
  out = out.replace(/(^|[，,。；;：:！!？?\s])(?:用户|对方|该用户|这位用户|他|她)(?![们名的])/gu, `$1${title}`);
  // 句中出现但后面跟动词的（"TA 要求 / 用户 提到"）
  out = out.replace(/(?:TA|ta)\s*(?=要求|说|提到|反馈|确认|问|告诉|希望|想|决定|同意|让)/gu, `${title} `);
  for (let i = 0; i < 2 && out.includes(`${title}${title}`); i += 1) out = out.replace(`${title}${title}`, title);
  return out;
}

/**
 * 按类型 + 文本信号给一个「有区分度」的重要性基线。
 *
 * 口径：
 *   最高 = 用户对我的**长期要求 / 规则 / 称呼与语气规范 / 禁忌**（这类才该 8.5+）
 *   次高 = 重要决定、架构选型、根因结论
 *   中   = 一般事实、偏好、待办
 *   最低 = **一次性过程记录**（"完成了什么改动、删了多少会话、重启几次"）与闲聊
 */
const RULE_SIGNALS = /(以后|从此|一律|禁止|别再|不要再|不准|只能|必须|叫我|称呼|规矩|规则|长期|永远|记得|每次)/u;
const DECISION_SIGNALS = /(决定|约定|选型|架构|迁移|改成|默认用|根因|事故|bug|方案|取舍)/iu;
const PROCESS_SIGNALS = /(完成|已改|已加|已修|修了|修复|新增|删了|删除|清理|重启|跑通|验证|提交|commit|合并|上线|部署|迁移完成)/iu;
const WEAK_SIGNALS = /(寒暄|哈哈|谢谢|早上好|晚安|闲聊|早安)/u;
const TYPE_PRIOR: any = { preference: 0.50, planned: 0.45, relational: 0.42, factual: 0.42, episodic: 0.28, unknown: 0.32 };
function heuristicImportance(atomType: any, content: any) {
  const type = String(atomType || 'unknown');
  const text = String(content || '');
  let base = TYPE_PRIOR[type] ?? 0.32;
  if (RULE_SIGNALS.test(text)) base += 0.34;          // 长期规则 → 0.84 左右
  else if (DECISION_SIGNALS.test(text)) base += 0.12;
  if (PROCESS_SIGNALS.test(text)) base -= 0.12;       // 过程记录 → 压低
  if (WEAK_SIGNALS.test(text)) base -= 0.15;
  if (text.length > 50) base -= 0.02;
  return Math.min(0.95, Math.max(0.12, Number(base.toFixed(2))));
}

/** 一批原子若 importance 全一样（模型偷懒），就用启发式拉开差距；否则取加权平均。 */
function spreadImportance(list: any) {
  if (!Array.isArray(list) || !list.length) return list;
  const vals = list.map((a: any) => Number(a.importance));
  const uniform = (Math.max(...vals) - Math.min(...vals)) < 0.03;
  return list.map((a: any) => {
    const h = heuristicImportance(a.atom_type, a.content);
    const mixed = uniform ? h : (0.6 * Number(a.importance) + 0.4 * h);
    return { ...a, importance: Math.min(0.92, Math.max(0.15, Number(mixed.toFixed(2)))) };
  });
}

/**
 * 把原子正文压短：去掉对话元信息前缀 → 取第一句 → 超限按句读截断。
 * 原文过长时由调用方写进 meta.atom_full，便于回溯。
 * @param {string} text
 * @param {number} maxChars
 * @returns {{content:string, truncated:boolean, full:string|null}}
 */
function shortenAtomContent(text: any, maxChars: any = 60, userTitle: any = '用户') {
  const full = String(text || '').trim();
  if (!full) return { content: '', truncated: false, full: null };
  let out = full;
  const prefix = out.match(DIALOG_META_PREFIX);
  if (prefix) {
    const subject = /^我$/.test(prefix[1]) ? '我' : userTitle;
    out = (subject + out.slice(prefix[0].length)).trim();
  }
  const limit = Math.max(12, Number(maxChars) || 60);
  const firstSentence = out.split(/(?<=[。！？；;!?])/u)[0] || out;
  if (firstSentence.length <= limit) out = firstSentence;
  const truncated = out.length > limit || full.length > out.length;
  if (out.length > limit) {
    const cut = out.slice(0, limit);
    const lastPunct = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf(','));
    out = (lastPunct > limit * 0.6 ? cut.slice(0, lastPunct) : cut).replace(/[，,、\s]+$/u, '') + '…';
  }
  return { content: out, truncated, full: truncated ? full.slice(0, 400) : null };
}

// ── 对话格式化（upstream memory_processor._format_conversation）────────

/** 单条消息的发送者前缀（同 _format_sender_info）。 */
function formatSenderInfo(message: any) {
  const ts = num(message?.timestamp, Date.now() / 1000);
  const timeStr = stampFull(ts);
  const senderId = message?.sender_id ?? '';
  const displayName = message?.sender_name || message?.sender_id || '未知';
  let isBot = message?.role === 'assistant';
  if (!isBot && message?.metadata) {
    try {
      const meta = typeof message.metadata === 'string' ? JSON.parse(message.metadata) : message.metadata;
      if (meta && typeof meta === 'object' && meta.is_bot_message) isBot = true;
    } catch { /* 忽略坏 metadata */ }
  }
  // O16：工具轮次的助手文字是过程话（「我先查一下」），标出来让模型别当成正式回复
  const toolRound = isBot ? toolRoundInfo(message) : { known: false, isToolRound: false, tools: [] };
  const prefix = isBot
    ? (toolRound.isToolRound ? `[Bot·工具轮 | ID: ${senderId} | ${timeStr}]` : `[Bot: ${displayName} | ID: ${senderId} | ${timeStr}]`)
    : `[${displayName} | ID: ${senderId} | ${timeStr}]`;
  return prefix;
}

/**
 * 消息数组 → 对话文本。超出 maxChars 时保留**最近**的部分（抽取看尾部更新）。
 *
 * @param {Array<Record<string, any>>} messages
 * @param {{maxChars?:number}} [o]
 * @returns {string}
 */
function formatMessages(messages: any, { maxChars }: any = {}) {
  const lines: any = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = String(message?.content ?? '').trim();
    if (!content) continue;
    lines.push(`${formatSenderInfo(message)} ${content}`.trim());
  }
  let text = lines.join('\n');
  const budget = num(maxChars, DEFAULT_MAX_BUFFER_CHARS);
  if (budget > 0 && text.length > budget) {
    text = `…（更早的对话已按上限截断）\n${text.slice(text.length - budget)}`;
  }
  return text;
}

/**
 * 收集本段对话里出现过的**真实昵称**（用于 R09 质量校验的豁免判断）。
 *
 * 为什么要豁免：群成员昵称可能正好包含「用户」「有人」这类泛称词
 * （「用户研究员小王」「有人叫李雷」），不先按真实昵称豁免，
 * 就会把正常的具名摘要判成「用了泛称」。
 *
 * @param {Array<Record<string, any>>} messages
 * @returns {string[]}
 */
function participantNamesOf(messages: any) {
  const names = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    const name = String(message?.sender_name || '').trim();
    if (name) names.add(name);
  }
  return [...names];
}

// ── 合成消息过滤（O13；按 DSH 真实 source.kind）────────────────────────

/**
 * 哪些 `source.kind` 属于**真实人类输入**，可以进记忆。
 *
 * 依据 DSH 的类型定义（`@deepseek-ai/dsh-llm` 的 `MessageSourceMap`）：
 * `kind` 是「谁产出的」（producer），不是「内容形态」（那是 `form`），
 * 而且它是**开放联合** —— 每个插件在自己的模块里声明 kind，没有统一的
 * catch-all `plugin` 值。所以这里只能按**已知的真人通道**建白名单，
 * 未知 kind 一律当合成内容跳过（宁可漏记，不可把注入提示词记成用户说的话）。
 *
 * - `user`：Web / CLI / ACP 等入口直接键入的人类消息（dsh-acp、dsh-commands、
 *   dsh-headless、dsh-session-format-v2-to-v3、dsh-timeline 都用它）。
 * - `user-question-reply`：用户点选 ask_user_question 选项产生的回答，
 *   是真人选择，不是合成。
 *
 * 明确**不是**真人输入的（会被跳过）：`agent-instructions`（AGENTS.md 注入）、
 * `goal` / `tool-goal`（目标续轮）、`timeline-priority`、`plugin-reference`、
 * `session-reference`、`action-cards`、`ptc-mode`、`schedule`（定时任务触发）、
 * `working-directory`、`user-approval`、以及本插件自己的 `livingmemory`。
 */
const HUMAN_SOURCE_KINDS: readonly any[] = Object.freeze(['user', 'user-question-reply']);

/**
 * 从消息行里取出去重后的 source.kind（存在 metadata.source，由 index.ts 采集时写入）。
 * @returns {string|null} 没有记录时返回 null
 */
function sourceKindOf(message: any) {
  const raw = message?.metadata;
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const kind = meta && typeof meta === 'object' ? meta.source : null;
    const text = String(kind ?? '').trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * 这条消息是否应当参与记忆抽取（O13）。
 *
 * 判定：
 *   - assistant 消息：本来是模型自己说的话，一律保留（记忆要记「我回复了什么」）；
 *   - user 消息：只有 source.kind 命中真人白名单才保留；
 *   - **没有 kind 记录的旧数据**：按历史行为保留 ——
 *     早期版本还没写 metadata.source，若按「未知即跳过」处理，
 *     升级后会把所有存量未抽取消息一次性丢弃，那比混入少量注入内容严重得多。
 *
 * @param {Record<string, any>} message - messages 表行
 * @returns {{keep:boolean, kind:string|null, reason:string|null}}
 */
function classifyMessageSource(message: any) {
  const role = String(message?.role || '').trim();
  const kind = sourceKindOf(message);
  if (role && role !== 'user') return { keep: true, kind, reason: null };
  if (!kind) return { keep: true, kind: null, reason: 'unknown-source-kept' };
  if (HUMAN_SOURCE_KINDS.includes(kind)) return { keep: true, kind, reason: null };
  return { keep: false, kind, reason: `synthetic-source=${kind}` };
}

/**
 * 过滤掉合成消息（O13）。
 *
 * **只作用于抽取**：messages 表里照旧保留全部原始行（含注入内容），
 * 这样看板/诊断还能看到“当时到底注入了什么”，只是不进记忆。
 *
 * @param {Array<Record<string, any>>} messages
 * @returns {{kept:Array<Record<string, any>>, dropped:Array<{id:any, kind:string|null, reason:string}>}}
 */
function filterSyntheticMessages(messages: any) {
  const kept: any = [];
  const dropped: any = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const verdict = classifyMessageSource(message);
    if (verdict.keep) kept.push(message);
    else dropped.push({ id: message?.id, kind: verdict.kind, reason: verdict.reason });
  }
  return { kept, dropped };
}

/**
 * 是否是「工具调用轮次的助手文字」（O16）。
 *
 * 上游语义（tests/test_event_handler_tool_round.py）：带工具调用的轮次
 * **整轮入库，但不触发后台总结** —— 那一步的助手文字是过程话（「我先查一下」），
 * 不是对用户的正式回复。
 *
 * **DSH 侧的现状与证据缺口（必须如实说明）**：
 *   DSH 确实有可用的原始信号 —— agent-loop 在同一 turn 的每个 step 都写
 *   `assistant/message`，工具轮次的 `message.content` 里含 `{type:'tool-call'}` block，
 *   且 `tool/call`、`tool/result` 事件都是真实存在的（见 dsh-session 的
 *   known-event-types）。**但是** index.ts 采集时只把 `textOf(msg)`（纯文本）和
 *   `{ source: 'model' }` 写进 messages 表，`tool-call` block 在这一步被丢掉了，
 *   而 index.ts 不在本文件的修改范围内。
 *
 * 所以这里**不做猜测**：只有采集侧显式写下 `metadata.tool_calls`（或
 * `metadata.tool_round`）时才认，否则返回 `{known:false}`，
 * 调用方按普通轮次处理（与旧行为一致，不会误伤）。
 * 等 index.ts 补写该字段后，这里的判定会自动生效。
 *
 * @param {Record<string, any>} message - messages 表行
 * @returns {{known:boolean, isToolRound:boolean, tools:string[]}}
 */
function toolRoundInfo(message: any) {
  const raw = message?.metadata;
  if (!raw) return { known: false, isToolRound: false, tools: [] };
  let meta: any;
  try {
    meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { known: false, isToolRound: false, tools: [] };
  }
  if (!meta || typeof meta !== 'object') return { known: false, isToolRound: false, tools: [] };
  // 采集侧显式布尔标记优先
  if (meta.tool_round === true || meta.tool_round === 'true') {
    return { known: true, isToolRound: true, tools: ensureList(meta.tool_calls) };
  }
  if (meta.tool_round === false || meta.tool_round === 'false') {
    return { known: true, isToolRound: false, tools: [] };
  }
  // tool_calls 数组：非空即有工具调用
  if (Array.isArray(meta.tool_calls)) {
    const tools = ensureList(meta.tool_calls);
    return { known: true, isToolRound: tools.length > 0, tools };
  }
  return { known: false, isToolRound: false, tools: [] };
}

// ── 抽取窗口（R10 失败重试不扩大 / O05 大 backlog 分段）─────────────────

/** 单次运行最多消费几段（O05：避免一次跑几百段把整轮卡死）。 */
const DEFAULT_MAX_SEGMENTS_PER_RUN = 10;
/** 同一段连续失败几次后放弃并推进游标（同 upstream 的 retry_count >= 3）。 */
const DEFAULT_MAX_SEGMENT_RETRIES = 3;
/** 切分窗口的默认空闲间隔（分钟），同 upstream window_split_gap_minutes。 */
const DEFAULT_SPLIT_GAP_MINUTES = 180;

/**
 * 给一批消息找最早的「自然切分边界」（O05；同 upstream `_find_window_split_boundary`）。
 *
 * 切分依据：
 *   1. 本地日历日变化 —— 跨天是天然的语义断开点；
 *   2. 相邻消息间隔超过 gapMinutes —— 长时间空闲同理。
 *
 * 为什么必须切：一整段几百条的大 backlog 塞进一次 LLM 调用，不是超上下文就是被截断。
 * 从最早的边界切、先消化最老的那一段，后面的等游标推进后再取，
 * 保证每次调用的窗口都是有界且语义完整的。
 *
 * @param {Array<Record<string, any>>} messages - 已按时间升序
 * @param {{splitByDay?:boolean, gapMinutes?:number, minSegmentMessages?:number}} [o]
 * @returns {{index:number, reason:'day'|'gap'}|null} 切点（[0,index) 为本段）；无需切分返回 null
 */
function findWindowSplitBoundary(messages: any, { splitByDay = true, gapMinutes = DEFAULT_SPLIT_GAP_MINUTES, minSegmentMessages = 2 }: any = {}) {
  const list = Array.isArray(messages) ? messages : [];
  // 边界前的片段至少要 minSegmentMessages 条，否则「不足阈值跳过」会让会话永远推不动
  if (list.length <= minSegmentMessages) return null;
  const gapSeconds = Number(gapMinutes) > 0 ? Number(gapMinutes) * 60 : 0;
  for (let i = minSegmentMessages; i < list.length; i += 1) {
    const previous = Number(list[i - 1]?.timestamp);
    const current = Number(list[i]?.timestamp);
    // 时间戳缺失或乱序时保守不切分（宁可整段给模型，也不要切出错乱的片段）
    if (!Number.isFinite(previous) || !Number.isFinite(current) || current < previous) continue;
    if (splitByDay && startOfLocalDay(previous) !== startOfLocalDay(current)) return { index: i, reason: 'day' };
    if (gapSeconds && current - previous > gapSeconds) return { index: i, reason: 'gap' };
  }
  return null;
}

/**
 * 按上限 + 自然边界切出**本段**（O05）。
 *
 * @param {Array<Record<string, any>>} messages - 已按时间升序的待抽取消息
 * @param {{maxMessages?:number, splitByDay?:boolean, gapMinutes?:number}} [o]
 * @returns {{segment:Array<Record<string, any>>, reason:string|null, pending:number}}
 *   segment=本段；reason=切分原因（null 表示整批就是一段）；pending=切完后还剩多少条
 */
function planExtractionSegment(messages: any, { maxMessages = 200, splitByDay = true, gapMinutes = DEFAULT_SPLIT_GAP_MINUTES }: any = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return { segment: [], reason: null, pending: 0 };
  const limit = Math.max(2, Number(maxMessages) || 200);
  let slice = list;
  let reason: any = null;
  // 先按条数上限截断，再在上限内找自然边界（边界优先，避免把一天切成两半）
  if (list.length > limit) {
    slice = list.slice(0, limit);
    reason = 'limit';
  }
  const boundary = findWindowSplitBoundary(slice, { splitByDay, gapMinutes });
  if (boundary) {
    slice = slice.slice(0, boundary.index);
    reason = boundary.reason;
  }
  return { segment: slice, reason, pending: list.length - slice.length };
}

/** 游标锚点：一批消息的最后一条（id + timestamp）。 */
function cursorAnchorOf(messages: any) {
  const list = Array.isArray(messages) ? messages : [];
  const last = list[list.length - 1];
  if (!last) return null;
  return { id: Number(last.id), ts: Number(last.timestamp) };
}

/** 读取会话的抽取状态（存在 sessions.metadata，不新增表）。 */
function readExtractState(db: any, sessionId: any) {
  try {
    const row = db.prepare('SELECT metadata FROM sessions WHERE session_id = ?').get(sessionId);
    const meta = row?.metadata ? JSON.parse(row.metadata) : {};
    return meta && typeof meta === 'object' ? meta : {};
  } catch {
    return {};
  }
}

/** 合并写回会话抽取状态；失败只记日志（状态丢失最多导致多抽一次，不至于崩）。 */
function writeExtractState(db: any, sessionId: any, patch: any) {
  try {
    const row = db.prepare('SELECT metadata FROM sessions WHERE session_id = ?').get(sessionId);
    const meta = row?.metadata ? JSON.parse(row.metadata) : {};
    const next: any = { ...(meta && typeof meta === 'object' ? meta : {}), ...patch };
    db.prepare('UPDATE sessions SET metadata = ? WHERE session_id = ?').run(JSON.stringify(next), sessionId);
    return true;
  } catch {
    return false;
  }
}

// ── 向量模式 ──────────────────────────────────────────────

/** 与 recall.embeddingMode 同口径（避免模块循环依赖，这里复刻一份）。 */
function embeddingMode(cfg: any = {}) {
  const raw = cfg.embedding;
  if (raw === true) return 'full';
  if (raw === false || raw === undefined || raw === null) return 'off';
  const s = String(raw).trim().toLowerCase();
  if (['full', 'write', 'all', 'on', 'true', '1', 'yes'].includes(s)) return 'full';
  if (['query', 'read'].includes(s)) return 'query';
  return 'off';
}

const noopLogger: any = { debug() {}, info() {}, warn() {}, error() {} };

// ── 可复用的基础设施（类方法与独立函数共用）─────────────────────────

/**
 * 新建一条写入操作日志（表结构同 upstream memory_write_ops）。
 * @returns {number|null} op id（失败返回 null，不影响主流程）
 */
function writeOp(db: any, {
  opType, memoryId = null, status = 'pending', step = 'started', payload = {}, error = null, logger,
}: any = {}) {
  const log = logger || noopLogger;
  const now = dbm.nowSec();
  try {
    const info = db.prepare(`INSERT INTO write_ops
        (op_type, memory_id, status, step, payload, error, retry_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(opType, memoryId, status, step, JSON.stringify(payload ?? {}), error, now, now);
    return Number(info.lastInsertRowid);
  } catch (e: any) {
    log.error(`[extract] write_ops 插入失败: ${e.message}`);
    return null;
  }
}

/** 更新写入操作日志；failed 时 retry_count+1（供下轮巡检观察）。 */
function updateOp(db: any, opId: any, { status, step, error = null, memoryId = null, payload = null }: any = {}) {
  if (opId === null || opId === undefined) return;
  const now = dbm.nowSec();
  const sets: any = ['status = ?', 'step = ?', 'error = ?', 'updated_at = ?'];
  const args: any = [status, step, error, now];
  if (memoryId !== null && memoryId !== undefined) {
    sets.push('memory_id = ?');
    args.push(memoryId);
  }
  if (payload !== null && payload !== undefined) {
    sets.push('payload = ?');
    args.push(JSON.stringify(payload));
  }
  if (status === 'failed') sets.push('retry_count = retry_count + 1');
  args.push(opId);
  db.prepare(`UPDATE write_ops SET ${sets.join(', ')} WHERE id = ?`).run(...args);
}

/** 解析 LLM key：凭据管理器 → 环境变量 → secrets.json（由 src/llm.js 负责），失败抛出供上层降级。 */
async function resolveLlmKey({ llm: llmClient = llmModule, cfg = {}, credentials = null }: any = {}) {
  const ref = cfg.llmApiKeyRef;
  const client = llmClient || llmModule;
  const resolver = typeof client.resolveKey === 'function' ? client.resolveKey : llmModule.resolveKey;
  const key = await resolver(ref, credentials);
  if (!key) throw new Error(`缺少 LLM API key（${ref || 'llmApiKeyRef'} 未解析到值）`);
  return key;
}

/**
 * 兼容直连的端点候选列表（O19）。
 *
 * 顺序：`cfg.llmBaseUrl`（主地址）→ `cfg.llmBaseUrlFallbacks`（备用端点）。
 * 备用端点接受数组或字符串（逗号 / 分号 / 换行分隔都行，方便直接从设置页粘贴）。
 *
 * **只影响兼容直连**：主 DSH 路由（llmService + provider/model）完全不知道这份列表存在，
 * 端点与凭据仍由 DSH provider 管理。
 *
 * @param {Record<string, any>} cfg
 * @returns {string[]} 去重后的地址列表
 */
function llmEndpointList(cfg: any = {}) {
  const extra = cfg.llmBaseUrlFallbacks ?? cfg.llmFallbackBaseUrls ?? cfg.llmBaseUrls;
  const extraList = Array.isArray(extra)
    ? extra
    : String(extra ?? '').split(/[,;\n]+/u);
  const client = llmModule && typeof llmModule.endpointList === 'function' ? llmModule.endpointList : null;
  const raw: any = [cfg.llmBaseUrl, ...extraList];
  if (client) return client(raw);
  // src/llm 是旧版时自己兜一层（行为与新实现一致）
  const out: any = [];
  for (const item of raw) {
    const url = String(item ?? '').trim().replace(/\/+$/, '');
    if (url && !out.includes(url)) out.push(url);
  }
  return out.length ? out : ['https://api.deepseek.com/v1'];
}

/**
 * 一次「要求模型返回 JSON」的调用：带超时、可取消、可重试。
 * 返回解析后的 JSON 值（不做字段校验，交给调用方）。
 *
 * @param {Record<string, any>} o
 * @param {Record<string, any>} [o.llm] - LLM 客户端（默认 src/llm.js）
 * @param {Record<string, any>} [o.cfg]
 * @param {Record<string, any>} [o.credentials]
 * @param {string} o.system
 * @param {string} o.user
 * @param {AbortSignal} [o.signal]
 * @param {Record<string, any>} [o.logger]
 * @param {number} [o.retries] - 额外重试次数（0 = 只尝试一次）
 * @param {number} [o.timeoutMs] - 默认取 cfg.extractTimeoutMs
 * @param {number} [o.temperature]
 * @param {number} [o.maxTokens]
 * @param {Record<string, any>} [o.llmService] - 宿主 ctx.llm；会话与固定模型都优先使用它
 * @param {{provider:string,model:string}} [o.route] - 被抽取会话当前在用的路由
 * @param {string} [o.sessionId] - 仅用于宿主侧记账
 * @returns {Promise<unknown>}
 */
async function callLlmJson({
  llm: llmClient = llmModule,
  cfg = {},
  credentials = null,
  system,
  user,
  signal = null,
  logger,
  retries = 0,
  timeoutMs,
  temperature,
  maxTokens,
  llmService = null,
  route = null,
  sessionId = null,
  onFallback = null,
}: any = {}) {
  const log = logger || noopLogger;
  const client = llmClient || llmModule;
  const budget = Math.max(50, num(timeoutMs, num(cfg.extractTimeoutMs, DEFAULT_TIMEOUT_MS)));
  const attempts = Math.max(1, Math.floor(num(retries, 0)) + 1);
  const wantSessionRoute = String(cfg.llmRoute || 'fixed').trim().toLowerCase() === 'session';
  const tokenCap = num(maxTokens, num(cfg.llmMaxTokens, 4096));
  const fixedRoute: any = {
    provider: String(cfg.llmProvider || '').trim(),
    model: String(cfg.llmModel || '').trim(),
  };
  const serviceRoute = wantSessionRoute ? route : fixedRoute;
  let lastError: any = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal && signal.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('llm timeout')), budget);
    const onAbort = () => controller.abort(signal?.reason ?? new Error('aborted'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      // 优先走 DSH：会话模式使用当前会话路由，固定模式使用目录中选定的路由。
      // 端点与凭据由 DSH provider 管理；旧版直连配置只在宿主调用不可用时回退。
      if (llmService && serviceRoute?.provider && serviceRoute?.model) {
        let text: any;
        let hostPrepared = false;
        const trackedService = {
          prepareCall: async (...args: any[]) => {
            const call = await llmService.prepareCall(...args);
            hostPrepared = true;
            return call;
          },
        };
        try {
          text = await callViaLlmService({
            llmService: trackedService,
            route: serviceRoute,
            system,
            user,
            maxTokens: tokenCap,
            temperature: num(temperature, num(cfg.llmTemperature, 0.2)),
            reasoningEffort: cfg.llmReasoningEffort || undefined,
            signal: controller.signal,
            sessionId,
          });
        } catch (e: any) {
          const aborted = Boolean(signal && signal.aborted) || controller.signal.aborted || e?.name === 'AbortError';
          if (aborted) throw e;
          const status = Number(e?.status ?? e?.statusCode);
          const code = String(e?.code || '').toLowerCase();
          const badRequest = Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
          if (badRequest || ['bad_json', 'no_json', 'bad_shape', 'invalid_request', 'authentication', 'permission_denied'].includes(code)) throw e;
          const sameRoute = fixedRoute.provider === serviceRoute.provider && fixedRoute.model === serviceRoute.model;
          if (hostPrepared && sameRoute && llmEndpointList(cfg).length === 1) {
            log.warn(`[extract] DSH 路由 ${serviceRoute.provider}/${serviceRoute.model} 与兼容直连相同，不再重复回退：${String(e?.message || e)}`);
            throw e;
          }
          const routeLabel = `${serviceRoute.provider}/${serviceRoute.model}`;
          log.warn(`[extract] DSH 模型路由 ${routeLabel} 调用失败，回退到兼容直连：${String(e?.message || e)}`);
          if (typeof onFallback === 'function') {
            try { onFallback({ reason: wantSessionRoute ? 'session-call-failed' : 'fixed-call-failed', route: routeLabel, error: String(e?.message || e).slice(0, 300) }); } catch { /* ignore */ }
          }
        }
        // 调用已经成功时才解析；坏 JSON 不是路由故障，不能再向兼容直连发起第二次计费请求。
        if (text !== undefined) return parseLooseJson(text);
      }
      const apiKey = await resolveLlmKey({ llm: client, cfg, credentials });
      // O19：兼容直连的端点列表（主地址 + 备用端点）。主 DSH 路由不走这里，
      // 只有宿主 llm 服务不可用、或显式 fixed 直连时才用这份候选。
      const baseUrls = llmEndpointList(cfg);
      const raw = await client.chatJson({
        baseUrl: baseUrls[0],
        baseUrls,
        model: cfg.llmModel,
        apiKey,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: num(temperature, num(cfg.llmTemperature, 0.2)),
        maxTokens: tokenCap,
        extraBody: cfg.llmExtraBody && typeof cfg.llmExtraBody === 'object' ? cfg.llmExtraBody : null,
        timeoutMs: budget,
        signal: controller.signal,
        onEndpointFail: (info: any) => {
          log.warn(`[extract] 兼容直连端点不可用 ${info.baseUrl}，尝试下一个：${String(info.error?.message || info.error)}`);
          if (typeof onFallback === 'function') {
            try {
              onFallback({
                reason: 'endpoint-failed',
                route: info.baseUrl,
                error: String(info.error?.message || info.error).slice(0, 300),
              });
            } catch { /* ignore */ }
          }
        },
      });
      return raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
    } catch (e: any) {
      lastError = e;
      const aborted = Boolean(signal && signal.aborted) || e?.name === 'AbortError';
      if (aborted) throw e;
      if (attempt >= attempts) break;
      log.warn(`[extract] LLM 调用失败，准备重试 (${attempt}/${attempts - 1}): ${String(e?.message || e)}`);
      await new Promise((resolve: any) => setTimeout(resolve, Math.min(400, 100 * attempt)));
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  throw lastError || new Error('LLM 调用失败');
}

/** 宽松解析模型输出里的 JSON（复用 src/llm.js 的实现，缺失时退回 JSON.parse）。 */
function parseLooseJson(text: any) {
  if (typeof llmModule.parseJsonLoose === 'function') return llmModule.parseJsonLoose(text);
  return JSON.parse(String(text || ''));
}

/**
 * 走宿主 `ctx.llm` 做一次 chat 补全。
 *
 * 端点和密钥由 DSH 的 provider 配置决定；会话模式复用当前会话路由，
 * 固定模式复用设置页选定的 provider+model。
 *
 * 只把 `text-delta` 拼起来当答案；拿不到任何文本就抛错，让上层回退到固定端点。
 */
async function callViaLlmService({ llmService, route, system, user, maxTokens, temperature, reasoningEffort, signal, sessionId }: any) {
  if (typeof llmService.prepareCall !== 'function') throw new Error('宿主 llm 服务没有 prepareCall');
  const { randomUUID } = require('node:crypto');
  // 系统提示词走 messages 里的 system 角色 —— dsh-llm 的 request 没有 `system` 字段，
  // 塞进 options.system 会被静默忽略（提示词就丢了）。
  const messages: any = [];
  if (system && String(system).trim()) {
    messages.push({
      id: randomUUID(),
      role: 'system',
      content: [{ type: 'text', text: String(system) }],
      source: { kind: 'livingmemory' },
    });
  }
  messages.push({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(user ?? '') }],
    source: { kind: 'livingmemory' },
  });
  // temperature / maxTokens 这类控制项**必须**在 prepareCall 时就给到：
  // dsh-llm 的 stream() 用 callConfigEquals 校验 provider/model/reasoningEffort/
  // temperature/maxTokens/stop 必须与 prepare 时一致，事后补会被判 INVALID_PREPARED_CALL
  // 否则宿主会以 "prepared LLM call config changed before adapter dispatch" 拒绝调用。
  const controls: Record<string, any> = { provider: route.provider, model: route.model, maxTokens };
  if (Number.isFinite(temperature)) controls.temperature = temperature;
  if (reasoningEffort) controls.reasoningEffort = reasoningEffort;
  const call = await llmService.prepareCall(controls, signal);
  const options: any = {
    ...(call.config || {}),           // 原样用 prepare 的结果，一个字段都不改
    messages,
    purpose: 'livingmemory-extract',
    ...(sessionId ? { sessionId } : {}),
    signal,
  };
  const parts: any = [];
  let failure: any = null;
  for await (const chunk of call.stream(options)) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') parts.push(chunk.text);
    else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
      failure = chunk.reason.failure?.message || '模型流以 error 结束';
    } else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'aborted') {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
  }
  if (failure) throw new Error(String(failure));
  const text = parts.join('');
  if (!text.trim()) throw new Error('宿主 llm 服务返回空文本');
  return text;
}

/**
 * 解析出「一批文本 → 一批向量」的函数（批量 embedding）。
 *
 * 为什么要批量：一次抽取常产出 10~15 条记忆，逐条 embedding 就是 10~15 次 HTTP
 * 往返。OpenAI 兼容的 `/embeddings` 支持 `input: string[]`，批量化可以减少请求次数。
 *
 * 注入的 `embedder`（单条函数）仍然兼容：逐条包一层，语义不变。
 *
 * @returns {(texts:string[], opts?:{signal?:AbortSignal})=>Promise<number[][]>}
 */
function resolveBatchEmbedder({ llm: llmClient = llmModule, cfg = {}, credentials = null, embedder = null }: any = {}) {
  // 维度守卫（src/vector.js）：换 embedding 模型时维度可能变，混进同一个库会让
  // cosine 静默退化成 0、召回永远不命中。这里在**实际返回后**立刻校验，宁可抛错。
  const expectedDim = num(cfg.embeddingDim, 0);
  if (typeof embedder === 'function') {
    return async (texts: any, { signal }: any = {}) => {
      const out: any = [];
      for (const t of texts) out.push(await embedder(t, { signal }));
      return assertEmbeddingDimension(out, expectedDim);
    };
  }
  const client = llmClient && typeof llmClient.embed === 'function' ? llmClient : llmModule;
  const batchSize = Math.min(64, Math.max(1, num(cfg.embeddingBatch, 16)));
  return async (texts: any, { signal }: any = {}) => {
    const list = (texts || []).map((t: any) => String(t ?? ''));
    if (!list.length) return [];
    const resolver = typeof client.resolveKey === 'function' ? client.resolveKey : llmModule.resolveKey;
    const apiKey = await resolver(cfg.embeddingApiKeyRef, credentials);
    if (!apiKey) throw new Error(`缺少 embedding API key（${cfg.embeddingApiKeyRef || 'embeddingApiKeyRef'} 未解析到值）`);
    const out: any = [];
    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      const vectors = await client.embed({
        baseUrl: cfg.embeddingBaseUrl,
        model: cfg.embeddingModel,
        apiKey,
        input: batch,
        timeoutMs: num(cfg.embeddingTimeoutMs, 30000),
        signal,
      });
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(`embedding 返回条数不符（要 ${batch.length}，得 ${Array.isArray(vectors) ? vectors.length : 'n/a'}）`);
      }
      assertEmbeddingDimension(vectors, expectedDim);
      out.push(...vectors);
    }
    return out;
  };
}

/**
 * 解析出「文本 → 向量」的函数：注入的 embedder 优先，否则走 llm.embed + resolveKey。
 * @returns {(text:string, opts?:Record<string, any>)=>Promise<number[]>}
 */
function resolveEmbedder({ llm: llmClient = llmModule, cfg = {}, credentials = null, embedder = null }: any = {}) {
  if (typeof embedder === 'function') {
    // 注入的 embedder 也要过维度守卫，否则测试/自定义来源可以绕过检查
    const expectedDim = num(cfg.embeddingDim, 0);
    return async (text: any, opts: any = {}) => {
      const vector = await embedder(text, opts);
      assertEmbeddingDimension([vector], expectedDim);
      return vector;
    };
  }
  const client = llmClient && typeof llmClient.embed === 'function' ? llmClient : llmModule;
  const expectedDim = num(cfg.embeddingDim, 0);
  return async (text: any, { signal }: any = {}) => {
    const resolver = typeof client.resolveKey === 'function' ? client.resolveKey : llmModule.resolveKey;
    const apiKey = await resolver(cfg.embeddingApiKeyRef, credentials);
    if (!apiKey) throw new Error(`缺少 embedding API key（${cfg.embeddingApiKeyRef || 'embeddingApiKeyRef'} 未解析到值）`);
    const vectors = await client.embed({
      baseUrl: cfg.embeddingBaseUrl,
      model: cfg.embeddingModel,
      apiKey,
      input: [String(text)],
      timeoutMs: num(cfg.embeddingTimeoutMs, 30000),
      signal,
    });
    if (!vectors || !vectors.length) throw new Error('embedding 响应为空');
    assertEmbeddingDimension([vectors[0]], expectedDim);
    return vectors[0];
  };
}

/**
 * 给一条记忆写向量（仅 cfg.embedding === 'full'）。失败只记日志，返回 false。
 * @returns {Promise<boolean>} 是否成功写入
 */
async function writeMemoryVector(db: any, {
  memoryId, text, cfg = {}, embedder = null, llm: llmClient = llmModule, credentials = null, logger, signal = null,
}: any = {}) {
  if (embeddingMode(cfg) !== 'full') return false;
  const log = logger || noopLogger;
  try {
    // 在请求远端前先确认文档向量空间；需要迁移时不得浪费时间或写入混合向量。
    assertVectorSpaceCompatible(db, cfg);
    const getVector = resolveEmbedder({ llm: llmClient, cfg, credentials, embedder });
    const vector = await getVector(applyEmbeddingPrefix(text, 'document', cfg), { signal });
    if (!vector || !vector.length) return false;
    const client = llmClient && typeof llmClient.toBlob === 'function' ? llmClient : llmModule;
    commitMemoryVector(db, memoryId, client.toBlob(vector), cfg);
    return true;
  } catch (e: any) {
    log.warn(`[extract] 向量写入失败（记忆 ${memoryId} 无向量）: ${e.message}`);
    return false;
  }
}

// ── 抽取器 ───────────────────────────────────────────────

class MemoryExtractor {
  [key: string]: any;
  /**
   * @param {Record<string, any>} o
   * @param {import('node:sqlite').DatabaseSync} o.db
   * @param {Record<string, any>} [o.cfg] - resolveConfig 结果
   * @param {{debug?:Function,info?:Function,warn?:Function,error?:Function}} [o.logger]
   * @param {Record<string, any>} [o.credentials] - DSH 凭据管理器（resolve(ref)）
   * @param {Record<string, any>} [o.llm] - 可注入的 LLM 客户端（默认 src/llm.js）
   * @param {(text:string, opts?:Record<string, any>)=>Promise<number[]>} [o.embedder] - 可注入的向量器
   * @param {(()=>Record<string, any>)|Record<string, any>} [o.llmService] - 宿主 ctx.llm（或返回它的函数）；用于 llmRoute=session
   * @param {(sessionId:string)=>({provider:string,model:string}|null)} [o.routeResolver] - 会话当前路由查询
   * @param {(sessionId:string)=>boolean} [o.canWrite] - 当前会话是否仍允许提取落库
   */
  constructor({
    db, cfg = {}, logger, credentials = null, llm = null, embedder = null,
    llmService = null, routeResolver = null, diag = null, canWrite = null,
  }: any = {}) {
    if (!db) throw new TypeError('MemoryExtractor: 需要 db（node:sqlite DatabaseSync）');
    this.db = db;
    this.cfg = cfg || {};
    this.logger = logger || noopLogger;
    this.credentials = credentials;
    this.llm = llm || llmModule;
    this.embedder = embedder;
    this.llmService = llmService;
    this.routeResolver = routeResolver;
    this.diag = diag;
    this.canWrite = canWrite;
  }

  _assertWritable(sessionId: any) {
    let allowed = true;
    try { if (typeof this.canWrite === 'function') allowed = this.canWrite(String(sessionId || '')) !== false; }
    catch { allowed = false; }
    if (allowed) return;
    throw Object.assign(new Error('当前会话不是启用模式，已停止提取落库'), { code: 'SESSION_MODE_READONLY' });
  }

  /** 宿主 LLM 服务（惰性取，插件加载时可能还没注入）。 */
  _llmService() {
    try {
      return typeof this.llmService === 'function' ? this.llmService() : this.llmService;
    } catch {
      return null;
    }
  }

  /** 该会话当前在用的 provider/model；拿不到返回 null。 */
  _sessionRoute(sessionId: any) {
    try {
      if (typeof this.routeResolver !== 'function') return null;
      const r = this.routeResolver(String(sessionId || ''));
      return r && r.provider && r.model ? r : null;
    } catch {
      return null;
    }
  }

  // ── 公开 API ───────────────────────────────────────────

  /**
   * 抽取某会话的未抽取消息。
   *
   * @param {string} sessionId
   * @param {{force?:boolean, signal?:AbortSignal, personaId?:string|null}} [o]
   * @returns {Promise<{skipped:boolean, created:number, merged:number, ids:number[],
   *   messages?:number, atoms?:number, embedded?:number, failed?:boolean, aborted?:boolean,
   *   error?:string, reason?:string, elapsedMs?:number}>}
   */
  async run(sessionId: any, { force = false, signal, personaId = null }: any = {}) {
    const startedAt = Date.now();
    const sid = String(sessionId || '').trim();
    if (!sid) {
      return { skipped: true, reason: 'missing-session', created: 0, merged: 0, ids: [] as any[], embedded: 0 };
    }
    if (typeof this.canWrite === 'function' && this.canWrite(sid) === false) {
      return { skipped: true, reason: 'session-mode', created: 0, merged: 0, ids: [] as any[], embedded: 0 };
    }
    // O13：先剔除合成消息，阈值与分段都基于真实人类输入
    const initialScan = this._scanPending(sid);
    if (initialScan.dropped.length) {
      dbm.markExtracted(this.db, initialScan.dropped.map((d: any) => Number(d.id)).filter(Number.isFinite));
    }
    const pending = initialScan.kept;
    if (!pending.length) {
      return { skipped: true, reason: 'no-pending', created: 0, merged: 0, ids: [] as any[], messages: 0, embedded: 0, segments: 0 };
    }
    const triggerTurns = Math.max(1, num(this.cfg.extractTriggerTurns, DEFAULT_TRIGGER_TURNS));
    if (!force && pending.length < triggerTurns) {
      return {
        skipped: true,
        reason: 'below-trigger',
        created: 0,
        merged: 0,
        ids: [] as any[],
        messages: pending.length,
        triggerTurns,
        embedded: 0,
        segments: 0,
      };
    }

    // O05：一次运行最多消费若干段，逐段推进游标；
    // R10：失败只记录「这一段」的窗口，下次重试的输入范围不变，绝不把新消息并进来。
    const maxSegments = Math.max(1, num(this.cfg.extractMaxSegmentsPerRun, DEFAULT_MAX_SEGMENTS_PER_RUN));
    const maxRetries = Math.max(0, num(this.cfg.extractMaxSegmentRetries, DEFAULT_MAX_SEGMENT_RETRIES));

    let created = 0;
    let merged = 0;
    const ids: any = [];
    let atoms = 0;
    let embedded = 0;
    let consumed = 0;
    let segments = 0;
    let lastReason: any = null;
    let failure: any = null;

    for (let segmentIndex = 0; segmentIndex < maxSegments; segmentIndex += 1) {
      if (typeof this.canWrite === 'function' && this.canWrite(sid) === false) {
        lastReason = 'session-mode';
        break;
      }
      if (signal && signal.aborted) {
        if (!failure) failure = Object.assign(new Error('aborted'), { name: 'AbortError' });
        break;
      }

      // 每一段都重新读待抽取消息：上一段落库后游标已推进，这里拿到的是「下一段」
      // O13：先剔除合成消息（注入的提示词/目标续轮/定时触发等），它们不该进记忆
      const scan = this._scanPending(sid);
      const available = scan.kept;
      if (scan.dropped.length) {
        // 合成消息直接标记已处理，否则它们会永远占据 pending 并反复触发阈值判断
        dbm.markExtracted(this.db, scan.dropped.map((d: any) => Number(d.id)).filter(Number.isFinite));
        this.logger.debug(
          `[extract] session=${sid} 跳过 ${scan.dropped.length} 条合成消息（${[...new Set(scan.dropped.map((d: any) => d.kind || 'unknown'))].join(',')}）`,
        );
      }
      if (!available.length) break;
      const plan = this._planSegment(available, { force, triggerTurns, sessionId: sid });
      if (!plan.segment.length) {
        lastReason = plan.reason;
        break;
      }

      const messages = plan.segment;
      const anchor = cursorAnchorOf(messages);
      const state = readExtractState(this.db, sid);
      const pendingWin = state.extract_pending && typeof state.extract_pending === 'object' ? state.extract_pending : null;
      const retryCount = Number(pendingWin?.retryCount || 0);

      const conversation = formatMessages(messages, { maxChars: num(this.cfg.extractMaxBufferChars, DEFAULT_MAX_BUFFER_CHARS) });
      if (!conversation) {
        // 全是空消息：直接标记以便不再反复占位（无内容可抽）
        dbm.markExtracted(this.db, messages.map((m: any) => m.id));
        writeExtractState(this.db, sid, { extract_pending: null });
        consumed += messages.length;
        segments += 1;
        lastReason = 'empty-conversation';
        continue;
      }

      const opId = this._writeOp({
        opType: 'extract',
        status: 'pending',
        step: 'started',
        payload: {
          sessionId: sid,
          messages: messages.length,
          force: Boolean(force),
          segment: segmentIndex + 1,
          splitReason: plan.reason,
          retryCount,
          window: anchor ? [messages[0]?.id ?? null, anchor.id] : null,
        },
      });

      try {
        const parsed = await this._complete({
          conversation,
          sessionId: sid,
          personaId,
          source: 'auto',
          signal,
          participantNames: participantNamesOf(messages),
        });
        const persisted = await this._persist({
          parsed, sessionId: sid, personaId, source: 'auto', messages, signal,
        });
        // 只有成功落库才推进游标（失败时消息保持未抽取，下一轮重试）
        dbm.markExtracted(this.db, messages.map((m: any) => m.id));
        writeExtractState(this.db, sid, { extract_pending: null, last_extract_at: dbm.nowSec() });
        this._updateOp(opId, {
          status: 'done',
          step: 'committed',
          payload: { created: persisted.created, merged: persisted.merged, ids: persisted.ids },
        });
        this.logger.info(
          `[extract] session=${sid} 第 ${segmentIndex + 1} 段完成：消息 ${messages.length} 条 → 新增 ${persisted.created}，合并 ${persisted.merged}`,
        );
        created += persisted.created;
        merged += persisted.merged;
        ids.push(...persisted.ids);
        atoms += Number(persisted.atoms || 0);
        embedded += Number(persisted.embedded || 0);
        consumed += messages.length;
        segments += 1;
        lastReason = null;
      } catch (e: any) {
        if (e?.code === 'SESSION_MODE_READONLY') {
          // 不使用普通失败重试路径：它会更改游标/写入诊断，违反当前会话的只读状态。
          lastReason = 'session-mode';
          break;
        }
        const aborted = Boolean(signal && signal.aborted) || e?.name === 'AbortError';
        const nextRetry = retryCount + 1;
        this._fail(opId, e, { signal, messages, sessionId: sid, startedAt, step: 'llm_call', segment: segmentIndex + 1 });

        if (aborted) {
          failure = e;
          break;
        }
        if (nextRetry > maxRetries) {
          // 连续失败到上限：放弃这一段并**推进游标**，否则它会永久堵住后面的 backlog。
          // 跳过不等于丢失 —— 消息仍在 messages 表里，只是不再参与抽取。
          dbm.markExtracted(this.db, messages.map((m: any) => m.id));
          writeExtractState(this.db, sid, { extract_pending: null });
          this.logger.warn(
            `[extract] session=${sid} 第 ${segmentIndex + 1} 段连续失败 ${retryCount} 次，放弃并推进游标（消息 ${messages.length} 条）`,
          );
          consumed += messages.length;
          segments += 1;
          failure = e;
          lastReason = 'segment-abandoned';
          continue;
        }

        // R10：记下**这一段**的窗口与重试次数；下次从这个窗口原样重试，
        // 不把期间新到的消息并进来（否则窗口只会越试越大）。
        writeExtractState(this.db, sid, {
          extract_pending: {
            firstId: Number(messages[0]?.id ?? 0),
            lastId: anchor ? anchor.id : null,
            lastTs: anchor ? anchor.ts : null,
            retryCount: nextRetry,
          },
        });
        failure = e;
        lastReason = 'segment-failed';
        break;
      }
    }

    const remaining = dbm.pendingMessages(this.db, sid, 1).length;
    if (failure) {
      const aborted = Boolean(signal && signal.aborted) || failure?.name === 'AbortError';
      return {
        skipped: false,
        failed: !aborted,
        aborted,
        created,
        merged,
        ids,
        messages: consumed,
        atoms,
        embedded,
        segments,
        error: String(failure?.message || failure || 'unknown error'),
        retryable: !aborted,
        remaining,
        reason: lastReason || undefined,
        elapsedMs: Date.now() - startedAt,
      };
    }

    return {
      skipped: false,
      created,
      merged,
      ids,
      messages: consumed,
      atoms,
      embedded,
      segments,
      remaining,
      ...(lastReason ? { reason: lastReason } : {}),
      elapsedMs: Date.now() - startedAt,
    };
  }

  /**
   * 规划本段要抽哪些消息（R10 + O05）。
   *
   * 关键规则（R10）：若上次失败留下了 `extract_pending` 窗口，**只重试那个窗口** ——
   * 上限是当时那一段的最后一条（lastId / lastTs），期间新到的消息一律等这一段落库后再处理。
   * 否则每次重试都会把更大的一批消息送给模型，越失败越大，最后必然永远失败。
   *
   * @param {Array<Record<string, any>>} available - 当前所有待抽取消息（时间升序）
   * @param {{force?:boolean, triggerTurns?:number, sessionId?:string}} [o]
   * @returns {{segment:Array<Record<string, any>>, reason:string|null, pending:number, retryCount:number}}
   */
  /**
   * 读待抽取消息并剔除合成消息（O13）。
   *
   * 阈值判断、分段、窗口规划都应当基于**过滤后**的列表，
   * 否则几十条注入的提示词会把「攒够 N 条」提前凑满，抽出来的却是空气。
   *
   * @param {string} sessionId
   * @returns {{kept:Array<Record<string, any>>, dropped:Array<{id:any,kind:string|null,reason:string}>,
   *   all:Array<Record<string, any>>}}
   */
  _scanPending(sessionId: any) {
    const all = dbm.pendingMessages(this.db, sessionId, num(this.cfg.extractMaxMessages, 200));
    const { kept, dropped } = filterSyntheticMessages(all);
    return { kept, dropped, all };
  }

  _planSegment(available: any, { force = false, triggerTurns = DEFAULT_TRIGGER_TURNS, sessionId = null }: any = {}) {
    const list = Array.isArray(available) ? available : [];
    const state = sessionId ? readExtractState(this.db, String(sessionId)) : {};
    const pendingWin = state && typeof state.extract_pending === 'object' ? state.extract_pending : null;
    const retryCount = Number(pendingWin?.retryCount || 0);

    if (pendingWin && retryCount > 0) {
      // 只在原窗口内重试：按最后一条的 (ts, id) 截断，绝不扩大
      // 注意 Number(null) === 0 是有限值：必须显式判空，否则锚点缺失会被当成
      // 「截止到 0」或「全部通过」，两种都错。
      const hasLastId = pendingWin.lastId !== null && pendingWin.lastId !== undefined && pendingWin.lastId !== '';
      const hasLastTs = pendingWin.lastTs !== null && pendingWin.lastTs !== undefined && pendingWin.lastTs !== '';
      const lastTs = hasLastTs ? Number(pendingWin.lastTs) : Number.NaN;
      const lastId = hasLastId ? Number(pendingWin.lastId) : Number.NaN;
      // 锚点不完整时退回按 id 上界（id 单调递增，比时间戳更可靠）
      const useTime = Number.isFinite(lastTs) && Number.isFinite(lastId);
      const bounded = (Number.isFinite(lastId) || useTime)
        ? list.filter((m: any) => {
          const id = Number(m.id);
          if (!useTime) return Number.isFinite(lastId) ? id <= lastId : false;
          const ts = Number(m.timestamp);
          return ts < lastTs || (ts === lastTs && id <= lastId);
        })
        : [];
      if (bounded.length) {
        return { segment: bounded, reason: 'retry-window', pending: list.length - bounded.length, retryCount };
      }
      // 窗口内的消息已经不存在（被清理）：清掉 pending，正常往下走
      writeExtractState(this.db, String(sessionId), { extract_pending: null });
    }

    const plan = planExtractionSegment(list, {
      maxMessages: num(this.cfg.extractMaxMessages, 200),
      splitByDay: this.cfg.extractSplitByDay !== false,
      gapMinutes: num(this.cfg.extractSplitGapMinutes, DEFAULT_SPLIT_GAP_MINUTES),
    });
    // 不足阈值且非 force：整批就是一段，交给调用方按原逻辑跳过
    if (!plan.segment.length) return { segment: [], reason: plan.reason, pending: list.length, retryCount: 0 };
    if (!force && plan.segment.length < triggerTurns) {
      return { segment: [], reason: 'below-trigger', pending: list.length, retryCount: 0 };
    }
    return { ...plan, retryCount: 0 };
  }

  /**
   * 从一段裸文本抽取记忆（手动记忆 / 外部导入）。不涉及 messages 游标。
   *
   * @param {string} text
   * @param {{sessionId?:string|null, personaId?:string|null, source?:string,
   *          signal?:AbortSignal}} [o]
   */
  async extractText(text: any, {
    sessionId = null, personaId = null, source = 'manual', signal,
  }: any = {}) {
    const startedAt = Date.now();
    const content = String(text || '').trim();
    if (!content) return { skipped: true, reason: 'empty-text', created: 0, merged: 0, ids: [] as any[], embedded: 0 };

    const budget = num(this.cfg.extractMaxBufferChars, DEFAULT_MAX_BUFFER_CHARS);
    const clipped = budget > 0 && content.length > budget ? content.slice(content.length - budget) : content;
    const conversation = `${formatSenderInfo({
      role: 'user', sender_id: sessionId || 'manual', sender_name: '用户', timestamp: Date.now() / 1000,
    })} ${clipped}`;

    const opId = this._writeOp({
      opType: 'extract_manual',
      status: 'pending',
      step: 'started',
      payload: { sessionId, source, chars: clipped.length },
    });
    try {
      const parsed = await this._complete({
        conversation, sessionId, personaId, source, signal,
      });
      const persisted = await this._persist({
        parsed, sessionId, personaId, source, messages: [], signal,
      });
      this._updateOp(opId, {
        status: 'done',
        step: 'committed',
        payload: { created: persisted.created, merged: persisted.merged, ids: persisted.ids },
      });
      return {
        skipped: false,
        created: persisted.created,
        merged: persisted.merged,
        ids: persisted.ids,
        atoms: persisted.atoms,
        embedded: persisted.embedded,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (e: any) {
      return this._fail(opId, e, { signal, messages: [], sessionId, startedAt, step: 'llm_call' });
    }
  }

  // ── 失败收尾 ───────────────────────────────────────────

  _fail(opId: any, error: any, { signal, messages, sessionId, startedAt, step }: any) {
    const aborted = Boolean(signal && signal.aborted) || error?.name === 'AbortError';
    const message = String(error?.message || error || 'unknown error');
    try {
      this._updateOp(opId, {
        status: aborted ? 'aborted' : 'failed',
        step,
        error: message,
        payload: { sessionId, messages: messages.length },
      });
    } catch (e: any) {
      this.logger.error(`[extract] 写 write_ops 失败: ${e.message}`);
    }
    this.logger.warn(
      `[extract] session=${sessionId || '-'} 抽取失败（消息保持未抽取，下轮重试）: ${message}`,
    );
    return {
      skipped: false,
      failed: !aborted,
      aborted,
      created: 0,
      merged: 0,
      ids: [] as any[],
      messages: Array.isArray(messages) ? messages.length : 0,
      embedded: 0,
      error: message,
      retryable: !aborted,
      elapsedMs: Date.now() - startedAt,
    };
  }

  // ── LLM 调用 ───────────────────────────────────────────

  /** 解析 LLM key（凭据管理器 → 环境变量 → secrets.json），失败抛出供上层降级。 */
  async _resolveLlmKey() {
    return resolveLlmKey({ llm: this.llm, cfg: this.cfg, credentials: this.credentials });
  }

  /**
   * 调用模型拿结构化总结；带超时与取消（cfg.extractTimeoutMs）。
   * @returns {Promise<Record<string, any>>} 规范化后的 parsed summary
   */
  async _complete({ conversation, sessionId, personaId, source, signal, participantNames = [] }: any) {
    const existing = this._recentMemoriesForPrompt(sessionId, personaId);
    const { system, user } = prompts.buildExtractionPrompt({
      persona: this.cfg.persona || null,
      userTitle: this.cfg.userTitle || '用户',
      recentTurns: conversation,
      existing,
      // 看板里保存的自定义提示词覆盖（meta 键 dashboard.prompts，由 index.js 注入）
      overrides: this.cfg.promptOverrides || {},
    });

    // 诊断：把「这次到底走哪条路、用的什么模型」记进 extract.log，别再做静默回退。
    // fixed 模式下**不**去探测会话路由 —— 那既浪费一次日志读取，又会在日志里显示一个
    // 与实际调用无关的 route，这里直接记实际模型。
    const wantSessionRoute = String(this.cfg.llmRoute || 'fixed').trim().toLowerCase() === 'session';
    const llmService = this._llmService();
    const routeForLog = wantSessionRoute ? this._sessionRoute(sessionId) : null;
    if (typeof this.diag === 'function') {
      try {
        this.diag({
          ev: 'llm-route',
          sid: sessionId,
          llmRoute: String(this.cfg.llmRoute || 'fixed'),
          ...(wantSessionRoute
            ? {
              hasService: !!llmService,
              hasRoute: !!routeForLog,
              route: routeForLog ? `${routeForLog.provider}/${routeForLog.model}` : null,
            }
            : {
              hasService: !!llmService,
              provider: String(this.cfg.llmProvider || ''),
              model: String(this.cfg.llmModel || ''),
            }),
        });
      } catch { /* 诊断不能影响主流程 */ }
    }

    const value = await callLlmJson({
      llm: this.llm,
      cfg: this.cfg,
      credentials: this.credentials,
      llmService,
      route: routeForLog,
      sessionId,
      system,
      user,
      signal,
      logger: this.logger,
      retries: 0,
      onFallback: (info: any) => {
        if (typeof this.diag !== 'function') return;
        try { this.diag({ ev: 'llm-fallback', sid: sessionId, ...info }); } catch { /* ignore */ }
      },
    });
    const parsed = normalizeParsedSummary(value, { participantNames });
    parsed.source = source;
    if (parsed.quality === 'low') {
      // O17：拒绝要留**可定位**的原因，光说「质量 low」没法改
      //（是模型偷懒用了泛称？还是输出被截断成纯标点？两者修法完全不同）
      this.logger.warn(
        `[extract] 总结质量偏低 session=${sessionId || '-'} reason=${parsed.quality_reason || 'unknown'}，仍会写入但会打质量标记`,
      );
      if (typeof this.diag === 'function') {
        try {
          this.diag({
            ev: 'summary-quality-low',
            sid: sessionId,
            reason: parsed.quality_reason || 'unknown',
            summaryChars: String(parsed.summary || '').length,
            keyFacts: ensureList(parsed.key_facts).length,
          });
        } catch { /* 诊断不能影响主流程 */ }
      }
    }
    return parsed;
  }

  /** 作为「已有记忆」提示，避免重复抽取（同 dedupe 提示思路）。 */
  _recentMemoriesForPrompt(sessionId: any, personaId: any = null) {
    try {
      const rows = this.db.prepare(`SELECT id, content FROM memories
        WHERE status IN ('active', 'dormant')
          AND session_id IS ? AND persona_id IS ? AND scope = ?
        ORDER BY updated_at DESC LIMIT 8`).all(
        sessionId || null,
        personaId || null,
        this.cfg.memoryScope || 'global',
      );
      return rows.map((row: any) => ({ id: Number(row.id), content: String(row.content || '') }))
        .filter((row: any) => row.id > 0 && row.content);
    } catch {
      return [];
    }
  }

  /** 旧记忆是否允许被当前抽取上下文取代；终态与其它作用域一律不可见。 */
  _eligibleReplacement(row: any, { sessionId, personaId }: any) {
    if (!row || ![atom.AtomStatus.ACTIVE, atom.AtomStatus.DORMANT].includes(row.status)) return false;
    return String(row.session_id || '') === String(sessionId || '')
      && String(row.persona_id || '') === String(personaId || '')
      && String(row.scope || 'global') === String(this.cfg.memoryScope || 'global');
  }

  /**
   * 把顶层兼容字段和逐原子字段解析成明确的 replacement 计划。
   * 多原子时绝不使用 ids[0] 猜测；无法唯一对应的旧 ID 只保护新证据不被合并，
   * 不贸然归档旧记忆。
   */
  _planReplacements(parsed: any, atoms: any, { sessionId, personaId }: any) {
    const scope = { sessionId, personaId };
    const topLevelIds = Array.isArray(parsed.superseded_memory_ids) ? parsed.superseded_memory_ids : [];
    const requestedIds = new Set<number>();
    for (const raw of topLevelIds) {
      const id = Number(raw);
      if (Number.isInteger(id) && id > 0) requestedIds.add(id);
    }
    for (const item of atoms) {
      const id = Number(item.supersedes_memory_id);
      if (Number.isInteger(id) && id > 0) requestedIds.add(id);
    }

    const oldById = new Map<number, any>();
    const oldRowsById = new Map<number, any>();
    for (const id of requestedIds) {
      const row = dbm.getMemory(this.db, id);
      if (row) oldRowsById.set(id, row);
      if (this._eligibleReplacement(row, scope)) oldById.set(id, row);
      else this.logger.warn(`[extract] 忽略无效或越权的 supersede id=${id} session=${sessionId || '-'}`);
    }

    const byAtom = new Map<number, Array<{ oldId: number; row: any }>>();
    const replayByAtom = new Map<number, number>();
    const skipMergeAtoms = new Set<number>();
    const assignedOldIds = new Set<number>();
    const completedReplacement = (oldId: number) => {
      const old = oldRowsById.get(oldId);
      if (!old || old.status !== atom.AtomStatus.SUPERSEDED) return null;
      const keeperId = Number(old.merged_into ?? old.meta?.superseded_by);
      if (!Number.isInteger(keeperId) || keeperId <= 0) return null;
      const keeper = dbm.getMemory(this.db, keeperId);
      if (!this._eligibleReplacement(keeper, scope)) return null;
      const forwardIds = Array.isArray(keeper.meta?.supersedes_memory_ids)
        ? keeper.meta.supersedes_memory_ids.map(Number)
        : [];
      return forwardIds.includes(oldId) ? keeperId : null;
    };
    const assign = (index: number, oldId: number) => {
      const row = oldById.get(oldId);
      if (!row) return;
      const list = byAtom.get(index) || [];
      if (!list.some((entry: any) => entry.oldId === oldId)) list.push({ oldId, row });
      byAtom.set(index, list);
      skipMergeAtoms.add(index);
      assignedOldIds.add(oldId);
    };

    atoms.forEach((item: any, index: number) => {
      const oldId = Number(item.supersedes_memory_id);
      if (Number.isInteger(oldId) && oldId > 0) {
        // 只要模型明确说了“这是纠正”，即便目标 ID 无效/越权，也绝不能
        // 退回近重复路径去强化另一条旧记忆。无效关系只导致不归档，不丢新证据。
        skipMergeAtoms.add(index);
        const replayId = completedReplacement(oldId);
        if (replayId) replayByAtom.set(index, replayId);
        assign(index, oldId);
      }
    });

    for (const rawId of topLevelIds) {
      const oldId = Number(rawId);
      if (atoms.length === 1 && Number.isInteger(oldId) && oldId > 0) {
        skipMergeAtoms.add(0);
        const replayId = completedReplacement(oldId);
        if (replayId) replayByAtom.set(0, replayId);
      }
      if (!oldById.has(oldId)) {
        // 顶层旧格式没有逐原子映射；目标无效时无法判断哪个原子是纠正，
        // 保守地禁止本批合并，宁可留下重复候选，也不强化错误旧条。
        if (Number.isInteger(oldId) && oldId > 0) {
          for (let index = 0; index < atoms.length; index += 1) skipMergeAtoms.add(index);
        }
        continue;
      }
      if (assignedOldIds.has(oldId)) continue;
      const old = oldById.get(oldId);
      const contradictory: number[] = [];
      atoms.forEach((item: any, index: number) => {
        if (detectContradiction(old, item, {
          minOverlap: num(this.cfg.contradictMinOverlap, 0.5),
        }).contradicts) contradictory.push(index);
      });
      if (contradictory.length === 1) {
        assign(contradictory[0], oldId);
        continue;
      }
      if (!contradictory.length && atoms.length === 1) {
        assign(0, oldId);
        continue;
      }

      // 兼容旧模型只给顶层 ID 的输出：关系不唯一时不归档，但高度相似的
      // 潜在纠正原子仍不得被近重复强化吞掉。
      const protectedIndexes = contradictory.length ? contradictory : atoms
        .map((item: any, index: number) => ({ item, index }))
        .filter(({ item }: any) => contentSimilarity(item.content, old) >= clamp01(num(this.cfg.dedupeCosine, 0.92)))
        .map(({ index }: any) => index);
      for (const index of protectedIndexes) skipMergeAtoms.add(index);
      this.logger.warn(`[extract] supersede id=${oldId} 无法唯一对应新原子，已保留证据但不归档旧记忆`);
    }
    return { byAtom, skipMergeAtoms, replayByAtom };
  }

  // ── 落库 ───────────────────────────────────────────────

  /**
   * 把规范化后的总结拆成原子并写库（含 FTS / 图谱 / 可选向量）。
   * @returns {Promise<{created:number, merged:number, ids:number[], atoms:number, embedded:number, superseded:number}>}
   */
  async _persist({ parsed, sessionId, personaId, source, messages = [], signal = null }: any) {
    this._assertWritable(sessionId);
    const atoms = this._atomsFromParsed(parsed, { sessionId, personaId });
    const ids: any = [];
    const replacements = this._planReplacements(parsed, atoms, { sessionId, personaId });
    const newIdByAtom = new Map<number, number>();
    let created = 0;
    let merged = 0;
    let embedded = 0;
    let superseded = 0;
    const pendingVectors: any = []; // 循环末尾批量算（见 resolveBatchEmbedder）
    const sourceTurns = Array.isArray(messages) && messages.length
      ? `${messages[0].id}-${messages[messages.length - 1].id}`
      : null;

    // 新证据、图谱、双向取代血缘在一个同步事务里提交。向量请求在事务外等待，
    // 因此取消或 embedding 失败不会留下「新旧同时 active」的半状态。
    dbm.transaction(this.db, () => {
      for (const [index, item] of atoms.entries()) {
        const replayId = replacements.replayByAtom.get(index);
        if (replayId) {
          const replay = dbm.getMemory(this.db, replayId);
          if (this._eligibleReplacement(replay, { sessionId, personaId })
            && String(replay.content) === String(item.content)) {
            this._mergeInto(replay, { atom: item, parsed, distance: 1 });
            merged += 1;
            ids.push(Number(replay.id));
            continue;
          }
        }
        if (!replacements.skipMergeAtoms.has(index)) {
          const duplicate = this._findDuplicate(item, { sessionId, personaId });
          if (duplicate) {
            this._mergeInto(duplicate.row, { atom: item, parsed, distance: duplicate.similarity });
            merged += 1;
            ids.push(Number(duplicate.row.id));
            continue;
          }
        }
        const atomReplacements = replacements.byAtom.get(index) || [];
        // 只放「这条原子自己的」信息；整段 summary/key_facts 不再复制进每条记忆。
        const meta: any = {
          source,
          atom_index: index,
          atom_type: item.atom_type,
          confidence: item.confidence,
          importance: item.importance,
          entities: graph.dedupePreserveOrder(item.entities || []).slice(0, 8),
          topics: ensureList(parsed.topics).slice(0, 6),
          sentiment: parsed.sentiment,
          interaction_type: parsed.interaction_type || 'private_chat',
          summary_quality: parsed.quality,
          summary_schema_version: 'v2',
          ...(item.atom_full ? { atom_full: item.atom_full } : {}),
          ...(atomReplacements.length
            ? { supersedes_memory_ids: atomReplacements.map((entry: any) => entry.oldId) }
            : {}),
        };
        const memoryId = dbm.insertMemory(this.db, {
          atom_type: item.atom_type,
          content: item.content,
          content_tokens: tokenizeForIndex(item.content),
          entities: item.entities,
          importance: item.importance,
          confidence: item.confidence,
          decay_type: item.decay_type,
          base_ttl_days: item.base_ttl_days,
          status: atom.AtomStatus.ACTIVE,
          session_id: sessionId || null,
          persona_id: personaId || null,
          scope: this.cfg.memoryScope || 'global',
          raw_quote: parsed.summary ? String(parsed.summary).slice(0, 500) : null,
          source_turns: sourceTurns,
          event_time: item.event_time ?? null,
          meta,
        });
        newIdByAtom.set(index, memoryId);
        this._writeGraph(memoryId, item, { sessionId, personaId, topics: parsed.topics, participants: parsed.participants });
        pendingVectors.push({ id: memoryId, content: item.content });
        created += 1;
        ids.push(memoryId);
      }

      for (const [atomIndex, atomReplacements] of replacements.byAtom) {
        const keeperId = newIdByAtom.get(atomIndex);
        if (!keeperId) continue;
        for (const { oldId } of atomReplacements) {
          const old = dbm.getMemory(this.db, oldId);
          if (!this._eligibleReplacement(old, { sessionId, personaId }) || oldId === keeperId) continue;
          dbm.updateMemory(this.db, oldId, {
            status: 'superseded',
            merged_into: keeperId,
            meta: {
              ...(old.meta || {}),
              superseded_by: keeperId,
              superseded_at: dbm.nowSec(),
              supersede_reason: 'model_supersede',
            },
          });
          superseded += 1;
        }
      }
    });

    embedded = await this._writeVectors(pendingVectors, { signal });
    // 向量请求可能等待较久；返回后重新确认当前会话仍允许写入。
    this._assertWritable(sessionId);

    return { created, merged, ids, atoms: atoms.length, embedded, superseded };
  }

  /** 结构化总结 → 原子数组（优先用模型给的 atoms，否则规则分类 key_facts）。 */
  _atomsFromParsed(parsed: any, { sessionId, personaId }: any) {
    const parentImportance = validateImportance(parsed.importance);
    const topics = ensureList(parsed.topics).slice(0, 6);
    const participants = ensureList(parsed.participants).slice(0, 8);

    const llmAtoms: any = [];
    for (const raw of Array.isArray(parsed.atoms) ? parsed.atoms : []) {
      const content = String(raw.content ?? raw.text ?? raw.fact ?? '').trim();
      if (!content) continue;
      const type = atom.normalizeAtomType(raw.type ?? raw.atom_type);
      const importance = raw.importance === undefined ? parentImportance : validateImportance(raw.importance);
      const confidence = raw.confidence === undefined
        ? classifyAtom(content).confidence
        : clamp01(raw.confidence);
      const eventTime = raw.event_time === undefined || raw.event_time === null
        ? (classifyAtom(content).eventTime ?? null)
        : Number(raw.event_time);
      const replacement = Number(raw.supersedes_memory_id);
      const { ttlDays, decayType } = computeTtl(type, importance, 0, eventTime);
      llmAtoms.push({
        content,
        atom_type: type,
        confidence,
        importance,
        decay_type: decayType,
        base_ttl_days: ttlDays,
        event_time: Number.isFinite(eventTime) ? eventTime : null,
        entities: [...graph.dedupePreserveOrder(topics), ...graph.dedupePreserveOrder(participants)],
        session_id: sessionId || null,
        persona_id: personaId || null,
        supersedes_memory_id: Number.isInteger(replacement) && replacement > 0 ? replacement : null,
      });
    }

    const maxChars = Math.max(12, Number(this.cfg.atomMaxChars) || 60);
    /** 压短 + 按短文本去重；原文超限的存进 atom_full。 */
    const shrink = (list: any) => {
      const seen = new Set();
      const out: any = [];
      for (const item of list) {
        const short = shortenAtomContent(item.content, maxChars, this.cfg.userTitle || '用户');
        short.content = applyAddressStyle(short.content, this.cfg.userTitle || '用户');
        if (!short.content) continue;
        const key = short.content.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...item, content: short.content, atom_full: short.full });
      }
      return out;
    };

    if (llmAtoms.length) return spreadImportance(shrink(llmAtoms));

    const facts = ensureList(parsed.key_facts);
    const fallbackFacts = facts.length ? facts : (parsed.summary ? [parsed.summary] : []);
    return spreadImportance(shrink(classifyAtoms({
      keyFacts: fallbackFacts,
      topics,
      participants,
      parentImportance,
      sessionId,
      personaId,
    })));
  }

  /** 近重复检测：FTS 拉候选 → 余弦（有向量）或词面 Jaccard 比较。 */
  _findDuplicate(item: any, { sessionId, personaId = null }: any) {
    const tokens = tokenizeQuery(item.content);
    const ftsQuery = toFtsQuery(tokens);
    if (!ftsQuery) return null;
    let candidates: any = [];
    try {
      candidates = dbm.searchFts(this.db, ftsQuery, 8);
    } catch (e: any) {
      this.logger.warn(`[extract] 近重复检索失败，跳过去重: ${e.message}`);
      return null;
    }
    const threshold = clamp01(num(this.cfg.dedupeCosine, 0.92));
    for (const candidate of candidates) {
      const row = dbm.getMemory(this.db, candidate.id);
      if (!row) continue;
      if (![atom.AtomStatus.ACTIVE, atom.AtomStatus.DORMANT].includes(row.status)) continue;
      if (sessionId && row.session_id && row.session_id !== sessionId) continue;
      if (String(row.persona_id || '') !== String(personaId || '')) continue;
      const expectedScope = String(this.cfg.memoryScope || 'global');
      if (String(row.scope || 'global') !== expectedScope) continue;
      if (expectedScope === 'session' && sessionId && String(row.session_id || '') !== String(sessionId)) continue;
      const similarity = contentSimilarity(item.content, row);
      if (similarity < threshold) continue;
      // 高相似不等于同义：「喜欢」与「不喜欢」共享大量词面和向量，
      // 但相反证据必须各自保留，交给显式/夜间矛盾链路处理。
      if (detectContradiction(row, item, {
        minOverlap: num(this.cfg.contradictMinOverlap, 0.5),
      }).contradicts) continue;
      return { row, similarity };
    }
    return null;
  }

  /** 命中近重复：保留原记忆，强化计数与重要性，并记录合并来源。 */
  _mergeInto(row: any, { atom: item, parsed, distance }: any) {
    const importance = Math.max(clamp01(Number(row.importance) || 0.5), clamp01(item.importance));
    const meta = row.meta && typeof row.meta === 'object' ? { ...row.meta } : {};
    meta.merged_from = Array.isArray(meta.merged_from) ? meta.merged_from : [];
    meta.merged_from.push({ at: dbm.nowSec(), source: parsed?.source || 'auto', similarity: distance });
    // 只留一句短引用，别把整段 summary 塞进 meta
    meta.last_summary = String(parsed?.summary || row.content || '').slice(0, 160);
    dbm.updateMemory(this.db, row.id, {
      importance,
      reinforced_count: Number(row.reinforced_count || 0) + 1,
      last_reinforced_at: dbm.nowSec(),
      meta,
    });
  }

  /** 写图谱（同 graph_memory_manager._store_graph_structure 的原子路径）。 */
  _writeGraph(memoryId: any, item: any, { sessionId, personaId, topics = [], participants = [] }: any) {
    try {
      const factKey = graph.makeNodeKey('fact', item.content);
      const entities: any[] = [{ type: 'fact', value: item.content, metadata: { atom_type: item.atom_type } }];
      for (const topic of graph.dedupePreserveOrder(topics)) entities.push({ type: 'topic', value: topic });
      for (const person of graph.dedupePreserveOrder(participants)) entities.push({ type: 'person', value: person });

      const relationEdges: any = [];
      for (const topic of graph.dedupePreserveOrder(topics)) {
        relationEdges.push({
          source: graph.makeNodeKey('topic', topic),
          target: factKey,
          relationType: 'describes',
          confidence: clamp01(item.confidence * 0.9),
          metadata: { atom_content: item.content },
        });
      }
      for (const person of graph.dedupePreserveOrder(participants)) {
        relationEdges.push({
          source: graph.makeNodeKey('person', person),
          target: factKey,
          relationType: 'mentioned_in',
          confidence: clamp01(item.confidence * 0.9),
          metadata: { atom_content: item.content },
        });
      }
      const people = graph.dedupePreserveOrder(participants);
      for (let i = 0; i < people.length; i++) {
        for (let j = i + 1; j < people.length; j++) {
          relationEdges.push({
            source: graph.makeNodeKey('person', people[i]),
            target: graph.makeNodeKey('person', people[j]),
            relationType: 'co_occurs_with',
            confidence: 0.7,
            metadata: { atom_content: item.content },
          });
        }
      }

      graph.upsertEntities(this.db, {
        memoryId,
        entities,
        relationEdges,
        sessionId,
        personaId,
        content: item.content,
        summary: item.content,
        importance: item.importance,
        atomType: item.atom_type,
      });
    } catch (e: any) {
      this.logger.warn(`[extract] 图谱写入失败（记忆 ${memoryId} 已入库）: ${e.message}`);
    }
  }

  /**
   * 批量写向量：一次抽取产出的 N 条记忆**一次请求**算完（失败退回逐条，保证尽量不丢）。
   * @param {Array<{id:number, content:string}>} items
   * @returns {Promise<number>} 成功写入条数
   */
  async _writeVectors(items: any, { signal }: any = {}) {
    if (embeddingMode(this.cfg) !== 'full' || !items || !items.length) return 0;
    const client = this.llm && typeof this.llm.toBlob === 'function' ? this.llm : llmModule;
    const space = inspectVectorSpace(this.db, this.cfg);
    if (!space.compatible) {
      this.logger.warn(`[extract] ${space.diagnostic}`);
      for (const it of items) await this._writeVector(it.id, it.content, { signal });
      return 0;
    }
    try {
      const batch = resolveBatchEmbedder({
        llm: this.llm, cfg: this.cfg, credentials: this.credentials, embedder: this.embedder,
      });
      const vectors = await batch(
        items.map((x: any) => applyEmbeddingPrefix(x.content, 'document', this.cfg)),
        { signal },
      );
      let ok = 0;
      for (let i = 0; i < items.length; i += 1) {
        const v = vectors[i];
        if (!v || !v.length) continue;
        commitMemoryVector(this.db, items[i].id, client.toBlob(v), this.cfg);
        ok += 1;
      }
      return ok;
    } catch (e: any) {
      this.logger.warn(`[extract] 批量向量失败（${items.length} 条），退回逐条：${e.message}`);
      let ok = 0;
      for (const it of items) {
        if (await this._writeVector(it.id, it.content, { signal })) ok += 1;
      }
      return ok;
    }
  }

  /** 可选向量写入（cfg.embedding === 'full'）；失败只记日志，不影响记忆落库。 */
  async _writeVector(memoryId: any, text: any, { signal }: any = {}) {
    const ok = await writeMemoryVector(this.db, {
      memoryId,
      text,
      cfg: this.cfg,
      embedder: this.embedder,
      llm: this.llm,
      credentials: this.credentials,
      logger: this.logger,
      signal,
    });
    // embedding 失败不阻塞落库，但必须留下可诊断的标记，
    // 否则这条记忆会在向量通道里隐形，而调用方只看到「写入成功」。
    if (!ok && embeddingMode(this.cfg) === 'full') {
      try {
        const row = this.db.prepare('SELECT meta FROM memories WHERE id = ?').get(memoryId);
        const meta = JSON.parse(row?.meta || '{}');
        meta.vector_missing = true;
        meta.vector_missing_at = Math.floor(Date.now() / 1000);
        this.db.prepare('UPDATE memories SET meta = ? WHERE id = ?').run(JSON.stringify(meta), memoryId);
      } catch { /* 标记失败不影响落库 */ }
      this.logger.warn(`[extract] 记忆 ${memoryId} 没有向量（embedding 失败），只能靠关键词/图谱召回`);
    }
    return ok;
  }

  _defaultEmbedder() {
    return resolveEmbedder({
      llm: this.llm,
      cfg: this.cfg,
      credentials: this.credentials,
    });
  }

  // ── write_ops 审计 ─────────────────────────────────────

  /** 新建一条写入操作日志（表结构同 upstream memory_write_ops）。 */
  _writeOp(opts: any) {
    return writeOp(this.db, { ...opts, logger: this.logger });
  }

  /** 更新写入操作日志；失败时 retry_count+1（供下轮巡检观察）。 */
  _updateOp(opId: any, patch: any) {
    updateOp(this.db, opId, patch);
  }
}

/**
 * 内容相似度：词面 Jaccard（jieba 词或已有的 content_tokens）。
 * 向量余弦在 consolidate.js 里用，那里两侧记忆都有 vector；
 * 抽取阶段新记忆还没向量，只能做词面比较。
 *
 * @param {string} content
 * @param {Record<string, any>} row - memories 行（可含 content_tokens）
 * @returns {number} 0..1
 */
function contentSimilarity(content: any, row: any) {
  const setA = new Set(tokenizeQuery(content));
  const setB = new Set(
    typeof row?.content_tokens === 'string' && row.content_tokens
      ? row.content_tokens.split(' ').filter(Boolean)
      : tokenizeQuery(row?.content || ''),
  );
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// ── 记忆重写提炼（DSH 新增能力；prompt 见 prompts.buildResummarizePrompt）──

/** 重写正文的硬上限（超出即截断，避免一条记忆无限膨胀）。 */
const RESUMMARIZE_MAX_CHARS = 2000;
/** meta.previous_content 保留的旧正文长度（摘要式存档，不整段复制）。 */
const RESUMMARIZE_PREVIOUS_CHARS = 200;

/** 同会话最近几条记忆，作为理解指代（"他""那边"）的上下文。 */
function relatedContextFor(db: any, row: any, limit: any = 4) {
  try {
    const rows = row.session_id
      ? db.prepare('SELECT content FROM memories WHERE session_id = ? AND id <> ? ORDER BY updated_at DESC LIMIT ?')
        .all(row.session_id, Number(row.id), limit)
      : db.prepare('SELECT content FROM memories WHERE id <> ? ORDER BY updated_at DESC LIMIT ?')
        .all(Number(row.id), limit);
    return rows.map((item: any) => String(item.content || '')).filter(Boolean);
  } catch {
    return [];
  }
}

/** 词面近邻记忆（FTS），让模型知道库里已有什么，避免重写后与他人重复。 */
function similarMemoriesFor(db: any, row: any, limit: any = 3) {
  try {
    const ftsQuery = toFtsQuery(tokenizeQuery(row.content || ''));
    if (!ftsQuery) return [];
    const out: any = [];
    for (const hit of dbm.searchFts(db, ftsQuery, limit + 2)) {
      if (Number(hit.id) === Number(row.id)) continue;
      const memory = dbm.getMemory(db, hit.id);
      if (!memory) continue;
      if (memory.status === atom.AtomStatus.SUPERSEDED || memory.status === atom.AtomStatus.FORGOTTEN) continue;
      out.push(String(memory.content || ''));
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 校验重写结果：content 非空且 ≤ RESUMMARIZE_MAX_CHARS（超出截断），
 * importance/atom_type 做合法化，缺失时沿用原值。
 *
 * 契约从严：只认 `content`（或同义的 `text`）字段；模型跑偏（返回抽取用的
 * summary/key_facts 结构）会被判为失败，避免"看起来没变"地静默吞掉错误响应。
 *
 * @param {unknown} value - 模型返回的 JSON 值
 * @param {Record<string, any>} row - 原记忆行
 * @returns {{content:string, importance:number, atom_type:string, truncated:boolean}}
 */
function validateResummarizeResult(value: any, row: any) {
  const payload = Array.isArray(value) ? value[0] : value;
  let content = '';
  let rawImportance: any;
  let rawAtomType: any;
  if (typeof payload === 'string') {
    // 模型偶尔直接返回正文（不带 JSON 外壳）：接受，但不解析其它字段
    content = payload.trim();
  } else if (payload && typeof payload === 'object') {
    content = String(payload.content ?? payload.text ?? '').trim();
    rawImportance = payload.importance;
    rawAtomType = payload.atom_type ?? payload.atomType ?? payload.type;
  }
  if (!content) throw new Error('重写结果缺少 content（模型未按要求返回 JSON）');

  let truncated = false;
  if (content.length > RESUMMARIZE_MAX_CHARS) {
    content = `${content.slice(0, RESUMMARIZE_MAX_CHARS - 1).trimEnd()}…`;
    truncated = true;
  }
  const importance = rawImportance === undefined || rawImportance === null
    ? validateImportance(row.importance)
    : validateImportance(rawImportance);
  const atomType = rawAtomType === undefined || rawAtomType === null
    ? String(row.atom_type || atom.AtomType.UNKNOWN)
    : atom.normalizeAtomType(rawAtomType);
  return { content, importance, atom_type: atomType, truncated };
}

/**
 * 记忆重写提炼：让 LLM 把一条记忆压缩成更清晰、可检索的版本（不丢硬信息）。
 *
 * 流程：读记忆 → 组 prompt（含同会话上下文 + 近邻记忆）→ chatJson（cfg.extractTimeoutMs，
 * 额外重试 1 次）→ 校验 → updateMemory(content/content_tokens/importance/atom_type/
 * decay_type/base_ttl_days + meta.resummarized_at/previous_content) → 可选重算向量 →
 * 重建该记忆的图谱痕迹（避免条目仍是旧正文）。
 *
 * **不抛异常**：任何失败都返回 `{ok:false, id, error}` 并写 write_ops（op_type='resummarize'）。
 *
 * @param {Record<string, any>} o
 * @param {import('node:sqlite').DatabaseSync} o.db
 * @param {number} o.memoryId
 * @param {Record<string, any>} [o.cfg] - resolveConfig 结果
 * @param {Record<string, any>} [o.logger]
 * @param {Record<string, any>} [o.credentials] - DSH 凭据管理器
 * @param {Record<string, any>} [o.llm] - 可注入的 LLM 客户端（默认 src/llm.js）
 * @param {(text:string, opts?:Record<string, any>)=>Promise<number[]>} [o.embedder] - 可注入的向量器
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{ok:boolean, id:number, memory?:Record<string, any>, changed?:boolean,
 *   embedded?:boolean, truncated?:boolean, error?:string, elapsedMs?:number}>}
 */
async function resummarizeMemory({
  db,
  memoryId,
  cfg = {},
  logger,
  credentials = null,
  llm: llmClient = llmModule,
  embedder = null,
  signal = null,
}: any = {}) {
  const log = logger || noopLogger;
  const startedAt = Date.now();
  if (!db) throw new TypeError('resummarizeMemory: 需要 db（node:sqlite DatabaseSync）');
  const id = Number(memoryId);
  const opId = writeOp(db, {
    opType: 'resummarize',
    memoryId: Number.isFinite(id) ? id : null,
    status: 'pending',
    step: 'started',
    payload: { memoryId: Number.isFinite(id) ? id : null },
    logger: log,
  });
  const fail = (message: any, step: any = 'llm_call') => {
    try {
      updateOp(db, opId, { status: 'failed', step, error: message, payload: { memoryId: id } });
    } catch (e: any) {
      log.error(`[resummarize] 写 write_ops 失败: ${e.message}`);
    }
    log.warn(`[resummarize] 记忆 ${id} 重写失败: ${message}`);
    return { ok: false, id, error: message, elapsedMs: Date.now() - startedAt };
  };

  if (!Number.isFinite(id)) return fail('memoryId 必须是数字', 'validate');
  const row = dbm.getMemory(db, id);
  if (!row) return fail(`记忆 ${id} 不存在`, 'load');

  const { system, user } = prompts.buildResummarizePrompt({
    memory: row,
    relatedContext: relatedContextFor(db, row),
    existing: similarMemoriesFor(db, row),
    overrides: cfg.promptOverrides || {},
  });

  let value: any;
  try {
    value = await callLlmJson({
      llm: llmClient,
      cfg,
      credentials,
      system,
      user,
      signal,
      logger: log,
      retries: 1,
    });
  } catch (e: any) {
    return fail(String(e?.message || e || 'LLM 调用失败'));
  }

  let result: any;
  try {
    result = validateResummarizeResult(value, row);
  } catch (e: any) {
    return fail(String(e?.message || e), 'validate');
  }

  const previousContent = String(row.content || '');
  const previousImportance = Number(row.importance ?? 0.5);
  const previousAtomType = String(row.atom_type || atom.AtomType.UNKNOWN);
  const changed = result.content !== previousContent
    || Math.abs(result.importance - previousImportance) > 1e-6
    || result.atom_type !== previousAtomType;

  if (!changed) {
    try {
      updateOp(db, opId, { status: 'done', step: 'noop', payload: { memoryId: id, changed: false } });
    } catch (e: any) {
      log.error(`[resummarize] 写 write_ops 失败: ${e.message}`);
    }
    return {
      ok: true,
      id,
      memory: row,
      changed: false,
      embedded: false,
      truncated: result.truncated,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const ttl = computeTtl(result.atom_type, result.importance);
  const previousMeta = row.meta && typeof row.meta === 'object' ? row.meta : {};
  const meta: any = {
    ...previousMeta,
    resummarized_at: dbm.nowSec(),
    resummarize_count: Number(previousMeta.resummarize_count || 0) + 1,
    previous_content: previousContent.length > RESUMMARIZE_PREVIOUS_CHARS
      ? `${previousContent.slice(0, RESUMMARIZE_PREVIOUS_CHARS).trimEnd()}…`
      : previousContent,
    previous_content_length: previousContent.length,
    previous_atom_type: previousAtomType,
    previous_importance: previousImportance,
  };
  if (result.truncated) meta.resummarize_truncated = true;

  try {
    dbm.updateMemory(db, id, {
      content: result.content,
      content_tokens: tokenizeForIndex(result.content),
      importance: result.importance,
      atom_type: result.atom_type,
      decay_type: ttl.decayType,
      base_ttl_days: ttl.ttlDays,
      meta,
    });
    // db.updateMemory 只用 content_tokens 同步 memories_fts，不写回 memories.content_tokens 列
    // （接口如此）；这里补一条列更新，保证列与正文/FTS 一致（consolidate 的词面相似度会读它）。
    db.prepare('UPDATE memories SET content_tokens = ? WHERE id = ?')
      .run(tokenizeForIndex(result.content), id);
  } catch (e: any) {
    return fail(`记忆更新失败: ${e.message}`, 'write');
  }

  const embedded = await writeMemoryVector(db, {
    memoryId: id,
    text: result.content,
    cfg,
    embedder,
    llm: llmClient,
    credentials,
    logger: log,
    signal,
  });

  // 图谱条目里存的是正文文案：正文变了就重建该记忆的图谱痕迹（失败只记日志）
  try {
    graph.deleteMemoryGraph(db, id);
    graph.upsertEntities(db, {
      memoryId: id,
      entities: Array.isArray(row.entities) ? row.entities : [],
      content: result.content,
      summary: String(meta.persona_summary || result.content),
      sessionId: row.session_id || null,
      personaId: row.persona_id || null,
      importance: result.importance,
      atomType: result.atom_type,
    });
  } catch (e: any) {
    log.warn(`[resummarize] 记忆 ${id} 图谱重建失败: ${e.message}`);
  }

  try {
    updateOp(db, opId, {
      status: 'done',
      step: 'committed',
      payload: { memoryId: id, changed: true, embedded, atom_type: result.atom_type },
    });
  } catch (e: any) {
    log.error(`[resummarize] 写 write_ops 失败: ${e.message}`);
  }

  return {
    ok: true,
    id,
    memory: dbm.getMemory(db, id),
    changed: true,
    embedded,
    truncated: result.truncated,
    elapsedMs: Date.now() - startedAt,
  };
}

module.exports = {
  MemoryExtractor,
  applyAddressStyle,
  heuristicImportance,
  spreadImportance,
  shortenAtomContent,
  // 独立能力
  resummarizeMemory,
  // 纯函数（便于单测与其它模块复用）
  classifyAtom,
  classifyAtoms,
  computeTtl,
  parseEventTime,
  parseWeekdayTime,
  normalizeParsedSummary,
  validateSummaryQuality,
  summaryQualityRejection,
  GENERIC_REFERENCE,
  validateImportance,
  validateSentiment,
  validateResummarizeResult,
  buildRichContent,
  formatMessages,
  formatSenderInfo,
  participantNamesOf,
  contentSimilarity,
  embeddingMode,
  // 合成消息过滤（O13）
  HUMAN_SOURCE_KINDS,
  sourceKindOf,
  classifyMessageSource,
  filterSyntheticMessages,
  // 工具轮次（O16；需采集侧补写 metadata.tool_calls 才生效）
  toolRoundInfo,
  // 抽取窗口（R10/O05）
  findWindowSplitBoundary,
  planExtractionSegment,
  cursorAnchorOf,
  readExtractState,
  writeExtractState,
  // 可复用的基础设施（其它模块/测试也可以直接用）
  writeOp,
  updateOp,
  resolveLlmKey,
  llmEndpointList,
  callLlmJson,
  resolveEmbedder,
  resolveBatchEmbedder,
  writeMemoryVector,
  relatedContextFor,
  similarMemoriesFor,
};
