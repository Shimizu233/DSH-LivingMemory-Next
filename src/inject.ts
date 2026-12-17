'use strict';
/**
 * 召回注入块（移植 upstream core/utils/injection_adapter.py + prompts/memory_injection_*.txt）。
 * 负责：把召回命中的原子排成给模型看的文本块、按 token 预算裁剪、去重最近几轮已注入过的条目。
 */

const { estimateTokens } = require('./llm');
const { normalizeTimestampSeconds } = require('./time');

const HEADER = '<RAG-Faiss-Memory>'; // 与上游 core/base/constants.py 保持一致
const FOOTER = '</RAG-Faiss-Memory>';

const DEFAULT_FOLLOWUP_TTL_SEC = 300;
const DEFAULT_FOLLOWUP_MAX_CHARS = 24;

const TYPE_LABEL: any = {
  fact: '事实',
  factual: '事实',
  preference: '偏好',
  relational: '关系',
  planned: '计划',
  episodic: '经历',
  unknown: '其他',
};

/** 召回命中里可能出现的记忆字段（有的调用方把 memory 包一层，有的直接平铺）。 */
type RecallMemory = {
  id?: number | string;
  content?: string;
  atom_type?: string;
  updated_at?: number | null;
  created_at?: number | null;
};

/** 一条召回命中：`{memory, score}` 形态或裸记忆对象本身。 */
type RecallHit = RecallMemory & { memory?: RecallMemory; score?: number };

/**
 * @param {ReadonlyArray<RecallHit>} hits
 * @param {{tokenBudget?:number, nowSec?:number, header?:string, footer?:string}} [opts]
 * @returns {{text:string, used:number, chars:number}}
 */
function formatRecallBlock(
  hits: ReadonlyArray<RecallHit>,
  opts: { tokenBudget?: number; nowSec?: number; header?: string; footer?: string } = {},
) {
  const budget = Math.max(120, Number(opts.tokenBudget ?? 1200));
  if (!Array.isArray(hits) || hits.length === 0) return { text: '', used: 0, chars: 0 };
  const header = opts.header || HEADER;
  const footer = opts.footer || FOOTER;
  const lines: any = [
    header,
    '以下是本机长期记忆里与当前话题相关的条目（历史沉淀，可能有过时；与当前对话冲突时以当前对话为准）：',
  ];
  let used = estimateTokens(header + footer) + estimateTokens(lines[1]);
  let count = 0;
  for (const hit of hits) {
    /** @type {RecallMemory} */
    const m = hit.memory || hit;
    if (!m || !m.content) continue;
    const label = TYPE_LABEL[m.atom_type] || TYPE_LABEL[m.atom_type?.toLowerCase?.()] || '记忆';
    const age = ageLabel(m.updated_at || m.created_at, opts.nowSec);
    const line = `- [${label}${age ? ' · ' + age : ''}#${m.id}] ${clip(singleLine(m.content), 320)}`;
    const cost = estimateTokens(line);
    if (used + cost > budget) break;
    lines.push(line);
    used += cost;
    count++;
  }
  if (count === 0) return { text: '', used: 0, chars: 0 };
  lines.push(footer);
  const text = lines.join('\n');
  return { text, used, chars: text.length };
}

function singleLine(s: any) {
  return String(s).replace(/\s+/g, ' ').trim();
}

