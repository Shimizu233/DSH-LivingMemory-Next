/**
 * System Page - 系统统计页面
 * 负责展示系统概览和统计信息
 */

import { esc, atomLabel } from "./utils.js";
import type { ApiClient } from "./api-client.js";

/**
 * 统计卡片读写视图。
 *
 * 看板沿用 "值 || 默认值" 直接写 DOM 的写法（数字自动转字符串），
 * 这里只把 textContent 放宽成 unknown；比在每个调用点补 String() 更贴近原有行为，
 * 也避免改写全局 getElementById 的签名。
 */
interface CounterView {
  textContent: unknown;
}
declare function getElementById(this: any, id: string): HTMLElement;

/** stats 接口的响应体。 */
interface StatsResponse {
  total_memories?: number;
  status_breakdown?: Record<string, number>;
  graph_nodes?: number;
  atom_count?: number;
  importance_distribution?: Record<string, number>;
  atom_breakdown?: Record<string, number>;
  recent_sessions?: Record<string, any>[];
  [key: string]: any;
}

/** 备份条目。 */
interface BackupEntry {
  name?: string;
  directory?: string;
  backup_unix_time?: number;
  backup_timestamp?: string;
  files_copied?: number;
  [key: string]: any;
}

/** 整合状态接口的响应体。 */
interface ConsolidationStatus {
  config?: Record<string, any>;
  consolidated_count?: number;
  archived_count?: number;
  [key: string]: any;
}

export class SystemPage {
  /*
   * 字段一律写成 declare：只声明类型，不在运行时生成 class 字段。
   * 理由见 api-client.ts 中 ApiClient 的注释。
   */
  declare state: DashboardState;
  declare api: ApiClient;

  constructor(state: DashboardState, apiClient: ApiClient) {
    this.state = state;
    this.api = apiClient;
  }

  /**
   * 获取系统概览数据
   */
  async fetch(): Promise<void> {
    // 如果有缓存且未过期，直接使用
    if (this.state._systemCache && Date.now() - this.state._systemCache.timestamp < 10000) {
      this.render(this.state._systemCache.data);
      return;
    }

    try {
      const data: StatsResponse = await this.api.get("stats");
      this.state._systemCache = { data, timestamp: Date.now() };
      this.state._systemError = "";
      this.updateFeedback();
      this.render(data);
      /* 子面板与统计互不依赖：失败不影响其余内容，也不必在每次重绘时重复请求 */
      await Promise.all([this.fetchAndRenderBackups(), this.fetchConsolidation()]);
    } catch (e: any) {
      this.state._systemError = e.message || window.t("system.fetchFailed");
      this.updateFeedback();
    }
  }

  /**
   * 渲染页面级请求反馈
   */
  updateFeedback(): void {
    const feedback: any = document.getElementById("system-feedback")!;
    const message: any = document.getElementById("system-feedback-message")!;
    const retry: any = document.getElementById("system-retry")!;
    const error = this.state._systemError || "";
    if (feedback) feedback.hidden = !error;
    if (message) message.textContent = error;
    if (retry) retry.hidden = !error;
  }

  /**
   * 渲染系统概览
   * @param data - 统计数据
   */
  render(data: StatsResponse): void {
    // 更新统计卡片
    this.renderStatCards(data);

    // 更新重要性分布图表
    this.renderImportanceChart(data.importance_distribution || {});

    // 更新 Atom 类型图表 - 后端返回 atom_breakdown
    this.renderAtomChart(data.atom_breakdown || {});

    // 更新会话列表 - 后端返回 recent_sessions
    this.renderSessionList(data.recent_sessions || []);
  }

  /**
   * 渲染统计卡片
   * @param data - 统计数据
   */
  renderStatCards(data: StatsResponse): void {
    // 后端返回字段：total_memories, status_breakdown, graph_nodes, atom_count
    const statusBreakdown = data.status_breakdown || {};

    (document.getElementById("ss-total")! as unknown as CounterView).textContent = data.total_memories || 0;
    (document.getElementById("ss-active")! as unknown as CounterView).textContent = statusBreakdown.active || 0;
    (document.getElementById("ss-archived")! as unknown as CounterView).textContent = statusBreakdown.archived || 0;
    (document.getElementById("ss-deleted")! as unknown as CounterView).textContent = statusBreakdown.deleted || 0;
    (document.getElementById("ss-nodes")! as unknown as CounterView).textContent = data.graph_nodes || 0;
    (document.getElementById("ss-atoms")! as unknown as CounterView).textContent = data.atom_count || 0;
  }

