'use strict';
/**
 * 配置解析：DSH 插件 config ← 环境变量 LM_* ← 默认值。
 */

const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
// 数据目录是用户数据兼容边界；即使 npm 包更名，也不能改成新包名目录。
const DEFAULT_DATA_DIR = path.join(HOME, '.dsh', 'dsh-livingmemory');

/**
 * 配置项取值类型：字符串 / 数字 / 布尔 / 自由形状（如 llmExtraBody）。
 * 显式放宽是为了不让对象字面量的推断把每项收窄成字面量类型
 * （否则 `cfg.dashboardBasePath` 只能是 `'/livingmemory'`、`cfg.role` 只能是 `'host'`）。
 * @typedef {string|number|boolean|Record<string, unknown>} ConfigValue
 */

/**
 * 解析后的配置对象：既有已知键，也允许动态键（api.ts 里按 `cfg[key]` 读任意项）。
 * @typedef {Record<string, ConfigValue>} ResolvedConfig
 */

/** 环境变量映射里声明的值类型。 */
type ConfigKind = StringConstructor | NumberConstructor | BooleanConstructor;

// `Object.freeze({...})` 会保留字面量推断，因此先绑定显式类型，再冻结配置表。
const DEFAULTS_RAW = /** @type {Readonly<Record<string, ConfigValue>>} */ ({
  // ── 存储 ─────────────────────────────────────────────
  dataDir: DEFAULT_DATA_DIR,
  // 留空才能随 dataDir（包括 LM_DATA_DIR）重新推导，避免 CLI 固化到默认库。
  dbPath: '',

  // ── 自动召回（移植 memory_recall.py / injection_adapter.py）──
  autoRecall: true,
  recallTopK: 12,
  recallTokenBudget: 1200,
  recallMinScore: 0.15,
  recallDedupTurns: 3,
  recallFollowupCarry: false,
  recallFollowupTtlSec: 300,
  recallFollowupMaxChars: 24,
  recallSingleCjkSubstring: true,
  recallScope: 'session-first', // session-first | global | session-only
  memoryScope: 'global',
  injectSource: 'livingmemory',

  // ── 采集与抽取（移植 memory_processor*.py / memory_reflection.py）──
  capture: true,
  extractTriggerTurns: 20,   // 攒够 20 条 assistant 消息（约 10 轮）才抽一次；会话结束/启动补跑仍会兜底
  extractMaxBufferChars: 12000,
  extractOnCompaction: true,
  atomMaxChars: 60,            // 单条记忆原子的正文上限（超过就按句边界截断，原文留 meta.atom_full）
  extractTimeoutMs: 120000,
  extractWatchdogMs: 180000,   // 单次抽取的总看门狗（含 key 解析/HTTP），超时就释放锁等下一轮
  extractMaxConcurrent: 2,      // 所有会话合计最多同时跑两次模型抽取，避免启动补跑形成请求峰值
  catchUpOnStart: true,        // 激活后补跑积压会话（防止「阈值触发」被漏掉导致永远不抽取）
  catchUpDelayMs: 15000,       // 补跑延迟（等宿主启动完再干活）

  // ── LLM（抽取/摘要/称谓生成）────────────────────────────
  // 未从 DSH 目录选定 provider 时不发起注定失败的宿主调用，fixed 直接走兼容直连。
  llmProvider: '',
  llmBaseUrl: 'https://api.deepseek.com/v1',
  llmModel: 'deepseek-chat',
  llmApiKeyRef: 'DEEPSEEK_API_KEY', // 默认复用 DSH 凭据管理器里的 DeepSeek key（没有则回退环境变量同名 / LM_LLM_API_KEY）
  // fixed   = 永远用上面那组 llmBaseUrl / llmModel / llmApiKeyRef（老行为）
  // session = 优先复用「被抽取会话正在用的 provider+model」，走宿主的 ctx.llm；
  //           拿不到会话路由（例如启动补跑历史会话）或调用失败时，自动回退到上面那组。
  llmRoute: 'fixed',
  llmTemperature: 0.2,
  llmMaxTokens: 4096,
  // 额外的请求体字段（原样合并进 /chat/completions 的 payload）。
  // 用途举例：部分 OpenAI 兼容端点默认输出 reasoning_content 并把 content 挤空，
  // 兼容直连可把额外字段原样合并进请求体；DSH 模型路由使用 reasoningEffort 等标准控制项。
  llmExtraBody: {},

  // ── 向量通道（SiliconFlow BGE-M3，OpenAI 兼容 /embeddings）────
  embedding: 'full', // off | query | full
  embeddingBaseUrl: 'https://api.siliconflow.cn/v1',
  embeddingModel: 'BAAI/bge-m3',
  embeddingDim: 1024,
  embeddingApiKeyRef: 'LM_EMBED_KEY',
  embeddingBatch: 16,
  embeddingQueryPrefix: '',
  embeddingDocumentPrefix: '',

  // ── 重排序通道（SiliconFlow BGE reranker，Cohere 风格 /rerank）──
  rerank: true,
  rerankBaseUrl: 'https://api.siliconflow.cn/v1',
  rerankModel: 'BAAI/bge-reranker-v2-m3',
  rerankApiKeyRef: 'LM_RERANK_KEY',
  rerankTopN: 20,
  rerankCandidateK: 30,
  rerankWeight: 0.65,

  // ── 生命周期（移植 atom_lifecycle_manager.py / decay_scheduler.py）──
  decaySweepIntervalMs: 6 * 60 * 60 * 1000,
  patrolEnabled: true,
  patrolHour: 3,
  dormantThreshold: 0.22,
  expiredThreshold: 0.05,
  reinforcementBoost: 0.18,
  accessBoost: 0.06,
  dedupeCosine: 0.92,
  mergeCosine: 0.88,
  consolidateIntervalMs: 24 * 60 * 60 * 1000,

  // ── 看板 ────────────────────────────────────────────
  dashboard: true,
  dashboardBasePath: '/livingmemory',
  clientTab: true,
  clientTabLabel: '记忆',
  userTitle: '用户',

  // ── 调试 ────────────────────────────────────────────
  debug: false,
  role: 'host',
});

