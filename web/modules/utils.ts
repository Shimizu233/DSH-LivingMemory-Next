/**
 * Utils - 纯工具函数集
 * 提供数据处理、UI 渲染相关的工具方法
 */

/**
 * 标准化重要性值（支持 0-1 和 0-10 两种输入）
 * @param value - 输入值
 * @returns 0-10 范围的重要性值
 */
export function normalizeImportance(this: any, value: number | string | null | undefined): number {
  let n = Number(value);
  if (!Number.isFinite(n)) n = 0.5;
  if (n <= 1) n *= 10;
  return Math.min(10, Math.max(0, n));
}

/**
 * 从记忆详情对象中提取文本内容
 * @param detail - 记忆详情对象
 * @returns 文本内容
 */
export function getDetailText(this: any, detail: MemoryRecord): string {
  return detail.summary || detail.text || detail.content || "";
}

/**
 * HTML 转义，防止 XSS
 *
 * 必须转义引号：esc() 的输出会拼进 HTML 属性（如 value="..."、title="..."），
 * 只转义 & < > 时属性值中的双引号可 breakout 注入任意属性/事件处理器。
 * 同时避免每次调用分配 DOM 节点（虚拟滚动热路径）。
 * @param text - 原始文本
 * @returns 转义后的 HTML 安全文本（文本与属性上下文均安全）
 */
const ESC_MAP: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function esc(this: any, text: unknown): string {
  return String(text).replace(/[&<>"']/g, (ch: any) => ESC_MAP[ch]);
}

/**
 * 渲染状态标签 pill
 * @param status - 状态值（active/archived/deleted）
 * @returns HTML 字符串
 */
export function statusPill(this: any, status: string): string {
  const label = statusLabel(status);
  const cls = ["active", "archived", "deleted"].includes(status) ? status : "active";
  return '<span class="status-pill ' + cls + '">' + esc(label) + '</span>';
}

/**
 * 获取状态的显示文本
 * @param status - 状态值
 * @returns 显示文本
 */
export function statusLabel(this: any, status: string): string {
  if (status === "active") return window.t("status.active");
  if (status === "archived") return window.t("status.archived");
  if (status === "deleted") return window.t("status.deleted");
  return status || "--";
}

/**
 * 获取记忆类型的显示文本
 * @param type - 类型值
 * @returns 显示文本
 */
export function typeLabel(this: any, type: string): string {
  const normalized = String(type || "").toUpperCase();
  if (normalized === "GENERAL") return window.t("type.general");
  if (normalized === "FACT") return window.t("type.fact");
  if (normalized === "FACTUAL") return window.t("type.factual");
  if (normalized === "PREFERENCE") return window.t("type.preference");
  if (normalized === "EVENT") return window.t("type.event");
  if (normalized === "EPISODIC") return window.t("type.episodic");
  if (normalized === "RELATIONAL") return window.t("type.relational");
  if (normalized === "PLANNED") return window.t("type.planned");
  if (normalized === "OPINION") return window.t("type.opinion");
  return type || "GENERAL";
}

/**
 * 获取记忆来源的显示文本
 *
 * 自动总结写入的记忆不带 memory_origin 标记，按缺省来源处理。
 * @param origin - memory_origin 元数据值
 * @returns 显示文本
 */
export function originLabel(this: any, origin: string): string {
  const labels: Record<string, string> = {
    agent_memorize_tool: window.t("origin.agent"),
    memory_import: window.t("origin.import"),
    source_resummarization: window.t("origin.resummarize"),
  };
  return labels[origin] || window.t("origin.auto");
}

/**
 * 渲染图节点类型徽章
 * @param type - 节点类型
 * @returns HTML 字符串
 */
export function nodeBadge(this: any, type: string): string {
  const normalized = String(type || "unknown").toLowerCase();
  return '<span class="peek-node-badge ' + esc(normalized) + '">' + esc(type || "Unknown") + '</span>';
}

/**
 * 渲染元数据项（label: value）
 * @param label - 标签
 * @param value - 值
 * @param valueIsHtml - value 是否已是可信 HTML（调用方必须自行转义）
 * @returns HTML 字符串
 */
export function metaItem(this: any, label: string, value: string, valueIsHtml: any = false): string {
  const rendered = valueIsHtml ? value : esc(value);
  return '<div class="memory-detail-meta-item"><span class="memory-detail-meta-label">' + esc(label) + '</span><span class="memory-detail-meta-value">' + rendered + '</span></div>';
}

/**
 * 防抖函数
 * @param fn - 要防抖的函数
 * @param ms - 防抖延迟（毫秒）
 * @returns 防抖后的函数
 */
export function debounce<T extends (...args: any[]) => any>(this: any, fn: T, ms: number): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return function (this: unknown, ...args: Parameters<T>) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), ms);
  };
}

let discardRequest: Promise<boolean> | null = null;

export function confirmDiscardChanges(this: any): Promise<boolean> {
  const dialog = document.getElementById("discard-dialog")! as HTMLDialogElement;
  if (discardRequest) {
    // Native close events are queued; a new action after dismissal needs a
    // fresh decision, rather than inheriting the previous cancelled result.
    return dialog!.open ? discardRequest : discardRequest.then(() => confirmDiscardChanges());
  }
  discardRequest = new Promise<boolean>((resolve: any) => {
    dialog!.returnValue = "cancel";
    dialog!.addEventListener("close", () => {
      const discarded = dialog!.returnValue === "discard";
      discardRequest = null;
      resolve(discarded);
    }, { once: true });
    dialog!.showModal();
  });
  return discardRequest;
}

/**
 * 获取 Atom 类型的显示文本
 * @param type - Atom 类型
 * @returns 显示文本
 */
export function atomLabel(this: any, type: string): string {
  const normalized = String(type || "").toLowerCase();
  const labels: Record<string, string> = {
    factual: window.t("system.atomFactual"),
    episodic: window.t("system.atomEpisodic"),
    relational: window.t("system.atomRelational"),
    planned: window.t("system.atomPlanned"),
    entity: window.t("atom.entity"),
    event: window.t("atom.event"),
    preference: window.t("atom.preference"),
    topic: window.t("atom.topic"),
  };
  return labels[normalized] || type || "--";
}