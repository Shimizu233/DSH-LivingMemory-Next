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
const { tokenizeForIndex, tokenizeQuery, toFtsQuery } = require('./jieba');

// ── 规则分类器（upstream core/processors/atom_classifier.py）──────────

const TIME_INDICATORS = /明天|后天|大后天|昨天|前天|今天|(?:上周|本周|下下周|下周)?周[一二三四五六日天]|上周|本周|下下周|下周|下个?月|上个?月|明年|后年|去年|前年|\d{1,2}月\d{1,2}[日号]|\d{4}年\d{1,2}月|上午|下午|晚上|凌晨|早上|中午|傍晚|\d{1,2}[点时：:]\d{1,2}/u;
const ACTION_VERBS = /开会|讨论|参加|组织|安排|举办|进行|执行|完成|提交|发送|发布|去|来|到|做|要|准备|计划|打算/u;
const STATIVE_PATTERNS = /是|有|属于|等于|代表|意味|包含|包括|位于/u;
const RELATION_PATTERNS = /同事|朋友|同学|家人|亲戚|队友|搭档|伙伴|老板|上司|下属|合作|合伙|夫妻|情侣|邻居|室友|老乡/u;
const PREFERENCE_PATTERNS = /喜欢|讨厌|爱|不爱|偏好|最爱|不喜欢|热衷于|沉迷|爱吃|爱喝|喜欢喝|喜欢去|讨厌吃|讨厌去/u;

const WEEKDAY_INDEX = Object.freeze({ 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 });

const GENERIC_SUMMARY_TERMS = Object.freeze(['某用户', '有人', '某人', '用户说', '对方说', '群成员', '某群成员']);

