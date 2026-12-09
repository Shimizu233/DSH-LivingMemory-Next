'use strict';
/**
 * LLM / Embedding 客户端（OpenAI 兼容）。
 *
 * 上游通过 AstrBot 的 provider 抽象调用模型（4 个调用点）。DSH 里没有这层，
 * 所以这里直接走 /chat/completions 与 /embeddings，密钥从 DSH 凭据管理器解析
 * （ctx.credentials.resolve(ref)），解析不到再退回环境变量。
 */

const DEFAULT_TIMEOUT = 120000;
/** 没配置任何端点时的兜底（与 src/config.ts 的 llmBaseUrl 默认值一致）。 */
const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';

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
 * 只有临时故障值得再次付费调用。解析、参数、鉴权与用户取消都必须立即终止。
 * 无结构化 status 的宿主/网络错误只按明确的 timeout 与网络签名识别，避免盲目重试。
 */
function classifyLlmError(error: any): 'abort' | 'transient' | 'permanent' {
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || error || '');
  if (error?.name === 'AbortError' || ['abort', 'aborted', 'abort_error'].includes(code)) return 'abort';
  const status = Number(error?.status ?? error?.statusCode);
  if (Number.isFinite(status) && status >= 400) {
    return status === 408 || status === 429 || status >= 500 ? 'transient' : 'permanent';
  }
  if (['bad_json', 'no_json', 'bad_shape', 'invalid_request', 'authentication', 'permission_denied'].includes(code)) return 'permanent';
  if (['timeout', 'timed_out', 'network_error', 'connection_error', 'econnreset', 'econnrefused', 'enotfound', 'etimedout', 'eai_again', 'epipe', 'und_err_connect_timeout'].includes(code)) return 'transient';
  if (/timeout|timed out|fetch failed|network|socket hang up|connection (?:reset|refused|closed)|econnreset|econnrefused|enotfound|etimedout|eai_again/i.test(message)) return 'transient';
  if (/HTTP\s*(?:408|429|5\d\d)\b/i.test(message)) return 'transient';
  return 'permanent';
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
  } catch (error: any) {
    // postJson 自己的超时与调用方主动取消必须区分：前者可重试，后者绝不能再请求。
    if (ac.signal.aborted && !signal?.aborted) {
      const reason = ac.signal.reason;
      if (String(reason?.message || reason).toLowerCase() === 'timeout') {
        throw new LlmError(`请求超时（${timeoutMs}ms）`, { code: 'timeout' });
      }
    }
    throw error;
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
async function chat({ baseUrl, model, apiKey, messages, temperature = 0.2, maxTokens = 4096, extraBody = null, timeoutMs, signal }: any) {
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

/**
 * 把「一个地址」或「地址数组」规范成去重、去空、带 /v1 兜底的候选列表。
 *
 * O19 兼容直连的备用端点：主地址排第一，其余按配置顺序作为回退候选。
 * 这里只做**地址**层面的整理，不涉及密钥与路由决策 —— 主 DSH 路由仍由
 * extract.callLlmJson 决定，只有它回退到兼容直连时才会用到这份列表。
 *
 * @param {string|string[]|null|undefined} value
 * @returns {string[]} 至少返回一项（没有配置时返回 [DEFAULT_BASE_URL]）
 */
function endpointList(value: any) {
  const raw = Array.isArray(value) ? value : [value];
  const out: any = [];
  for (const item of raw) {
    const url = String(item ?? '').trim();
    if (!url) continue;
    // 去掉末尾斜杠，避免 /v1//chat/completions 这类双斜杠
    const normalized = url.replace(/\/+$/, '');
    if (!out.includes(normalized)) out.push(normalized);
  }
  if (!out.length) out.push(DEFAULT_BASE_URL);
  return out;
}

/**
 * 带端点回退的 chat 重试。
 *
 * 行为（O19）：
 *   - `baseUrls` 可以是一个地址或地址数组；瞬态故障默认每端点最多尝试 2 次。
 *   - 400/401/403/404、JSON/形状错误与 abort 不重试，也不切换端点。
 *   - 端点之间的切换**立即执行**（不发退避等待），因为换端点本身就是一次重试；
 *     同一端点内的重试才做指数退避。
 *   - 中途被 abort 就立刻抛出，不会继续试后面的端点。
 *   - `onEndpointFail` 可选回调，供上层记录「哪个端点挂了」，便于诊断。
 *
 * 兼容性：不传 `baseUrls` 时行为与旧版完全一致（单端点 + 指数退避）。
 *
 * @param {object} opts - 透传给 chat 的参数；其中 baseUrl 会被逐个替换
 * @param {{retries?:number, onEndpointFail?:(info:{baseUrl:string, error:Error})=>void}} [config]
 */
async function chatRetry(opts: any, { retries = 1, onEndpointFail = null }: { retries?: number; onEndpointFail?: ((info: { baseUrl: string; error: Error }) => void) | null } = {}) {
  const { baseUrls: _ignoredUrls, retries: _ignoredRetries, onEndpointFail: _ignoredHook, ...requestOpts } = opts || {};
  const endpoints = endpointList((opts as any)?.baseUrls ?? (opts as any)?.baseUrl);
  let lastErr: any;
  for (const [endpointIndex, baseUrl] of endpoints.entries()) {
    for (let i = 0; i <= retries; i++) {
      try {
        // 只透传 chat 认识的请求字段：baseUrls / retries 这类控制项绝不能进响应体
        return await chat({ ...requestOpts, baseUrl });
      } catch (e: any) {
        lastErr = e;
        if (opts?.signal?.aborted) throw e;
        if (classifyLlmError(e) !== 'transient') throw e;
        if (i === retries) break;
        await sleep(400 * 2 ** i + Math.random() * 200, opts?.signal);
      }
    }
    if (onEndpointFail && endpoints.length > 1) {
      try { onEndpointFail({ baseUrl, error: lastErr }); } catch { /* 诊断回调不能影响主流程 */ }
    }
    // 还有备用端点：立刻换下一个端点，不做退避等待
    if (endpointIndex < endpoints.length - 1) {
      if (opts?.signal?.aborted) throw lastErr;
      continue;
    }
  }
  throw lastErr;
}

/**
 * 要求模型输出 JSON：剥离 ```json 围栏并取第一个平衡对象。
 *
 * 支持 `baseUrls`（地址数组，O19 兼容直连备用端点）：依次回退，
 * 只有在**拿到文本**之后才解析 JSON —— 端点可用但输出不是 JSON 时，
 * 换端点重发不会更聪明，那种情况应当直接失败让上层重试抽取。
 */
async function chatJson(opts: any) {
  const { onEndpointFail = null, retries = 1, ...chatOpts } = opts || {};
  const { content, usage } = await chatRetry(chatOpts, { retries, onEndpointFail });
  return { value: parseJsonLoose(content), content, usage };
}

/**
 * 只修复 JSON 字符串里的非法反斜杠转义。
 *
 * 模型常把 Windows 路径 `C:\Models` 或 Markdown `\*bold\*` 原样塞进 JSON；
 * 这里给非法转义补一个反斜杠，合法的 \" \\ \/ \b \f \n \r \t 与四位十六进制
 * \uXXXX 完全保持原样。不会修补未转义引号，避免把截断残片误当成完整记忆。
 * 对应上游 2.16.2 #526。
 */
function repairJsonEscapes(text: any) {
  const source = String(text || '');
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      continue;
    }

    const next = source[i + 1];
    if (next === undefined) {
      // 末尾孤立反斜杠也按字面量保留；后续 JSON.parse 仍会拒绝其它截断。
      out += '\\\\';
      continue;
    }
    const valid = next === 'u'
      ? /^[0-9A-Fa-f]{4}$/.test(source.slice(i + 2, i + 6))
      : '"\\/bfnrt'.includes(next);
    out += valid ? ch + next : '\\\\' + next;
    i++;
  }
  return out;
}

