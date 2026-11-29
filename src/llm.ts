'use strict';
/**
 * LLM / Embedding 客户端（OpenAI 兼容）。
 *
 * 上游通过 AstrBot 的 provider 抽象调用模型（4 个调用点）。DSH 里没有这层，
 * 所以这里直接走 /chat/completions 与 /embeddings，密钥从 DSH 凭据管理器解析
 * （ctx.credentials.resolve(ref)），解析不到再退回环境变量。
 */

const DEFAULT_TIMEOUT = 120000;

class LlmError extends Error {
  /** 机器可读的错误码。 */
  code: string;

  /** HTTP 状态码（仅 HTTP 层错误有）。 */
  status?: number;

  /** 响应正文片段或形状错误的 JSON 摘要。 */
  body?: string;

  constructor(message: string, { code = 'llm_error', status, body }: { code?: string; status?: number; body?: string } = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

/**
 * 解析 API key：凭据管理器 → 环境变量 → 本机 secrets.json。
 * @param {string} [ref] - 凭据引用名（如 DEEPSEEK_API_KEY）；空则回退 LM_LLM_API_KEY。
 * @param {{ resolve?: (ref: string) => unknown|Promise<unknown> }|null} [credentials] - DSH ctx.credentials
 * @param {{ dataDir?: string }} [opts] - secrets.json 所在数据目录
 */
async function resolveKey(
  ref: string,
  credentials: { resolve?: (ref: string) => unknown | Promise<unknown> } | null | undefined,
  opts: { dataDir?: string } = {},
): Promise<string> {
  if (credentials && typeof credentials.resolve === 'function' && ref) {
    try {
      const v = await credentials.resolve(ref);
      if (v) {
        if (typeof v === 'string') return v;
        // 凭据解析结果可能是 {value} 或 {secret} 两种形状，取第一个非空值
        const rec = v as { value?: unknown; secret?: unknown };
        return String(rec.value || rec.secret || '');
      }
    } catch { /* fall through */ }
  }
  if (ref && process.env[ref]) return process.env[ref];
  // 本机密钥文件（tools/set-keys.cjs 写入，不进 git）
  try {
    const dataDir = opts.dataDir || require('node:path').join(require('node:os').homedir(), '.dsh', 'dsh-livingmemory');
    const { readSecrets } = require('./secrets');
    const secrets = readSecrets(dataDir);
    if (ref && secrets[ref]) return secrets[ref];
    if (!ref) return secrets.LM_LLM_API_KEY || '';
  } catch { /* ignore */ }
  return process.env.LM_LLM_API_KEY || process.env.LM_EMBED_KEY || '';
}

/**
 * POST 一个 JSON 请求体并按 JSON 解析响应。
 * @param {string} url
 * @param {unknown} body - 会被 JSON.stringify
 * @param {{apiKey?:string, timeoutMs?:number, signal?:AbortSignal}} [opts]
 * @returns {Promise<any>} 解析后的响应体（形状由调用方各自校验）
 */
async function postJson(
  url: string,
  body: unknown,
  { apiKey, timeoutMs = DEFAULT_TIMEOUT, signal }: { apiKey?: string; timeoutMs?: number; signal?: AbortSignal } = {},
) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => ac.abort(signal?.reason);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new LlmError(`HTTP ${res.status}: ${text.slice(0, 400)}`, { code: 'http_error', status: res.status, body: text });
    try { return JSON.parse(text); } catch { throw new LlmError('响应不是合法 JSON', { code: 'bad_json', body: text.slice(0, 400) }); }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 一次 chat completion。
 * @param {object} o
 * @param {string} o.baseUrl - 例如 https://api.deepseek.com/v1
 * @param {string} o.model
 * @param {string} o.apiKey
 * @param {Array<{role:string,content:string}>} o.messages
 */
async function chat({ baseUrl, model, apiKey, messages, temperature = 0.2, maxTokens = 4096, extraBody = null, timeoutMs, signal }) {
  const url = joinUrl(baseUrl, '/chat/completions');
  // extraBody 原样合并（放在前面，保证 model/messages/max_tokens 这些核心字段不被意外覆盖）；
  // 典型用途：部分 OpenAI 兼容端点的 `enable_thinking: false`。
  const payload = await postJson(url, {
    ...(extraBody && typeof extraBody === 'object' ? extraBody : {}),
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  }, { apiKey, timeoutMs, signal });
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new LlmError('响应缺少 choices[0].message.content', { code: 'bad_shape', body: JSON.stringify(payload).slice(0, 400) });
  return { content, usage: payload.usage || null, raw: payload };
}

/** 带重试的 chat（指数退避，最多 3 次）。 */
async function chatRetry(opts, { retries = 2 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try { return await chat(opts); } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) throw e;
      if (i === retries) break;
      await sleep(400 * 2 ** i + Math.random() * 200, opts.signal);
    }
  }
  throw lastErr;
}