function clip(s: any, n: any) {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function ageLabel(tsSec: any, nowSec: any) {
  const now = normalizeTimestampSeconds(nowSec) ?? Date.now() / 1000;
  const t = normalizeTimestampSeconds(tsSec);
  if (t === null) return '';
  const days = Math.max(0, (now - t) / 86400);
  if (days < 1) return '今天';
  if (days < 2) return '昨天';
  if (days < 30) return `${Math.round(days)}天前`;
  if (days < 365) return `${Math.round(days / 30)}个月前`;
  return `${Math.round(days / 365)}年前`;
}

/**
 * 最近的注入去重表：同一会话在 N 轮内已注入过的 id 不再重复注入。
 */
class InjectLedger {
  /** 保留的轮次数上限。 */
  maxTurns: number;

  /** sid -> [{turn, ids:Set}] */
  bySession: Map<string, Array<{ turn: number; ids: Set<number> }>>;

  constructor(maxTurns: any = 3) {
    this.maxTurns = Math.max(1, maxTurns);
    this.bySession = new Map(); // sid -> [{turn, ids:Set}]
  }

  /** @returns {Set<number>} 该会话最近 N 轮注入过的 id */
  recentIds(sid: string): Set<number> {
    const rows = this.bySession.get(sid) || [];
    const out = new Set<number>();
    for (const r of rows) for (const id of r.ids) out.add(id);
    return out;
  }

  record(sid: string, turn: number, ids: Iterable<number>): void {
    const rows = this.bySession.get(sid) || [];
    rows.push({ turn, ids: new Set(ids) });
    while (rows.length > this.maxTurns) rows.shift();
    this.bySession.set(sid, rows);
  }

  clear(sid: string): void {
    this.bySession.delete(sid);
  }
}

/**
 * 从 Agent 的 messages 里挑出「本步新增的真实用户输入」，跳过插件注入的上下文。
 * @param {Array<object>} messages
 */
function pickUserInputs(messages: any) {
  return pickUserInputDetails(messages).map((item: any) => item.text);
}

/** 仅取显式标识字段；显示名不是稳定身份，缺失时返回 null，绝不补默认 sender。 */
function normalizedId(value: any): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s || null;
}

function firstExplicitId(...values: any[]): string | null {
  for (const value of values) {
    const id = normalizedId(value);
    if (id !== null) return id;
  }
  return null;
}

