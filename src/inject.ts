'use strict';
/**
 * 召回注入块（移植 upstream core/utils/injection_adapter.py + prompts/memory_injection_*.txt）。
 * 负责：把召回命中的原子排成给模型看的文本块、按 token 预算裁剪、去重最近几轮已注入过的条目。
 */

const { estimateTokens } = require('./llm');
const { normalizeTimestampSeconds } = require('./time');

const HEADER = '<RAG-Faiss-Memory>'; // 与上游 core/base/constants.py 保持一致
const FOOTER = '</RAG-Faiss-Memory>';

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
  const out: any = [];
  for (const msg of messages || []) {
    if (!msg || msg.role !== 'user') continue;
    const src = msg.source || {};
    const kind = String(src.kind || 'user');
    if (kind !== 'user') continue; // 插件注入 / system-prompt 之类不算
    const text = textOf(msg);
    if (text.trim()) out.push(text.trim());
  }
  return out;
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
  formatRecallBlock,
  InjectLedger,
  pickUserInputs,
  textOf,
  makeContextMessage,
  ageLabel,
};
