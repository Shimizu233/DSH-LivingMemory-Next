(() => {
  "use strict";

  /* ================================================================
     Graph UI — Knowledge Graph Controller
     Shares page_api data and selection across the two renderers.
     ================================================================ */

  const state: any = {
    payload: null,
    graphIndex: null,
    selectedNodeId: null,
    selectedMemoryId: null,
    isLoading: false,
    hasLoadedOverview: false,
    isGraphReady: false,
    overviewMode: null, /* "limited" | "full" | null */
    viewMode: "3d", /* 默认 3D 空间 */
    renderer: null,
    graph3D: null,
    viewGeneration: 0,
    pageActive: true,
  };

  const EXPANDED_GRAPH_LIMITS: any = {
    limit_memories: 2000,
    limit_entries: 400,
    limit_nodes: 4000,
    limit_edges: 12000,
  };

  const dom: Record<string, any> = {};

  /* Node type config */
  var NODE_TYPE_LABELS: any = {};
  function initLabels(this: any) {
    NODE_TYPE_LABELS = {
      get topic() { return window.t("graph.nodeTopic"); },
      get person() { return window.t("graph.nodePerson"); },
      get fact() { return window.t("graph.nodeFact"); },
      get summary() { return window.t("graph.nodeSummary"); },
    };
  }

  const NODE_TYPE_COLORS: any = {
    topic: "#78a94b", person: "#2a9e96", fact: "#c58c2a",
    summary: "#df6d62", other: "#74868a",
  };

  /* ================================================================
     HTTP helpers
     使用 fetch 访问 {dashboardBasePath}/api/*。
     相对基址 "api/" 让 URL 跟随页面自身所在的前缀，无需硬编码 basePath。
     ================================================================ */
  function buildEndpoint(this: any, path: any) {
    var cleanPath = String(path == null ? "" : path)
      .trim()
      .replace(/^\/+/, "")
      .replace(/^page\//, "")
      .replace(/\/{2,}/g, "/");
    var base = window.__LIVINGMEMORY_API_BASE__;
    if (typeof base === "string" && base.trim()) {
      return base.trim().replace(/\/+$/, "") + "/" + cleanPath;
    }
    return "api/" + cleanPath;
  }

  function numericId(this: any, value: any) {
    if (value === null || value === undefined) return null;
    if (typeof value === "string" && !value.trim()) return null;
    var id = Number(value);
    return Number.isFinite(id) ? id : null;
  }

  async function requestGraph(this: any, path: string, options: Record<string, any> = {}) {
    options = options || {};
    var method = (options.method || "GET").toUpperCase();
    var init: Record<string, any> = { method: method, headers: { accept: "application/json" } };
    if (method !== "GET") {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body || {});
    }

    var response = await fetch(buildEndpoint(path), init);
    var text = await response.text();
    var payload: any = null;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch (e: any) {
      payload = null;
    }
    if (!response.ok) {
      var message = (payload && (payload.error || payload.message)) ||
        ("HTTP " + response.status);
      throw new Error(message);
    }
    if (!payload) throw new Error(window.t("misc.requestFailed"));
    return unwrapGraphData(payload);
  }

  function unwrapGraphData(this: any, response: any) {
    /* DSH 后端信封：{ok:true,data} / {ok:false,error} */
    if (response && response.ok === true && Object.prototype.hasOwnProperty.call(response, "data")) {
      return response.data || {};
    }
    if (response && response.ok === false) {
      throw new Error(response.error || response.message || window.t("misc.requestFailed"));
    }
    /* 兼容 status 信封：{status:"ok",data} / {status:"error",message} */
    if (response && response.status === "ok" && Object.prototype.hasOwnProperty.call(response, "data")) {
      return response.data || {};
    }
    if (response && response.status === "error") {
      throw new Error(response.message || window.t("misc.requestFailed"));
    }
    return response || {};
  }

  /* ================================================================
     Init
     ================================================================ */
  function init(this: any) {
    initLabels();
    dom.queryInput = document.getElementById("graph-query-input")!;
    dom.sessionInput = document.getElementById("graph-session-filter")!;
    dom.searchButton = document.getElementById("graph-search-btn")!;
    dom.overviewButton = document.getElementById("graph-overview-btn")!;
    dom.legend = document.getElementById("graph-legend")!;
    dom.canvas = document.getElementById("graph-canvas")!;
    dom.canvasState = document.getElementById("graph-canvas-state")!;
    dom.viewMode = document.getElementById("graph-view-mode")!;
    dom.resetView = document.getElementById("graph-reset-view")!;
    dom.relationsButton = document.getElementById("graph-relations-btn")!;
    dom.motionButton = document.getElementById("graph-motion-btn")!;
    dom.spaceControls = document.getElementById("graph-space-controls")!;
    dom.page = document.getElementById("page-graph")!;
    dom.view2D = document.getElementById("graph-view-2d")!;
    dom.view3D = document.getElementById("graph-view-3d")!;

    if (!dom.canvas) return;

    dom.searchButton.addEventListener("click", runQuery);
    /* 「全量图谱」按钮可来回切换：受限概览 ↔ 全量图（#248）。 */
    dom.overviewButton.addEventListener("click", function() {
      fetchOverview(state.overviewMode !== "full");
    });
    setOverviewButtonLabel();
    dom.viewMode.addEventListener("change", switchView);
    if (dom.viewMode.value === "3d") switchView(); /* 默认 3D：首帧即切 */
    dom.resetView.addEventListener("click", function() {
      state.selectedNodeId = state.selectedMemoryId = null;
      if (state.isGraphReady) state.renderer.resetView();
      if (window.lmClosePeek) window.lmClosePeek();
    });
    dom.relationsButton.addEventListener("click", function() {
      state.graph3D.setShowAllRelations(!state.graph3D.showAllRelations);
      dom.relationsButton.setAttribute("aria-pressed", String(state.graph3D.showAllRelations));
    });
    dom.motionButton.addEventListener("click", function() {
      state.graph3D.setMotionEnabled(!state.graph3D.motionEnabled);
      setMotionButtonLabel();
    });
    setMotionButtonLabel();
    setInteractionHint();

    dom.queryInput.addEventListener("keydown", function(e: any) {
      if (e.key === "Enter") { e.preventDefault(); runQuery(); }
    });
    /* 会话过滤此前改完不提交也没有 Enter，输入等于无效 */
    dom.sessionInput.addEventListener("keydown", function(e: any) {
      if (e.key === "Enter") {
        e.preventDefault();
        fetchOverview(state.overviewMode === "full");
      }
    });

    /* Init Graph2D */
    if (window.Graph2D && typeof window.Graph2D.init === "function") {
      state.renderer = window.Graph2D;
      window.Graph2D.init(dom.view2D, {
        onNodeClick: function(nodeId: any) {
          selectNode(nodeId, false);
        },
        onNodeDblClick: function(nodeId: any) {
          selectNode(nodeId, true);
        },
        onBackgroundClick: function() {
          clearSelection();
        },
      });
      state.isGraphReady = true;
    } else {
      setCanvasMessage(window.t("graph2d.moduleFail"), false);
    }

    window.addEventListener("languagechange", function() {
      initLabels();
      setOverviewButtonLabel();
      setInteractionHint();
      setMotionButtonLabel();
      if (state.payload) renderLegend(state.payload);
    });

    /* app.js starts loading after the host Bridge reports ready. */
  }

  function setMotionButtonLabel(this: any) {
    const paused = state.graph3D?.motionEnabled === false;
    const key = paused ? "graph.resumeMotion" : "graph.pauseMotion";
    dom.motionButton.setAttribute("data-i18n", key);
    dom.motionButton.textContent = window.t(key);
    dom.motionButton.setAttribute("aria-pressed", String(paused));
  }

  function setInteractionHint(this: any) {
    dom.canvas.setAttribute("title", state.viewMode === "3d" ? "" : window.t("graph.controls2d"));
    const queryKey = state.viewMode === "3d" ? "graph.searchPh" : "graph.queryPh";
    const scopeKey = state.viewMode === "3d" ? "graph.scopePh" : "graph.sessionPh";
    dom.queryInput.setAttribute("data-i18n-placeholder", queryKey);
    dom.queryInput.setAttribute("placeholder", window.t(queryKey));
    dom.sessionInput.setAttribute("data-i18n-placeholder", scopeKey);
    dom.sessionInput.setAttribute("placeholder", window.t(scopeKey));
  }

  async function switchView(this: any) {
    const mode = dom.viewMode.value;
    const generation = ++state.viewGeneration;
    if (mode === "3d" && !state.graph3D) {
      try {
        const { default: Graph3D } = await import(new URL("./assets/graph-3d.min.js", document.baseURI).href);
        if (generation !== state.viewGeneration) return;
        state.graph3D = new Graph3D();
        dom.view3D.hidden = false;
        state.graph3D.init(dom.view3D, {
          onNodeClick: (nodeId: any) => selectNode(nodeId, false),
          onBackgroundClick: clearSelection,
          onError: (message: any) => setCanvasMessage(message || window.t("graph.renderFail"), false),
        });
      } catch (error: any) {
        dom.viewMode.value = state.viewMode;
        state.graph3D = null;
        dom.view3D.hidden = true;
        setCanvasMessage(error.stack || error.message || window.t("graph.renderFail"), false);
        return;
      }
    }
    state.viewMode = mode;
    state.renderer = mode === "3d" ? state.graph3D : window.Graph2D;
    dom.page.classList.toggle("graph-space-mode", mode === "3d");
    dom.view2D.hidden = mode !== "2d";
    dom.view3D.hidden = mode !== "3d";
    dom.spaceControls.hidden = mode !== "3d";
    setMotionButtonLabel();
    state.isGraphReady = true;
    window.lmSetGraphActive!(state.pageActive);
    setInteractionHint();
    if (state.payload) { renderScene(); renderLegend(state.payload); }
  }

  /* 临时实例的只读诊断入口，不暴露任何密钥或修改能力。 */
  window.lmGraphDebug = function() {
    const snapshot = state.graph3D?.debugSnapshot?.() || { mode: state.viewMode, ready: state.isGraphReady };
    if (new URLSearchParams(location.search).has('debug')) {
      setCanvasMessage('3D 诊断: ' + JSON.stringify(snapshot), false);
    }
    return snapshot;
  };

  window.lmSetGraphActive = function(active: any) {
    state.pageActive = active;
    if (window.Graph2D) window.Graph2D.setActive(active && state.viewMode === "2d");
    if (state.graph3D) state.graph3D.setActive(active && state.viewMode === "3d");
    document.documentElement.dataset.graphView = active ? state.viewMode : "";
  };

  /* Expose for app.js lazy-load */
  window.ensureGraphScene = function() {
    /* 页面默认加载「全量图谱」：库里已有上千个节点，受限概览只显示几十个，
       会让用户以为记忆没进图谱（2026-11-13 修复）。节点过多时后端会按上限截断。 */
    if (!state.hasLoadedOverview && !state.isLoading) fetchOverview(true);
  };

  /* ================================================================
     Data Fetching
     ================================================================ */
  function getFilters(this: any) {
    return {
      session_id: dom.sessionInput ? dom.sessionInput.value.trim() || null : null,
    };
  }

  function addOptionalFilter(this: any, body: any, key: any, value: any) {
    if (value !== null && value !== undefined && String(value).trim()) {
      body[key] = String(value).trim();
    }
    return body;
  }

  function addExpandedLimits(this: any, target: any) {
    Object.entries(EXPANDED_GRAPH_LIMITS).forEach(function(entry: any) {
      target[entry[0]] = String(entry[1]);
    });
    return target;
  }

  async function fetchOverview(this: any, fullGraph: any) {
    setLoading(true);
    setCanvasMessage(window.t("graph.loadingOverview"), true);
    try {
      var filters = getFilters();
      var params = new URLSearchParams();
      if (fullGraph) {
        /* 全量视图：后端不再按种子记忆收缩，这里给出足够大的上限（默认 3000 节点 / 12000 边） */
        params.set("full_graph", "true");
        params.set("limit_memories", String(EXPANDED_GRAPH_LIMITS.limit_memories));
        params.set("limit_entries", String(EXPANDED_GRAPH_LIMITS.limit_entries));
        params.set("limit_nodes", String(EXPANDED_GRAPH_LIMITS.limit_nodes));
        params.set("limit_edges", String(EXPANDED_GRAPH_LIMITS.limit_edges));
      }
      if (filters.session_id) params.set("session_id", filters.session_id);
      var qs = params.toString();
      var payload = await requestGraph("/graph/overview" + (qs ? "?" + qs : ""));
      state.hasLoadedOverview = true;
      state.overviewMode = fullGraph ? "full" : "limited";
      setOverviewButtonLabel();
      renderPayload(payload, true);
      // 统计卡片由 renderPayload 内部统一刷新，此处不再重复请求
    } catch (e: any) {
      setCanvasMessage(e.message || window.t("graph.errorFetch"), false);
    } finally {
      setLoading(false);
    }
  }

  /* 按当前模式切换按钮文案（全量图谱 ↔ 受限概览），并同步 data-i18n
     供语言切换时重渲染。 */
  function setOverviewButtonLabel(this: any) {
    if (!dom.overviewButton) return;
    var key = state.overviewMode === "full" ? "graph.limitedBtn" : "graph.overviewBtn";
    var label = dom.overviewButton.querySelector ? dom.overviewButton.querySelector("span") : null;
    if (label) {
      label.setAttribute("data-i18n", key);
      label.textContent = window.t(key);
    }
    dom.overviewButton.setAttribute("data-i18n-aria", key);
  }

  async function runQuery(this: any) {
    if (state.isLoading) return; // 回车触发绕过按钮 disabled，显式防并发
    var query = dom.queryInput.value.trim();
    if (!query) { fetchOverview(false); return; }

    setLoading(true);
    setCanvasMessage(window.t("graph.loadingQuery", query), true);
    try {
      var filters = getFilters();
      var body = addExpandedLimits({ query: query });
      addOptionalFilter(body, "session_id", filters.session_id);
      var payload = await requestGraph("/graph/query", {
        method: "POST",
        body: body,
      });
      renderPayload(payload, true);
    } catch (e: any) {
      setCanvasMessage(e.message || window.t("graph.queryFail"), false);
    } finally {
      setLoading(false);
    }
  }

  /**
   * 按记忆 ID 定位子图。ID 由调用方从上下文传入，用户不需要知道也不需要手输。
   * @param {number|string} memoryId - 记忆 ID
   */
  async function focusMemoryById(this: any, memoryId: any) {
    var id = numericId(memoryId);
    if (id === null || state.isLoading) return;

    setLoading(true);
    setCanvasMessage(window.t("graph.loadingFocus", id), true);
    try {
      var filters = getFilters();
      var body = addExpandedLimits({ memory_id: id });
      addOptionalFilter(body, "session_id", filters.session_id);
      var payload = await requestGraph("/graph/query", {
        method: "POST",
        body: body,
      });
      state.selectedNodeId = null;
      state.selectedMemoryId = id;
      renderPayload(payload, true);
    } catch (e: any) {
      setCanvasMessage(e.message || window.t("graph.focusFail"), false);
    } finally {
      setLoading(false);
    }
  }

  /* 记忆详情 → 图谱定位 */
  window.lmFocusMemoryOnGraph = async function(memoryId: any) {
    if (window.lmSwitchPage) await window.lmSwitchPage("graph");
    return focusMemoryById(memoryId);
  };

  /* ================================================================
     Render Pipeline
     ================================================================ */
  function setLoading(this: any, loading: any) {
    state.isLoading = loading;
    if (dom.searchButton) dom.searchButton.disabled = loading;
    if (dom.overviewButton) dom.overviewButton.disabled = loading;
  }

  function renderPayload(this: any, payload: any, focusSelection: any) {
    state.payload = payload;
    state.graphIndex = buildGraphIndex(payload.snapshot || {});

    if (!payload.enabled) {
      state.selectedNodeId = state.selectedMemoryId = null;
      setCanvasMessage(window.t("graph.disabledMsg"), false);
      renderLegend(payload);
      if (state.isGraphReady) renderScene();
      return;
    }

    var snapshot = payload.snapshot || {};
    var hasGraphData = Boolean((snapshot.nodes || []).length);
    var shouldFocusSelection = hasGraphData &&
      focusSelection !== false &&
      payload.mode !== "overview";

    if (!shouldFocusSelection) {
      state.selectedNodeId = null;
      state.selectedMemoryId = null;
    }

    /* Auto-select based on payload mode */
    if (shouldFocusSelection) {
      ensureSelection(payload);
    } else if (!hasGraphData) {
      state.selectedNodeId = null;
      state.selectedMemoryId = null;
    }

    renderLegend(payload);
    if (state.isGraphReady) renderScene();

    if (window.lmFetchGraphStats) window.lmFetchGraphStats();
  }

  function renderScene(this: any) {
    const renderer = state.renderer;
    const payload = state.payload;
    if (!payload.enabled) {
      renderer.selection = null;
      renderer.loadData({ snapshot: { nodes: [], edges: [] } });
      setCanvasMessage(window.t("graph.disabledMsg"), false);
      return;
    }
    const hasGraphData = state.graphIndex.nodeMap.size > 0;
    const selection = state.selectedNodeId !== null ? { type: "node", id: state.selectedNodeId }
      : state.selectedMemoryId !== null ? { type: "memory", id: state.selectedMemoryId } : null;
    state.renderer.selection = selection;
    if (state.renderer.renderer && state.viewMode === "2d") state.renderer.renderer._selection = selection;
    setCanvasMessage(window.t(hasGraphData ? "graph.layouting" : "graph.canvasEmpty"), hasGraphData);
    state.renderer.loadData(state.payload, {
      onLayoutDone: function() {
        if (state.renderer !== renderer || state.payload !== payload) return;
        if (state.graphIndex.nodeMap.size) setCanvasMessage("", false);
      },
    });
    if (selection?.type === "node") state.renderer.selectNode(selection.id);
    else if (selection?.type === "memory") state.renderer.selectMemory(selection.id);
  }

  /* ================================================================
     Selection Logic
     ================================================================ */
  function ensureSelection(this: any, payload: any) {
    var selectedNodeId = numericId(state.selectedNodeId);
    if (state.graphIndex && selectedNodeId !== null && state.graphIndex.nodeMap.has(selectedNodeId)) {
      state.selectedNodeId = selectedNodeId;
      state.selectedMemoryId = null;
      return;
    }
    var selectedMemoryId = numericId(state.selectedMemoryId);
    if (state.graphIndex && selectedMemoryId !== null && state.graphIndex.memoryMap.has(selectedMemoryId)) {
      state.selectedNodeId = null;
      state.selectedMemoryId = selectedMemoryId;
      return;
    }

    state.selectedNodeId = null;
    state.selectedMemoryId = null;

    var matchedNodeIds = payload.matched_node_ids || [];
    var firstNode = matchedNodeIds.find(function(id: any) {
      var nodeId = numericId(id);
      return nodeId !== null && state.graphIndex && state.graphIndex.nodeMap.has(nodeId);
    });
    if (firstNode !== undefined) {
      state.selectedNodeId = numericId(firstNode);
      return;
    }

    var firstRetrieved = payload.retrieval && payload.retrieval.items && payload.retrieval.items[0];
    var firstRetrievedId = firstRetrieved ? numericId(firstRetrieved.memory_id) : null;
    if (firstRetrievedId !== null && state.graphIndex && state.graphIndex.memoryMap.has(firstRetrievedId)) {
      state.selectedMemoryId = firstRetrievedId;
      return;
    }

    var topNodes = payload.top_nodes || [];
    var topNodeId = topNodes.length ? numericId(topNodes[0].id) : null;
    if (topNodeId !== null && state.graphIndex && state.graphIndex.nodeMap.has(topNodeId)) {
      state.selectedNodeId = topNodeId;
      return;
    }

    var snapMemories = (payload.snapshot && payload.snapshot.memories) || [];
    var snapMemoryId = snapMemories.length ? numericId(snapMemories[0].memory_id) : null;
    if (snapMemoryId !== null && state.graphIndex && state.graphIndex.memoryMap.has(snapMemoryId)) {
      state.selectedMemoryId = snapMemoryId;
    }
  }

  function clearSelection(this: any) {
    if (!state.payload) return;
    state.selectedNodeId = null;
    state.selectedMemoryId = null;
    if (state.isGraphReady && state.renderer.selection) state.renderer.clearSelection();
    if (window.lmClosePeek) window.lmClosePeek();
  }

  function selectNode(this: any, nodeId: any, focusCamera: any) {
    nodeId = numericId(nodeId);
    if (nodeId === null) return;
    if (!state.graphIndex || !state.graphIndex.nodeMap.has(nodeId)) return;
    state.selectedNodeId = nodeId;
    state.selectedMemoryId = null;

    if (state.isGraphReady && (state.renderer.selection?.type !== "node" || state.renderer.selection.id !== nodeId)) {
      state.renderer.selectNode(nodeId);
    }

    /* 一并传出该节点的关联记忆，图 → 记忆不再是死路 */
    var node = state.graphIndex.nodeMap.get(nodeId);
    if (window.lmOpenPeekNode && node) {
      var related: any = [];
      var memoryIds = state.graphIndex.nodeToMemories.get(nodeId);
      if (memoryIds) {
        memoryIds.forEach(function(memoryId: any) {
          var memory = state.graphIndex.memoryMap.get(memoryId);
          if (memory) related.push(memory);
        });
      }
      window.lmOpenPeekNode(Object.assign({}, node, { memories: related }));
    }
  }

  function selectMemory(this: any, memoryId: any) {
    memoryId = numericId(memoryId);
    if (memoryId === null) return;
    if (!state.graphIndex || !state.graphIndex.memoryMap.has(memoryId)) return;
    state.selectedMemoryId = memoryId;
    state.selectedNodeId = null;

    if (state.isGraphReady) {
      state.renderer.selectMemory(memoryId);
    }

    /* Show in peek panel */
    var memory = state.graphIndex.memoryMap.get(memoryId);
    if (window.lmState && memory) {
      var item: any = {
        memory_id: memoryId,
        summary: memory.summary || memory.content || "",
        content: memory.content || memory.summary || "",
        memory_type: memory.memory_type || "",
        importance: memory.importance,
        status: memory.status || "active",
        raw: memory,
      };
      if (window.lmOpenPeekMemory) window.lmOpenPeekMemory(item);
    }
  }

  /* ================================================================
     Legend
     ================================================================ */
  function renderLegend(this: any, payload: any) {
    if (!dom.legend) return;
    var summary = payload.summary || {};
    var nodeTypes = summary.node_type_breakdown || {};
    var colors = state.viewMode === "3d" ? state.graph3D.colors : NODE_TYPE_COLORS;

    /* 图例只解释画布上真实存在的编码：节点颜色。关系 chip 既没有色点，
       也与画布上的边色无关，还用的是未本地化的枚举名。 */
    var chips = (Object.entries(nodeTypes) as Array<[string, number]>).sort(function(a: any, b: any) { return b[1] - a[1]; })
      .map(function(e: any) {
        return '<span class="legend-chip"><span class="dot" style="background:' +
          (colors[e[0]] || colors.other) + '"></span>' +
          typeLabel(e[0]) + ' &middot; ' + e[1] + '</span>';
      });

    /* 服务端对全量图有硬上限；被截断时明说，否则与左上角总数互相矛盾。 */
    var visibleNodes = Number(summary.visible_node_count || 0);
    var totalNodes = Number(summary.graph_node_count || 0);
    if (totalNodes > visibleNodes && visibleNodes > 0) {
      chips.push('<span class="legend-chip">' + window.t("graph.visibleNodes", visibleNodes, totalNodes) + '</span>');
    }

    dom.legend.innerHTML = chips.join("") ||
      '<span class="legend-chip">' + window.t("graph.legendEmpty") + '</span>';
  }

  /* ================================================================
     Graph Index
     ================================================================ */
  function buildGraphIndex(this: any, snapshot: any) {
    var nodes = snapshot.nodes || [];
    var edges = snapshot.edges || [];
    var entries = snapshot.entries || [];
    var memories = snapshot.memories || [];

    var nodeMap = new Map(nodes.map(function(n: any) { return [Number(n.id), n]; }));
    var memoryMap = new Map(memories.map(function(m: any) { return [Number(m.memory_id), m]; }));
    var memoryToEntries = new Map();
    var memoryToNodes = new Map();
    var nodeToMemories = new Map();
    var nodeToEntries = new Map();
    var neighborMap = new Map();

    function ensureSet(this: any, map: any, key: any) {
      if (!map.has(key)) map.set(key, new Set());
      return map.get(key);
    }

    entries.forEach(function(entry: any) {
      var mId = Number(entry.memory_id);
      if (!memoryToEntries.has(mId)) memoryToEntries.set(mId, []);
      memoryToEntries.get(mId).push(entry);
      (entry.node_ids || []).forEach(function(nId: any) {
        var nodeId = Number(nId);
        ensureSet(memoryToNodes, mId).add(nodeId);
        ensureSet(nodeToMemories, nodeId).add(mId);
        if (!nodeToEntries.has(nodeId)) nodeToEntries.set(nodeId, []);
        nodeToEntries.get(nodeId).push(entry);
      });
    });

    edges.forEach(function(edge: any) {
      var s = Number(edge.source);
      var t = Number(edge.target);
      var mId = Number(edge.memory_id);
      ensureSet(memoryToNodes, mId).add(s);
      ensureSet(memoryToNodes, mId).add(t);
      ensureSet(nodeToMemories, s).add(mId);
      ensureSet(nodeToMemories, t).add(mId);
      ensureSet(neighborMap, s).add(t);
      ensureSet(neighborMap, t).add(s);
    });

    return {
      nodeMap: nodeMap, memoryMap: memoryMap,
      memoryToEntries: memoryToEntries, memoryToNodes: memoryToNodes,
      nodeToMemories: nodeToMemories, nodeToEntries: nodeToEntries,
      neighborMap: neighborMap, edges: edges, entries: entries,
    };
  }

  /* ================================================================
     Canvas Messages
     ================================================================ */
  function setCanvasMessage(this: any, msg: any, loading: any) {
    if (!dom.canvasState) return;
    dom.canvasState.textContent = msg || "";
    dom.canvasState.style.display = msg ? "block" : "none";
  }

  /* ================================================================
     Labels
     ================================================================ */
  function typeLabel(this: any, t: any) { return NODE_TYPE_LABELS[t] || t || window.t("graph.nodeUnknown"); }

  document.addEventListener("DOMContentLoaded", init);
})();