function parsedMetadata(value: any): any {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 读取消息自带的显式 sender id；不考虑 sender_name / 显示名之类的弱身份。 */
function senderIdOfMessage(msg: any): string | null {
  const meta = parsedMetadata(msg?.metadata);
  const sender = msg?.sender;
  const sourceSender = msg?.source?.sender;
  return firstExplicitId(
    msg?.sender_id,
    msg?.senderId,
    typeof sender === 'string' ? sender : sender?.id,
    msg?.source?.sender_id,
    msg?.source?.senderId,
    typeof sourceSender === 'string' ? sourceSender : sourceSender?.id,
    meta?.sender_id,
    meta?.senderId,
    typeof meta?.sender === 'string' ? meta.sender : meta?.sender?.id,
  );
}

/** 每一条真实用户输入的文本与显式 sender（与 pickUserInputs 用同一筛选口径）。 */
function pickUserInputDetails(messages: any): Array<{ text: string; senderId: string | null }> {
  const out: Array<{ text: string; senderId: string | null }> = [];
  for (const msg of messages || []) {
    if (!msg || msg.role !== 'user') continue;
    const src = msg.source || {};
    const kind = String(src.kind || 'user');
    if (kind !== 'user') continue; // 插件注入 / system-prompt 之类不算
    const text = textOf(msg);
    if (text.trim()) out.push({ text: text.trim(), senderId: senderIdOfMessage(msg) });
  }
  return out;
}

/** 只从调用上下文里的显式 persona id 字段取值；cfg.persona 是提示词，不能当身份。 */
function personaIdOf({ payload, session, cfg }: any = {}): string | null {
  const sess = session ?? payload?.agent?.session;
  const sessMeta = parsedMetadata(sess?.metadata);
  const agentMeta = parsedMetadata(payload?.agent?.metadata ?? payload?.agent?.session?.metadata);
  return firstExplicitId(
    payload?.personaId,
    payload?.persona_id,
    payload?.agent?.personaId,
    payload?.agent?.persona_id,
    sess?.personaId,
    sess?.persona_id,
    sessMeta?.personaId,
    sessMeta?.persona_id,
    agentMeta?.personaId,
    agentMeta?.persona_id,
    cfg?.personaId,
    cfg?.persona_id,
  );
}

type CarryIdentity = Readonly<{
  key: string;
  sessionId: string;
  personaId: string | null;
  senderId: string | null;
}>;

/**
 * 构造本轮携带身份键：session 必填，persona/sender 有显式值才纳入。
 * 缺失字段保留 null；不用占位符伪装成某个具体用户。JSON 数组避免分隔符歧义。
 */
function carryIdentityOf(input: any = {}): CarryIdentity | null {
  const sessionId = normalizedId(input?.sessionId);
  if (!sessionId) return null;
  const personaId = normalizedId(input?.personaId);
  const senderId = normalizedId(input?.senderId);
  return Object.freeze({
    key: JSON.stringify(['lm-recall-carry-v1', sessionId, personaId, senderId]),
    sessionId,
    personaId,
    senderId,
  });
}

function boolOption(raw: any, fallback: boolean): boolean {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function nonNegativeOption(raw: any, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 直接读 cfg 的四项默认值之三；schema/env 接线由宿主配置层补齐。 */
function followupCarrySettings(cfg: any = {}) {
  return {
    enabled: boolOption(cfg?.recallFollowupCarry, false),
    ttlSec: nonNegativeOption(cfg?.recallFollowupTtlSec, DEFAULT_FOLLOWUP_TTL_SEC),
    maxChars: Math.floor(nonNegativeOption(cfg?.recallFollowupMaxChars, DEFAULT_FOLLOWUP_MAX_CHARS)),
  };
}

// 纯情绪/礼貌短句本身不构成追问；即使尾巴带“呢/吗”也不携带。
const PHATIC_SHORT_RE = /^(?:那)?(?:你好|您好|嗨|哈喽|早|早安|早上好|午安|晚上好|晚安|在吗|在不在|在么|在|谢谢|谢啦|多谢|感谢|好的|好吧|好哒|好啦|好|行|可以|嗯+|哦+|噢+|啊+|哈+|呵+|嘿+|hi|hello|hey|收到|明白|知道了|我知道了|懂了|没事|没问题|辛苦了|拜拜|再见|bye|爱你|想你|抱抱|亲亲|摸摸|贴贴|草|666|6|是|对|我在)(?:呢|吗|嘛|吧|呀|啊|啦|哦|嗯|~|～|!|！|。|\.|…|\?|？)*$/iu;

// 需要前文兜底的短追问语言特征：指代开头“那”、句末“呢”，以及省略主语的疑问焦点。
const FOLLOWUP_CUE_RE = /(?:多少钱|多少|什么时候|啥时候|为什么|为啥|怎么办|怎么样|怎么|怎样|如何|多久|多大|多长|多远|多高|多快|多重|几岁|几个|几种|几点|几天|几年|几次|哪位|哪个|哪些|哪里|哪儿|哪种|哪款|哪天|哪年|哪边|哪家|哪本|哪件|哪条|哪块|哪部|哪首|哪次|谁|什么|是不是|有没有|能不能|可不可以|会不会|要不要|行不行|好不好|对不对|值不值|贵不贵|远不远|大不大|小不小|多不多|少不少|长不长|重不重|难不难|累不累|饿不饿|困不困)/u;
const FOLLOWUP_DEICTIC_RE = /^那/u;
const FOLLOWUP_PARTICLE_RE = /(?:呢|呐)[~～!！。.…？?\s]*$/u;

/**
 * 短追问判定（纯函数）：不超过 maxChars 个码点，且具备追问/省略疑问特征。
 * 排除纯寒暄和短陈述；没有特征词的任意短聊天不会触发携带。
 */
function isFollowupText(text: any, maxChars: any = DEFAULT_FOLLOWUP_MAX_CHARS): boolean {
  const limit = Math.floor(nonNegativeOption(maxChars, DEFAULT_FOLLOWUP_MAX_CHARS));
  if (limit <= 0) return false;
  const norm = String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return false;
  if ([...norm].length > limit) return false;
  if (PHATIC_SHORT_RE.test(norm)) return false;
  return FOLLOWUP_DEICTIC_RE.test(norm)
    || FOLLOWUP_PARTICLE_RE.test(norm)
    || FOLLOWUP_CUE_RE.test(norm);
}

type FollowupAnchorRecord = Readonly<{
  identity: CarryIdentity;
  memoryId: number;
  storedAtSec: number;
}>;

/**
 * 内存态短追问锚点：每条身份键至多一份，consume 无论命中与否都先删除（单次消费），
 * 不落 SQLite、不刷新 TTL；只由调用方在“普通召回”结束后 remember 新锚点。
 */
class FollowupCarry {
  anchors: Map<string, FollowupAnchorRecord>;

  constructor() {
    this.anchors = new Map();
  }

  get size(): number {
    return this.anchors.size;
  }

  remember(identity: CarryIdentity | null, memoryId: any, nowSec: any = Date.now() / 1000): boolean {
    const id = Number(memoryId);
    const now = Number(nowSec);
    if (!identity || typeof identity.key !== 'string' || !identity.sessionId) return false;
    if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(now)) return false;
    this.anchors.set(identity.key, Object.freeze({ identity, memoryId: id, storedAtSec: now }));
    return true;
  }

  /** 查看而不消费（诊断/测试用）。 */
  peek(identity: CarryIdentity | null): FollowupAnchorRecord | null {
    if (!identity || typeof identity.key !== 'string') return null;
    return this.anchors.get(identity.key) || null;
  }

  consume(identity: CarryIdentity | null, {
    ttlSec = DEFAULT_FOLLOWUP_TTL_SEC,
    nowSec = Date.now() / 1000,
  }: any = {}): FollowupAnchorRecord | null {
    if (!identity || typeof identity.key !== 'string') return null;
    const record = this.anchors.get(identity.key);
    if (!record) return null;
    this.anchors.delete(identity.key);
    const now = Number(nowSec);
    const ttl = Number(ttlSec);
    if (!Number.isFinite(now) || !Number.isFinite(ttl) || ttl <= 0) return null;
    const age = now - record.storedAtSec;
    if (age < 0 || age >= ttl) return null;
    return record;
  }

  clear(identity: CarryIdentity | null): void {
    if (identity && typeof identity.key === 'string') this.anchors.delete(identity.key);
  }

  /** 会话被 disabled / 身份不确定时，清掉该会话所有 persona/sender 变体。 */
  clearSession(sessionId: any): void {
    const sid = normalizedId(sessionId);
    if (!sid) return;
    for (const [key, record] of this.anchors) {
      if (record.identity.sessionId === sid) this.anchors.delete(key);
    }
  }

  /** 只保留当前身份键：同会话换了 persona/sender 时，旧身份的锚点不能跨轮存活。 */
  clearSessionExcept(identity: CarryIdentity | null): void {
    if (!identity || typeof identity.key !== 'string') return;
    for (const [key, record] of this.anchors) {
      if (record.identity.sessionId === identity.sessionId && key !== identity.key) this.anchors.delete(key);
    }
  }

  clearAll(): void {
    this.anchors.clear();
  }
}

/** 提取消息的纯文本（兼容 content 为字符串或 block 数组）。 */
function textOf(msg: any) {
  const c = msg?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((b: any) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** 构造一条 DSH user 消息（优先用官方 createUserMessage，退化为普通对象）。 */
let createUserMessage: any = null;
try {
  // eslint-disable-next-line global-require
  ({ createUserMessage } = require('@deepseek-ai/dsh-llm'));
} catch {
  createUserMessage = null;
}

function makeContextMessage(text: any, source: any) {
  const content: any = [{ type: 'text', text }];
  const src: any = { kind: source?.kind || 'livingmemory', form: source?.form || 'recall' };
  if (createUserMessage) {
    try { return createUserMessage({ content, source: src }); } catch { /* fall through */ }
  }
  return {
    id: `lm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    role: 'user',
    content,
    source: src,
  };
}

module.exports = {
  HEADER,
  FOOTER,
  DEFAULT_FOLLOWUP_TTL_SEC,
  DEFAULT_FOLLOWUP_MAX_CHARS,
  formatRecallBlock,
  InjectLedger,
  FollowupCarry,
  pickUserInputs,
  pickUserInputDetails,
  senderIdOfMessage,
  personaIdOf,
  carryIdentityOf,
  followupCarrySettings,
  isFollowupText,
  textOf,
  makeContextMessage,
  ageLabel,
};