const DEFAULTS: Record<string, any> = Object.freeze(DEFAULTS_RAW);

function boolOf(v: any, fallback: any) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function numOf(v: any, fallback: any) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Cordis volatile 字段在 Host 侧是带 get() 的访问器；普通字段原样返回。 */
function configValue(value: any) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get(); } catch { return undefined; }
  }
  return value;
}

/** 值类型只用来选 boolOf / numOf / String 中的一个转换器。 */
const ENV_MAP: Readonly<Record<string, readonly [string, ConfigKind]>> = /** @type {Readonly<Record<string, readonly [string, ConfigKind]>>} */ ({
  LM_DB_PATH: ['dbPath', String],
  LM_DATA_DIR: ['dataDir', String],
  LM_AUTORECALL: ['autoRecall', Boolean],
  LM_RECALL_TOPK: ['recallTopK', Number],
  LM_RECALL_TOKEN_BUDGET: ['recallTokenBudget', Number],
  LM_RECALL_MIN_SCORE: ['recallMinScore', Number],
  LM_RECALL_FOLLOWUP_CARRY: ['recallFollowupCarry', Boolean],
  LM_RECALL_FOLLOWUP_TTL_SEC: ['recallFollowupTtlSec', Number],
  LM_RECALL_FOLLOWUP_MAX_CHARS: ['recallFollowupMaxChars', Number],
  LM_RECALL_SINGLE_CJK_SUBSTRING: ['recallSingleCjkSubstring', Boolean],
  LM_RECALL_SCOPE: ['recallScope', String],
  LM_CAPTURE: ['capture', Boolean],
  LM_EXTRACT_TURNS: ['extractTriggerTurns', Number],
  LM_EXTRACT_TIMEOUT_MS: ['extractTimeoutMs', Number],
  LM_LLM_BASE_URL: ['llmBaseUrl', String],
  LM_LLM_MODEL: ['llmModel', String],
  LM_LLM_KEY_REF: ['llmApiKeyRef', String],
  LM_LLM_ROUTE: ['llmRoute', String],
  LM_EMBEDDING: ['embedding', String],
  LM_EMBEDDING_BASE_URL: ['embeddingBaseUrl', String],
  LM_EMBEDDING_MODEL: ['embeddingModel', String],
  LM_EMBEDDING_DIM: ['embeddingDim', Number],
  LM_EMBEDDING_KEY_REF: ['embeddingApiKeyRef', String],
  LM_EMBEDDING_QUERY_PREFIX: ['embeddingQueryPrefix', String],
  LM_EMBEDDING_DOCUMENT_PREFIX: ['embeddingDocumentPrefix', String],
  LM_RERANK: ['rerank', Boolean],
  LM_RERANK_BASE_URL: ['rerankBaseUrl', String],
  LM_RERANK_MODEL: ['rerankModel', String],
  LM_RERANK_KEY_REF: ['rerankApiKeyRef', String],
  LM_RERANK_TOPN: ['rerankTopN', Number],
  LM_RERANK_WEIGHT: ['rerankWeight', Number],
  LM_DASHBOARD: ['dashboard', Boolean],
  LM_DEBUG: ['debug', Boolean],
});

