/**
 * dsh-livingmemory-next · 浏览器侧模块（官方 Client 半边）
 *
 * 形态（对齐 DSH 0.2.3-alpha.3 的真实签名，不要凭记忆改）：
 *   · `exports.inject` 声明本模块要用的 Client 服务；Cordis 等它们到齐才跑 `apply`，
 *     所以 apply 里**不需要**任何 `ctx.get(...)` 轮询/重试（旧 client.js 的重试是
 *     「没声明 inject + 早于服务就绪」留下的补丁，官方契约下不再需要）。
 *   · `slots.inject(key, cb)` = 「等这个槽位被声明出来，然后注册」；cb 返回 disposer，
 *     归属本插件的 fiber，卸载即回收。
 *   · 官方 slot 组件拿到的 props 里，`inject` 的普通成员原样透传；唯独保留键 `hooks`
 *     里放的是**裸可观察源**（`{ getSnapshot, subscribe }`），框架把它合成成组件侧的
 *     `use<Name>` 选择器 Hook —— 所以组件里写 `useSettings(selector)`。
 *   · locale 双向：`ctx.locale.register(ns, { zh, en })` 注册双语基线，`ctx.locale.bind(ns)`
 *     拿 `t`；同时把 ns 写进 `settings.section` / `conversation.view` 注册项的 `locale`
 *     字段，框架据此注入组件里的 `t`（`label()` 里也用同一个 `t`，导航即时换语言）。
 *
 * 运行时可用的模块只有 `react` 与 `react/jsx-runtime`（宿主模块表提供），其余一律不 require。
 * 类型全部本文件自写（宿主契约 + 字段目录），不引任何 Harness Client 包。
 */

import { jsx, jsxs, Fragment } from 'react/jsx-runtime';
// Hook 只能从 `react` 本体来（jsx-runtime 不导出 Hook）。`react` 与
// `react/jsx-runtime` 都是宿主模块表的共享行 —— 官方 client 包同样
// `require("react")`（见 dsh-timeline / dsh-experimental-liveshare 的 dist/client.js）。
// 本插件不 import 任何 Harness Client 包。
import { useState, useEffect, useCallback, useRef } from 'react';

/* ─────────────────────────── 双语词典 ─────────────────────────── */

const zh = {
  nav: '记忆',
  boardTab: '记忆',

  tabExtract: '抽取',
  tabVector: '向量与精排',
  tabRecall: '召回与采集',
  tabBoard: '看板',

  unspecified: '未设置（跟随默认）',
  customOption: '自定义',
  save: '保存',
  discard: '放弃修改',
  reload: '重新读取',
  retry: '重试',
  loading: '读取中…',
  unavailable: '此部署没有暴露本插件的配置节（namespace livingmemory 未服务）。',
  readOnly: '当前配置文档是只读的，保存按钮已禁用。',
  dirty: '有未保存的修改',
  saving: '保存中…',
  saveOk: '已保存',
  conflict: '保存未被接受：配置可能已被别处改动，或有字段不被当前 Host schema 接受。输入已保留，请核对后再存。',
  saveFailed: '保存失败',
  invalid: '校验未通过',
  invalidJson: '必须是 JSON 对象，例如 {"temperature":0.2}',
  invalidNumber: '请输入数字',
  invalidInteger: '请输入整数',
  invalidRange: '超出允许范围',
  invalidRef: '密钥引用只能包含字母、数字与下划线，且不能以数字开头',
  invalidPath: '路径必须以 / 开头',

  sectionLlm: '模型来源',
  sectionLlmFixed: '固定模型',
  sectionLlmExtra: '额外参数',
  sectionEmbedding: '向量（embedding）',
  sectionRerank: '精排（rerank）',
  sectionRecall: '召回注入',
  sectionCollect: '采集',
  sectionDashboard: '看板与客户端',
  sectionRuntime: '运行开关',
  llmCatalog: '从 DSH 当前模型目录选择',
  llmFixedHint: '固定模型使用 DSH 已配置的 provider、端点与凭据。',
  llmFixedMissing: '请选择 DSH 模型；空路由不会调用 DSH，兼容直连需要在 profile 中另行配置。',
  llmNoFallback: '未设置固定模型，回退可能不可用',
  llmEffortUnsupported: '当前模型不支持推理档，请恢复“跟随模型默认”。',
  effortDefault: '跟随模型默认',

  llmRoute: '模型来源',
  llmSessionHint: '复用当前会话的 provider 和 model；无法取得会话路由或调用失败时，回退到固定模型的兼容直连配置。',
  llmProvider: 'Provider',
  llmModel: '模型',
  llmReasoningEffort: '推理强度',
  llmBaseUrl: 'Base URL',
  llmApiKeyRef: 'LLM 密钥引用',
  llmExtraBody: '额外请求体（JSON 对象）',
  llmTemperature: '温度',
  llmMaxTokens: '最大输出 tokens',

  embedding: '向量模式',
  embeddingBaseUrl: 'Embedding Base URL',
  embeddingModel: 'Embedding 模型',
  embeddingApiKeyRef: 'Embedding 密钥引用',
  embeddingBatch: '批大小',
  embeddingTimeoutMs: '超时（毫秒）',

  rerank: '启用精排',
  rerankBaseUrl: 'Rerank Base URL',
  rerankModel: 'Rerank 模型',
  rerankApiKeyRef: 'Rerank 密钥引用',
  rerankWeight: '精排权重',
  rerankTopN: '精排结果条数',
  rerankCandidateK: '候选条数',
  rerankTimeoutMs: '超时（毫秒）',

  recallTopK: '召回条数 topK',
  recallTokenBudget: 'token 预算',
  recallMinScore: '最低相关度',
  recallScope: '召回范围',

  extractTriggerTurns: '触发轮数',
  extractMaxMessages: '单次最多消息数',
  extractTimeoutMs: '抽取超时（毫秒）',
  userTitle: '抽取时的用户称呼',

  capture: '采集对话到记忆库',
  autoRecall: '自动召回并注入',
  debug: '调试日志',

  dashboard: '启用看板',
  dashboardBasePath: '看板挂载路径',
  clientTabLabel: '会话标签名',

  opt_llmRoute_session: '跟随当前会话模型',
  opt_llmRoute_fixed: '固定使用下面的模型',
  opt_embedding_full: '写入与查询都做向量',
  opt_embedding_query: '只做查询向量（写入用词面）',
  opt_embedding_off: '关闭向量',
  opt_recallScope_sessionfirst: '先本会话，不足再全局',
  opt_recallScope_global: '只看全局',
  opt_recallScope_sessiononly: '只看本会话',

  secretConfigured: '已配置',
  secretNotConfigured: '凭据库无此项（可能使用回退）',
  secretWritable: '可写',
  secretReadOnly: '只读（来自环境或其他来源）',
  secretNew: '新密钥值',
  secretSave: '写入密钥',
  secretClear: '清除密钥',
  secretClearConfirm: '清除后不可恢复，确认清除？',
  secretYes: '确认清除',
  secretNo: '取消',
  secretSaving: '写入中…',
  secretSaved: '密钥已写入',
  secretCleared: '密钥已清除',
  secretFailed: '密钥写入失败',
  secretHint: '密钥只上行、不回显；留空不改动。徽章仅表示 DSH 凭据库，环境变量或 secrets.json 中的同名密钥仍可生效。',
  secretNoRef: '先填写密钥引用名，才能写入密钥。',
  secretUnknown: '状态未知（读取失败）',

  boardHint: '会话右侧标签 → 看板地址',

  sessionControl: '记忆注入',
  sessionEnabled: '启用',
  sessionInjectOnly: '仅注入',
  sessionDisabled: '禁用',
  sessionEnabledHint: '读取、注入、写入与自动提取全部开启',
  sessionInjectOnlyHint: '可读取和注入，不写入、不采集或自动提取',
  sessionDisabledHint: '本会话完全停用记忆功能',
  sessionScopeHint: '仅影响当前会话，不影响其他对话',
  sessionMenu: '选择当前会话的记忆模式',
  sessionToggleTitle: '点击切换启用/禁用；右侧箭头可选择仅注入',
  sessionCommandStatus: '本会话记忆模式',
  sessionUsage: '用法：/livingmemory on、/livingmemory inject、/livingmemory off',
  sessionFailed: '模式切换失败，请确认宿主已加载新版插件后重试。',
} as const;

type Dict = { [K in keyof typeof zh]: string };

