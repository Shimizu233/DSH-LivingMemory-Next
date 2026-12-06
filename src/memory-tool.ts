'use strict';
/** memory 工具的显式输出；与自动注入的 RAG 块刻意分开。 */

const { ageLabel } = require('./inject');

const TYPE_LABEL: Record<string, string> = {
  fact: '事实',
  factual: '事实',
  preference: '偏好',
  relational: '关系',
  planned: '计划',
  episodic: '经历',
  unknown: '其他',
};

function oneLine(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clipped(value: unknown, max = 500): string {
  const text = oneLine(value);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function decimal(value: unknown, digits: number): string {
  if (value === null || value === undefined || value === '') return '-';
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(digits) : '-';
}

/**
 * 显式 search 不使用 token 预算砍尾部：limit 内的每条都显示，超长正文以可见省略号截断。
 * 分数与六路信号进入文本，模型不再只能看到 RAG 包装后的正文。
 */
export function formatMemorySearchResults({ query, hits, elapsedMs = 0 }: any): string {
  const list = Array.isArray(hits) ? hits : [];
  const elapsed = Math.max(0, Math.round(Number(elapsedMs) || 0));
  const lines: string[] = [
    '记忆检索结果（action=search）',
    `查询：${JSON.stringify(oneLine(query))} · 返回 ${list.length} 条 · 耗时 ${elapsed}ms`,
  ];
  if (!list.length) {
    lines.push('没有命中。');
    return lines.join('\n');
  }

  list.forEach((hit: any, index: number) => {
    const memory = hit?.memory || {};
    const id = hit?.id ?? memory?.id;
    const rawType = String(memory?.atom_type || 'unknown').toLowerCase();
    const type = TYPE_LABEL[rawType] || TYPE_LABEL.unknown;
    const age = ageLabel(memory?.updated_at || memory?.created_at, Date.now() / 1000);
    const signals = hit?.signals || {};
    lines.push(`${index + 1}. [${type}${age ? ` · ${age}` : ''}#${id}] ${clipped(memory?.content)}`);
    lines.push(
      `   score=${decimal(hit?.score, 4)}`
      + ` · fts=${decimal(signals.fts, 3)}`
      + ` · vector=${decimal(signals.vector, 3)}`
      + ` · graph=${decimal(signals.graph, 3)}`
      + ` · ppr=${decimal(signals.ppr, 3)}`
      + ` · decay=${decimal(signals.decay, 3)}`
      + ` · weight=${decimal(signals.weight, 3)}`
      + ` · rerank=${decimal(signals.rerank, 3)}`,
    );
  });
  return lines.join('\n');
}

/** 业务拒绝不是工具异常，但错误码必须同时进入结构化结果与模型可见文本。 */
export function memoryFailure(action: string, errorCode: string, message: string) {
  return {
    ok: false,
    action,
    errorCode,
    error: { code: errorCode, message },
    text: `[${errorCode}] ${message}`,
  };
}
