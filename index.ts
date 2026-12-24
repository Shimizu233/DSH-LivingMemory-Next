'use strict';
/**
 * dsh-livingmemory-next — 宿主插件入口。
 *
 * 提供本地长期记忆、混合召回、记忆工具、原生设置与 Web 看板。
 *
 * ── 服务作用域 ───────────────────────────────────────────────
 *   · `tools` 是 **agent 作用域**服务。根作用域写 `inject: ['tools']` 会永远等不到，
 *     该 entry 停在 loading → "1 entry did not activate" 直接中止整个 boot。
 *     → 工具改在 `agent/created` 里用 `agent.ctx.tools` 注册，disposer 由 agent.ctx
 *       的 effect 持有（插件自己的 effect 也存一份，卸载时一并释放）。
 *   · `systemPrompt` 在根作用域可用（web / headless 都有）→ 唯一硬依赖。
 *   · `credentials`、`webServer` 因 profile 而异 → `ctx.inject([...], cb)` 可选注入；
 *     缺失时插件照常激活，对应能力静默关闭。
 *   · 未声明 inject 的服务不要通过 `ctx.get()` / `ctx.reflect.get()` 兜底；
 *     可选能力统一使用 `ctx.inject([...], callback)`。
 *
 * 功能：自动召回注入（agent/pre-step）、对话采集（session/event）、记忆工具、
 * 生命周期巡检、看板（webServer 可选注入）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requireFromDsh } = require('./src/host-deps');
const z = requireFromDsh('@deepseek-ai/schemastery');
const { resolveConfig } = require('./src/config');
const dbmod = require('./src/db');
const {
  formatRecallBlock,
  InjectLedger,
  FollowupCarry,
  pickUserInputDetails,
  carryIdentityOf,
  personaIdOf,
  followupCarrySettings,
  isFollowupText,
  textOf,
  makeContextMessage,
} = require('./src/inject');
const { toFtsQuery, tokenizeQuery, tokenizeForIndex } = require('./src/jieba');
const atom = require('./src/atom');
const sessionModes = require('./src/session-mode');
const { formatMemorySearchResults, memoryFailure } = require('./src/memory-tool');

const name = 'dsh-livingmemory-next';

const text = (fallback: any, edit: any = false) => {
  const schema = z.string().default(fallback);
  return edit ? schema.volatile() : schema;
};
const number = (fallback: any, edit: any = false, integer: any = false, min: any = 0, max: any = undefined) => {
  let schema = z.number().min(min);
  if (max !== undefined) schema = schema.max(max);
  if (integer) schema = schema.step(1);
  schema = schema.default(fallback);
  return edit ? schema.volatile() : schema;
};
const bool = (fallback: any, edit: any = false) => {
  const schema = z.boolean().default(fallback);
  return edit ? schema.volatile() : schema;
};
const object = (fallback: any, edit: any = false) => {
  const schema = z.object({}).default(fallback);
  return edit ? schema.volatile() : schema;
};

/** DSH 配置 schema：设置页仅可编辑 volatile 字段，旧配置的未知键继续透传。 */
const Config = z.object({
  dataDir: text(''), dbPath: text(''), role: text('host'),
  autoRecall: bool(true, true), capture: bool(true, true), debug: bool(false, true),
  recallTopK: number(12, true, true, 1, 50), recallTokenBudget: number(1200, true, true, 100, 12000),
  recallMinScore: number(0.15, true, false, 0, 1), recallDedupTurns: number(3, false, true, 0, 100),
  recallFollowupCarry: bool(false, true), recallFollowupTtlSec: number(300, true, true, 1, 86400),
  recallFollowupMaxChars: number(24, true, true, 1, 200), recallSingleCjkSubstring: bool(true, true),
  recallScope: text('session-first', true), injectSource: text('livingmemory'),
  extractTriggerTurns: number(20, true, true, 1, 500), extractMaxMessages: number(80, true, true, 1, 1000),
  extractMaxBufferChars: number(12000), extractOnCompaction: bool(true), atomMaxChars: number(60),
  extractTimeoutMs: number(120000, true, true, 1000, 600000), extractWatchdogMs: number(180000),
  extractMaxConcurrent: number(2, true, true, 1, 16),
  catchUpOnStart: bool(true), catchUpDelayMs: number(15000),
  llmRoute: text('fixed', true), llmProvider: text('', true),
  llmBaseUrl: text('https://api.deepseek.com/v1', true), llmModel: text('deepseek-chat', true),
  llmReasoningEffort: text('', true), llmApiKeyRef: text('DEEPSEEK_API_KEY', true).role('credential-ref'),
  llmTemperature: number(0.2, true, false, 0, 2), llmMaxTokens: number(4096, true, true, 1, 128000),
  llmExtraBody: object({}, true),
  embedding: z.union([z.string(), z.boolean()]).default('full').volatile(),
  embeddingBaseUrl: text('https://api.siliconflow.cn/v1', true), embeddingModel: text('BAAI/bge-m3', true),
  embeddingDim: number(1024), embeddingApiKeyRef: text('LM_EMBED_KEY', true).role('credential-ref'),
  embeddingBatch: number(16, true, true, 1, 128), embeddingTimeoutMs: number(30000, true, true, 100, 120000),
  embeddingQueryPrefix: text('', true), embeddingDocumentPrefix: text('', true),
  rerank: bool(true, true), rerankBaseUrl: text('https://api.siliconflow.cn/v1', true),
  rerankModel: text('BAAI/bge-reranker-v2-m3', true), rerankApiKeyRef: text('LM_RERANK_KEY', true).role('credential-ref'),
  rerankTopN: number(20, true, true, 1, 100), rerankCandidateK: number(30, true, true, 2, 200),
  rerankWeight: number(0.65, true, false, 0, 1), rerankTimeoutMs: number(15000, true, true, 100, 120000),
  memoryScope: text('global'), persona: text(''), promptOverrides: object({}),
  userTitle: text('用户', true),
  decaySweepIntervalMs: number(21600000), patrolEnabled: bool(true), patrolHour: number(3),
  dormantThreshold: number(0.22), expiredThreshold: number(0.05), reinforcementBoost: number(0.18),
  accessBoost: number(0.06), dedupeCosine: number(0.92), mergeCosine: number(0.88),
  consolidateIntervalMs: number(86400000), consolidateScanLimit: number(500),
  consolidateMaxEdges: number(200), consolidateMinAgeDays: number(0),
  contradictMinOverlap: number(0.5), contradictMaxGroup: number(80), contradictMaxPairs: number(3000),
  dashboard: bool(true, true), dashboardBasePath: text('/livingmemory', true),
  clientTab: bool(true), clientTabLabel: text('记忆', true),
});

/**
 * 根作用域硬依赖：**空**。
 *
 * 历史教训：任何写在根 inject 里的服务一旦在某个 profile 里到不了，该 entry 就会永久停在
 * loading，宿主直接判定 "1 entry did not activate" 并挡住整个 web boot。所以本插件
 * 一个服务都不硬依赖：systemPrompt / credentials / webServer 全部走 ctx.inject 可选注入，
 * 到齐了就启用对应能力，没到就安静降级。
 */
const inject: any = [];

/**
 * 激活耗时落盘（诊断用）：宿主日志里看不到 info 级时，这次激活花了多久只能从文件看。
 * 位置：<dataDir>/activation.log，超过 512KB 轮转一份 .1。
 */
function appendActivationLog(dataDir: any, record: any) {
  try {
    const dir = path.resolve(String(dataDir || path.join(os.homedir(), '.dsh', 'dsh-livingmemory')));
    const file = path.join(dir, 'activation.log');
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + '.1'); } catch { /* 首次或轮转失败 */ }
    fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...record }) + '\n', 'utf8');
  } catch { /* 诊断日志失败绝不影响激活 */ }
}