const en: Dict = {
  nav: 'Memory',
  boardTab: 'Memory',

  tabExtract: 'Extraction',
  tabVector: 'Vectors & Rerank',
  tabRecall: 'Recall & Capture',
  tabBoard: 'Dashboard',

  unspecified: 'Not set (inherit)',
  customOption: 'Custom',
  save: 'Save',
  discard: 'Discard',
  reload: 'Reload',
  retry: 'Retry',
  loading: 'Loading…',
  unavailable: 'This deployment does not serve this plugin’s settings section (namespace livingmemory).',
  readOnly: 'The settings document is read-only, so saving is disabled.',
  dirty: 'Unsaved changes',
  saving: 'Saving…',
  saveOk: 'Saved',
  conflict: 'The save was not accepted: settings may have changed elsewhere, or a field is not accepted by this Host schema. Your input was kept — check it and save again.',
  saveFailed: 'Save failed',
  invalid: 'Invalid',
  invalidJson: 'Must be a JSON object, e.g. {"temperature":0.2}',
  invalidNumber: 'Enter a number',
  invalidInteger: 'Enter a whole number',
  invalidRange: 'Outside the allowed range',
  invalidRef: 'Letters, digits and underscores only, not starting with a digit',
  invalidPath: 'Must start with /',

  sectionLlm: 'Model source',
  sectionLlmFixed: 'Fixed model',
  sectionLlmExtra: 'Additional parameters',
  sectionEmbedding: 'Embedding',
  sectionRerank: 'Rerank',
  sectionRecall: 'Recall injection',
  sectionCollect: 'Capture',
  sectionDashboard: 'Dashboard & client',
  sectionRuntime: 'Runtime switches',
  llmCatalog: 'Pick from the current DSH model catalog',
  llmFixedHint: 'The fixed model uses the provider, endpoint, and credentials configured in DSH.',
  llmFixedMissing: 'Select a DSH model. An empty route cannot use DSH; a compatible direct connection must be configured separately in the profile.',
  llmNoFallback: 'No fixed model is set, so fallback may be unavailable',
  llmEffortUnsupported: 'This model does not support reasoning efforts. Restore “Model default”.',
  effortDefault: 'Model default',

  llmRoute: 'Model source',
  llmSessionHint: 'Reuses the current conversation provider and model. If the route is unavailable or the call fails, extraction falls back to the fixed model’s compatible direct connection.',
  llmProvider: 'Provider',
  llmModel: 'Model',
  llmReasoningEffort: 'Reasoning effort',
  llmBaseUrl: 'Base URL',
  llmApiKeyRef: 'LLM secret reference',
  llmExtraBody: 'Extra request body (JSON object)',
  llmTemperature: 'Temperature',
  llmMaxTokens: 'Max output tokens',

  embedding: 'Embedding mode',
  embeddingBaseUrl: 'Embedding base URL',
  embeddingModel: 'Embedding model',
  embeddingApiKeyRef: 'Embedding secret reference',
  embeddingBatch: 'Batch size',
  embeddingTimeoutMs: 'Timeout (ms)',

  rerank: 'Enable rerank',
  rerankBaseUrl: 'Rerank base URL',
  rerankModel: 'Rerank model',
  rerankApiKeyRef: 'Rerank secret reference',
  rerankWeight: 'Rerank weight',
  rerankTopN: 'Reranked results',
  rerankCandidateK: 'Candidates',
  rerankTimeoutMs: 'Timeout (ms)',

  recallTopK: 'Recall topK',
  recallTokenBudget: 'Token budget',
  recallMinScore: 'Minimum score',
  recallScope: 'Recall scope',

  extractTriggerTurns: 'Trigger turns',
  extractMaxMessages: 'Max messages per run',
  extractTimeoutMs: 'Extraction timeout (ms)',
  userTitle: 'User title used in extraction',

  capture: 'Capture conversation into memory',
  autoRecall: 'Auto recall and inject',
  debug: 'Debug logging',

  dashboard: 'Enable dashboard',
  dashboardBasePath: 'Dashboard mount path',
  clientTabLabel: 'Conversation tab name',

  opt_llmRoute_session: 'Follow the current session model',
  opt_llmRoute_fixed: 'Use the model below',
  opt_embedding_full: 'Embed on write and query',
  opt_embedding_query: 'Query only (lexical indexing on write)',
  opt_embedding_off: 'Disabled',
  opt_recallScope_sessionfirst: 'Session first, then global',
  opt_recallScope_global: 'Global only',
  opt_recallScope_sessiononly: 'This session only',

  secretConfigured: 'Configured',
  secretNotConfigured: 'Not in DSH store (fallback may apply)',
  secretWritable: 'writable',
  secretReadOnly: 'read-only (environment or another source)',
  secretNew: 'New secret value',
  secretSave: 'Store secret',
  secretClear: 'Clear secret',
  secretClearConfirm: 'This cannot be undone. Clear it?',
  secretYes: 'Clear it',
  secretNo: 'Cancel',
  secretSaving: 'Storing…',
  secretSaved: 'Secret stored',
  secretCleared: 'Secret cleared',
  secretFailed: 'Storing the secret failed',
  secretHint: 'Secrets are sent upward only and never echoed. The badge only reflects the DSH credential store; a matching environment variable or secrets.json entry can still be used.',
  secretNoRef: 'Fill in the reference name before storing a secret.',
  secretUnknown: 'Unknown (read failed)',

  boardHint: 'Conversation tab → dashboard address',

  sessionControl: 'Memory injection',
  sessionEnabled: 'Enabled',
  sessionInjectOnly: 'Inject only',
  sessionDisabled: 'Disabled',
  sessionEnabledHint: 'Read, inject, write, and automatic extraction are all on',
  sessionInjectOnlyHint: 'Read and inject only; no writing, capture, or automatic extraction',
  sessionDisabledHint: 'Turn off every memory capability for this conversation',
  sessionScopeHint: 'Applies only to this conversation',
  sessionMenu: 'Choose the memory mode for this conversation',
  sessionToggleTitle: 'Click to toggle enabled/disabled; use the arrow for inject-only',
  sessionCommandStatus: 'Memory mode for this conversation',
  sessionUsage: 'Usage: /livingmemory on, /livingmemory inject, or /livingmemory off',
  sessionFailed: 'Could not change the mode. Make sure the Host has loaded the new plugin, then retry.',
};

const dictionaries: Record<string, Dict> = { zh, en };

/** locale 命名空间：既作字典名，也作 slot 注册项的 `locale` 字段。 */
const LOCALE_NS = 'livingmemory';
/** 设置节 id = 设置文档 namespace = `ctx.configForms.get(...)` 的键。 */
const SECTION_ID = 'livingmemory';
/** 会话目标视图 id。 */
const BOARD_VIEW_ID = 'livingmemory-board';
const SESSION_CONTROL_ID = 'livingmemory-session-mode';
const SESSION_MODE_COMMAND = 'livingmemory';
const SESSION_MODE_PROJECTION_KEY = 'livingmemoryMode';
const DEFAULT_BASE_PATH = '/livingmemory';
const DEFAULT_TAB_LABEL = '记忆';
/** `credentials.describe` 单次上限（Host 侧 zod `.max(64)`）。 */
const DESCRIBE_BATCH = 64;

/* ─────────────────────── 宿主 Client 契约（最小自写类型） ─────────────────────── */

interface HostObservable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

interface RemoteFailure {
  readonly code?: string;
  readonly message?: string;
}

interface CommandExecution {
  readonly result?: { readonly kind: 'success' | 'error'; readonly text?: string };
}

type RemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteFailure };

/** `ctx.configForms.get(id).getSnapshot()` 的形态。 */
interface ConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable';
  value: unknown;
  base: unknown;
  user: unknown;
  revision: number | undefined;
  writable: boolean;
}

/** `SettingsPathOpView`：客户端能写的两种原子操作。 */
type PathOp =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] };

interface ConfigForm {
  getSnapshot(): ConfigFormSnapshot;
  subscribe(listener: () => void): () => void;
  mutate(ops: readonly PathOp[], expectedRevision?: number): Promise<boolean>;
  set(field: string, value: unknown): Promise<boolean>;
  unset(field: string): Promise<boolean>;
}

/** `remote.credentials.describe` 的单项；值本身永不上行/回显。 */
interface CredentialInfo {
  configured: boolean;
  source?: string;
  writable: boolean;
  masked?: string;
}

interface ModelReasoningEffort {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

interface ModelCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly reasoning?: {
    readonly efforts: readonly ModelReasoningEffort[];
    readonly defaultEffort?: string;
  };
}

interface ModelProviderGroup {
  readonly id: string;
  readonly name: string;
  readonly models: readonly ModelCatalogModel[];
}

interface ModelCatalog {
  readonly groups: readonly ModelProviderGroup[];
  readonly failures?: ReadonlyArray<{ id: string; name: string; message: string }>;
}

type Translate = (key: string, params?: Record<string, unknown>) => string;

interface SlotRegistrationOptions {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  label?: string | (() => string);
  locale?: string;
  inject?: (...args: any[]) => object;
}

interface ClientContext {
  inject(deps: readonly string[], callback: (ctx: ClientContext) => void): unknown;
  slots: {
    inject(key: string, callback: () => void | (() => void)): () => void;
    register(options: SlotRegistrationOptions, component: any): () => void;
  };
  locale: {
    register(ns: string, dicts: Record<string, Record<string, string>>): () => void;
    bind(ns: string): Translate;
  };
  configForms: { get<T>(entryId: string): ConfigForm };
  remote: {
    /** DSH 0.2.3-alpha.4+：模型目录迁至 models namespace。 */
    models?: { catalog?: () => Promise<RemoteResult<ModelCatalog>> };
    /** alpha.3 兼容入口；alpha.4 仍提供 session namespace，但移除此方法。 */
    session: { modelCatalog?: () => Promise<RemoteResult<ModelCatalog>> };
    commands: {
      execute(sessionId: string, line: string, attachments: readonly unknown[]): Promise<RemoteResult<CommandExecution>>;
    };
    credentials: {
      describe(refs: string[]): Promise<RemoteResult<Record<string, CredentialInfo>>>;
      set(ref: string, value: string): Promise<RemoteResult<unknown>>;
      unset(ref: string): Promise<RemoteResult<unknown>>;
    };
  };
  effect(callback: () => void | (() => void), label?: string): () => void;
}

