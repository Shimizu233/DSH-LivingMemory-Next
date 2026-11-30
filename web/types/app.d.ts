/**
 * 看板业务模块的共享类型声明
 *
 * 只做类型层：DOM id、API 信封、状态树与跨模块桥接接口。运行时无任何产物。
 * 后端返回的 JSON 形状由服务端决定，这里用索引签名兜底，避免为每个字段造壳。
 */

/** 后端统一响应信封（成功 / 失败）。 */
interface ApiEnvelope {
  ok?: boolean;
  data?: any;
  error?: string;
  message?: string;
  status?: "ok" | "error";
}

/** 一次 HTTP 请求的选项。 */
interface ApiRequestOptions {
  method?: string;
  body?: any;
  retries?: number;
}

/** 单条记忆的字段视图，页面渲染器与 API 客户端都可能填其中一部分。 */
interface MemoryRecord {
  memory_id?: number | string;
  id?: number | string;
  doc_id?: string;
  summary?: string;
  text?: string;
  content?: string;
  memory_type?: string;
  importance?: number | string;
  importance_scale?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  session_id?: string | number;
  persona_id?: string | number;
  origin?: string;
  summary_quality?: string;
  consolidated_count?: number;
  key_facts?: unknown;
  topics?: unknown;
  update_history?: unknown;
  source_messages?: unknown;
  consolidated_from?: unknown[];
  graph_context?: { nodes?: GraphNodeInput[]; edges?: GraphEdgeInput[] } | null;
  metadata?: Record<string, any>;
  raw?: MemoryRecord;
  [key: string]: any;
}

/**
 * 记忆详情缓存的字段视图（后端 memories/detail 返回 + 前端缺省拼装）。
 *
 * 与 MemoryRecord 的区别只在几个会被渲染器强转的字段上；
 * 索引签名让两者结构化兼容，缓存字段在跨模块传递时不必逐个断言。
 */
interface MemoryDetail extends MemoryRecord {
  text?: string;
  summary?: string;
  importance?: number;
  importance_scale?: string;
  status?: string;
  memory_type?: string;
  session_id?: string;
  persona_id?: string;
  created_at?: string;
  updated_at?: string;
  key_facts?: string[];
  topics?: string[];
  update_history?: Record<string, any>[];
  source_messages?: Record<string, any>[];
  consolidated_from?: unknown[];
  graph_context?: { nodes?: GraphNodeInput[]; edges?: GraphEdgeInput[] } | null;
  metadata?: Record<string, any>;
}

/**
 * 图谱节点的最小视图。
 *
 * 定义成空接口 + 索引签名：既保证点访问永远有类型，
 * 又避免与 graph-ui 里更严格的节点结构冲突（结构化赋值互相兼容）。
 */
interface GraphNodeInput {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

/** 图谱边：source/target 与 from/to 两种写法历史上都被接受。 */
interface GraphEdgeInput {
  source?: string | number;
  target?: string | number;
  from?: string | number;
  to?: string | number;
  [key: string]: any;
}

/** 记忆列表的行状态。 */
interface MemoryListState {
  items: MemoryRecord[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  keyword: string;
  session: string;
  status: string;
  type: string;
  sort: string;
  selectedIds: Set<number | string>;
  loading?: boolean;
  error?: string;
  [key: string]: any;
}

/**
 * 看板全局状态树（window.lmState）。
 *
 * 页面模块之间共享同一份实例：缓存字段以下划线开头，
 * 由 app.ts 负责生命周期，其余模块只读写自己的那部分。
 */
interface DashboardState {
  page: string;
  memory: MemoryListState;
  selectedMemory: MemoryRecord | null;
  isEditing: boolean;
  _detailCache: MemoryDetail | null;
  _nodeDetailCache: MemoryRecord | null;
  _recallCache: { data: any; elapsed: number } | null;
  _systemCache: { data: any; timestamp: number } | null;
  pendingSearch: unknown;
  [key: string]: any;
}

/** 批量编辑对话框的返回值。 */
interface BatchEditPayload {
  field: string;
  value: any;
  value_scale: string;
}

/** 外观模块（appearance.js）暴露在 window 上的接口。 */
interface LMAppearanceApi {
  init(): void;
  setContext(context: unknown): void;
  [key: string]: any;
}

/** graph-ui.js 暴露的、app.ts 依赖的桥接函数。 */
interface GraphBridge {
  ensureGraphScene?: () => void;
  lmSetGraphActive?: (active: boolean) => void;
}

interface Window {
  lmSetGraphActive(active: boolean): void;
  ensureGraphScene(): void;
  setLanguage(lang: string, options?: { persist?: boolean; source?: string }): void;
}

/** lucide 图标替换功能的最小视图。 */
interface LucideRuntime {
  createIcons(options?: Record<string, any>): void;
}

/** app.ts 挂到 window 上供 graph-* 模块回调的入口。 */
interface Window {
  lmState: DashboardState;
  lmShowToast: (message: string, isError?: boolean) => void;
  lmSwitchPage: (name: string) => Promise<void>;
  lmOpenPeekNode: (nodeData: GraphNodeInput) => Promise<void>;
  lmOpenPeekMemory: (memory: MemoryRecord) => Promise<void>;
  lmClosePeek: () => Promise<boolean>;
  lmFetchGraphStats: () => Promise<void>;
  lmRefreshMemories: () => Promise<void>;
  lmHydrateIcons: () => void;
  lmDrawMiniGraph: (canvas: HTMLCanvasElement, nodes: GraphNodeInput[], edges: GraphEdgeInput[]) => void;
  lmFocusMemoryOnGraph?: (memoryId: unknown) => Promise<void>;
  ensureGraphScene?: () => void;
  lmSetGraphActive?: (active: boolean) => void;
  LMAppearance: LMAppearanceApi;
  lucide?: LucideRuntime;
  getLanguage?: () => string;
  setLanguage?: (lang: string, options?: { persist?: boolean; source?: string }) => void;
}