/** 先按原样解析；仅在失败且转义确实发生变化时尝试修复副本。 */
function parseJsonWithEscapeRepair(text: any) {
  const source = String(text || '');
  try {
    return JSON.parse(source);
  } catch (error) {
    const repaired = repairJsonEscapes(source);
    if (repaired === source) throw error;
    return JSON.parse(repaired);
  }
}

function parseJsonLoose(text: any) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : s;
  try { return parseJsonWithEscapeRepair(body); } catch { /* continue */ }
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
        try { return parseJsonWithEscapeRepair(slice); } catch { break; }
      }
    }
  }
  throw new LlmError('JSON 解析失败', { code: 'bad_json', body: body.slice(0, 400) });
}

/** 批量 embedding；返回 number[][]（Float32 化见 toBlob）。 */
async function embed({ baseUrl, model, apiKey, input, timeoutMs, signal }: any) {
  const url = joinUrl(baseUrl, '/embeddings');
  const payload = await postJson(url, { model, input }, { apiKey, timeoutMs, signal });
  const data = payload?.data;
  if (!Array.isArray(data)) throw new LlmError('embedding 响应缺少 data', { code: 'bad_shape' });
  return data.map((d: any) => d.embedding);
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
async function rerank({ baseUrl, model, apiKey, query, documents, topN = 20, timeoutMs, signal }: any) {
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
    .map((r: any) => ({ index: Number(r.index), score: clamp01(Number(r.relevance_score ?? r.score ?? 0)) }))
    .filter((r: any) => Number.isFinite(r.index));
}

function clamp01(n: any) {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function toBlob(vec: any) {
  const f = Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

function fromBlob(blob: any) {
  if (!blob) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function cosine(a: any, b: any) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function joinUrl(base: any, suffix: any) {
  const b = String(base || '').replace(/\/+$/, '');
  return b + (suffix.startsWith('/') ? suffix : '/' + suffix);
}

function sleep(ms: any, signal: any) {
  return new Promise((resolve: any, reject: any) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
  });
}

function estimateTokens(text: any) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk * 1.05 + rest / 3.6);
}

module.exports = {
  LlmError, classifyLlmError, chat, chatRetry, chatJson, parseJsonLoose, embed, rerank,
  toBlob, fromBlob, cosine, estimateTokens, resolveKey, joinUrl,
  endpointList, DEFAULT_BASE_URL, DEFAULT_TIMEOUT,
};