/* ─────────────────────────── 字段目录 ─────────────────────────── */

type FieldKind = 'enum' | 'bool' | 'int' | 'number' | 'text' | 'json' | 'ref' | 'path';

interface FieldSpec {
  /** Host schema 里的字段名，逐字一致。 */
  key: string;
  kind: FieldKind;
  /** 下拉选项的 value；文案键由 `opt_<key>_<value>` 推导（派生时去掉非字母数字）。 */
  options?: readonly string[];
  min?: number;
  max?: number;
  step?: number;
}

interface GroupSpec {
  id: string;
  /** 分组标题的词典键。 */
  title: 'sectionLlm' | 'sectionEmbedding' | 'sectionRerank' | 'sectionRecall' | 'sectionCollect' | 'sectionDashboard' | 'sectionRuntime';
  fields: readonly FieldSpec[];
}

/**
 * 可编辑字段（全部是 Host schema 里的 volatile 字段）。
 * 字段名写错只会让那一行静默「读不到」，不会报错，所以这张表是唯一真相来源。
 */
const GROUPS: readonly GroupSpec[] = [
  {
    id: 'llm',
    title: 'sectionLlm',
    fields: [
      { key: 'llmRoute', kind: 'enum', options: ['session', 'fixed'] },
      { key: 'llmProvider', kind: 'text' },
      { key: 'llmModel', kind: 'text' },
      { key: 'llmReasoningEffort', kind: 'text' },
      { key: 'llmBaseUrl', kind: 'text' },
      { key: 'llmApiKeyRef', kind: 'ref' },
      { key: 'llmExtraBody', kind: 'json' },
      { key: 'llmTemperature', kind: 'number', min: 0, max: 2, step: 0.05 },
      { key: 'llmMaxTokens', kind: 'int', min: 1 },
    ],
  },
  {
    id: 'embedding',
    title: 'sectionEmbedding',
    fields: [
      { key: 'embedding', kind: 'enum', options: ['full', 'query', 'off'] },
      { key: 'embeddingBaseUrl', kind: 'text' },
      { key: 'embeddingModel', kind: 'text' },
      { key: 'embeddingApiKeyRef', kind: 'ref' },
      { key: 'embeddingBatch', kind: 'int', min: 1, max: 128 },
      { key: 'embeddingTimeoutMs', kind: 'int', min: 100 },
    ],
  },
  {
    id: 'rerank',
    title: 'sectionRerank',
    fields: [
      { key: 'rerank', kind: 'bool' },
      { key: 'rerankBaseUrl', kind: 'text' },
      { key: 'rerankModel', kind: 'text' },
      { key: 'rerankApiKeyRef', kind: 'ref' },
      { key: 'rerankWeight', kind: 'number', min: 0, max: 1, step: 0.01 },
      { key: 'rerankTopN', kind: 'int', min: 1, max: 100 },
      { key: 'rerankCandidateK', kind: 'int', min: 2, max: 200 },
      { key: 'rerankTimeoutMs', kind: 'int', min: 100 },
    ],
  },
  {
    id: 'recall',
    title: 'sectionRecall',
    fields: [
      { key: 'recallTopK', kind: 'int', min: 1, max: 50 },
      { key: 'recallTokenBudget', kind: 'int', min: 100, max: 12000 },
      { key: 'recallMinScore', kind: 'number', min: 0, max: 1, step: 0.01 },
      { key: 'recallScope', kind: 'enum', options: ['session-first', 'global', 'session-only'] },
    ],
  },
  {
    id: 'collect',
    title: 'sectionCollect',
    fields: [
      { key: 'extractTriggerTurns', kind: 'int', min: 1, max: 500 },
      { key: 'extractMaxMessages', kind: 'int', min: 1, max: 1000 },
      { key: 'extractTimeoutMs', kind: 'int', min: 1000 },
      // 抽取提示里对用户的称呼：默认「用户」，不写死任何人的具体称呼。
      { key: 'userTitle', kind: 'text' },
      { key: 'capture', kind: 'bool' },
    ],
  },
  {
    id: 'dashboard',
    title: 'sectionDashboard',
    fields: [
      { key: 'dashboard', kind: 'bool' },
      { key: 'dashboardBasePath', kind: 'path' },
      { key: 'clientTabLabel', kind: 'text' },
    ],
  },
  {
    id: 'runtime',
    title: 'sectionRuntime',
    fields: [
      { key: 'autoRecall', kind: 'bool' },
      { key: 'debug', kind: 'bool' },
    ],
  },
];

const ALL_FIELDS: readonly FieldSpec[] = GROUPS.flatMap((group: any) => group.fields);

/** 向量与精排仍由插件直接调用，因此只在这里展示独立密钥控件。 */
const REF_FIELDS: readonly string[] = ['embeddingApiKeyRef', 'rerankApiKeyRef'];

/** 原生抽取页只暴露 DSH 调用支持的通用控制项。 */
const LLM_EXTRA_KEYS: readonly string[] = ['llmReasoningEffort', 'llmTemperature', 'llmMaxTokens'];

/* ─────────────────────────── 取值小工具 ─────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** snapshot.value → 字段表（只接受普通对象）。 */
function sectionOf(snapshot: unknown): Record<string, unknown> {
  return isRecord(snapshot) ? snapshot : {};
}

/** 任意 JSON 值 → 输入框里的文本。 */
function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** JSON 字段：空对象/非法值都归一成 ''（空文本 = 写 {}）。 */
function jsonText(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length === 0) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '';
  }
}

/** basePath 规范成 '/xxx'（去掉尾部斜杠，缺省回落默认值）。 */
function normalizeBasePath(raw: unknown): string {
  const text = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_BASE_PATH;
  return '/' + text.replace(/^\/+|\/+$/g, '');
}

/** 会话标签名：空串回落到默认「记忆」。 */
function tabLabelOf(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_TAB_LABEL;
}

/** 密钥引用名语法，与 Host `credentialRef` 同一条规则。 */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 选项文案键：`opt_<field>_<value>`，值里的非字母数字全部去掉。 */
function optionKey(field: string, value: string): string {
  return `opt_${field}_${value.replace(/[^A-Za-z0-9]/g, '')}`;
}

/* ─────────────────────────── 样式（颜色/边框/底色只用 --dsw-alias-* token） ─────────────────────────── */

const S: any = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    minWidth: 0,
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 13,
  },
  tabs: {
    display: 'flex',
    gap: 4,
    flexWrap: 'wrap',
    borderBottom: '1px solid var(--dsw-alias-border-l1)',
  },
  tab: {
    appearance: 'none',
    border: 'none',
    borderBottom: '2px solid transparent',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    padding: '8px 12px',
    cursor: 'pointer',
  },
  tabActive: {
    color: 'var(--dsw-alias-label-primary)',
    borderBottom: '2px solid var(--dsw-alias-brand-primary)',
  },
  pane: { display: 'flex', flexDirection: 'column', gap: 16 },
  group: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: 12,
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 8,
    background: 'var(--dsw-alias-bg-layer-1)',
  },
  groupTitle: { fontSize: 13, fontWeight: 600 },
  row: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
  label: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
  inline: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '6px 8px',
    font: 'inherit',
    color: 'var(--dsw-alias-label-primary)',
    background: 'var(--dsw-alias-bg-base)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 6,
  },
  inputInvalid: { borderColor: 'var(--dsw-alias-state-error-primary)' },
  textarea: { minHeight: 72, resize: 'vertical' },
  button: {
    appearance: 'none',
    font: 'inherit',
    padding: '6px 12px',
    borderRadius: 6,
    cursor: 'pointer',
    color: 'var(--dsw-alias-label-primary)',
    background: 'var(--dsw-alias-button-elevated-fill)',
    border: '1px solid var(--dsw-alias-border-l2)',
  },
  primary: {
    background: 'var(--dsw-alias-button-primary-fill)',
    color: 'var(--dsw-alias-label-primary-foreground)',
    border: '1px solid var(--dsw-alias-button-primary-fill)',
  },
  danger: { color: 'var(--dsw-alias-state-error-primary)' },
  hint: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, lineHeight: 1.5 },
  error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 },
  ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 },
  warn: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 },
  footer: {
    display: 'flex',
    gap: 8,
    alignItems: 'center',
    flexWrap: 'wrap',
    paddingTop: 8,
    borderTop: '1px solid var(--dsw-alias-border-l1)',
  },
  badge: {
    fontSize: 11,
    padding: '1px 6px',
    borderRadius: 999,
    border: '1px solid var(--dsw-alias-border-l2)',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  frameWrap: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minHeight: 0,
  },
  frame: { width: '100%', height: '100%', minHeight: 320, border: '0', display: 'block' },
};

/* ─────────────────────────── 草稿模型 ─────────────────────────── */

/**
 * 草稿按字段名存放；只放**被改动过**的字段。
 *   · 文本类字段存字符串（用户敲什么就是什么，不 trim）；
 *   · 布尔/枚举/模型三连直接存最终值。
 * 保存失败或冲突时草稿**不丢**——这是硬要求，所以在 resolve 之后才清。
 */
interface DraftState {
  touched: Record<string, boolean>;
  values: Record<string, unknown>;
}

const EMPTY_DRAFT: DraftState = { touched: {}, values: {} };