/** 要求模型输出 JSON：剥离 ```json 围栏并取第一个平衡对象。 */
async function chatJson(opts) {
  const { content, usage } = await chatRetry(opts);
  return { value: parseJsonLoose(content), content, usage };
}

function parseJsonLoose(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : s;
  try { return JSON.parse(body); } catch { /* continue */ }
  const start = body.search(/[[{]/);
  if (start < 0) throw new LlmError('模型输出不含 JSON', { code: 'no_json', body: body.slice(0, 400) });
  const open = body[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        const slice = body.slice(start, i + 1);
        try { return JSON.parse(slice); } catch { break; }
      }
    }
  }
  throw new LlmError('JSON 解析失败', { code: 'bad_json', body: body.slice(0, 400) });
}

/** 批量 embedding；返回 number[][]（Float32 化见 toBlob）。 */
async function embed({ baseUrl, model, apiKey, input, timeoutMs, signal }) {
  const url = joinUrl(baseUrl, '/embeddings');
  const payload = await postJson(url, { model, input }, { apiKey, timeoutMs, signal });
  const data = payload?.data;
  if (!Array.isArray(data)) throw new LlmError('embedding 响应缺少 data', { code: 'bad_shape' });
  return data.map((d) => d.embedding);
}

/**
 * 重排序：SiliconFlow / Cohere 风格 `POST {base}/rerank`。
 * @param {object} o
 * @param {string} o.baseUrl - 例如 https://api.siliconflow.cn/v1
 * @param {string} o.model - 例如 BAAI/bge-reranker-v2-m3
 * @param {string} o.apiKey
 * @param {string} o.query
 * @param {string[]} o.documents
 * @param {number} [o.topN]
 * @returns {Promise<Array<{index:number, score:number}>>} score 为 0..1 的相关度
 */
async function rerank({ baseUrl, model, apiKey, query, documents, topN = 20, timeoutMs, signal }) {
  if (!Array.isArray(documents) || documents.length === 0) return [];
  const url = joinUrl(baseUrl, '/rerank');
  const payload = await postJson(url, {
    model,
    query,
    documents,
    top_n: Math.max(1, Math.min(Number(topN) || documents.length, documents.length)),
    return_documents: false,
  }, { apiKey, timeoutMs, signal });
  const results = payload?.results;
  if (!Array.isArray(results)) throw new LlmError('rerank 响应缺少 results', { code: 'bad_shape', body: JSON.stringify(payload).slice(0, 400) });
  return results
    .map((r) => ({ index: Number(r.index), score: clamp01(Number(r.relevance_score ?? r.score ?? 0)) }))
    .filter((r) => Number.isFinite(r.index));
}

function clamp01(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function toBlob(vec) {
  const f = Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

function fromBlob(blob) {
  if (!blob) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function joinUrl(base, suffix) {
  const b = String(base || '').replace(/\/+$/, '');
  return b + (suffix.startsWith('/') ? suffix : '/' + suffix);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
  });
}

function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk * 1.05 + rest / 3.6);
}

module.exports = {
  LlmError, chat, chatRetry, chatJson, parseJsonLoose, embed, rerank,
  toBlob, fromBlob, cosine, estimateTokens, resolveKey, joinUrl,
};
