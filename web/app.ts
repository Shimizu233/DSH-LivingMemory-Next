/**
 * LivingMemory Dashboard - 主入口
 * 使用模块化架构，保持主文件简洁清晰
 */

import {
  ApiClient,
  PeekPanel,
  MemoryPage,
  RecallPage,
  SystemPage,
  PromptPage,
  esc,
} from "./modules/index.js";

/*
 * d3-force-3d 只被图谱模块用到；在入口里做类型侧引用，保证全局声明集合
 * （进而 tsc 对 class 字段的 emit 决策）不随单个文件用什么类型而漂移。
 */
/// <reference path="./types/vendor.d.ts" />

/** 图谱统计接口的响应体。 */
interface GraphStatsResponse {
  total_memories?: number;
  graph_nodes?: number;
  graph_edges?: number;
  sessions?: Record<string, unknown>;
  [key: string]: any;
}

(() => {
  "use strict";

  /* 发布构建会压缩变量名；发生异常时保留源文件与行号，便于定位。 */
  window.addEventListener("error", (event: any) => {
    if (!event?.error) return;
    console.error(`[livingmemory] ${event.filename}:${event.lineno}:${event.colno}`, event.error);
  });

  /* ================================================================
     State
     ================================================================ */
  const state: DashboardState = {
    page: "graph",
    memory: {
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      hasMore: false,
      keyword: "",
      session: "",
      status: "all",
      type: "all",
      sort: "created_desc",
      selectedIds: new Set(),
    },
    selectedMemory: null,
    isEditing: false,
    _detailCache: null,
    _nodeDetailCache: null,
    _recallCache: null,
    _systemCache: null,
    pendingSearch: null,
  };

  /* ================================================================
     Initialize Modules
     ================================================================ */
  const api = new ApiClient();
  const peekPanel = new PeekPanel(state, api);
  const memoryPage = new MemoryPage(state, api, peekPanel);
  const recallPage = new RecallPage(state, api, peekPanel);
  const systemPage = new SystemPage(state, api);
  const promptPage = new PromptPage(state, api);

  function hydrateIcons(this: any): void {
    if (!window.lucide || typeof window.lucide.createIcons !== "function") return;
    window.lucide.createIcons({
      attrs: {
        "stroke-width": 1.7,
        "aria-hidden": "true",
      },
    });
  }

  function initMotionField(this: any): void {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let frame = 0;
    document.addEventListener("pointermove", (event: any) => {
      // 断言只存在于类型层：运行时这里仍是原来那个 event
      const pointerEvent = event as PointerEvent;
      if (frame || document.documentElement.dataset.style !== "editorial") return;
      frame = window.requestAnimationFrame(() => {
        const x = (pointerEvent.clientX / Math.max(window.innerWidth, 1) - 0.5) * 12;
        const y = (pointerEvent.clientY / Math.max(window.innerHeight, 1) - 0.5) * 12;
        document.documentElement.style.setProperty("--field-x", x.toFixed(2) + "px");
        document.documentElement.style.setProperty("--field-y", y.toFixed(2) + "px");
        frame = 0;
      });
    }, { passive: true });
  }

  /* ================================================================
     Toast Notification
     ================================================================ */
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function showToast(this: any, msg: string, isError: any = false): void {
    const el: any = document.getElementById("toast")!;
    el.textContent = msg;
    el.classList.remove("visible", "error");
    if (isError) el.classList.add("error");
    void el.offsetWidth;
    el.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove("visible");
    }, 2500);
  }

  /* ================================================================
     Sidebar / Routing
     ================================================================ */
  let navigationGeneration = 0;
  let pageInitialized = false;
  async function switchPage(this: any, name: string): Promise<void> {
    if (pageInitialized && name === state.page) return;
    if (memoryPage._bulkBusy || memoryPage._transferBusy) {
      showToast(window.t("flow.waitForSave"));
      return;
    }
    const generation = ++navigationGeneration;
    if (state.page === "prompts" && !await promptPage.canLeave()) return;
    if (!await peekPanel.requestClose() || generation !== navigationGeneration) return;
    if (state.page === "prompts") await promptPage.closeEditor({ force: true });
    pageInitialized = true;
    state.page = name;

    document.querySelectorAll(".nav-item[data-page]").forEach((item: any) => {
      const navItem = item as HTMLElement;
      item.classList.toggle("active", navItem.dataset.page === name);
      if (navItem.dataset.page === name) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });

    document.querySelectorAll(".page").forEach((p: any) => {
      p.classList.toggle("active", p.id === "page-" + name);
    });

    if (name === "graph") {
      fetchGraphStats();
      if (window.ensureGraphScene) window.ensureGraphScene();
    }
    window.lmSetGraphActive?.(name === "graph");
    if (name === "memory") memoryPage.fetch();
    if (name === "recall") { /* 召回页面按需加载 */ }
    if (name === "system") systemPage.fetch();
    if (name === "prompts") promptPage.fetch();
  }

  function normalizeLocale(this: any, locale: unknown): string {
    const lang = String(locale || "").split("-")[0];
    return ["zh", "en", "ru"].includes(lang) ? lang : "zh";
  }

  function getCurrentLanguage(this: any): string {
    if (typeof window.getLanguage === "function") {
      return window.getLanguage();
    }
    return normalizeLocale(api.bridge?.getLocale?.());
  }

  function initSidebar(this: any): void {
    document.querySelectorAll(".nav-item[data-page]").forEach((item: any) => {
      item.addEventListener("click", () => {
        switchPage((item as HTMLElement).dataset.page!);
      });
    });

    const langMenu: any = document.getElementById("lang-menu")!;
    document.querySelectorAll(".lang-option[data-lang]").forEach((option: any) => {
      option.addEventListener("click", () => {
        const lang = (option as HTMLElement).dataset.lang;
        if (!lang) return;

        if (typeof window.setLanguage === "function") {
          window.setLanguage(lang, { persist: true, source: "user" });
        } else {
          try {
            localStorage.setItem("lmem_lang", lang);
          } catch (e: any) {
            console.warn("[LM] Failed to save language to localStorage:", e);
          }
        }

        if (langMenu) {
          langMenu.removeAttribute("open");
        }
        if (typeof window.setLanguage !== "function") {
          refreshDynamicI18n();
        }
        showToast(window.t("language.toast", option.textContent.trim()));
      });
    });

    if (langMenu) {
      langMenu.addEventListener("toggle", (e: any) => {
        if ((e as ToggleEvent).newState === "open") {
          updateLanguageMenu();
        }
      });
    }
  }

  function updateLanguageMenu(this: any): void {
    const currentLang = getCurrentLanguage();

    document.querySelectorAll(".lang-option[data-lang]").forEach((option: any) => {
      const active = (option as HTMLElement).dataset.lang === currentLang;
      option.classList.toggle("active", active);
      option.setAttribute("aria-current", active ? "true" : "false");
    });
  }

  function refreshDynamicI18n(this: any): void {
    updateLanguageMenu();

    if (state.page === "memory") {
      memoryPage.renderVirtual();
      memoryPage.updatePagination();
    }
    if (state.page === "recall" && state._recallCache) {
      recallPage.renderResults(state._recallCache.data, state._recallCache.elapsed);
    }
    if (state.page === "system" && state._systemCache) {
      systemPage.render(state._systemCache.data);
    }
    if (state.page === "prompts" && promptPage.prompts.length) {
      promptPage.render();
      promptPage.refreshEditorTitle();
    }

    const peekPanelEl: any = document.getElementById("peek-panel")!;
    const peekVisible = peekPanelEl && peekPanelEl.classList.contains("visible");
    if (peekVisible && !state.isEditing && !peekPanel._confirmResolve && !peekPanel._batchEditResolve) {
      if (state._detailCache) {
        peekPanel.renderDetailView(state._detailCache);
      } else if (state._nodeDetailCache) {
        peekPanel.renderNode(state._nodeDetailCache);
      }
    }
  }

  /* ================================================================
     Graph Page (依赖 graph-ui.js)
     ================================================================ */
  async function fetchGraphStats(this: any): Promise<void> {
    try {
      const data: GraphStatsResponse = await api.get("stats");

      document.getElementById("gs-total")!.textContent = String(data.total_memories || 0);
      document.getElementById("gs-nodes")!.textContent = String(data.graph_nodes || 0);
      document.getElementById("gs-edges")!.textContent = String(data.graph_edges || 0);

      const sessions = data.sessions || {};
      const sessionIds = typeof sessions === "object" ? Object.keys(sessions) : [];
      document.getElementById("gs-sessions")!.textContent = String(sessionIds.length);

      const sessionOptions: any = document.getElementById("graph-session-options")!;
      if (sessionOptions) {
        sessionOptions.innerHTML = sessionIds
          .map((id: any) => '<option value="' + esc(String(id)) + '"></option>')
          .join("");
      }
    } catch (e: any) {
      showToast(e.message || window.t("misc.statsFail"), true);
    }
  }

  /* ================================================================
     Initialization
     ================================================================ */
  async function init(this: any): Promise<void> {
    hydrateIcons();
    initMotionField();
    // 外观面板是可选控件；面板缺件不应阻断记忆/召回/图谱初始化。
    if (window.LMAppearance?.init) {
      try { window.LMAppearance.init(); }
      catch (error: any) { console.error('[livingmemory] appearance init failed', error); }
    }
    const context = await api.ready();

    if (api.bridge && typeof api.bridge.onContext === "function") {
      api.bridge.onContext((ctx: any) => {
        window.LMAppearance.setContext(ctx);

        if (ctx && ctx.locale) {
          updateLanguageMenu();
        }
      });
    }

    window.LMAppearance.setContext(context);

    initSidebar();

    memoryPage.initEventListeners();
    recallPage.initEventListeners();
    systemPage.initEventListeners();
    document.getElementById("prompt-retry")!?.addEventListener("click", () => promptPage.fetch());

    document.getElementById("peek-close")!.addEventListener("click", () => peekPanel.requestClose());
    document.getElementById("peek-overlay")!.addEventListener("click", () => peekPanel.requestClose());

    document.addEventListener("keydown", async (e: any) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        if (!await peekPanel.handleEscape() && state.page === "prompts" && promptPage.editingId) {
          promptPage.closeEditor();
        }
      }
    });
    window.addEventListener("beforeunload", (event: any) => {
      if (promptPage.hasUnsavedChanges() || peekPanel.hasUnsavedChanges() || memoryPage._bulkBusy || memoryPage._transferBusy) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
    window.addEventListener("languagechange", refreshDynamicI18n);

    fetchGraphStats();
    switchPage("graph");
  }

  /* ================================================================
     Global Exports (for graph-ui.js and other dependencies)
     ================================================================ */
  window.lmState = state;
  window.lmShowToast = showToast;
  window.lmSwitchPage = (name: any) => switchPage(name);
  window.lmOpenPeekNode = (nodeData: any) => peekPanel.renderNode(nodeData);
  window.lmOpenPeekMemory = (memory: any) => peekPanel.renderMemory(memory);
  window.lmClosePeek = () => peekPanel.requestClose();
  window.lmFetchGraphStats = fetchGraphStats;
  window.lmRefreshMemories = () => memoryPage.fetch();
  window.lmHydrateIcons = hydrateIcons;

  // 图谱小视图绘制函数（如果需要）
  window.lmDrawMiniGraph = (canvas: any, nodes: any, edges: any) => {
    if (!canvas || !nodes || !nodes.length) return;

    const ctx = canvas.getContext("2d");
    const palette = getComputedStyle(canvas);
    const W = canvas.width;
    const H = canvas.height;

    ctx.clearRect(0, 0, W, H);

    // 简单布局算法
    const positions = nodes.map((node: any, i: any) => {
      const angle = (i / nodes.length) * Math.PI * 2;
      const r = Math.min(W, H) * 0.3;
      return {
        x: W / 2 + r * Math.cos(angle),
        y: H / 2 + r * Math.sin(angle),
        node
      };
    });

    // 绘制边
    if (edges && edges.length) {
      ctx.strokeStyle = palette.getPropertyValue("--text-tertiary").trim();
      ctx.lineWidth = 1;
      edges.forEach((edge: any) => {
        const source = positions.find((p: any) => p.node.id === edge.source || p.node.id === edge.from);
        const target = positions.find((p: any) => p.node.id === edge.target || p.node.id === edge.to);
        if (source && target) {
          ctx.beginPath();
          ctx.moveTo(source.x, source.y);
          ctx.lineTo(target.x, target.y);
          ctx.stroke();
        }
      });
    }

    // 绘制节点
    positions.forEach((pos: any) => {
      ctx.fillStyle = palette.getPropertyValue("--accent").trim();
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, 4, 0, Math.PI * 2);
      ctx.fill();
    });
  };

  // Graph UI registers its DOMContentLoaded initializer before this module.
  // A cached Bridge can resolve immediately, so wait for the canvas to be ready.
  document.addEventListener("DOMContentLoaded", init, { once: true });
})();