function draftHas(draft: DraftState, key: string): boolean {
  return draft.touched[key] === true;
}

function draftSet(draft: DraftState, key: string, value: unknown): DraftState {
  return { touched: { ...draft.touched, [key]: true }, values: { ...draft.values, [key]: value } };
}

function draftSetMany(draft: DraftState, patch: Record<string, unknown>): DraftState {
  const touched: any = { ...draft.touched };
  const values: any = { ...draft.values };
  for (const [key, value] of Object.entries(patch)) {
    touched[key] = true;
    values[key] = value;
  }
  return { touched, values };
}

function draftCount(draft: DraftState): number {
  return Object.keys(draft.touched).length;
}

/* ─────────────────────────── 模型目录 ─────────────────────────── */

type CatalogState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; catalog: ModelCatalog };

/** 目录里指定 id 的 provider 组。 */
function groupOf(catalog: ModelCatalog, provider: string): ModelProviderGroup | undefined {
  return catalog.groups.find((group: any) => group.id === provider);
}

/** 目录里指定 id 的 model。 */
function modelOf(catalog: ModelCatalog, provider: string, model: string): ModelCatalogModel | undefined {
  return groupOf(catalog, provider)?.models.find((candidate: any) => candidate.id === model);
}

/* ─────────────────────────── 密钥批量查询 ─────────────────────────── */

type SecretState = CredentialInfo | { readonly error: string };

/** 远端结果的判别式取反：避免 TS 在 `if (!response.ok)` 分支上把 error 收窄成 never。 */
function isRemoteFailure<T>(response: RemoteResult<T>): response is { readonly ok: false; readonly error: RemoteFailure } {
  return response.ok !== true;
}

/** 批量 describe（每批 ≤ 64）；失败只影响徽章，不影响整页。 */
async function describeRefs(ctx: ClientContext, refs: readonly string[]): Promise<Record<string, SecretState>> {
  const unique: any = [...new Set(refs.filter((ref: any) => REF_PATTERN.test(ref)))];
  const out: Record<string, SecretState> = {};
  for (let index = 0; index < unique.length; index += DESCRIBE_BATCH) {
    const batch = unique.slice(index, index + DESCRIBE_BATCH);
    if (batch.length === 0) continue;
    try {
      const response = await ctx.remote.credentials.describe(batch);
      if (isRemoteFailure(response)) {
        const message = response.error?.message ?? 'describe failed';
        for (const ref of batch) out[ref] = { error: message };
        continue;
      }
      for (const ref of batch) {
        const info = response.value[ref];
        if (info !== undefined) out[ref] = info;
      }
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      for (const ref of batch) out[ref] = { error: message };
    }
  }
  return out;
}

/* ─────────────────────────── 控件 ─────────────────────────── */

function TextInput(props: {
  value: string;
  onChange: (next: string) => void;
  invalid?: boolean;
  placeholder?: string;
  disabled?: boolean;
}): any {
  const style: any = { ...S.input };
  if (props.invalid === true) Object.assign(style, S.inputInvalid);
  return jsx('input', {
    type: 'text',
    style,
    value: props.value,
    placeholder: props.placeholder,
    disabled: props.disabled === true,
    spellCheck: false,
    autoComplete: 'off',
    onChange: (event: any) => { props.onChange(String(event.target.value)); },
  });
}

function NumberInput(props: {
  value: string;
  onChange: (next: string) => void;
  invalid?: boolean;
  step?: number;
  disabled?: boolean;
}): any {
  return jsx('input', {
    type: 'number',
    style: props.invalid === true ? { ...S.input, ...S.inputInvalid } : S.input,
    value: props.value,
    step: props.step === undefined ? 'any' : props.step,
    disabled: props.disabled === true,
    onChange: (event: any) => { props.onChange(String(event.target.value)); },
  });
}