/**
 * @param {Record<string, unknown>} raw - DSH 传入的插件 config
 * @returns {ResolvedConfig}
 */
function resolveConfig(raw: any = {}) {
  const unwrapped = Object.fromEntries(Object.entries(raw || {}).map(([key, value]: any) => [key, configValue(value)]));
  /** @type {ResolvedConfig} */
  const cfg = /** @type {ResolvedConfig} */ ({ ...DEFAULTS, ...unwrapped });
  for (const env of Object.keys(ENV_MAP)) {
    const pair = ENV_MAP[env];
    /** @type {string} */
    const key = pair[0];
    /** @type {ConfigKind} */
    const kind = pair[1];
    const v = process.env[env];
    if (v === undefined || v === '') continue;
    cfg[key] = kind === Boolean ? boolOf(v, cfg[key]) : kind === Number ? numOf(v, cfg[key]) : String(v);
  }
  // 类型收口
  for (const k of Object.keys(DEFAULTS)) {
    const dv = DEFAULTS[k];
    if (typeof dv === 'number') cfg[k] = numOf(cfg[k], dv);
    else if (typeof dv === 'boolean') cfg[k] = boolOf(cfg[k], dv);
  }
  if (cfg.role !== 'write' && cfg.role !== 'host') cfg.role = 'host';
  if (!cfg.dataDir) cfg.dataDir = DEFAULT_DATA_DIR;
  if (!cfg.dbPath) cfg.dbPath = path.join(cfg.dataDir, 'memory.sqlite3');
  cfg.dataDir = path.resolve(cfg.dataDir);
  cfg.dbPath = path.resolve(cfg.dbPath);
  cfg.dashboardBasePath = '/' + String(cfg.dashboardBasePath || '/livingmemory').replace(/^\/+|\/+$/g, '');
  return cfg;
}

/** doctor 专用：只报告非法环境变量，不阻止 DSH 启动，也不输出密钥值。 */
function diagnoseEnvironment(env: any = process.env) {
  const issues: any = [];
  for (const [name, [key, kind]] of Object.entries(ENV_MAP)) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    if (kind === Number && !Number.isFinite(Number(value))) issues.push({ name, key, reason: '应为有限数字' });
    if (kind === Boolean && !['1','0','true','false','yes','no','on','off'].includes(String(value).trim().toLowerCase())) {
      issues.push({ name, key, reason: '应为布尔值（true/false、1/0、yes/no、on/off）' });
    }
  }
  return issues;
}

module.exports = { DEFAULTS, DEFAULT_DATA_DIR, resolveConfig, boolOf, numOf, diagnoseEnvironment };