/** 工具注册诊断日志：<dataDir>/tools.log（agent 作用域工具是否重复/缺失）。 */
function appendToolsLog(dataDir: any, record: any) {
  try {
    const dir = path.resolve(String(dataDir || path.join(os.homedir(), '.dsh', 'dsh-livingmemory')));
    const file = path.join(dir, 'tools.log');
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file + '.1'); } catch { /* 首次 */ }
    fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...record }) + '\n', 'utf8');
  } catch { /* 诊断不影响主流程 */ }
}

/** 抽取链路诊断日志：<dataDir>/extract.log（512KB 轮转）。 */
function appendExtractLog(dataDir: any, record: any) {
  try {
    const dir = path.resolve(String(dataDir || path.join(os.homedir(), '.dsh', 'dsh-livingmemory')));
    const file = path.join(dir, 'extract.log');
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + '.1'); } catch { /* 首次 */ }
    fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...record }) + '\n', 'utf8');
  } catch { /* 诊断不影响主流程 */ }
}

function tryRequire(id: any) {
  try { return require(id); } catch (e: any) { return { __error: e }; }
}

function apply(ctx: any, rawConfig: any = {}) {
  const cfg = resolveConfig(rawConfig || {});
  // null = 服务尚未挂载；true = 路由已注册；false = 未启用或挂载失败。
  let dashboardMounted: any = null;
  /** volatile 访问器每次读取都刷新，已创建的抽取器也持有同一配置对象。 */
  function refreshConfig() {
    Object.assign(cfg, resolveConfig(rawConfig || {}));
    return cfg;
  }
  const logger = ctx.logger || console;

  // Cordis 的 logger 方法依赖 this，必须 logger.info(...) 直调（别把方法抽出来）。
  const log: any = {
    debug: (...a: any[]) => {
      if (!cfg.debug) return;
      if (typeof logger.debug === 'function') logger.debug(...a);
      else if (typeof logger.info === 'function') logger.info(...a);
      else console.log(...a);
    },
    info: (...a: any[]) => { if (typeof logger.info === 'function') logger.info(...a); else console.log(...a); },
    warn: (...a: any[]) => { if (typeof logger.warn === 'function') logger.warn(...a); else console.warn(...a); },
    error: (...a: any[]) => { if (typeof logger.error === 'function') logger.error(...a); else console.error(...a); },
  };
  log.debug(`[livingmemory] 配置 role=${cfg.role} dashboard=${String(cfg.dashboard)} base=${String(cfg.dashboardBasePath)}`);

  // ── 数据库 ────────────────────────────────────────────────
  const tApply = Date.now();
  let handle: any;
  try {
    handle = dbmod.openDb(cfg.dbPath);
  } catch (e: any) {
    log.error(`[livingmemory] 打开数据库失败，插件停用: ${e?.message || e}`);
    return;
  }
  const db = handle.db;
  if (typeof ctx.effect === 'function') ctx.effect(() => () => handle.close());
  const openMs = Date.now() - tApply;
  log.info(`[livingmemory] db=${cfg.dbPath} role=${cfg.role} openDb=${openMs}ms`);

  let credentialsSvc: any = null;
  const agentToolDisposers = new Map(); // agent -> dispose

  /** 可选服务注入：缺服务时插件照常激活，只是对应能力关闭。 */
  const optionalInject = (deps: any, fn: any, label: any) => {
    try {
      if (typeof ctx.inject !== 'function') {
        log.warn(`[livingmemory] 宿主不支持 ctx.inject，跳过 ${label}`);
        return;
      }
      ctx.inject(deps, fn);
    } catch (e: any) {
      log.warn(`[livingmemory] 可选注入 ${label} 失败: ${e?.message || e}`);
    }
  };

  optionalInject(['credentials'], (c: any) => {
    credentialsSvc = c.credentials;
    log.debug('[livingmemory] credentials 已就位');
    c.effect(() => () => { credentialsSvc = null; });
  }, 'credentials');

  // 宿主 LLM 服务：会话模式复用当前会话路由，固定模式使用所选 provider+model。
  // 服务缺失或调用失败时退回兼容直连配置。
  let llmSvc: any = null;
  optionalInject(['llm'], (c: any) => {
    llmSvc = c.llm;
    log.debug('[livingmemory] llm 已就位');
    c.effect(() => () => { llmSvc = null; });
  }, 'llm');

  /** 每个会话最近一次请求实际用的路由（来自 request/header 事件）。 */
  const routeBySession = new Map();

  /**
   * 会话服务：用来读 `session.requestHeader()`。
   *
   * 为什么需要它：`session/event` **只派发新事件，历史不重放**（dsh-session README 明确写着
   * "entering an independent instance does not replay that history as session/event"）。
   * 所以「启动补跑」那一刻，重启前写的 request/header 全在日志里、却不在 routeBySession 里，
   * 抽取只能回退到固定端点。`requestHeader()` 是官方公开 API，把历史 header 折叠成最新值，
   * 正好补上这一段。拿不到服务/方法就静默跳过（退化成改动前的行为）。
   */
  let sessionsSvc: any = null;
  optionalInject(['sessions'], (c: any) => {
    sessionsSvc = c.sessions;
    log.debug('[livingmemory] sessions 已就位（可用于读取会话 header）');
    c.effect(() => () => { sessionsSvc = null; });
  }, 'sessions');

  /**
   * 查某个会话当前在用的 provider/model，三层兜底：
   *   ① 实时事件缓存（最新、免折叠）
   *   ② `session.requestHeader()` —— 覆盖"事件还没来"但会话已在内存里的情况
   *   ③ 直接读**会话日志** —— 覆盖"会话根本没被 restore 进内存"（启动补跑就是这种）
   * 都拿不到返回 null，调用方据此回退固定端点。
   */
  function resolveSessionRoute(sid: any) {
    const key = String(sid || '');
    if (!key) return null;
    const cached = routeBySession.get(key);
    if (cached && cached.provider && cached.model) return cached;

    // 兜底失败时把"断在哪一环"记进 extract.log —— 这几种原因的处理方式完全不同：
    //   no-sessions-service   → 注入没成功（作用域问题）
    //   session-not-in-store  → 会话没进内存（由 ③ 兜住）
    //   empty-header          → 会话在 store 里但还没有 header 事件
    //   末尾 +no-header-in-log → 连日志里也没有（该会话从没发过请求）
    let reason = 'no-sessions-service';
    try {
      const svc = sessionsSvc;
      if (svc && typeof svc.get === 'function') {
        const sess = svc.get(key);
        if (!sess) {
          reason = 'session-not-in-store';
        } else if (typeof sess.requestHeader !== 'function') {
          reason = 'no-requestHeader-api';
        } else {
          const cfg = sess.requestHeader()?.config;
          if (cfg && cfg.provider && cfg.model) {
            const route: any = { provider: String(cfg.provider), model: String(cfg.model) };
            routeBySession.set(key, route); // 折叠结果稳定，缓存起来省掉后续开销
            return route;
          }
          reason = 'empty-header';
        }
      }
    } catch (e: any) {
      reason = `error:${String(e?.message || e).slice(0, 120)}`;
    }

    // ③ 日志兜底：会话没进内存也要能拿到路由（补跑场景）
    try {
      const sl = mod('sessionlog');
      if (sl && !sl.__error && typeof sl.readLastRequestHeader === 'function') {
        const fromLog = sl.readLastRequestHeader(key);
        if (fromLog && fromLog.provider && fromLog.model) {
          routeBySession.set(key, fromLog);
          return fromLog;
        }
        reason = `${reason}+no-header-in-log`;
      } else {
        reason = `${reason}+sessionlog-unavailable`;
      }
    } catch (e: any) {
      reason = `${reason}+log-error`;
    }

    try { appendExtractLog(cfg.dataDir, { ev: 'llm-route-miss', sid: key, reason }); } catch { /* 诊断不影响主流程 */ }
    return null;
  }

  // ── 惰性模块加载 ────────────────────────────────────────────
  // 激活（apply）阶段只碰 db / systemPrompt / 事件注册；引擎模块第一次真正用到时才 require。
  // 原因：web app 对「entry 激活」有时间预算。原来在激活路径里冷 require 6 个模块
  //（src/api.js 约 94KB，加 recall/graph/extract/… 合计 200KB+），遇到杀毒首次扫描或磁盘忙
  // 就会把激活拖出预算，宿主/页面报 "1 entry did not activate …: loading"。
  const lateMods = Object.create(null);
  function mod(name: any) {
    if (name in lateMods) return lateMods[name];
    const m = tryRequire('./src/' + name);
    lateMods[name] = m;
    if (m && m.__error) log.warn(`[livingmemory] 模块 src/${name}.js 不可用（${m.__error.message}），相关能力降级`);
    return m;
  }
  const modOk = (m: any) => m && !m.__error;

  const splitSession = (session: any) => session?.id ?? session?.sessionId ?? null;

  // ── 会话级三态（真相为当前会话日志中的 /livingmemory 命令）────────────
  const modeBySession = new Map<string, import('./src/session-mode').SessionMode>();
  const agentsBySession = new Map<string, Set<any>>();
  const agentToolRestrictions = new Map<any, { key: string; dispose: any }>();

  /** 读取当前会话模式；首次接触旧会话时从其自有日志折叠一次。 */
  function sessionModeFor(session: any): import('./src/session-mode').SessionMode {
    const sid = splitSession(session);
    if (!sid) return sessionModes.DEFAULT_SESSION_MODE;
    const cached = modeBySession.get(sid);
    if (cached) return cached;
    let events: readonly any[] = [];
    try {
      if (typeof session?.ownEvents === 'function') events = session.ownEvents();
      else if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents();
    } catch { /* 新会话或日志尚未就绪时沿用默认 */ }
    const mode = sessionModes.sessionModeFromEvents(events);
    modeBySession.set(sid, mode);
    return mode;
  }

  /** 启动补跑只有 sid：优先读 live Session，缺失时读磁盘日志。 */
  function sessionModeForId(rawSid: any): import('./src/session-mode').SessionMode {
    const sid = String(rawSid || '');
    if (!sid) return sessionModes.DEFAULT_SESSION_MODE;
    const cached = modeBySession.get(sid);
    if (cached) return cached;
    try {
      const live = sessionsSvc?.get?.(sid);
      if (live) return sessionModeFor(live);
    } catch { /* 尝试日志兜底 */ }
    try {
      const sl = mod('sessionlog');
      if (modOk(sl) && typeof sl.readLastSessionMode === 'function') {
        return sl.readLastSessionMode(sid) || sessionModes.DEFAULT_SESSION_MODE;
      }
    } catch { /* 无历史日志即默认 */ }
    return sessionModes.DEFAULT_SESSION_MODE;
  }

  /** 只收窄当前 agent 的工具集；模式恢复后释放 restriction，不动插件注册。 */
  function syncAgentTools(agent: any, force = false) {
    if (!agent) return;
    const sid = splitSession(agent?.session);
    const mode = sessionModeFor(agent?.session);
    const deny = mode === 'disabled' ? ['memory', 'memory_write'] : mode === 'inject-only' ? ['memory_write'] : [];
    const key = deny.join(',');
    const previous = agentToolRestrictions.get(agent);
    if (!force && previous?.key === key) return;
    if (previous) {
      try { previous.dispose?.(); } catch { /* ignore */ }
      agentToolRestrictions.delete(agent);
    }
    if (!deny.length) return;
    let dispose: any = null;
    try {
      if (typeof agent?.ctx?.inject === 'function') {
        // 等 agent 树上的 tools 就绪；fiber 卸载时由注入上下文回收，resume 时再重建。
        const fork = agent.ctx.inject(['tools'], (scoped: any) => scoped.tools.restrict({ deny }));
        dispose = () => fork?.dispose?.();
      } else if (typeof agent?.ctx?.tools?.restrict === 'function') {
        dispose = agent.ctx.tools.restrict({ deny });
      }
    } catch (e: any) {
      log.warn(`[livingmemory] 会话工具限制失败 session=${sid || '?'}: ${e?.message || e}`);
    }
    agentToolRestrictions.set(agent, { key, dispose });
  }

  function trackAgent(agent: any) {
    const sid = splitSession(agent?.session);
    if (!sid) return;
    let set = agentsBySession.get(sid);
    if (!set) { set = new Set(); agentsBySession.set(sid, set); }
    set.add(agent);
  }

  function syncSessionAgents(sid: any) {
    for (const agent of agentsBySession.get(String(sid || '')) || []) syncAgentTools(agent);
  }

  // 独立于 capture：仅注入/禁用也必须持续跟踪模式命令，才能重新启用。
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session: any, event: any) => {
      if (event?.type !== 'command/run' || event?.data?.name !== sessionModes.SESSION_MODE_COMMAND) return;
      const parsed = sessionModes.parseSessionModeCommand(event?.data?.args);
      if (parsed.kind !== 'set') return;
      const sid = splitSession(session);
      if (!sid) return;
      modeBySession.set(sid, parsed.mode);
      syncSessionAgents(sid);
    }, { prepend: true });
    ctx.on('agent/disposed', (payload: any) => {
      const agent = payload?.agent ?? payload;
      const sid = splitSession(agent?.session);
      const set = agentsBySession.get(sid);
      set?.delete(agent);
      if (set?.size === 0) agentsBySession.delete(sid);
      const restriction = agentToolRestrictions.get(agent);
      try { restriction?.dispose?.(); } catch { /* ignore */ }
      agentToolRestrictions.delete(agent);
    }, { global: true });
  }

  optionalInject(['commands'], (c: any) => {
    c.effect(() => c.commands.register({
      definitionId: name,
      name: sessionModes.SESSION_MODE_COMMAND,
      description: 'Set LivingMemory mode for this conversation',
      input: { hint: '[on|inject|off]' },
      handler: ({ agent, rawInput }: any) => {
        const session = agent?.session;
        const sid = splitSession(session);
        if (!sid) return { kind: 'error', text: 'livingmemory:error:no-session' };
        trackAgent(agent);
        const parsed = sessionModes.parseSessionModeCommand(rawInput);
        if (parsed.kind === 'invalid') return { kind: 'error', text: 'livingmemory:error:usage' };
        const mode = parsed.kind === 'set' ? parsed.mode : sessionModeFor(session);
        if (parsed.kind === 'set') {
          // command/run 在 handler 前已写入日志；这里同步缓存，保证下一次调用立刻生效。
          modeBySession.set(sid, mode);
          syncSessionAgents(sid);
        }
        return { kind: 'success', text: `livingmemory:${mode}` };
      },
    }));
  }, 'commands');

  optionalInject(['sessionProjections'], async (c: any) => {
    try {
      // 注册归属于这个注入上下文，卸载时由宿主释放；按指南等待安装完成后再公开消费。
      await c.sessionProjections.register(sessionModes.createSessionModeProjection());
    } catch (e: any) {
      log.warn(`[livingmemory] 会话模式投影不可用: ${e?.message || e}`);
    }
  }, 'sessionProjections');

  /** 读看板保存的提示词覆盖（键与 src/api.js 的 META_PROMPTS_KEY 一致）。 */
  function readPromptOverrides(handleDb: any) {
    try {
      const row = handleDb.prepare('SELECT value FROM meta WHERE key = ?').get('dashboard.prompts');
      if (!row || !row.value) return null;
      const parsed = JSON.parse(row.value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  // 抽取器（惰性创建：首次触发抽取时才 require src/extract）
  let extractor: any = null;
  let extractorTried = false;
  function getExtractor() {
    if (extractor || extractorTried) return extractor;
    extractorTried = true;
    if (!cfg.capture) {
      appendExtractLog(cfg.dataDir, { ev: 'extractor-unavailable', reason: 'capture=false' });
      return null;
    }
    const extractMod = mod('extract');
    if (!modOk(extractMod) || typeof extractMod.MemoryExtractor !== 'function') {
      appendExtractLog(cfg.dataDir, { ev: 'extractor-unavailable', reason: 'module-load-failed', error: String(extractMod && extractMod.__error && extractMod.__error.message || '') });
      return null;
    }
    try {
      const overrides = readPromptOverrides(db);
      if (overrides) cfg.promptOverrides = overrides;
      extractor = new extractMod.MemoryExtractor({
        db,
        cfg,
        logger: log,
        credentials: { resolve: async (ref: any) => (credentialsSvc ? credentialsSvc.resolve(ref) : undefined) },
        llmService: () => llmSvc,
        routeResolver: (sid: any) => resolveSessionRoute(sid),
        canWrite: (sid: any) => sessionModeForId(sid) === 'enabled',
        diag: (info: any) => appendExtractLog(cfg.dataDir, info),
      });
    } catch (e: any) {
      log.warn(`[livingmemory] 抽取器初始化失败: ${e?.message || e}`);
    }
    return extractor;
  }

  // ── 召回（引擎缺失时退化为纯 FTS）──────────────────────────
  async function searchMemory(query: any, sessionId: any, limit: any) {
    refreshConfig();
    const topK = Math.max(1, Number(limit ?? cfg.recallTopK));
    const recallMod = mod('recall');
    if (modOk(recallMod) && typeof recallMod.searchMemories === 'function') {
      const res = await Promise.resolve(recallMod.searchMemories(db, {
        query,
        cfg,
        sessionId,
        limit: topK,
        statuses: ['active', 'dormant'],
        credentials: credentialsSvc,
        logger: log,
      }));
      return res && Array.isArray(res.hits) ? res : { hits: [], elapsedMs: 0 };
    }
    const fts = toFtsQuery(tokenizeQuery(query));
    const rows = dbmod.searchFts(db, fts, topK * 2);
    const hits: any = [];
    for (const r of rows) {
      const mem = dbmod.getMemory(db, r.id);
      if (!mem) continue;
      if (mem.status !== 'active' && mem.status !== 'dormant') continue;
      hits.push({ id: r.id, memory: mem, score: r.score, signals: { fts: r.score } });
      if (hits.length >= topK) break;
    }
    return { hits, elapsedMs: 0 };
  }

  /**
   * 统一的记忆写入（工具 / 抽取管道 / 看板都用它）。
   *
   * 注意：这里必须**顺手写向量**。以前只落库不算 embedding，手写记忆因此在向量通道里
   * 彻底隐形（只靠 FTS/图谱能捞到），和 Hermes 侧那次「写入成功但少存一半」是同一类坑。
   * 现在改成异步：写失败不阻塞落库，但会在 meta 上留 vector_missing 标记 + 日志。
   */
  async function writeMemory({ content, atomType, importance, entities, sessionId, rawQuote, scope = 'global' }: any) {
    refreshConfig();
    if (!content) return { ok: false, text: 'content 不能为空' };
    const type = atom.normalizeAtomType(atomType);
    const ttl = atom.ttlConfigFor(type);
    const tokens = tokenizeForIndex(content);
    const id = dbmod.insertMemory(db, {
      atom_type: type,
      content,
      content_tokens: tokens,
      entities: Array.isArray(entities) ? entities : [],
      importance: Number.isFinite(Number(importance)) ? Number(importance) : 0.6,
      confidence: 0.8,
      decay_type: ttl.decayType,
      base_ttl_days: ttl.baseTtl,
      status: 'active',
      session_id: sessionId || null,
      scope,
      raw_quote: rawQuote || null,
    });
    if (entities?.length) {
      const graphMod = mod('graph');
      if (modOk(graphMod) && typeof graphMod.upsertEntities === 'function') {
        try { graphMod.upsertEntities(db, { memoryId: id, entities, sessionId }); } catch (e: any) { log.warn(`[livingmemory] 图谱写入失败: ${e?.message || e}`); }
      }
    }
    const embedded = await embedMemoryBestEffort(id, content);
    log.debug(`[livingmemory] wrote #${id} type=${type} embedded=${embedded}`);
    return {
      ok: true,
      id,
      embedded,
      text: embedded ? `已记住 #${id}（${type}）` : `已记住 #${id}（${type}）；⚠ 向量未写入，本条暂时只能靠关键词/图谱召回`,
    };
  }

  /**
   * 尽力给一条记忆补向量；失败不抛错，只在 meta 上记 `vector_missing` 便于巡检。
   * @returns {Promise<boolean>} 是否写入成功
   */
  async function embedMemoryBestEffort(memoryId: any, text: any) {
    const ex = mod('extract');
    if (!modOk(ex) || typeof ex.writeMemoryVector !== 'function') return false;
    let ok = false;
    try {
      ok = await ex.writeMemoryVector(db, {
        memoryId,
        text,
        cfg,
        credentials: (() => { try { return ctx.credentials ?? null; } catch { return null; } })(),
        logger: log,
      });
    } catch (e: any) {
      log.warn(`[livingmemory] 向量写入异常（记忆 ${memoryId}）: ${e?.message || e}`);
      ok = false;
    }
    if (!ok) {
      try {
        const current = dbmod.getMemory(db, memoryId);
        const meta: any = { ...(current?.meta || {}), vector_missing: true, vector_missing_at: Math.floor(Date.now() / 1000) };
        dbmod.updateMemory(db, memoryId, { meta });
      } catch { /* 标记失败不影响主流程 */ }
    }
    return ok;
  }

  /**
   * 工具输出必须是「可无损往返 JSON」的值。
   *
   * DSH 的 dsh-tools 在收下工具结果前会做一次 snapshotJsonValue 校验，凡是序列化后
   * 无法还原的值（Uint8Array / Buffer / ArrayBuffer …）都会让**整条结果**被丢弃：
   *   tool "memory" returned invalid output: value is not lossless JSON
   * 所以这里在工具边界做一次递归兜底：二进制一律换成可读摘要字符串。
   */
  function toolSafeValue(value: any): any {
    if (value === null || value === undefined) return value;
    const kind = typeof value;
    if (kind === 'string' || kind === 'boolean') return value;
    // 非有限数（NaN/Infinity）JSON 往返会变成 null，-0 会变成 0 —— 都不算无损，统一规范化。
    if (kind === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
    if (kind === 'bigint') return String(value);
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (value instanceof Date) return value.toISOString();
    if (value instanceof ArrayBuffer) return `binary (${value.byteLength}B)`;
    if (ArrayBuffer.isView(value)) return `binary (${value.byteLength}B)`;
    if (Array.isArray(value)) return value.map((item: any) => toolSafeValue(item));
    const out: any = {};
    for (const [key, item] of Object.entries(value)) {
      const safe = toolSafeValue(item);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  }

  // ── 工具定义（在 agent 作用域注册）────────────────────────
  function buildToolDefinitions(agent: any) {
    return [
      {
        name: 'memory',
        description:
          '长期记忆检索与维护。action=search 语义召回（关键词+分词+图谱+时间衰减+精排）；'
          + 'timeline 最近记忆时间线；stats 统计；get 取单条；forget 遗忘单条。'
          + '在做与历史决策/偏好相关的工作前先 search。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['search', 'timeline', 'stats', 'get', 'forget'], description: '要执行的动作' },
            query: { type: 'string', description: 'search 的查询文本' },
            limit: { type: 'number', description: '返回条数，默认 10' },
            id: { type: 'number', description: 'get/forget 的记忆 id' },
            status: { type: 'string', description: 'timeline 的状态过滤：active|dormant|expired|superseded' },
          },
          required: ['action'],
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              action: { type: 'string' },
              text: { type: 'string' },
              items: { type: 'array' },
              stats: { type: 'object' },
              query: { type: 'string' },
              count: { type: 'number' },
              elapsedMs: { type: 'number' },
              diagnostics: { type: 'object' },
              errorCode: { type: 'string' },
              error: {
                type: 'object',
                properties: { code: { type: 'string' }, message: { type: 'string' } },
              },
            },
            required: ['ok', 'action'],
          },
          render: (_args: any, value: any) => [{ type: 'text', text: String(value?.text ?? JSON.stringify(value)) }],
        },
        // 所有分支的结果统一过一遍 toolSafeValue：避免任何分支把二进制/BigInt 交给 DSH。
        execute: async (args: any) => toolSafeValue(await (async () => {
          const action = String(args?.action || 'search');
          const mode = sessionModeFor(agent?.session);
          if (mode === 'disabled') return memoryFailure(action, 'SESSION_DISABLED', '当前会话已完全禁用记忆功能');
          if (action === 'forget' && mode !== 'enabled') {
            return memoryFailure(action, 'READONLY_MODE', '当前会话为仅注入模式，只允许读取和注入，不能写入或遗忘记忆');
          }
          const limit = Math.min(50, Math.max(1, Number(args?.limit ?? refreshConfig().recallTopK) || 10));
          if (action === 'search') {
            const q = String(args?.query || '').trim();
            if (!q) return memoryFailure(action, 'INVALID_QUERY', 'query 不能为空');
            const result = await searchMemory(q, null, limit);
            const hits = result.hits || [];
            const recallForAccess = mod('recall');
            if (mode === 'enabled' && modOk(recallForAccess) && typeof recallForAccess.recordAccess === 'function') {
              try { recallForAccess.recordAccess(db, hits.map((h: any) => h.id)); } catch { /* 强化失败不影响显式检索 */ }
            }
            const items = hits.map((h: any) => ({
              id: h.id,
              score: Number(h.score?.toFixed?.(4) ?? h.score),
              content: h.memory?.content,
              type: h.memory?.atom_type,
              signals: h.signals || {},
              ranks: h.ranks || {},
              rrf: h.rrf,
            }));
            return {
              ok: true, action, query: q, count: items.length,
              elapsedMs: Number(result.elapsedMs || 0), diagnostics: result.diagnostics || {},
              text: formatMemorySearchResults({ query: q, hits, elapsedMs: result.elapsedMs }), items,
            };
          }
          if (action === 'timeline') {
            const rows = dbmod.listMemories(db, { status: args?.status || undefined, limit });
            const text = rows.length
              ? rows.map((m: any) => `#${m.id} [${m.atom_type}/${m.status}] ${String(m.content).replace(/\s+/g, ' ').slice(0, 240)}`).join('\n')
              : '（还没有记忆）';
            return { ok: true, action, text, items: rows.map((m: any) => ({ id: m.id, type: m.atom_type, status: m.status, content: m.content })) };
          }
          if (action === 'stats') {
            const s = dbmod.stats(db);
            return { ok: true, action, text: JSON.stringify(s), stats: s };
          }
          if (action === 'get') {
            const id = Number(args?.id);
            const m = dbmod.getMemory(db, id);
            if (!m) return memoryFailure(action, 'MEMORY_NOT_FOUND', `没有 id=${id} 的记忆`);
            // vector 是 1024 维 float32 的 Uint8Array：原样返回会被 DSH 的无损 JSON 校验拒掉，
            // 这里换成摘要（字节数/维度），完整向量不对外暴露。
            const { vector, ...rest } = m;
            const view: any = { ...rest, vector: vector ? `${vector.byteLength / 4}d float32 (${vector.byteLength}B)` : null };
            return { ok: true, action, text: JSON.stringify(view).slice(0, 4000), items: [view] };
          }
          if (action === 'forget') {
            const id = Number(args?.id);
            const m = dbmod.getMemory(db, id);
            if (!m) return memoryFailure(action, 'MEMORY_NOT_FOUND', `没有 id=${id} 的记忆`);
            dbmod.updateMemory(db, id, { status: 'forgotten' });
            return { ok: true, action, text: `已遗忘 #${id}` };
          }
          return memoryFailure(action, 'UNKNOWN_ACTION', `未知 action: ${action}`);
        })()),
      },
      {
        name: 'memory_write',
        description:
          '写入一条长期记忆（事实/偏好/关系/计划/经历）。content 要自含主语与关键数字/路径；'
          + '写入前不需要征求同意，但不要记录密钥、口令等敏感内容。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '一句话到三句话的记忆正文' },
            type: { type: 'string', enum: ['factual', 'preference', 'relational', 'planned', 'episodic', 'unknown'], description: '记忆类型' },
            importance: { type: 'number', description: '0~1，默认 0.6' },
            entities: { type: 'array', items: { type: 'string' }, description: '涉及实体（人名/项目/仓库）' },
            session_id: { type: 'string', description: '来源会话 id（可选）' },
          },
          required: ['content'],
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' }, id: { type: 'number' }, text: { type: 'string' },
              action: { type: 'string' }, errorCode: { type: 'string' },
              error: {
                type: 'object',
                properties: { code: { type: 'string' }, message: { type: 'string' } },
              },
            },
            required: ['ok'],
          },
          render: (_a: any, v: any) => [{ type: 'text', text: String(v?.text ?? '') }],
        },
        execute: async (args: any) => {
          const mode = sessionModeFor(agent?.session);
          if (mode === 'disabled') return toolSafeValue(memoryFailure('write', 'SESSION_DISABLED', '当前会话已完全禁用记忆功能'));
          if (mode !== 'enabled') return toolSafeValue(memoryFailure('write', 'READONLY_MODE', '当前会话为仅注入模式，只允许读取和注入，不能写入或遗忘记忆'));
          const content = String(args?.content || '').trim();
          if (!content) return toolSafeValue(memoryFailure('write', 'INVALID_CONTENT', 'content 不能为空'));
          return toolSafeValue(await writeMemory({
            content,
            atomType: args?.type,
            importance: args?.importance,
            entities: args?.entities,
            sessionId: args?.session_id,
          }));
        },
      },
    ];
  }

  /** 按 agent 注册工具：`tools` 是 agent 作用域服务，只能在 agent.ctx 上注册。 */
  function registerAgentTools(agent: any, trigger: 'event' | 'sweep' = 'event') {
      try {
        const actx = agent?.ctx;
        if (!actx || !actx.tools || typeof actx.tools.register !== 'function') { log.warn('[livingmemory] agent.ctx.tools 不可用，跳过工具注册'); return; }
        trackAgent(agent);
        // 同一个 agent 可能被 created 多次（resume/HMR）；重复注册会让「请求头里同名工具」出现多条，
        // 自动审查（auto-review）按名字取 schema 时会判 ambiguous。这里先查已存在再注册。
        const existing = (name: any) => {
          try {
            // 注意：get(name, scope) 的第二个参数是 agent（scope key），不是 ctx；
            // 传错会拿到全局视图（永远 undefined），去重就形同虚设。
            return typeof actx.tools.get === 'function' ? actx.tools.get(name, agent) : undefined;
          } catch { return undefined; }
        };
        // 同一个 agent 被重新 created（resume / HMR 重载）时，先释放上一代注册，
        // 否则请求头里会出现两条同名 schema，自动审查会判 ambiguous。
        const previousDispose = agentToolDisposers.get(agent);
        if (typeof previousDispose === 'function') {
          try { previousDispose(); } catch { /* ignore */ }
          agentToolDisposers.delete(agent);
          appendToolsLog(cfg.dataDir, { ev: 'agent-recreated', sid: splitSession(agent?.session) ?? null });
        }
        const disposers: any = [];
        const registered: any = [];
        for (const def of buildToolDefinitions(agent)) {
          if (existing(def.name)) { registered.push(def.name + '(已存在,跳过)'); continue; }
          try {
            const dispose = actx.tools.register(def);
            if (typeof dispose === 'function') disposers.push(dispose);
            registered.push(def.name);
          } catch (e: any) {
            log.warn(`[livingmemory] 注册工具 ${def.name} 失败: ${e?.message || e}`);
            appendToolsLog(cfg.dataDir, { ev: 'register-error', name: def.name, error: String(e?.message || e) });
          }
        }
        try {
          const definitions = typeof actx.tools.getAll === 'function' ? actx.tools.getAll(agent) : [];
          const names = Array.isArray(definitions) ? definitions.map((x: any) => x && x.name) : [];
          const memoryCount = names.filter((n: any) => n === 'memory').length;
          const writeCount = names.filter((n: any) => n === 'memory_write').length;
          appendToolsLog(cfg.dataDir, { ev: 'agent-created', trigger, sid: splitSession(agent?.session) ?? null, registered, total: names.length, dupMemory: Math.max(0, memoryCount - 1), dupWrite: Math.max(0, writeCount - 1) });
        } catch (e: any) {
          // 真实 tools.getAll 遇到同名冲突会抛错；不能把最关键的重复故障静默吞掉。
          appendToolsLog(cfg.dataDir, { ev: 'diagnostic-error', trigger, sid: splitSession(agent?.session) ?? null, error: String(e?.message || e) });
        }
        syncAgentTools(agent, true);
        if (!disposers.length) {
          appendToolsLog(cfg.dataDir, { ev: 'register-skip', trigger, sid: splitSession(agent?.session) ?? null, registered, reason: 'no-new-registration' });
          return;
        }
        const disposeAll = actx.effect(() => () => {
          for (const d of disposers) { try { d(); } catch { /* ignore */ } }
        });
        agentToolDisposers.set(agent, disposeAll);
        log.info(`[livingmemory] 已为 agent ${splitSession(agent?.session) ?? '?'} 注册 ${disposers.length} 个工具`);
      } catch (e: any) {
        log.warn(`[livingmemory] agent 工具注册失败（已跳过）: ${e?.message || e}`);
      }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }: any) => registerAgentTools(agent));

    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        for (const dispose of agentToolDisposers.values()) { try { dispose(); } catch { /* ignore */ } }
        agentToolDisposers.clear();
        for (const entry of agentToolRestrictions.values()) { try { entry.dispose?.(); } catch { /* ignore */ } }
        agentToolRestrictions.clear();
        agentsBySession.clear();
      });
    }
  }

  /**
   * 插件热重载不会重放 agent/created，但旧注册的 disposer 已随卸载执行。
   * 每次重新激活都扫一遍当前存活 Agent；每次调用先释放本插件上一代注册，
   * 再按需注册，事件与扫尾可安全重叠。
   */
  optionalInject(['agents'], (c: any) => {
    try {
      const agents = typeof c.agents?.list === 'function' ? c.agents.list() : [];
      for (const agent of agents) registerAgentTools(agent, 'sweep');
      appendToolsLog(cfg.dataDir, { ev: 'agents-reconciled', count: agents.length });
    } catch (e: any) {
      log.warn(`[livingmemory] 存活 Agent 工具扫尾失败: ${e?.message || e}`);
      appendToolsLog(cfg.dataDir, { ev: 'agents-reconcile-error', error: String(e?.message || e) });
    }
  }, 'agents');

  // ── 系统提示（可选注入，不占用根 inject）────────────────────
  if (cfg.role === 'host') {
    optionalInject(['systemPrompt'], (c: any) => {
      try {
        const sp = c.systemPrompt;
        if (!sp || typeof sp.section !== 'function') {
          log.warn('[livingmemory] systemPrompt 不可用，跳过系统提示段');
          return;
        }
        const stopSection = sp.section({
          name: 'livingmemory',
          order: 900,
          text: (context: any) => {
            const mode = sessionModeFor(context?.session);
            if (mode === 'disabled') return '';
            if (mode === 'inject-only') {
              return [
                '## 长期记忆（LivingMemory · 仅注入）',
                '- 本会话只允许检索、读取与自动注入已有记忆。',
                '- 不要调用 memory_write，也不要用 memory 的 forget 修改记忆；本会话不会采集或自动提取。',
                '- 召回块可能过时或有误：与当前对话冲突时，以当前对话为准。',
              ].join('\n');
            }
            return [
              '## 长期记忆（LivingMemory）',
              '- 记忆由本机 SQLite 保存，跨会话有效；自动召回块出现在消息流里，标记为 <RAG-Faiss-Memory>。',
              '- 召回块可能过时或有误：与当前对话冲突时，以当前对话为准。',
              '- 需要查历史决策/偏好/约定时主动调用 memory 工具（action=search 或 timeline）。',
              '- 值得长期保留的事实、偏好、约定、计划，用 memory_write 写入。',
            ].join('\n');
          },
        });
        if (typeof stopSection === 'function') c.effect(() => stopSection);
      } catch (e: any) {
        log.warn(`[livingmemory] 系统提示注册失败: ${e?.message || e}`);
      }
    }, 'systemPrompt');
  }

  // ── 自动召回注入（agent/pre-step，根作用域事件）───────────────
  const ledger = new InjectLedger(cfg.recallDedupTurns);
  const followupCarry = new FollowupCarry();
  if (cfg.role === 'host' && cfg.autoRecall && typeof ctx.on === 'function') {
    const handler = async (payload: any, next: any) => {
      const decision = await next();
      if (!decision || decision.kind !== 'enter') return decision;
      if (payload?.signal?.aborted === true) return decision;
      const session = payload?.agent?.session;
      const sid = splitSession(session);
      refreshConfig();
      if (!sessionModes.sessionModeCapabilities(sessionModeFor(session)).inject) {
        if (sid) followupCarry.clearSession(sid);
        return decision;
      }
      if (!followupCarrySettings(cfg).enabled) followupCarry.clearAll();
      let hadUserInput = false;
      try {
        const details = pickUserInputDetails(decision.messages);
        if (!details.length) return decision;
        hadUserInput = true;
        const inputs = details.map((item: any) => item.text);
        const query = inputs.join('\n').slice(0, 2000);
        // 仅使用显式身份字段；同一轮多输入的 sender 缺失/冲突时不携带，也不沿用旧锚点。
        const senderIds = details.map((item: any) => item.senderId);
        const sameSender = senderIds.every((id: any) => id === senderIds[0]);
        let carryIdentity: any = null;
        if (sameSender) {
          carryIdentity = carryIdentityOf({
            sessionId: sid,
            personaId: personaIdOf({ payload, session, cfg }),
            senderId: senderIds[0],
          });
          followupCarry.clearSessionExcept(carryIdentity);
        } else if (sid) {
          followupCarry.clearSession(sid);
        }
        const started = Date.now();
        const res = await searchMemory(query, sid, cfg.recallTopK);
        // 检索可能跨网络等待；若等待期间切到禁用，不再记录或注入本次结果。
        const followup = followupCarrySettings(cfg);
        if (!followup.enabled) followupCarry.clearAll();
        const capsAfter = sessionModes.sessionModeCapabilities(sessionModeFor(session));
        if (!capsAfter.inject) {
          if (sid) followupCarry.clearSession(sid);
          return decision;
        }
        const recent = sid ? ledger.recentIds(sid) : new Set<number>();
        const hits: any[] = (res.hits || []).filter((h: any) => h.id && !recent.has(h.id));
        const topK = Math.max(1, Math.floor(Number(cfg.recallTopK) || 12));
        if (followup.enabled && carryIdentity) {
          if (hits.length < topK && isFollowupText(query, followup.maxChars)) {
            // 需要携带时：无论命中/失效/过期都只消费一次；成功承接后本轮不写新锚点（禁止链式携带）。
            const anchor = followupCarry.consume(carryIdentity, {
              ttlSec: followup.ttlSec,
              nowSec: Date.now() / 1000,
            });
            let restored = false;
            if (anchor) {
              const recallMod = mod('recall');
              if (modOk(recallMod) && typeof recallMod.resolveFollowupAnchor === 'function') {
                const anchorHit = recallMod.resolveFollowupAnchor(db, {
                  memoryId: anchor.memoryId,
                  identity: anchor.identity,
                  scope: cfg.recallScope || 'session-first',
                  recentIds: recent,
                });
                if (anchorHit) {
                  restored = true;
                  if (!hits.some((h: any) => Number(h.id) === Number(anchorHit.id))) hits.push(anchorHit);
                }
              }
            }
            // 只有“本轮确实承接了上一条 anchor”才禁止本轮结果成为下轮锚点；
            // 没取到/已过期/校验拒绝而没有发生承接时，本轮仍按普通结果更新（绝不把旧 id 传下去）。
            if (!restored) {
              if (hits.length > 0) followupCarry.remember(carryIdentity, hits[0].id, Date.now() / 1000);
              else followupCarry.clear(carryIdentity);
            }
          } else if (hits.length > 0) {
            // 普通轮：只留下本轮正常召回的首条；下轮若携带也只消费这一条。
            followupCarry.remember(carryIdentity, hits[0].id, Date.now() / 1000);
          } else {
            followupCarry.clear(carryIdentity);
          }
        }
        const block = formatRecallBlock(hits, { tokenBudget: cfg.recallTokenBudget, nowSec: Date.now() / 1000 });
        if (!block.text) return decision;
        if (sid) ledger.record(sid, payload?.turn ?? 0, hits.map((h: any) => h.id));
        if (capsAfter.write) {
          try {
            db.prepare('INSERT INTO recall_log(session_id, query, hit_count, injected_chars, top_score, created_at) VALUES(?,?,?,?,?,?)')
              .run(sid, query.slice(0, 500), hits.length, block.chars, Number(hits[0]?.score ?? 0), Date.now() / 1000);
          } catch { /* 遥测失败不影响注入 */ }
        }
        log.debug(`[livingmemory] recall ${hits.length} hits, ${block.chars} chars, ${Date.now() - started}ms`);
        return {
          ...decision,
          messages: [...decision.messages, makeContextMessage(block.text, { kind: 'livingmemory', form: 'recall' })],
        };
      } catch (e: any) {
        if (hadUserInput && sid) followupCarry.clearSession(sid);
        log.warn(`[livingmemory] 自动召回失败（已跳过）: ${e?.message || e}`);
        return decision;
      }
    };
    try {
      ctx.on('agent/pre-step', handler, { prepend: true });
    } catch (e: any) {
      log.warn(`[livingmemory] 注册 agent/pre-step 失败: ${e?.message || e}`);
    }
  }

  // ── 采集（session/event，根作用域事件）─────────────────────
  /** 抽取入口（函数级声明：采集钩子与启动补跑都要用，不能只活在 if 块里）。 */
  let kickExtract: any = null;
  if (cfg.capture && typeof ctx.on === 'function') {
    const pendingTurns = new Map();
    const extractRunning = new Set();
    const extractWaiting: any = [];
    const maxConcurrent = Math.max(1, Math.min(16, Number(cfg.extractMaxConcurrent) || 2));

    kickExtract = (sid: any, { force = false, reason = 'threshold' }: any = {}) => {
      refreshConfig();
      if (sessionModeForId(sid) !== 'enabled') return;
      const ex = getExtractor();
      if (!ex || !sid || extractRunning.has(sid)) return;
      if (extractRunning.size >= maxConcurrent) {
        const queued = extractWaiting.find((item: any) => item.sid === sid);
        if (queued) { queued.force = queued.force || force; queued.reason = reason; }
        else extractWaiting.push({ sid, force, reason });
        appendExtractLog(cfg.dataDir, { ev: 'extract-queued', sid, reason, active: extractRunning.size, waiting: extractWaiting.length });
        return;
      }
      extractRunning.add(sid);
      const startedAt = Date.now();
      const watchdogMs = Math.max(5000, Number(cfg.extractWatchdogMs) || 180000);
      appendExtractLog(cfg.dataDir, { ev: 'extract-start', sid, reason, force });
      let settled = false;
      const finish = (record: any) => {
        if (settled) return;
        settled = true;
        extractRunning.delete(sid);
        appendExtractLog(cfg.dataDir, { ...record, sid, reason, ms: Date.now() - startedAt });
        let queued = extractWaiting.shift();
        // 切换模式时已排队但未开始的任务直接放弃，且不能卡住其他会话的队列。
        while (queued && sessionModeForId(queued.sid) !== 'enabled') queued = extractWaiting.shift();
        if (queued) setTimeout(() => { kickExtract(queued.sid, { force: queued.force, reason: queued.reason }); }, 0);
      };
      const watchdog = setTimeout(() => {
        finish({ ev: 'extract-timeout', watchdogMs });
        log.warn(`[livingmemory] 抽取超过 ${watchdogMs}ms 未结束（已释放锁，等下一轮）session=${sid}`);
      }, watchdogMs);
      if (typeof watchdog.unref === 'function') watchdog.unref();
      Promise.resolve()
        .then(() => ex.run(sid, { force }))
        .then((r: any) => {
          clearTimeout(watchdog);
          if (r && !r.skipped) log.info(`[livingmemory] 抽取完成 session=${sid} created=${r.created ?? 0} embedded=${r.embedded ?? 0}`);
          finish({ ev: 'extract-done', created: r?.created ?? 0, merged: r?.merged ?? 0, embedded: r?.embedded ?? 0, skipped: !!r?.skipped, skipReason: r?.reason || null, failed: !!r?.failed, error: r?.error || null });
        })
        .catch((e: any) => { clearTimeout(watchdog); finish({ ev: 'extract-error', error: String(e && e.message || e) }); log.warn(`[livingmemory] 抽取失败 session=${sid}: ${e?.message || e}`); });
    };

    try {
      ctx.on('session/event', (session: any, event: any) => {
        const sid = splitSession(session);
        if (!sid || !event) return;
        try {
          // 记录这个会话当前实际在用的模型路由（llmRoute='session' 时要复用它）。
          // 这只是内存元数据，不写记忆；只读/禁用也应跟随最新的会话模型。
          if (event.type === 'request/header') {
            const rc = event.data?.header?.config;
            if (rc && rc.provider && rc.model) {
              routeBySession.set(sid, { provider: String(rc.provider), model: String(rc.model) });
            }
            return;
          }
          if (sessionModeFor(session) !== 'enabled') return;
          if (event.type === 'user/message') {
            const msg = event.data;
            const text = textOf(msg);
            if (!text.trim()) return;
            dbmod.appendMessage(db, { session_id: sid, role: 'user', content: text, timestamp: Date.now() / 1000, metadata: { source: msg?.source?.kind || 'user' } });
          } else if (event.type === 'assistant/message') {
            const msg = event.data?.message ?? event.data;
            const text = textOf(msg);
            const toolCalls = Array.isArray(msg?.content)
              ? msg.content.filter((block: any) => block?.type === 'tool-call' && block.name).map((block: any) => String(block.name))
              : [];
            if (!text.trim() && toolCalls.length === 0) return;
            dbmod.appendMessage(db, {
              session_id: sid, role: 'assistant', content: text, timestamp: Date.now() / 1000,
              metadata: { source: 'model', ...(toolCalls.length ? { tool_calls: toolCalls, tool_round: true } : {}) },
            });
            // 工具轮次保留原文与工具名，但不推进普通对话抽取阈值。
            if (toolCalls.length) return;
            const n = (pendingTurns.get(sid) || 0) + 1;
            pendingTurns.set(sid, n);
            if (n >= Math.max(1, cfg.extractTriggerTurns)) {
              pendingTurns.set(sid, 0);
              kickExtract(sid);
            }
          }
        } catch (e: any) {
          log.debug(`[livingmemory] 采集失败: ${e?.message || e}`);
        }
      });
    } catch (e: any) {
      log.warn(`[livingmemory] 注册 session/event 失败: ${e?.message || e}`);
    }

    try {
      const onSessionTeardown = (reason: string) => (session: any) => {
        const sid = splitSession(session);
        if (sessionModeFor(session) !== 'enabled') return;
        // kickExtract 已有会话级并发去重，ex.run 在无待抽取消息时直接跳过；
        // 旧事件名 session/end 与 DSH 实际派发的 session/disposed 重叠触发也安全。
        if (sid && typeof kickExtract === 'function') kickExtract(sid, { force: true, reason });
      };
      ctx.on('session/end', onSessionTeardown('session-end'));
      ctx.on('session/disposed', onSessionTeardown('session-disposed'));
    } catch { /* ignore */ }
  }

  // ── 生命周期巡检 ─────────────────────────────────────────
  if (cfg.role === 'host') {
    const timers: any = [];
    if (cfg.decaySweepIntervalMs > 0) {
      const t1 = setInterval(() => {
        try {
          const decayMod = mod('decay');
          if (!modOk(decayMod) || typeof decayMod.sweep !== 'function') return;
          const r = decayMod.sweep(db, cfg);
          if (r && (r.dormant || r.expired)) log.info(`[livingmemory] 衰减巡检 dormant=${r.dormant} expired=${r.expired}`);
        } catch (e: any) { log.warn(`[livingmemory] 衰减巡检失败: ${e?.message || e}`); }
      }, cfg.decaySweepIntervalMs);
      t1.unref?.();
      timers.push(t1);
    }
    if (cfg.patrolEnabled) {
      let lastPatrolDay = '';
      const t2 = setInterval(() => {
        try {
          const d = new Date();
          const day = d.toISOString().slice(0, 10);
          if (d.getHours() !== cfg.patrolHour || day === lastPatrolDay) return;
          lastPatrolDay = day;
          const consolidateMod = mod('consolidate');
          if (!modOk(consolidateMod) || typeof consolidateMod.consolidate !== 'function') return;
          const r = consolidateMod.consolidate(db, cfg);
          log.info(`[livingmemory] 夜间整理 merged=${r?.merged ?? 0} superseded=${r?.superseded ?? 0}`);
        } catch (e: any) { log.warn(`[livingmemory] 夜间整理失败: ${e?.message || e}`); }
      }, 15 * 60 * 1000);
      t2.unref?.();
      timers.push(t2);
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { for (const t of timers) clearInterval(t); });
  }

  // ── 看板（webServer 可选注入）────────────────────────────
  if (cfg.role === 'host' && cfg.dashboard) {
    optionalInject(['webServer'], (c: any) => {
      try {
        const webServer = c.webServer;
        if (!webServer || typeof webServer.register !== 'function') {
          dashboardMounted = false;
          log.warn('[livingmemory] webServer 不可用，看板未挂载');
          return;
        }
        const api = mod('api');
        if (!modOk(api) || typeof api.registerRoutes !== 'function') {
          log.warn('[livingmemory] 看板模块 src/api.js 不可用，看板未挂载');
          return;
        }
        const dispose = api.registerRoutes(webServer, c, {
      db,
      cfg,
      logger: log,
      writeMemory,
      // resummarize 需要 LLM key；插件根作用域没有 inject 'credentials'，
      // 所以这里传一个包装对象（与 MemoryExtractor 用的是同一份 credentialsSvc）。
      credentials: { resolve: async (ref: any) => (credentialsSvc ? credentialsSvc.resolve(ref) : undefined) },
    });
        if (typeof dispose === 'function') c.effect(() => dispose);
        dashboardMounted = true;
        log.info(`[livingmemory] 看板已挂载 ${cfg.dashboardBasePath}/`);
        appendActivationLog(cfg.dataDir, {
          event: 'dashboard-mounted', pid: process.pid, applyMs: Date.now() - tApply,
          openMs, lateMods: Object.keys(lateMods), role: cfg.role,
          dashboardConfig: cfg.dashboard, dashboardMounted,
          basePath: cfg.dashboardBasePath,
        });
      } catch (e: any) {
        dashboardMounted = false;
        log.warn(`[livingmemory] 看板挂载失败: ${e?.message || e}`);
      }
    }, 'webServer');
  }

  // ── 激活后补跑积压会话（自愈：阈值触发可能被漏掉/进程重启丢失）──
  if (cfg.role === 'host' && cfg.capture && cfg.catchUpOnStart) {
    const delay = Math.max(0, Number(cfg.catchUpDelayMs) || 15000);
    const timer = setTimeout(() => {
      try {
        if (typeof kickExtract !== 'function') {
          appendExtractLog(cfg.dataDir, { ev: 'catchup-skip', reason: 'kickExtract-missing' });
          return;
        }
        const minPending = Math.max(1, Number(cfg.extractTriggerTurns) || 6);
        const rows = db.prepare(`SELECT session_id, COUNT(*) c FROM messages
                                 WHERE extracted = 0 GROUP BY session_id
                                 HAVING c >= ? ORDER BY c DESC LIMIT 20`).all(minPending);
        appendExtractLog(cfg.dataDir, { ev: 'catchup-scan', candidates: rows.length, minPending });
        if (!rows.length) return;
        log.info(`[livingmemory] 启动补跑：${rows.length} 个会话有积压消息`);
        let i = 0;
        const next = () => {
          if (i >= rows.length) return;
          const sid = rows[i++].session_id;
          try { kickExtract(sid, { force: true, reason: 'catch-up' }); } catch (e: any) { appendExtractLog(cfg.dataDir, { ev: 'catchup-error', sid, error: String(e && e.message || e) }); }
          setTimeout(next, 1500);
        };
        next();
      } catch (e: any) {
        appendExtractLog(cfg.dataDir, { ev: 'catchup-failed', error: String(e && e.message || e) });
      }
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    if (typeof ctx.effect === 'function') ctx.effect(() => () => clearTimeout(timer));
  }

  const applyMs = Date.now() - tApply;
  log.info(`[livingmemory] 激活完成 apply=${applyMs}ms openDb=${openMs}ms 惰性模块=${Object.keys(lateMods).length}（工具在 agent/created 按 agent 注册）`);
  appendActivationLog(cfg.dataDir, {
    pid: process.pid, applyMs, openMs, lateMods: Object.keys(lateMods), role: cfg.role,
    dashboardConfig: cfg.dashboard, dashboardMounted, basePath: cfg.dashboardBasePath,
  });
}

module.exports = { name, apply, inject, Config };
module.exports.default = module.exports;