  /**
   * 渲染重要性分布图表
   * @param distribution - 分布数据 {"0-1": N, "1-2": N, ...}
   */
  renderImportanceChart(distribution: Record<string, number>): void {
    const chartEl: any = document.getElementById("importance-chart")!;
    if (!chartEl) return;

    // 后端返回的是 {"0-1": 10, "1-2": 20, ...} 格式
    const bins: any = ["0-1", "1-2", "2-3", "3-4", "4-5", "5-6", "6-7", "7-8", "8-9", "9-10"];
    const values = bins.map((bin: any) => distribution[bin] || 0);
    if (!values.some((value: any) => value > 0)) {
      chartEl.innerHTML = '<div class="bar-chart-empty">' + window.t("common.noData") + '</div>';
      return;
    }
    const maxValue = Math.max(...values, 1);

    let html = '';
    bins.forEach((bin: any, idx: any) => {
      const value = values[idx];
      const percentage = ((value / maxValue) * 100).toFixed(0);
      html += '<div class="bar-row">';
      html += '<span class="bar-row-label">' + bin + '</span>';
      html += '<div class="bar-row-track">';
      html += '<div class="bar-row-fill" style="width:' + percentage + '%"></div>';
      html += '</div>';
      html += '<span class="bar-row-value">' + value + '</span>';
      html += '</div>';
    });

    chartEl.innerHTML = html;
  }

  /**
   * 渲染 Atom 类型图表
   * @param types - 类型数据 {episodic: N, factual: N, ...}
   */
  renderAtomChart(types: Record<string, number>): void {
    const chartEl: any = document.getElementById("atom-chart")!;
    if (!chartEl) return;

    // 后端返回 atom_breakdown
    const atomBreakdown = types || {};
    /* SQL 不保证顺序，按数量降序读起来才有主次 */
    const entries: [string, number][] = Object.entries(atomBreakdown).sort((a: any, b: any) => b[1] - a[1]);

    if (entries.length === 0) {
      chartEl.innerHTML = '<div class="bar-chart-empty">' + window.t("system.noAtoms") + '</div>';
      return;
    }

    const maxValue = Math.max(...entries.map(([_, count]: any) => count), 1);

    let html = '';
    entries.forEach(([type, count]: any) => {
      const percentage = ((count / maxValue) * 100).toFixed(0);
      html += '<div class="bar-row">';
      html += '<span class="bar-row-label">' + atomLabel(type) + '</span>';
      html += '<div class="bar-row-track">';
      html += '<div class="bar-row-fill" style="width:' + percentage + '%"></div>';
      html += '</div>';
      html += '<span class="bar-row-value">' + count + '</span>';
      html += '</div>';
    });

    chartEl.innerHTML = html;
  }

  /**
   * 渲染活跃会话列表
   * @param sessions - 会话列表
   */
  renderSessionList(sessions: Record<string, any>[]): void {
    const listEl: any = document.getElementById("session-list")!;
    if (!listEl) return;

    if (!sessions || sessions.length === 0) {
      listEl.innerHTML = '<div class="table-empty">' + window.t("system.noSessions") + '</div>';
      return;
    }

    let html = '';
    sessions.forEach((session: any) => {
      const sessionId = session.session_id || "--";
      const memoryCount = session.message_count || 0;

      html += '<div class="session-item">';
      html += '<div class="session-item-header">';
      html += '<span class="session-item-id">' + esc(String(sessionId)) + '</span>';
      html += '<span class="session-item-count">' + memoryCount + ' ' + window.t("system.memories") + '</span>';
      html += '</div>';
      html += '</div>';
    });

    listEl.innerHTML = html;
  }

  /**
   * 渲染备份列表
   * @param backups - 备份列表
   */
  renderBackupList(backups: BackupEntry[]): void {
    const listEl: any = document.getElementById("backup-list")!;
    if (!listEl) return;

    if (!backups || backups.length === 0) {
      listEl.innerHTML = '<div class="table-empty">' + window.t("system.noBackups") + '</div>';
      return;
    }

    let html = '';
    /* 后端按目录名字典序返回（v2.9 会排在 v2.10 前面），按 unix 时间重排；
       file_count 含目录内全部文件（多一个 backup_info.json），取 files_copied 更贴近可恢复内容。 */
    [...backups]
      .sort((a: any, b: any) => (b.backup_unix_time || 0) - (a.backup_unix_time || 0))
      .forEach((backup: any) => {
        const name = backup.name || backup.directory || "Unknown";
        const timestamp = backup.backup_unix_time
          ? new Date(backup.backup_unix_time * 1000).toLocaleString()
          : (backup.backup_timestamp || "--");
        const fileCount = backup.files_copied || 0;

        html += '<div class="backup-item">';
        html += '<div class="backup-item-name">' + esc(name) + '</div>';
        html += '<div class="backup-item-meta">';
        html += '<span>' + esc(timestamp) + '</span>';
        html += '<span>' + fileCount + ' ' + window.t("system.files") + '</span>';
        html += '</div>';
        html += '</div>';
      });

    listEl.innerHTML = html;
  }