function Select(props: {
  value: string;
  onChange: (next: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
  disabled?: boolean;
}): any {
  return jsx('select', {
    style: S.input,
    value: props.value,
    disabled: props.disabled === true,
    onChange: (event: any) => { props.onChange(String(event.target.value)); },
    children: props.options.map((option: any) =>
      jsx('option', { value: option.value, children: option.label }, option.value)),
  });
}

function SecretBadge(props: { t: Translate; state: SecretState | undefined }): any {
  const { t, state } = props;
  if (state === undefined) return jsx('span', { style: S.badge, children: t('loading') });
  if ('error' in state) return jsx('span', { style: S.badge, children: t('secretUnknown') });
  const parts: any = [
    state.configured ? t('secretConfigured') : t('secretNotConfigured'),
    state.writable ? t('secretWritable') : t('secretReadOnly'),
  ];
  return jsx('span', { style: S.badge, children: parts.join(' · ') });
}

/**
 * 一个密钥引用字段的写入口。
 *
 * 凭据控件遵循 DSH 的写入边界：
 *   · 值只上行、写入后立刻清空输入框，**从不**回显；
 *   · 输入框留空 = 不改动；清除走独立二次确认，不靠空值表达；
 *   · 只读凭据源（环境变量等）禁用写入与清除。
 */
function SecretControl(props: {
  t: Translate;
  refValue: string;
  state: SecretState | undefined;
  disabled: boolean;
  onStore: (ref: string, value: string) => Promise<boolean>;
  onClear: (ref: string) => Promise<boolean>;
  onRefreshed: () => void;
}): any {
  const { t, refValue, state, disabled } = props;
  const [draft, setDraft] = useState('');
  const [confirming, setConfirming] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const validRef = REF_PATTERN.test(refValue.trim());
  const info = state !== undefined && !('error' in state) ? state : undefined;
  const writable = info !== undefined && info.writable;
  const canStore = !disabled && validRef && writable && !busy && draft.trim() !== '';
  const canClear = !disabled && validRef && writable && !busy && info?.configured === true;

  const store = async (): Promise<void> => {
    if (!canStore) return;
    setBusy(true);
    setNotice(null);
    const ok = await props.onStore(refValue.trim(), draft);
    // 无论成功与否都不把明文留在输入框里。
    setDraft('');
    setNotice(ok ? { kind: 'ok', text: t('secretSaved') } : { kind: 'error', text: t('secretFailed') });
    setBusy(false);
    if (ok) props.onRefreshed();
  };

  const clear = async (): Promise<void> => {
    setConfirming(false);
    if (!canClear) return;
    setBusy(true);
    setNotice(null);
    const ok = await props.onClear(refValue.trim());
    setNotice(ok ? { kind: 'ok', text: t('secretCleared') } : { kind: 'error', text: t('secretFailed') });
    setBusy(false);
    if (ok) props.onRefreshed();
  };

  return jsxs('div', {
    style: { ...S.row, gap: 6 },
    children: [
      jsxs('div', {
        style: S.inline,
        children: [
          jsx(SecretBadge, { t, state }),
          info?.masked === undefined ? null : jsx('span', { style: S.hint, children: info.masked }),
        ],
      }),
      jsxs('div', {
        style: S.inline,
        children: [
          jsx('input', {
            type: 'password',
            value: draft,
            placeholder: validRef ? t('secretNew') : t('secretNoRef'),
            disabled: disabled || !validRef || !writable,
            autoComplete: 'new-password',
            spellCheck: false,
            style: { ...S.input, flex: '1 1 220px', width: 'auto' },
            onChange: (event: any) => { setDraft(String(event.target.value)); },
            onKeyDown: (event: any) => {
              if (event.key !== 'Enter' || event.nativeEvent?.isComposing === true) return;
              event.preventDefault();
              void store();
            },
          }),
          jsx('button', {
            type: 'button',
            style: canStore ? { ...S.button, ...S.primary } : S.button,
            disabled: !canStore,
            onClick: () => { void store(); },
            children: busy ? t('secretSaving') : t('secretSave'),
          }),
          confirming
            ? jsxs(Fragment, {
              children: [
                jsx('button', {
                  type: 'button',
                  style: { ...S.button, ...S.danger },
                  disabled: !canClear,
                  onClick: () => { void clear(); },
                  children: t('secretYes'),
                }),
                jsx('button', {
                  type: 'button',
                  style: S.button,
                  onClick: () => { setConfirming(false); },
                  children: t('secretNo'),
                }),
              ],
            })
            : jsx('button', {
              type: 'button',
              style: canClear ? { ...S.button, ...S.danger } : S.button,
              disabled: !canClear,
              onClick: () => { setConfirming(true); },
              children: t('secretClear'),
            }),
        ],
      }),
      confirming ? jsx('div', { style: S.warn, children: t('secretClearConfirm') }) : null,
      notice === null
        ? jsx('div', { style: S.hint, children: t('secretHint') })
        : jsx('div', { style: notice.kind === 'ok' ? S.ok : S.error, children: notice.text }),
    ],
  });
}

/* ─────────────────────────── 设置页 ─────────────────────────── */

type SubTab = 'extract' | 'vector' | 'recall' | 'board';

const SUB_TABS: ReadonlyArray<{ id: SubTab; key: 'tabExtract' | 'tabVector' | 'tabRecall' | 'tabBoard' }> = [
  { id: 'extract', key: 'tabExtract' },
  { id: 'vector', key: 'tabVector' },
  { id: 'recall', key: 'tabRecall' },
  { id: 'board', key: 'tabBoard' },
];

/** 子页签 → 字段分组 id。 */
const TAB_GROUPS: Record<SubTab, readonly string[]> = {
  extract: [],
  vector: ['embedding', 'rerank'],
  recall: ['recall', 'collect', 'runtime'],
  board: ['dashboard'],
};

type SavePhase = 'idle' | 'saving' | 'ok' | 'conflict' | 'failed';

/**
 * 设置节的业务注入面（`inject` 的返回值）。
 * `hooks.settings` 是裸可观察源（框架合成成 `useSettings`），其余成员原样透传给组件：
 * 表单句柄、目录读取、密钥写入 —— 都由 apply 里那个 ctx 建立，组件不碰 ctx。
 */
interface SettingsInjected {
  hooks: { settings: HostObservable<ConfigFormSnapshot> };
  form: ConfigForm;
  mutateSettings: (ops: readonly PathOp[]) => Promise<any>;
  loadCatalog: () => Promise<RemoteResult<ModelCatalog>>;
  storeSecret: (ref: string, value: string) => Promise<boolean>;
  clearSecret: (ref: string) => Promise<boolean>;
  describeSecrets: (refs: readonly string[]) => Promise<Record<string, SecretState>>;
}

/**
 * 设置节组件（四个自绘子页签：抽取 / 向量与精排 / 召回与采集 / 看板）。
 *
 * props 来自框架：`t`（locale 座）、`useSettings`（hooks 座合成的选择器 Hook），
 * 以及 {@link SettingsInjected} 的其余成员。
 */
function SettingsPage(props: any): any {
  const { t, useSettings, form, mutateSettings, loadCatalog: fetchCatalog, storeSecret, clearSecret, describeSecrets } = props;
  const snapshot: ConfigFormSnapshot = useSettings((state: ConfigFormSnapshot) => state);

  const [tab, setTab] = useState<SubTab>('extract');
  const [draft, setDraft] = useState<DraftState>(EMPTY_DRAFT);
  const [phase, setPhase] = useState<SavePhase>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogState>({ kind: 'loading' });
  const [secrets, setSecrets] = useState<Record<string, SecretState>>({});

  const value = sectionOf(snapshot.value);
  const writable = snapshot.writable === true;
  const ready = snapshot.status === 'ready';

  /** 字段「当前生效值」：草稿优先，否则 Host 值。 */
  function effective(key: string): unknown {
    return draftHas(draft, key) ? draft.values[key] : value[key];
  }

  function effectiveText(key: string): string {
    const raw = effective(key);
    return key === 'llmExtraBody' ? jsonText(raw) : textOf(raw);
  }

  function touch(key: string, next: unknown): void {
    setDraft((prev: any) => draftSet(prev, key, next));
    if (phase !== 'saving') {
      setPhase('idle');
      setMessage(null);
    }
  }

  /* ── 模型目录 ── */
  const loadCatalog = useCallback(() => {
    setCatalog({ kind: 'loading' });
    void (async () => {
      try {
        const response = await fetchCatalog();
        // 目录拉取失败要显式暴露并可重试，不能静默退化成空下拉。
        if (isRemoteFailure(response)) setCatalog({ kind: 'error', message: response.error?.message ?? 'modelCatalog failed' });
        else setCatalog({ kind: 'ready', catalog: response.value });
      } catch (error: any) {
        setCatalog({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    })();
  }, [fetchCatalog]);

  useEffect(() => { loadCatalog(); }, [loadCatalog]);

  /* ── 密钥徽章：向量与精排引用的当前值变了才重查 ── */
  const refNames = REF_FIELDS.map((key: any) => textOf(effective(key)).trim()).filter((name: any) => REF_PATTERN.test(name));
  const refKey = refNames.join('|');

  const refreshSecrets = useCallback(() => {
    let cancelled = false;
    void (async () => {
      const names = refKey === '' ? [] : refKey.split('|');
      const next = names.length === 0 ? {} : await describeSecrets(names);
      if (!cancelled) setSecrets(next);
    })();
    return () => { cancelled = true; };
  }, [refKey, describeSecrets]);

  useEffect(() => refreshSecrets(), [refreshSecrets]);

  /* ── 校验 + 生成操作 ── */
  function plan(): {
    errors: Record<string, string>;
    ops: PathOp[];
  } {
    const errors: Record<string, string> = {};
    const ops: PathOp[] = [];
    for (const spec of ALL_FIELDS) {
      if (!draftHas(draft, spec.key)) continue;
      const raw = draft.values[spec.key];
      switch (spec.kind) {
        case 'bool': {
          ops.push({ op: 'set', path: [spec.key], value: raw === true });
          break;
        }
        case 'enum': {
          const text = textOf(raw).trim();
          if (text === '') {
            ops.push({ op: 'unset', path: [spec.key] });
          } else if (spec.options !== undefined && !spec.options.includes(text)) {
            errors[spec.key] = t('invalid');
          } else {
            ops.push({ op: 'set', path: [spec.key], value: text });
          }
          break;
        }
        case 'int':
        case 'number': {
          const text = textOf(raw).trim();
          if (text === '') {
            ops.push({ op: 'unset', path: [spec.key] });
            break;
          }
          const numeric = Number(text);
          if (!Number.isFinite(numeric)) { errors[spec.key] = t('invalidNumber'); break; }
          if (spec.kind === 'int' && !Number.isInteger(numeric)) { errors[spec.key] = t('invalidInteger'); break; }
          if ((spec.min !== undefined && numeric < spec.min) || (spec.max !== undefined && numeric > spec.max)) {
            errors[spec.key] = t('invalidRange');
            break;
          }
          ops.push({ op: 'set', path: [spec.key], value: numeric });
          break;
        }
        case 'json': {
          const text = textOf(raw);
          if (text.trim() === '') {
            ops.push({ op: 'set', path: [spec.key], value: {} });
            break;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            errors[spec.key] = t('invalidJson');
            break;
          }
          if (!isRecord(parsed)) { errors[spec.key] = t('invalidJson'); break; }
          ops.push({ op: 'set', path: [spec.key], value: parsed });
          break;
        }
        case 'ref': {
          const text = textOf(raw).trim();
          if (text === '') {
            ops.push({ op: 'unset', path: [spec.key] });
            break;
          }
          if (!REF_PATTERN.test(text)) { errors[spec.key] = t('invalidRef'); break; }
          ops.push({ op: 'set', path: [spec.key], value: text });
          break;
        }
        case 'path': {
          const text = textOf(raw).trim();
          if (text === '' || !text.startsWith('/')) { errors[spec.key] = t('invalidPath'); break; }
          ops.push({ op: 'set', path: [spec.key], value: normalizeBasePath(text) });
          break;
        }
        default: {
          ops.push({ op: 'set', path: [spec.key], value: textOf(raw) });
          break;
        }
      }
    }
    return { errors, ops };
  }

  const validation = plan();
  const invalidKeys = Object.keys(validation.errors);
  const dirtyCount = draftCount(draft);

  async function save(): Promise<void> {
    if (!writable || dirtyCount === 0 || invalidKeys.length > 0) return;
    setPhase('saving');
    setMessage(null);
    try {
      // 直接读取 remote 的结构化结果：冲突与其它 Host 拒绝不再混成一句模糊文案。
      const response = await mutateSettings(validation.ops);
      if (response.ok) {
        // 只有真正被 Host 接受才清草稿。
        setDraft(EMPTY_DRAFT);
        setPhase('ok');
        setMessage(t('saveOk'));
      } else {
        const code = response.error?.code || 'settings/rejected';
        const detail = response.error?.message || t('saveFailed');
        setPhase(code === 'settings/conflict' ? 'conflict' : 'failed');
        setMessage(`${code === 'settings/conflict' ? t('conflict') : t('saveFailed')}: ${detail}`);
      }
    } catch (error: any) {
      setPhase('failed');
      const detail = error instanceof Error ? error.message : String(error);
      setMessage(`${t('saveFailed')}: ${detail}`);
    }
  }

  function discard(): void {
    setDraft(EMPTY_DRAFT);
    setPhase('idle');
    setMessage(null);
  }

  /* ── 单字段渲染 ── */
  function renderField(spec: FieldSpec): any {
    const disabled = !writable || !ready;
    const invalid = invalidKeys.includes(spec.key);
    const labelNode = jsx('div', { style: S.label, children: t(spec.key) });
    const errorNode = invalid ? jsx('div', { style: S.error, children: validation.errors[spec.key] }) : null;

    if (spec.kind === 'bool') {
      return jsxs('div', {
        key: spec.key,
        style: { ...S.row, gap: 6 },
        children: [
          jsxs('label', {
            style: { ...S.inline, cursor: disabled ? 'default' : 'pointer' },
            children: [
              jsx('input', {
                type: 'checkbox',
                checked: effective(spec.key) === true,
                disabled,
                onChange: (event: any) => { touch(spec.key, event.target.checked === true); },
              }),
              jsx('span', { children: t(spec.key) }),
            ],
          }),
          errorNode,
        ],
      });
    }

    if (spec.kind === 'enum') {
      const options = (spec.key === 'llmRoute' ? [] : [{ value: '', label: t('unspecified') }]).concat(
        (spec.options ?? []).map((option: any) => ({ value: option, label: t(optionKey(spec.key, option)) })),
      );
      return jsxs('div', {
        key: spec.key,
        style: S.row,
        children: [
          labelNode,
          jsx(Select, {
            value: textOf(effective(spec.key)).trim(),
            options,
            disabled,
            onChange: (next: string) => { touch(spec.key, next); },
          }),
          errorNode,
        ],
      });
    }

    if (spec.kind === 'json') {
      return jsxs('div', {
        key: spec.key,
        style: S.row,
        children: [
          labelNode,
          jsx('textarea', {
            style: invalid ? { ...S.input, ...S.textarea, ...S.inputInvalid } : { ...S.input, ...S.textarea },
            value: effectiveText(spec.key),
            disabled,
            spellCheck: false,
            rows: 4,
            placeholder: '{}',
            onChange: (event: any) => { touch(spec.key, String(event.target.value)); },
          }),
          errorNode,
        ],
      });
    }

    if (spec.kind === 'int' || spec.kind === 'number') {
      return jsxs('div', {
        key: spec.key,
        style: S.row,
        children: [
          labelNode,
          jsx(NumberInput, {
            value: effectiveText(spec.key),
            invalid,
            step: spec.step,
            disabled,
            onChange: (next: string) => { touch(spec.key, next); },
          }),
          errorNode,
        ],
      });
    }

    if (spec.kind === 'ref') {
      const refName = effectiveText(spec.key).trim();
      return jsxs('div', {
        key: spec.key,
        style: S.row,
        children: [
          labelNode,
          jsx(TextInput, {
            value: effectiveText(spec.key),
            invalid,
            disabled,
            placeholder: 'DEEPSEEK_API_KEY',
            onChange: (next: string) => { touch(spec.key, next); },
          }),
          errorNode,
          jsx(SecretControl, {
            t,
            refValue: refName,
            state: secrets[refName],
            disabled: !writable,
            onStore: storeSecret,
            onClear: clearSecret,
            onRefreshed: () => { refreshSecrets(); },
          }),
        ],
      });
    }

    return jsxs('div', {
      key: spec.key,
      style: S.row,
      children: [
        labelNode,
        jsx(TextInput, {
          value: effectiveText(spec.key),
          invalid,
          disabled,
          onChange: (next: string) => { touch(spec.key, next); },
        }),
        errorNode,
      ],
    });
  }

  /* ── 固定模型：单个目录选择器联动 provider / model ── */
  function renderModelCatalog(): any {
    if (catalog.kind === 'loading') return jsx('div', { style: S.hint, children: t('loading') });
    if (catalog.kind === 'error') {
      return jsxs('div', {
        style: { ...S.row, gap: 6 },
        children: [
          jsx('div', { style: S.error, children: catalog.message }),
          jsx('button', {
            type: 'button',
            style: S.button,
            onClick: () => { loadCatalog(); },
            children: t('retry'),
          }),
        ],
      });
    }

    const listed = catalog.catalog;
    const disabled = !writable || !ready;
    const provider = textOf(effective('llmProvider')).trim();
    const model = textOf(effective('llmModel')).trim();
    /** 成套写入 provider/model；旧推理档若存在则清空，跟随新模型默认。 */
    const applyRoute = (nextProvider: string, nextModel: string): void => {
      const patch: Record<string, unknown> = { llmProvider: nextProvider, llmModel: nextModel };
      if (textOf(effective('llmReasoningEffort')).trim() !== '') patch.llmReasoningEffort = '';
      setDraft((prev: any) => draftSetMany(prev, patch));
      setPhase('idle');
      setMessage(null);
    };

    const routeValue = provider !== '' && model !== '' ? JSON.stringify([provider, model]) : '';
    const modelOptions: Array<{ value: string; label: string }> = listed.groups.flatMap((providerGroup: any) =>
      providerGroup.models.map((modelEntry: any) => ({
        value: JSON.stringify([providerGroup.id, modelEntry.id]),
        label: `${providerGroup.name} / ${modelEntry.name}`,
      })));
    if (routeValue !== '' && !modelOptions.some((option: any) => option.value === routeValue)) {
      modelOptions.unshift({ value: routeValue, label: `${t('customOption')}: ${provider} / ${model}` });
    }
    if (routeValue === '') modelOptions.unshift({ value: '', label: t('unspecified') });

    return jsxs('div', {
      style: { ...S.row, gap: 8 },
      children: [
        jsx('div', { style: S.hint, children: t('llmFixedHint') }),
        jsxs('div', {
          style: S.row,
          children: [
            jsx('div', { style: S.label, children: t('llmModel') }),
            jsx(Select, {
              value: routeValue,
              options: modelOptions,
              disabled,
              onChange: (next: string) => {
                if (next === '') { applyRoute('', ''); return; }
                try {
                  const parsed = JSON.parse(next);
                  if (!Array.isArray(parsed) || parsed.length !== 2) return;
                  const [nextProvider, nextModel] = parsed;
                  applyRoute(nextProvider, nextModel);
                } catch { /* 忽略非法目录值，不改草稿。 */ }
              },
            }),
          ],
        }),
        routeValue === '' ? jsx('div', { style: S.warn, children: t('llmFixedMissing') }) : null,
      ],
    });
  }

  /** 推理档属于额外参数；选项仍来自上方选中的 DSH 模型。 */
  function renderReasoningEffort(): any {
    const provider = textOf(effective('llmProvider')).trim();
    const model = textOf(effective('llmModel')).trim();
    const effort = textOf(effective('llmReasoningEffort')).trim();
    const efforts = catalog.kind === 'ready'
      ? modelOf(catalog.catalog, provider, model)?.reasoning?.efforts ?? []
      : [];
    const effortOptions: Array<{ value: string; label: string }> = [
      { value: '', label: t('effortDefault') },
    ];
    for (const entry of efforts) effortOptions.push({ value: entry.id, label: entry.name });
    if (effort !== '' && !efforts.some((entry: any) => entry.id === effort)) {
      effortOptions.push({ value: effort, label: `${t('customOption')}: ${effort}` });
    }
    const unsupported = catalog.kind === 'ready'
      && modelOf(catalog.catalog, provider, model) !== undefined
      && efforts.length === 0
      && effort !== '';

    return jsxs('div', {
      key: 'llmReasoningEffort',
      style: S.row,
      children: [
        jsx('div', { style: S.label, children: t('llmReasoningEffort') }),
        jsx(Select, {
          value: effort,
          options: effortOptions,
          disabled: !writable || !ready,
          onChange: (next: string) => { touch('llmReasoningEffort', next); },
        }),
        unsupported ? jsx('div', { style: S.warn, children: t('llmEffortUnsupported') }) : null,
      ],
    });
  }

  /** 抽取页固定为“模型来源 → 固定模型 → 额外参数”三层。 */
  function renderExtractionSettings(): any {
    const llm = GROUPS.find((group: any) => group.id === 'llm');
    const fields = llm?.fields ?? [];
    const route = textOf(effective('llmRoute')).trim() || 'fixed';
    const routeSpec = fields.find((spec: any) => spec.key === 'llmRoute');
    const fixedProvider = textOf(effective('llmProvider')).trim();
    const fixedModel = textOf(effective('llmModel')).trim();
    const fixedSummary = fixedProvider !== '' && fixedModel !== ''
      ? `${fixedProvider} / ${fixedModel}`
      : t('llmNoFallback');
    const extraSpecs = LLM_EXTRA_KEYS
      .filter((key: any) => route === 'fixed' || key !== 'llmReasoningEffort')
      .map((key: any) => fields.find((spec: any) => spec.key === key))
      .filter((spec: any): spec is FieldSpec => spec !== undefined);
    return jsxs(Fragment, {
      children: [
        jsxs('section', {
          style: S.group,
          children: [
            jsx('div', { style: S.groupTitle, children: t('sectionLlm') }),
            routeSpec === undefined ? null : renderField(routeSpec),
            route === 'session' ? jsx('div', { style: S.hint, children: t('llmSessionHint') }) : null,
            route === 'session'
              ? jsx('div', {
                style: fixedProvider !== '' && fixedModel !== '' ? S.hint : S.warn,
                children: `${t('sectionLlmFixed')}: ${fixedSummary}`,
              })
              : null,
          ],
        }, 'llm-source'),
        route === 'fixed'
          ? jsxs('section', {
            style: S.group,
            children: [
              jsx('div', { style: S.groupTitle, children: t('sectionLlmFixed') }),
              renderModelCatalog(),
            ],
          }, 'llm-fixed')
          : null,
        jsxs('section', {
          style: S.group,
          children: [
            jsx('div', { style: S.groupTitle, children: t('sectionLlmExtra') }),
            ...extraSpecs.map((spec: any) => spec.key === 'llmReasoningEffort' ? renderReasoningEffort() : renderField(spec)),
          ],
        }, 'llm-extra'),
      ],
    });
  }

  if (snapshot.status === 'unavailable') {
    return jsx('div', { style: S.root, children: jsx('div', { style: S.warn, children: t('unavailable') }) });
  }

  const groups = TAB_GROUPS[tab]
    .map((groupId: any) => GROUPS.find((group: any) => group.id === groupId))
    .filter((group: any): group is GroupSpec => group !== undefined);

  const canSave = writable && dirtyCount > 0 && invalidKeys.length === 0 && phase !== 'saving';

  return jsxs('div', {
    style: S.root,
    children: [
      jsx('div', {
        role: 'tablist',
        style: S.tabs,
        children: SUB_TABS.map((item: any) =>
          jsx('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': tab === item.id,
            'aria-controls': 'livingmemory-settings-pane',
            style: tab === item.id ? { ...S.tab, ...S.tabActive } : S.tab,
            onClick: () => { setTab(item.id); },
            children: t(item.key),
          }, item.id)),
      }),
      snapshot.status === 'loading'
        ? jsx('div', { style: S.hint, children: t('loading') })
        : jsxs('div', {
          id: 'livingmemory-settings-pane',
          role: 'tabpanel',
          style: S.pane,
          children: [
            tab === 'extract' ? renderExtractionSettings() : null,
            ...groups.map((group: any) =>
              jsxs('section', {
                style: S.group,
                children: [
                  jsx('div', { style: S.groupTitle, children: t(group.title) }),
                  ...group.fields.map((spec: any) => renderField(spec)),
                ],
              }, group.id)),
            tab === 'board'
              ? jsx('div', {
                style: S.hint,
                children: `${t('boardHint')}：${tabLabelOf(effective('clientTabLabel'))} → ${normalizeBasePath(effective('dashboardBasePath'))}/`,
              })
              : null,
          ],
        }),
      writable ? null : jsx('div', { style: S.warn, children: t('readOnly') }),
      jsxs('div', {
        style: S.footer,
        children: [
          jsx('button', {
            type: 'button',
            style: canSave ? { ...S.button, ...S.primary } : S.button,
            disabled: !canSave,
            onClick: () => { void save(); },
            children: phase === 'saving' ? t('saving') : t('save'),
          }),
          jsx('button', {
            type: 'button',
            style: S.button,
            disabled: dirtyCount === 0 || phase === 'saving',
            onClick: () => { discard(); },
            children: t('discard'),
          }),
          dirtyCount > 0 ? jsx('span', { style: S.badge, children: `${t('dirty')} (${dirtyCount})` }) : null,
          message === null
            ? null
            : jsx('span', {
              style: phase === 'ok' ? S.ok : (phase === 'conflict' || phase === 'failed' ? S.error : S.hint),
              role: 'status',
              children: message,
            }),
        ],
      }),
    ],
  });
}

/* ─────────────────────────── 当前会话的记忆模式 ─────────────────────────── */

type ClientSessionMode = 'enabled' | 'inject-only' | 'disabled';

function clientSessionMode(value: unknown): ClientSessionMode | null {
  return value === 'enabled' || value === 'inject-only' || value === 'disabled' ? value : null;
}

function sessionModeLabel(t: Translate, mode: ClientSessionMode): string {
  if (mode === 'inject-only') return t('sessionInjectOnly');
  if (mode === 'disabled') return t('sessionDisabled');
  return t('sessionEnabled');
}

function MemoryIcon(): any {
  return jsxs('svg', {
    viewBox: '0 0 20 20', 'aria-hidden': true, focusable: false,
    children: [
      jsx('ellipse', { cx: 10, cy: 4.5, rx: 6.5, ry: 2.8 }, 'top'),
      jsx('path', { d: 'M3.5 4.5v5c0 1.6 2.9 2.8 6.5 2.8s6.5-1.2 6.5-2.8v-5' }, 'middle'),
      jsx('path', { d: 'M3.5 9.5v5c0 1.6 2.9 2.8 6.5 2.8 1.2 0 2.3-.1 3.2-.4' }, 'bottom'),
      jsx('path', { d: 'M13 15.5h4m-2-2 2 2-2 2' }, 'arrow'),
    ],
  });
}

const SESSION_CONTROL_CSS = `
.lm-session{position:relative;display:inline-flex;align-items:center;font-family:var(--dsw-font-family)}
.lm-session-pill{display:inline-flex;align-items:center;height:28px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);overflow:hidden;transition:background .15s,border-color .15s,color .15s}
.lm-session-pill[data-mode=enabled],.lm-session-pill[data-mode=inject-only]{background:var(--dsw-alias-state-business-tertiary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.lm-session-pill[data-mode=inject-only]{border-style:dashed}
.lm-session-pill[data-busy=true]{opacity:.65}
.lm-session-toggle,.lm-session-chevron{display:inline-flex;align-items:center;gap:5px;height:100%;border:0;background:transparent;color:inherit;font:500 13px/20px var(--dsw-font-family);cursor:pointer;white-space:nowrap}
.lm-session-toggle{padding:0 8px 0 10px}
.lm-session-chevron{padding:0 7px 0 4px;border-left:1px solid color-mix(in srgb,currentColor 18%,transparent)}
.lm-session-toggle:hover:enabled,.lm-session-chevron:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.lm-session-toggle:disabled,.lm-session-chevron:disabled{opacity:.45;cursor:not-allowed}
.lm-session-toggle svg{width:15px;height:15px;flex:none;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.lm-session-chevron svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.lm-session-current{font-size:11px;font-weight:600;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
.lm-session-menu{position:absolute;left:0;bottom:calc(100% + 7px);width:264px;max-width:calc(100vw - 48px);padding:5px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);z-index:40}
.lm-session-item{display:grid;grid-template-columns:18px minmax(0,1fr);gap:7px;width:100%;padding:8px 7px;border:0;border-radius:7px;background:transparent;color:inherit;text-align:left;font:13px/18px var(--dsw-font-family);cursor:pointer}
.lm-session-item:hover,.lm-session-item[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover)}
.lm-session-item[aria-pressed=true] .lm-session-item-title{color:var(--dsw-alias-state-business-primary);font-weight:600}
.lm-session-check{line-height:18px;text-align:center;color:var(--dsw-alias-state-business-primary)}
.lm-session-item-title{display:block}
.lm-session-item-hint{display:block;margin-top:2px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.lm-session-footer{margin:5px 7px 3px;padding-top:7px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary);font:11px/16px var(--dsw-font-family)}
.lm-session-error{color:var(--dsw-alias-state-error-primary);margin-bottom:5px}
.lm-memory-command{display:inline-flex;align-items:center;gap:6px;min-height:28px;color:var(--dsw-alias-label-secondary);font:13px/20px var(--dsw-font-family)}
.lm-memory-command[data-error=true]{color:var(--dsw-alias-state-error-primary)}
.lm-memory-command svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
`;

/** 命令切换也在聊天流里留一行简洁、可随界面语言变化的状态。 */
function MemoryCommandRow(props: any): any {
  const t: Translate = props.t;
  const outcome = props.node?.outcome;
  const raw = String(outcome?.text ?? '');
  const mode = raw.startsWith(`${SESSION_MODE_COMMAND}:`)
    ? clientSessionMode(raw.slice(SESSION_MODE_COMMAND.length + 1))
    : null;
  const text = !outcome
    ? t('loading')
    : outcome.kind === 'error'
      ? t('sessionUsage')
      : `${t('sessionCommandStatus')}：${mode ? sessionModeLabel(t, mode) : raw}`;
  return jsxs('div', {
    className: 'lm-memory-command', 'data-livingmemory-command': true, 'data-error': outcome?.kind === 'error',
    children: [jsx(MemoryIcon, {}), jsx('span', { children: text })],
  });
}

function SessionModeControl(props: any): any {
  const t: Translate = props.t;
  const sessionId = String(props.sessionId ?? '');
  const projection = props.useProjection(SESSION_MODE_PROJECTION_KEY);
  const projectedMode = clientSessionMode(projection?.mode) ?? 'enabled';
  const [local, setLocal] = useState<{ sessionId: string; mode: ClientSessionMode } | null>(null);
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [errorText, setErrorText] = useState('');
  const rootRef = useRef<any>(null);
  const busyRef = useRef(false);
  const requestRef = useRef(0);
  const previousProjection = useRef(projection);
  const mode = local?.sessionId === sessionId ? local.mode : projectedMode;

  useEffect(() => {
    requestRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    setLocal(null);
    setMenuOpen(false);
    setErrorText('');
  }, [sessionId]);

  // 会话里的斜杠命令也可改变模式；任何新投影都优先于按钮的本地确认值。
  useEffect(() => {
    if (projection === previousProjection.current) return;
    previousProjection.current = projection;
    setLocal(null);
  }, [projection]);

  useEffect(() => {
    // 投影已经确认按钮目标后，不再让本地值参与后续渲染。
    if (local && projectedMode === local.mode) setLocal(null);
  }, [projectedMode, local]);

  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return;
    const onPointer = (event: any) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) setMenuOpen(false);
    };
    const onKey = (event: any) => { if (event.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen]);

  const changeMode = async (nextMode: ClientSessionMode): Promise<void> => {
    if (!sessionId || busyRef.current) return;
    const targetSessionId = sessionId;
    const requestId = ++requestRef.current;
    busyRef.current = true;
    setBusy(true);
    setErrorText('');
    setMenuOpen(false);
    try {
      const response = await props.executeMode(targetSessionId, nextMode);
      if (response?.ok !== true || !response.value || response.value.result?.kind !== 'success') {
        throw new Error(response?.error?.message || 'livingmemory command failed');
      }
      if (requestRef.current === requestId) setLocal({ sessionId: targetSessionId, mode: nextMode });
    } catch {
      if (requestRef.current === requestId) {
        setErrorText(t('sessionFailed'));
        setMenuOpen(true);
      }
    } finally {
      if (requestRef.current === requestId) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const disabled = !sessionId || busy;
  const options: ReadonlyArray<{ mode: ClientSessionMode; label: string; hint: string }> = [
    { mode: 'enabled', label: t('sessionEnabled'), hint: t('sessionEnabledHint') },
    { mode: 'inject-only', label: t('sessionInjectOnly'), hint: t('sessionInjectOnlyHint') },
    { mode: 'disabled', label: t('sessionDisabled'), hint: t('sessionDisabledHint') },
  ];

  return jsxs('div', {
    ref: rootRef, className: 'lm-session', 'data-livingmemory-session': mode,
    children: [
      jsx('style', { children: SESSION_CONTROL_CSS }),
      jsxs('div', {
        className: 'lm-session-pill', 'data-mode': mode, 'data-busy': busy,
        children: [
          jsxs('button', {
            type: 'button', className: 'lm-session-toggle', role: 'switch',
            'data-livingmemory-toggle': mode,
            'aria-checked': mode !== 'disabled', 'aria-busy': busy,
            'aria-label': `${t('sessionControl')}：${sessionModeLabel(t, mode)}`,
            disabled,
            title: `${t('sessionToggleTitle')} · ${sessionModeLabel(t, mode)}`,
            onClick: () => { void changeMode(mode === 'disabled' ? 'enabled' : 'disabled'); },
            children: [
              jsx(MemoryIcon, {}),
              jsx('span', { children: t('sessionControl') }),
              mode === 'inject-only' ? jsx('span', { className: 'lm-session-current', children: t('sessionInjectOnly') }) : null,
            ],
          }),
          jsx('button', {
            type: 'button', className: 'lm-session-chevron',
            'data-livingmemory-mode-menu': true,
            'aria-expanded': menuOpen, 'aria-label': t('sessionMenu'),
            disabled,
            onClick: () => setMenuOpen((open: boolean) => !open),
            children: jsx('svg', {
              viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
              children: jsx('path', { d: 'M4 10l4-4 4 4' }),
            }),
          }),
        ],
      }),
      menuOpen ? jsxs('div', {
        className: 'lm-session-menu', role: 'group', 'aria-label': t('sessionMenu'),
        children: [
          ...options.map((option) => jsxs('button', {
            type: 'button', className: 'lm-session-item',
            'data-livingmemory-mode': option.mode, 'aria-pressed': mode === option.mode,
            disabled,
            onClick: () => { void changeMode(option.mode); },
            children: [
              jsx('span', { className: 'lm-session-check', 'aria-hidden': true, children: mode === option.mode ? '✓' : '' }),
              jsxs('span', {
                children: [
                  jsx('span', { className: 'lm-session-item-title', children: option.label }),
                  jsx('span', { className: 'lm-session-item-hint', children: option.hint }),
                ],
              }),
            ],
          }, option.mode)),
          errorText ? jsx('div', { className: 'lm-session-error', role: 'status', children: errorText }) : null,
          jsx('div', { className: 'lm-session-footer', children: t('sessionScopeHint') }),
        ],
      }) : null,
    ],
  });
}

/* ─────────────────────────── 看板面板 ─────────────────────────── */

/**
 * 会话右侧「记忆」视图：只包一层 iframe，指向 Host 经 webServer 挂的看板。
 * 看板内部视觉属于 Host 半边（web/），这里**不碰**。
 */
function BoardPanel(props: { t: Translate; label: string; basePath: string }): any {
  const src = `${normalizeBasePath(props.basePath)}/`;
  return jsx('div', {
    style: S.frameWrap,
    children: jsx('iframe', {
      src,
      title: props.label,
      style: S.frame,
      referrerPolicy: 'same-origin',
    }),
  });
}

/**
 * 看板组件：从配置里读出 dashboardBasePath / clientTabLabel 再交给 iframe。
 * 单独一层是因为 `useSettings` 与 `t` 都是框架注入的组合 props。
 */
function BoardPanelView(props: any): any {
  const { t, useSettings } = props;
  const snapshot: ConfigFormSnapshot = useSettings((state: ConfigFormSnapshot) => state);
  const value = sectionOf(snapshot.value);
  return jsx(BoardPanel, {
    t,
    label: tabLabelOf(value['clientTabLabel']),
    basePath: normalizeBasePath(value['dashboardBasePath']),
  });
}

/* ─────────────────────────── 入口 ─────────────────────────── */

/**
 * 本模块要用的 Client 服务。Cordis 保证它们就绪后才调用 apply，
 * 因此 apply 内部不做任何 `ctx.get(...)` 探测或重试。
 */
export const inject: any = [
  'slots',
  'locale',
  'configForms',
  'remote',
  'remote.settings',
  'remote.llm',
  'remote.credentials',
  'remote.session',
  'remote.commands',
];

/**
 * 注册 locale、设置页与会话视图。
 * @param ctx 框架注入的 Client 上下文（服务已按 {@link inject} 就绪）。
 */
export function apply(ctx: ClientContext): void {
  // 1) 双语基线（zh + en 都必须给）。
  ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'livingmemory: locale');
  const t = ctx.locale.bind(LOCALE_NS);

  // 表单句柄：整页只取一次，经 inject 交给两个 slot 组件。
  const settings = ctx.configForms.get(SECTION_ID);

  /** 密钥写入：成功与否折成布尔，失败文案由控件自己呈现（不回传值）。 */
  const storeSecret = async (ref: string, value: string): Promise<boolean> => {
    try {
      const response = await ctx.remote.credentials.set(ref, value);
      return response.ok === true;
    } catch {
      return false;
    }
  };
  const clearSecret = async (ref: string): Promise<boolean> => {
    try {
      const response = await ctx.remote.credentials.unset(ref);
      return response.ok === true;
    } catch {
      return false;
    }
  };
  /**
   * alpha.4 的 models.catalog 用子作用域可选注入：不能在未 inject 时读取
   * remote.models，也不能为了兼容 alpha.3 把它变成整个插件的硬依赖。
   */
  let modernCatalog: (() => Promise<RemoteResult<ModelCatalog>>) | null = null;
  ctx.inject(['remote.models'], (scope: ClientContext) => {
    const models = scope.remote.models;
    const catalog = models?.catalog;
    if (!models || typeof catalog !== 'function') return;
    scope.effect(() => {
      const loader = () => catalog.call(models);
      modernCatalog = loader;
      return () => { if (modernCatalog === loader) modernCatalog = null; };
    });
  });

  /** 新接口存在但返回失败时不回退，避免把真实目录错误掩盖成旧接口重试。 */
  const loadCatalog = (): Promise<RemoteResult<ModelCatalog>> => {
    if (modernCatalog) return modernCatalog();
    const legacy = ctx.remote.session?.modelCatalog;
    if (typeof legacy === 'function') return legacy.call(ctx.remote.session);
    return Promise.reject(new Error('当前 DSH 未提供模型目录接口（models.catalog）'));
  };
  const mutateSettings = (ops: readonly PathOp[]): Promise<any> => (ctx.remote as any).settings.mutate(SECTION_ID, ops, undefined);
  const describeSecrets = (refs: readonly string[]): Promise<Record<string, SecretState>> => describeRefs(ctx, refs);
  const executeMode = (sessionId: string, mode: ClientSessionMode): Promise<RemoteResult<CommandExecution>> =>
    ctx.remote.commands.execute(sessionId, `/${SESSION_MODE_COMMAND} ${mode}`, []);

  // 2) 设置页：设置 → 记忆。
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SECTION_ID,
        order: 60,
        label: () => t('nav'),
        locale: LOCALE_NS,
        inject: (): SettingsInjected => ({
          hooks: { settings },
          form: settings,
          mutateSettings,
          loadCatalog,
          storeSecret,
          clearSecret,
          describeSecrets,
        }),
      },
      SettingsPage,
    ));

  // 3) 输入框左下的会话三态控件；与看板开关无关，始终可用。
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: SESSION_CONTROL_ID,
        order: 21,
        locale: LOCALE_NS,
        inject: () => ({ executeMode }),
      },
      SessionModeControl,
    ));

  // 内部斜杠命令的状态行：不展示原始 mode token，跟随 Client 当前语言。
  ctx.slots.inject('conversation.chat.commandview', () =>
    ctx.slots.register(
      { name: 'conversation.chat.commandview', key: SESSION_MODE_COMMAND, locale: LOCALE_NS },
      MemoryCommandRow,
    ));

  // 4) 会话右侧「记忆」标签；dashboard=false 时不注册。
  ctx.slots.inject('conversation.view', () => {
    let unregister: (() => void) | undefined;
    const sync = (): void => {
      const value = sectionOf(settings.getSnapshot().value);
      const enabled = value['dashboard'] !== false;
      if (enabled && unregister === undefined) {
        unregister = ctx.slots.register(
          {
            name: 'conversation.view',
            id: BOARD_VIEW_ID,
            order: 60,
            // label 必须是 thunk 且每次读**当前**快照：改标签名后导航立即跟着变。
            label: () => tabLabelOf(sectionOf(settings.getSnapshot().value)['clientTabLabel']),
            locale: LOCALE_NS,
            inject: () => ({ hooks: { settings } }),
          },
          BoardPanelView,
        );
        return;
      }
      if (!enabled && unregister !== undefined) {
        unregister();
        unregister = undefined;
      }
    };
    const stop = settings.subscribe(sync);
    sync();
    return () => {
      stop();
      unregister?.();
      unregister = undefined;
    };
  });
}
