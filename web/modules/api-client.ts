/**
 * API Client - 封装 LivingMemory 看板 HTTP JSON API
 *
 * 使用 fetch 访问 {dashboardBasePath}/api/*（默认 /livingmemory/api/*）。
 *
 * 路径写法保持相对（"api/xxx"），因此天然跟随可配置的 dashboardBasePath：
 * 只要页面自身是从 {basePath}/ 打开的，相对 URL 就会解析到 {basePath}/api/xxx。
 * 如需强制指定，可在页面里提前设置 window.__LIVINGMEMORY_API_BASE__ = "/xxx/api/"。
 *
 * 响应约定：后端统一返回 {ok:true, data:...} / {ok:false, error:"..."}；
 * unwrapResponse() 同时接受 {status:"ok", data:...} / {status:"error", message:...} 信封。
 */

/** API 相对/绝对基址（始终以 / 结尾）。 */
function resolveApiBase() {
  const override = window.__LIVINGMEMORY_API_BASE__;
  if (typeof override === "string" && override.trim()) {
    return override.trim().replace(/\/+$/, "") + "/";
  }
  return "api/";
}

/**
 * 去掉可选的 "page/" 前缀与多余斜杠，得到 api/ 下的干净路径。
 * @param {string} path - 如 "memories/detail" 或 "/page/memories/detail"
 * @returns {string}
 */
function buildEndpoint(path) {
  let cleanPath = String(path == null ? "" : path).trim();
  cleanPath = cleanPath.replace(/^\/+/, "").replace(/^page\//, "");
  cleanPath = cleanPath.replace(/\/{2,}/g, "/");
  return resolveApiBase() + cleanPath;
}

export class ApiClient {
  constructor() {
    /*
     * 外观/语言模块可以读取这个只读上下文 shim；
     * 没有宿主 locale 时，i18n.js 退回 navigator.language。
     */
    this.bridge = {
      getContext: () => this._context || {},
      getLocale: () => {
        try {
          return (navigator && navigator.language) || "zh";
        } catch (_) {
          return "zh";
        }
      },
    };
    this._context = {};
    this._pendingGets = new Map();
  }

  /**
   * 页面无需等待宿主，直接返回空上下文。
   * @returns {Promise<Object>}
   */
  async ready() {
    return this._context;
  }

  /**
   * 获取当前上下文
   * @returns {Object}
   */
  getContext() {
    return this._context || {};
  }

  /**
   * 构建 endpoint 路径
   * @param {string} path - 原始路径（如 "stats", "memories"）
   * @returns {string} 带 api 前缀的路径（如 "api/stats"）
   */
  buildEndpoint(path) {
    return buildEndpoint(path);
  }

  /**
   * 通用 API 请求（带重试）
   * @param {string} path - API 路径
   * @param {Object} options - 请求选项
   * @param {string} options.method - HTTP 方法（GET/POST）
   * @param {Object} options.body - 请求体（POST）
   * @param {number} options.retries - 重试次数
   * @returns {Promise<any>} 原始 JSON 响应
   */
  async request(path, options = {}) {
    const method = options.method || "GET";
    const body = options.body;
    // GET 幂等可安全重试；POST 可能非幂等（如 memories/update 可能新建记忆），
    // 超时重试会造成重复写入，默认不重试，调用方显式传 retries 才重试
    const retries = options.retries ?? (method === "GET" ? 2 : 0);
    const url = buildEndpoint(path);

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const init = { method, headers: { accept: "application/json" } };
        if (method !== "GET" && body !== undefined) {
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body || {});
        }
        const response = await fetch(url, init);
        const text = await response.text();
        let payload;
        try {
          payload = text ? JSON.parse(text) : {};
        } catch (_) {
          throw new Error("HTTP " + response.status + " · 响应不是 JSON");
        }
        if (!response.ok) {
          const message =
            (payload && (payload.error || payload.message)) ||
            "HTTP " + response.status + " " + response.statusText;
          throw new Error(message);
        }
        return payload;
      } catch (e) {
        lastError = e;
        if (attempt === retries) throw e;
        // 指数退避
        await new Promise(resolve => {
          setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt), 5000));
        });
      }
    }
    throw lastError || new Error(window.t ? window.t("misc.requestFailed") : "Request failed");
  }

  /**
   * 解包 API 响应
   *
   * 后端返回格式：
   * - 成功：{ok: true, data: {...}}
   * - 失败：{ok: false, error: "..."}
   * 同时兼容上游 AstrBot 的 {status:"ok"|"error"} 信封。
   *
   * @param {Object} response - API 响应
   * @returns {any} 解包后的数据
   */
  unwrapResponse(response) {
    if (response && response.ok === true && Object.prototype.hasOwnProperty.call(response, "data")) {
      return response.data;
    }
    if (response && response.ok === false) {
      throw new Error(response.error || response.message || (window.t ? window.t("misc.requestFailed") : "Request failed"));
    }
    if (response && response.status === "ok" && Object.prototype.hasOwnProperty.call(response, "data")) {
      return response.data;
    }
    if (response && response.status === "error") {
      throw new Error(response.message || (window.t ? window.t("misc.requestFailed") : "Request failed"));
    }
    return response || {};
  }

  /**
   * GET 请求
   * @param {string} path - API 路径
   * @param {Object} params - Query 参数
   * @returns {Promise<any>} 响应数据
   */
  async get(path, params = {}) {
    const query = new URLSearchParams(params);
    query.sort();
    const qs = query.toString();
    const fullPath = qs ? `${path}?${qs}` : path;
    if (!this._pendingGets.has(fullPath)) {
      const pending = this.request(fullPath, { method: "GET" })
        .then(response => this.unwrapResponse(response))
        .finally(() => this._pendingGets.delete(fullPath));
      this._pendingGets.set(fullPath, pending);
    }
    return this._pendingGets.get(fullPath);
  }

  /**
   * POST 请求
   * @param {string} path - API 路径
   * @param {Object} body - 请求体
   * @returns {Promise<any>} 响应数据
   */
  async post(path, body = {}, options = {}) {
    return this.unwrapResponse(await this.request(path, {
      method: "POST",
      body,
      retries: options.retries,
    }));
  }
}