const DEFAULT_TRIGGER_TURNS = 6;
const DEFAULT_MAX_BUFFER_CHARS = 12000;
const DEFAULT_TIMEOUT_MS = 120000;

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** 本地时间 `YYYY-MM-DD HH:mm:ss`。 */
function stampFull(tsSec) {
  const d = new Date(Number(tsSec) * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 解析中文星期表达式（同 atom_classifier._parse_weekday_time）。
 * @returns {number|null} 秒级时间戳
 */
function parseWeekdayTime(text, nowSec) {
  const match = String(text || '').match(/(上周|本周|下下周|下周)?周([一二三四五六日天])/u);
  if (!match) return null;
  const prefix = match[1] || '';
  const targetWeekday = WEEKDAY_INDEX[match[2]];
  const nowDate = new Date(Number(nowSec) * 1000);
  const nowWeekday = (nowDate.getDay() + 6) % 7; // 周一=0
  let daysDelta;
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
function parseEventTime(text, nowSec = Date.now() / 1000) {
  const t = String(text || '');
  const now = Number(nowSec);
  const day = 86400;
  const offsets = { 前天: -2 * day, 昨天: -1 * day, 今天: 0, 明天: 1 * day, 后天: 2 * day, 大后天: 3 * day };
  for (const [word, offset] of Object.entries(offsets)) {
    if (t.includes(word)) return now + offset;
  }
  const weekday = parseWeekdayTime(t, now);
  if (weekday !== null) return weekday;

  const weekOffsets = { 上周: -7 * day, 本周: 0, 下下周: 14 * day, 下周: 7 * day };
  for (const [word, offset] of Object.entries(weekOffsets)) {
    if (t.includes(word)) return now + offset;
  }
  // 「5月30日」形式：今年已过则顺延到明年（同上游）
  const monthDay = t.match(/(\d{1,2})月(\d{1,2})[日号]/u);
  if (monthDay) {
    const month = Number(monthDay[1]) - 1;
    const date = Number(monthDay[2]);
    const nowDate = new Date(now * 1000);
    let target = new Date(nowDate.getFullYear(), month, date, 0, 0, 0, 0);
    if (target.getTime() / 1000 < now) target = new Date(nowDate.getFullYear() + 1, month, date, 0, 0, 0, 0);
    return target.getTime() / 1000;
  }
  return null;
}

/**
 * 单条事实的规则分类（同 atom_classifier._classify_single）。
 * @returns {{type:string, confidence:number, eventTime:number|null}}
 */
function classifyAtom(text, nowSec = Date.now() / 1000) {
  const t = String(text || '');
  const hasTime = TIME_INDICATORS.test(t);
  const hasAction = ACTION_VERBS.test(t);
  const hasStative = STATIVE_PATTERNS.test(t);
  const hasRelation = RELATION_PATTERNS.test(t);
  const hasPreference = PREFERENCE_PATTERNS.test(t);
  const eventTime = hasTime ? parseEventTime(t, nowSec) : null;

  if (hasTime && hasAction) return { type: atom.AtomType.PLANNED, confidence: 0.85, eventTime };
  if (hasPreference) return { type: atom.AtomType.PREFERENCE, confidence: 0.82, eventTime: null };
  if (hasRelation) return { type: atom.AtomType.RELATIONAL, confidence: 0.8, eventTime: null };
  if (hasStative) return { type: atom.AtomType.FACTUAL, confidence: 0.78, eventTime: null };
  if (hasAction) return { type: atom.AtomType.EPISODIC, confidence: 0.75, eventTime: null };
  return { type: atom.AtomType.UNKNOWN, confidence: 0.6, eventTime: null };
}

/**
 * TTL 与衰减类型（同 memory_atom.compute_ttl）。
 * @returns {{ttlDays:number, decayType:string}}
 */
function computeTtl(atomType, importance = 0.5, reinforcementCount = 0, eventTime = null, nowSec = Date.now() / 1000) {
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
  const entities = [...graph.dedupePreserveOrder(topics), ...graph.dedupePreserveOrder(participants)];
  const importance = clamp01(parentImportance);
  const out = [];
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

function ensureList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '')).filter((item) => item.trim());
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  return [];
}

function validateSentiment(value) {
  const s = String(value || '').trim().toLowerCase();
  return ['positive', 'neutral', 'negative'].includes(s) ? s : 'neutral';
}

function validateImportance(value) {
  const n = Number(value);
  return Number.isFinite(n) ? clamp01(n) : 0.5;
}

/**
 * 总结质量校验（同 memory_processor_parse._validate_summary_quality）。
 * @returns {'normal'|'low'}
 */
function validateSummaryQuality(data) {
  const summary = String(data?.summary || '').trim();
  const keyFacts = ensureList(data?.key_facts);
  const importance = data?.importance;
  if (!summary || summary.length < 10) return 'low';
  if (!keyFacts.length) return 'low';
  if (!Number.isFinite(Number(importance)) || Number(importance) < 0 || Number(importance) > 1) return 'low';
  if (GENERIC_SUMMARY_TERMS.some((term) => summary.includes(term))) return 'low';
  return 'normal';
}

/**
 * 规范化 LLM 返回的结构化总结（同 memory_processor_parse._parse_llm_response）。
 * 缺字段补默认值，类型收口，并附 quality 标记。
 *
 * @param {unknown} raw
 * @param {{isGroupChat?:boolean}} [o]
 * @returns {Record<string, any>}
 */
function normalizeParsedSummary(raw, { isGroupChat = false }: any = {}) {
  let data;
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
  data.atoms = Array.isArray(data.atoms) ? data.atoms.filter((item) => item && typeof item === 'object') : [];
  // DSH 侧没有 AstrBot 的 sender-identity 图层，私聊也保留 participants（用于图谱人物节点）
  data.interaction_type = isGroupChat ? 'group_chat' : 'private_chat';
  data.quality = validateSummaryQuality(data);
  return data;
}

/**
 * 拼装记忆检索语料：summary | key_facts（同 memory_processor_build._build_storage_format）。
 */
function buildRichContent(summary, keyFacts, fallbackExcerpt = '') {
  const parts = [];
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
function applyAddressStyle(text, userTitle = '用户') {
  const title = String(userTitle || '用户').trim() || '用户';
  let out = String(text || '');
  // 句子开头或标点后的代称
  // 先处理「禁用 TA / 别用用户」这类**在谈论这个称呼本身**的片段，改成中性说法
  out = out.replace(/(?:禁用|禁止|别用|不要用|不用|不再用|别说)\s*(?:TA|ta|Ta|用户|对方)/gu, (m) => m.replace(/(?:TA|ta|Ta|用户|对方)/u, '其它称呼'));
  out = out.replace(/(?:^|[，,。；;：:！!？?\s])(?:TA|ta|Ta)(?=[\s\u4e00-\u9fff，,。；;：:！!？?]|$)/gu, (m) => (m.length > 2 ? m[0] : '') + title);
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
const TYPE_PRIOR = { preference: 0.50, planned: 0.45, relational: 0.42, factual: 0.42, episodic: 0.28, unknown: 0.32 };
function heuristicImportance(atomType, content) {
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
function spreadImportance(list) {
  if (!Array.isArray(list) || !list.length) return list;
  const vals = list.map((a) => Number(a.importance));
  const uniform = (Math.max(...vals) - Math.min(...vals)) < 0.03;
  return list.map((a) => {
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
function shortenAtomContent(text, maxChars = 60, userTitle = '用户') {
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
function formatSenderInfo(message) {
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
  return isBot
    ? `[Bot: ${displayName} | ID: ${senderId} | ${timeStr}]`
    : `[${displayName} | ID: ${senderId} | ${timeStr}]`;
}

/**
 * 消息数组 → 对话文本。超出 maxChars 时保留**最近**的部分（抽取看尾部更新）。
 *
 * @param {Array<Record<string, any>>} messages
 * @param {{maxChars?:number}} [o]
 * @returns {string}
 */
function formatMessages(messages, { maxChars }: any = {}) {
  const lines = [];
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

/** 多个不同发送者 → 视为群聊（DSH 侧没有 AstrBot 的 MessageType，用启发式）。 */
function detectGroupChat(messages) {
  const senders = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    const id = String(message?.sender_id || '').trim();
    if (id) senders.add(id);
    if (senders.size > 1) return true;
  }
  return false;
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

const noopLogger = { debug() {}, info() {}, warn() {}, error() {} };

// ── 可复用的基础设施（类方法与独立函数共用）─────────────────────────

/**
 * 新建一条写入操作日志（表结构同 upstream memory_write_ops）。
 * @returns {number|null} op id（失败返回 null，不影响主流程）
 */
function writeOp(db, {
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
  } catch (e) {
    log.error(`[extract] write_ops 插入失败: ${e.message}`);
    return null;
  }
}

/** 更新写入操作日志；failed 时 retry_count+1（供下轮巡检观察）。 */
function updateOp(db, opId, { status, step, error = null, memoryId = null, payload = null }: any = {}) {
  if (opId === null || opId === undefined) return;
  const now = dbm.nowSec();
  const sets = ['status = ?', 'step = ?', 'error = ?', 'updated_at = ?'];
  const args = [status, step, error, now];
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
  const fixedRoute = {
    provider: String(cfg.llmProvider || '').trim(),
    model: String(cfg.llmModel || '').trim(),
  };
  const serviceRoute = wantSessionRoute ? route : fixedRoute;
  let lastError = null;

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
        try {
          const text = await callViaLlmService({
            llmService,
            route: serviceRoute,
            system,
            user,
            maxTokens: tokenCap,
            temperature: num(temperature, num(cfg.llmTemperature, 0.2)),
            reasoningEffort: cfg.llmReasoningEffort || undefined,
            signal: controller.signal,
            sessionId,
          });
          return parseLooseJson(text);
        } catch (e) {
          const aborted = Boolean(signal && signal.aborted) || controller.signal.aborted || e?.name === 'AbortError';
          if (aborted) throw e;
          const routeLabel = `${serviceRoute.provider}/${serviceRoute.model}`;
          log.warn(`[extract] DSH 模型路由 ${routeLabel} 调用失败，回退到兼容直连：${String(e?.message || e)}`);
          if (typeof onFallback === 'function') {
            try { onFallback({ reason: wantSessionRoute ? 'session-call-failed' : 'fixed-call-failed', route: routeLabel, error: String(e?.message || e).slice(0, 300) }); } catch { /* ignore */ }
          }
        }
      }
      const apiKey = await resolveLlmKey({ llm: client, cfg, credentials });
      const raw = await client.chatJson({
        baseUrl: cfg.llmBaseUrl,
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
      });
      return raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
    } catch (e) {
      lastError = e;
      const aborted = Boolean(signal && signal.aborted) || e?.name === 'AbortError';
      if (aborted) throw e;
      if (attempt >= attempts) break;
      log.warn(`[extract] LLM 调用失败，准备重试 (${attempt}/${attempts - 1}): ${String(e?.message || e)}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(400, 100 * attempt)));
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  throw lastError || new Error('LLM 调用失败');
}

/** 宽松解析模型输出里的 JSON（复用 src/llm.js 的实现，缺失时退回 JSON.parse）。 */
function parseLooseJson(text) {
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
  const messages = [];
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
  const options = {
    ...(call.config || {}),           // 原样用 prepare 的结果，一个字段都不改
    messages,
    purpose: 'livingmemory-extract',
    ...(sessionId ? { sessionId } : {}),
    signal,
  };
  const parts = [];
  let failure = null;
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
  if (typeof embedder === 'function') {
    return async (texts, { signal }: any = {}) => {
      const out = [];
      for (const t of texts) out.push(await embedder(t, { signal }));
      return out;
    };
  }
  const client = llmClient && typeof llmClient.embed === 'function' ? llmClient : llmModule;
  const batchSize = Math.min(64, Math.max(1, num(cfg.embeddingBatch, 16)));
  return async (texts, { signal }: any = {}) => {
    const list = (texts || []).map((t) => String(t ?? ''));
    if (!list.length) return [];
    const resolver = typeof client.resolveKey === 'function' ? client.resolveKey : llmModule.resolveKey;
    const apiKey = await resolver(cfg.embeddingApiKeyRef, credentials);
    if (!apiKey) throw new Error(`缺少 embedding API key（${cfg.embeddingApiKeyRef || 'embeddingApiKeyRef'} 未解析到值）`);
    const out = [];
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
  if (typeof embedder === 'function') return embedder;
  const client = llmClient && typeof llmClient.embed === 'function' ? llmClient : llmModule;
  return async (text, { signal }: any = {}) => {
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
    return vectors[0];
  };
}

/**
 * 给一条记忆写向量（仅 cfg.embedding === 'full'）。失败只记日志，返回 false。
 * @returns {Promise<boolean>} 是否成功写入
 */
async function writeMemoryVector(db, {
  memoryId, text, cfg = {}, embedder = null, llm: llmClient = llmModule, credentials = null, logger, signal = null,
}: any = {}) {
  if (embeddingMode(cfg) !== 'full') return false;
  const log = logger || noopLogger;
  try {
    const getVector = resolveEmbedder({ llm: llmClient, cfg, credentials, embedder });
    const vector = await getVector(text, { signal });
    if (!vector || !vector.length) return false;
    const client = llmClient && typeof llmClient.toBlob === 'function' ? llmClient : llmModule;
    dbm.updateMemory(db, memoryId, { vector: client.toBlob(vector) });
    return true;
  } catch (e) {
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
   */
  constructor({
    db, cfg = {}, logger, credentials = null, llm = null, embedder = null,
    llmService = null, routeResolver = null, diag = null,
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
  _sessionRoute(sessionId) {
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
   * @param {{force?:boolean, signal?:AbortSignal, personaId?:string|null, kind?:'private'|'group'}} [o]
   * @returns {Promise<{skipped:boolean, created:number, merged:number, ids:number[],
   *   messages?:number, atoms?:number, embedded?:number, failed?:boolean, aborted?:boolean,
   *   error?:string, reason?:string, elapsedMs?:number}>}
   */
  async run(sessionId, { force = false, signal, personaId = null, kind }: any = {}) {
    const startedAt = Date.now();
    const sid = String(sessionId || '').trim();
    if (!sid) {
      return { skipped: true, reason: 'missing-session', created: 0, merged: 0, ids: [], embedded: 0 };
    }
    const messages = dbm.pendingMessages(this.db, sid, num(this.cfg.extractMaxMessages, 200));
    if (!messages.length) {
      return { skipped: true, reason: 'no-pending', created: 0, merged: 0, ids: [], messages: 0, embedded: 0 };
    }
    const triggerTurns = Math.max(1, num(this.cfg.extractTriggerTurns, DEFAULT_TRIGGER_TURNS));
    if (!force && messages.length < triggerTurns) {
      return {
        skipped: true,
        reason: 'below-trigger',
        created: 0,
        merged: 0,
        ids: [],
        messages: messages.length,
        triggerTurns,
        embedded: 0,
      };
    }

    const groupChat = kind ? kind === 'group' : detectGroupChat(messages);
    const conversation = formatMessages(messages, { maxChars: num(this.cfg.extractMaxBufferChars, DEFAULT_MAX_BUFFER_CHARS) });
    if (!conversation) {
      // 全是空消息：直接标记以便不再反复占位（无内容可抽）
      dbm.markExtracted(this.db, messages.map((m) => m.id));
      return { skipped: true, reason: 'empty-conversation', created: 0, merged: 0, ids: [], messages: messages.length, embedded: 0 };
    }

    const opId = this._writeOp({
      opType: 'extract',
      status: 'pending',
      step: 'started',
      payload: { sessionId: sid, messages: messages.length, force: Boolean(force), groupChat },
    });

    try {
      const parsed = await this._complete({
        conversation,
        sessionId: sid,
        personaId,
        groupChat,
        source: 'auto',
        signal,
      });
      const persisted = await this._persist({
        parsed, sessionId: sid, personaId, groupChat, source: 'auto', messages, signal,
      });
      // 只有成功落库才推进游标（失败时消息保持未抽取，下一轮重试）
      dbm.markExtracted(this.db, messages.map((m) => m.id));
      this._updateOp(opId, {
        status: 'done',
        step: 'committed',
        payload: { created: persisted.created, merged: persisted.merged, ids: persisted.ids },
      });
      this.logger.info(
        `[extract] session=${sid} 抽取完成：消息 ${messages.length} 条 → 新增 ${persisted.created}，合并 ${persisted.merged}`,
      );
      return {
        skipped: false,
        created: persisted.created,
        merged: persisted.merged,
        ids: persisted.ids,
        messages: messages.length,
        atoms: persisted.atoms,
        embedded: persisted.embedded,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (e) {
      return this._fail(opId, e, { signal, messages, sessionId: sid, startedAt, step: 'llm_call' });
    }
  }

  /**
   * 从一段裸文本抽取记忆（手动记忆 / 外部导入）。不涉及 messages 游标。
   *
   * @param {string} text
   * @param {{sessionId?:string|null, personaId?:string|null, source?:string,
   *          signal?:AbortSignal, kind?:'private'|'group'}} [o]
   */
  async extractText(text, {
    sessionId = null, personaId = null, source = 'manual', signal, kind = 'private',
  }: any = {}) {
    const startedAt = Date.now();
    const content = String(text || '').trim();
    if (!content) return { skipped: true, reason: 'empty-text', created: 0, merged: 0, ids: [], embedded: 0 };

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
        conversation, sessionId, personaId, groupChat: kind === 'group', source, signal,
      });
      const persisted = await this._persist({
        parsed, sessionId, personaId, groupChat: kind === 'group', source, messages: [], signal,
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
    } catch (e) {
      return this._fail(opId, e, { signal, messages: [], sessionId, startedAt, step: 'llm_call' });
    }
  }

  // ── 失败收尾 ───────────────────────────────────────────

  _fail(opId, error, { signal, messages, sessionId, startedAt, step }: any) {
    const aborted = Boolean(signal && signal.aborted) || error?.name === 'AbortError';
    const message = String(error?.message || error || 'unknown error');
    try {
      this._updateOp(opId, {
        status: aborted ? 'aborted' : 'failed',
        step,
        error: message,
        payload: { sessionId, messages: messages.length },
      });
    } catch (e) {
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
      ids: [],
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
  async _complete({ conversation, sessionId, personaId, groupChat, source, signal }: any) {
    const existing = this._recentMemoriesForPrompt(sessionId);
    const { system, user } = prompts.buildExtractionPrompt({
      persona: this.cfg.persona || null,
      userTitle: this.cfg.userTitle || '用户',
      recentTurns: conversation,
      existing,
      kind: groupChat ? 'group' : 'private',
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
      onFallback: (info) => {
        if (typeof this.diag !== 'function') return;
        try { this.diag({ ev: 'llm-fallback', sid: sessionId, ...info }); } catch { /* ignore */ }
      },
    });
    const parsed = normalizeParsedSummary(value, { isGroupChat: groupChat });
    parsed.source = source;
    if (parsed.quality === 'low') {
      this.logger.warn('[extract] 总结质量偏低（low），仍会写入但会打质量标记');
    }
    return parsed;
  }

  /** 作为「已有记忆」提示，避免重复抽取（同 dedupe 提示思路）。 */
  _recentMemoriesForPrompt(sessionId) {
    try {
      const rows = sessionId
        ? this.db.prepare('SELECT content FROM memories WHERE session_id = ? ORDER BY updated_at DESC LIMIT 5').all(sessionId)
        : this.db.prepare('SELECT content FROM memories ORDER BY updated_at DESC LIMIT 5').all();
      return rows.map((row) => String(row.content || '')).filter(Boolean);
    } catch {
      return [];
    }
  }

  // ── 落库 ───────────────────────────────────────────────

  /**
   * 把规范化后的总结拆成原子并写库（含 FTS / 图谱 / 可选向量）。
   * @returns {Promise<{created:number, merged:number, ids:number[], atoms:number, embedded:number}>}
   */
  async _persist({ parsed, sessionId, personaId, groupChat, source, messages = [], signal = null }: any) {
    const atoms = this._atomsFromParsed(parsed, { sessionId, personaId });
    const ids = [];
    let created = 0;
    let merged = 0;
    let embedded = 0;
    const pendingVectors = []; // 循环末尾批量算（见 resolveBatchEmbedder）
    const sourceTurns = Array.isArray(messages) && messages.length
      ? `${messages[0].id}-${messages[messages.length - 1].id}`
      : null;

    for (const [index, item] of atoms.entries()) {
      const duplicate = this._findDuplicate(item, { sessionId });
      if (duplicate) {
        this._mergeInto(duplicate.row, { atom: item, parsed, distance: duplicate.similarity });
        merged += 1;
        ids.push(Number(duplicate.row.id));
        continue;
      }
      // 只放「这条原子自己的」信息；整段 summary/key_facts 不再复制进每条记忆
      //（旧做法让看板里每条都显示同一坨几百字，看起来一模一样且特别长）
      const meta = {
        source,
        atom_index: index,
        atom_type: item.atom_type,
        confidence: item.confidence,
        importance: item.importance,
        entities: graph.dedupePreserveOrder(item.entities || []).slice(0, 8),
        topics: ensureList(parsed.topics).slice(0, 6),
        sentiment: parsed.sentiment,
        interaction_type: parsed.interaction_type || (groupChat ? 'group_chat' : 'private_chat'),
        summary_quality: parsed.quality,
        summary_schema_version: 'v2',
        ...(item.atom_full ? { atom_full: item.atom_full } : {}),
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
      this._writeGraph(memoryId, item, { sessionId, personaId, topics: parsed.topics, participants: parsed.participants });
      // 先把向量攒起来，循环结束后一次批量算（逐条太慢，见 resolveBatchEmbedder 的说明）
      pendingVectors.push({ id: memoryId, content: item.content });
      created += 1;
      ids.push(memoryId);
    }

    embedded = await this._writeVectors(pendingVectors, { signal });

    return { created, merged, ids, atoms: atoms.length, embedded };
  }

  /** 结构化总结 → 原子数组（优先用模型给的 atoms，否则规则分类 key_facts）。 */
  _atomsFromParsed(parsed, { sessionId, personaId }: any) {
    const parentImportance = validateImportance(parsed.importance);
    const topics = ensureList(parsed.topics).slice(0, 6);
    const participants = ensureList(parsed.participants).slice(0, 8);

    const llmAtoms = [];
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
      });
    }

    const maxChars = Math.max(12, Number(this.cfg.atomMaxChars) || 60);
    /** 压短 + 按短文本去重；原文超限的存进 atom_full。 */
    const shrink = (list) => {
      const seen = new Set();
      const out = [];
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
  _findDuplicate(item, { sessionId }: any) {
    const tokens = tokenizeQuery(item.content);
    const ftsQuery = toFtsQuery(tokens);
    if (!ftsQuery) return null;
    let candidates = [];
    try {
      candidates = dbm.searchFts(this.db, ftsQuery, 8);
    } catch (e) {
      this.logger.warn(`[extract] 近重复检索失败，跳过去重: ${e.message}`);
      return null;
    }
    const threshold = clamp01(num(this.cfg.dedupeCosine, 0.92));
    for (const candidate of candidates) {
      const row = dbm.getMemory(this.db, candidate.id);
      if (!row) continue;
      if (row.status === atom.AtomStatus.SUPERSEDED || row.status === atom.AtomStatus.FORGOTTEN) continue;
      if (sessionId && row.session_id && row.session_id !== sessionId) continue;
      const similarity = contentSimilarity(item.content, row);
      if (similarity >= threshold) return { row, similarity };
    }
    return null;
  }

  /** 命中近重复：保留原记忆，强化计数与重要性，并记录合并来源。 */
  _mergeInto(row, { atom: item, parsed, distance }: any) {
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
  _writeGraph(memoryId, item, { sessionId, personaId, topics = [], participants = [] }: any) {
    try {
      const factKey = graph.makeNodeKey('fact', item.content);
      const entities: any[] = [{ type: 'fact', value: item.content, metadata: { atom_type: item.atom_type } }];
      for (const topic of graph.dedupePreserveOrder(topics)) entities.push({ type: 'topic', value: topic });
      for (const person of graph.dedupePreserveOrder(participants)) entities.push({ type: 'person', value: person });

      const relationEdges = [];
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
    } catch (e) {
      this.logger.warn(`[extract] 图谱写入失败（记忆 ${memoryId} 已入库）: ${e.message}`);
    }
  }

  /**
   * 批量写向量：一次抽取产出的 N 条记忆**一次请求**算完（失败退回逐条，保证尽量不丢）。
   * @param {Array<{id:number, content:string}>} items
   * @returns {Promise<number>} 成功写入条数
   */
  async _writeVectors(items, { signal }: any = {}) {
    if (embeddingMode(this.cfg) !== 'full' || !items || !items.length) return 0;
    const client = this.llm && typeof this.llm.toBlob === 'function' ? this.llm : llmModule;
    try {
      const batch = resolveBatchEmbedder({
        llm: this.llm, cfg: this.cfg, credentials: this.credentials, embedder: this.embedder,
      });
      const vectors = await batch(items.map((x) => x.content), { signal });
      let ok = 0;
      for (let i = 0; i < items.length; i += 1) {
        const v = vectors[i];
        if (!v || !v.length) continue;
        dbm.updateMemory(this.db, items[i].id, { vector: client.toBlob(v) });
        ok += 1;
      }
      return ok;
    } catch (e) {
      this.logger.warn(`[extract] 批量向量失败（${items.length} 条），退回逐条：${e.message}`);
      let ok = 0;
      for (const it of items) {
        if (await this._writeVector(it.id, it.content, { signal })) ok += 1;
      }
      return ok;
    }
  }

  /** 可选向量写入（cfg.embedding === 'full'）；失败只记日志，不影响记忆落库。 */
  async _writeVector(memoryId, text, { signal }: any = {}) {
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
  _writeOp(opts) {
    return writeOp(this.db, { ...opts, logger: this.logger });
  }

  /** 更新写入操作日志；失败时 retry_count+1（供下轮巡检观察）。 */
  _updateOp(opId, patch) {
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
function contentSimilarity(content, row) {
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
function relatedContextFor(db, row, limit = 4) {
  try {
    const rows = row.session_id
      ? db.prepare('SELECT content FROM memories WHERE session_id = ? AND id <> ? ORDER BY updated_at DESC LIMIT ?')
        .all(row.session_id, Number(row.id), limit)
      : db.prepare('SELECT content FROM memories WHERE id <> ? ORDER BY updated_at DESC LIMIT ?')
        .all(Number(row.id), limit);
    return rows.map((item) => String(item.content || '')).filter(Boolean);
  } catch {
    return [];
  }
}

/** 词面近邻记忆（FTS），让模型知道库里已有什么，避免重写后与他人重复。 */
function similarMemoriesFor(db, row, limit = 3) {
  try {
    const ftsQuery = toFtsQuery(tokenizeQuery(row.content || ''));
    if (!ftsQuery) return [];
    const out = [];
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
function validateResummarizeResult(value, row) {
  const payload = Array.isArray(value) ? value[0] : value;
  let content = '';
  let rawImportance;
  let rawAtomType;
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
  const fail = (message, step = 'llm_call') => {
    try {
      updateOp(db, opId, { status: 'failed', step, error: message, payload: { memoryId: id } });
    } catch (e) {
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

  let value;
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
  } catch (e) {
    return fail(String(e?.message || e || 'LLM 调用失败'));
  }

  let result;
  try {
    result = validateResummarizeResult(value, row);
  } catch (e) {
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
    } catch (e) {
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
  const meta = {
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
  } catch (e) {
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
  } catch (e) {
    log.warn(`[resummarize] 记忆 ${id} 图谱重建失败: ${e.message}`);
  }

  try {
    updateOp(db, opId, {
      status: 'done',
      step: 'committed',
      payload: { memoryId: id, changed: true, embedded, atom_type: result.atom_type },
    });
  } catch (e) {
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
  validateImportance,
  validateSentiment,
  validateResummarizeResult,
  buildRichContent,
  formatMessages,
  formatSenderInfo,
  detectGroupChat,
  contentSimilarity,
  embeddingMode,
  // 可复用的基础设施（其它模块/测试也可以直接用）
  writeOp,
  updateOp,
  resolveLlmKey,
  callLlmJson,
  resolveEmbedder,
  writeMemoryVector,
  relatedContextFor,
  similarMemoriesFor,
};