  /**
   * 获取并渲染备份列表
   */
  async fetchAndRenderBackups(): Promise<void> {
    try {
      const data = await this.api.get("backups");
      this.renderBackupList(data.backups || []);
    } catch (e: any) {
      // 备份功能可能不可用，静默失败
      const listEl: any = document.getElementById("backup-list")!;
      if (listEl) {
        listEl.innerHTML = '<div class="backup-empty">' + window.t("common.unavailable") + '</div>';
      }
    }
  }

  /**
   * 获取并渲染记忆整合状态
   */
  async fetchConsolidation(): Promise<void> {
    try {
      const data: ConsolidationStatus = await this.api.get("consolidation/status");
      this.state._consolidationEnabled = Boolean(data.config && data.config.enabled);
      this.renderConsolidation(data);
    } catch (e: any) {
      const metaEl: any = document.getElementById("consolidation-meta")!;
      if (metaEl) metaEl.innerHTML = '<div class="session-empty">' + window.t("common.unavailable") + '</div>';
    }
  }

  /**
   * 渲染记忆整合面板
   * @param data - {config, consolidated_count, archived_count}
   */
  renderConsolidation(data: ConsolidationStatus): void {
    const config = data.config || {};
    const metaEl: any = document.getElementById("consolidation-meta")!;
    if (metaEl) {
      const enabled = config.enabled ? window.t("common.enabled") : window.t("common.disabled");
      const trigger = config.trigger === "reflection"
        ? window.t("system.consTriggerReflection")
        : window.t("system.consTriggerDaily");
      const granularity = config.granularity === "semantic"
        ? window.t("system.consGranularitySemantic")
        : window.t("system.consGranularitySession");
      const keep = config.keep_original === "delete"
        ? window.t("system.consKeepDelete")
        : window.t("system.consKeepArchive");
      metaEl.innerHTML =
        '<div class="session-item-meta">' +
        window.t("system.consStatus") + ': ' + esc(enabled) +
        ' · ' + window.t("system.consTrigger") + ': ' + esc(trigger) +
        ' · ' + window.t("system.consGranularity") + ': ' + esc(granularity) +
        ' · ' + window.t("system.consKeep") + ': ' + esc(keep) +
        '</div>';
    }

    const consolidatedEl: any = document.getElementById("cons-consolidated")!;
    if (consolidatedEl) (consolidatedEl as unknown as CounterView).textContent = data.consolidated_count || 0;
    const archivedEl: any = document.getElementById("cons-archived")!;
    if (archivedEl) (archivedEl as unknown as CounterView).textContent = data.archived_count || 0;

    /* 未启用时点击只会返回 skipped，控件状态应直接说明这一点 */
    const runBtn = document.getElementById("cons-run-btn")! as HTMLButtonElement | null;
    if (runBtn) runBtn.disabled = !config.enabled;
  }

  /**
   * 手动触发一轮记忆整合
   */
  async runConsolidation(): Promise<void> {
    const button = document.getElementById("cons-run-btn")! as HTMLButtonElement | null;
    const resultEl: any = document.getElementById("cons-run-result")!;
    if (button) button.disabled = true;
    if (resultEl) resultEl.textContent = window.t("system.consRunning");
    try {
      const result = await this.api.post("consolidation/run", {}, { retries: 0 });
      if (result.error) {
        if (resultEl) resultEl.textContent = result.error;
      } else if (result.skipped) {
        if (resultEl) resultEl.textContent = window.t("system.consSkipped");
      } else if (!result.candidates) {
        if (resultEl) resultEl.textContent = window.t("system.consNoCandidates");
      } else {
        if (resultEl) {
          resultEl.textContent = window.t(
            "system.consResult",
            result.groups || 0,
            result.merged || 0,
            result.archived || 0,
            result.deleted || 0,
            result.failed || 0
          );
        }
      }
      await this.fetchConsolidation();
    } catch (e: any) {
      if (resultEl) resultEl.textContent = e.message || window.t("misc.requestFailed");
    } finally {
      if (button) button.disabled = !this.state._consolidationEnabled;
    }
  }

  /**
   * 初始化事件监听
   */
  initEventListeners(): void {
    const runBtn: any = document.getElementById("cons-run-btn")!;
    if (runBtn) runBtn.addEventListener("click", () => this.runConsolidation());
    const retry: any = document.getElementById("system-retry")!;
    if (retry) retry.addEventListener("click", () => this.fetch());
  }

}
