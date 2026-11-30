/**
 * ApiClient - 访问 LivingMemory 看板 HTTP JSON API
 */

/** 外观/语言模块读取的只读上下文 shim。 */
export interface ApiBridge {
  getContext(): Record<string, unknown>;
  getLocale(): string;
  onContext?(callback: (context: Record<string, unknown>) => void): void;
}

/** 一次 HTTP 请求的选项。 */
export interface ApiRequestOptions {
  method?: string;
  body?: any;
  retries?: number;
}

/** 后端统一响应信封（成功 / 失败）。 */
export interface ApiEnvelope {
  ok?: boolean;
  data?: any;
  error?: string;
  message?: string;
  status?: "ok" | "error";
}

/** API 相对/绝对基址（始终以 / 结尾）。 */
function resolveApiBase(this: any) {
  const override = window.__LIVINGMEMORY_API_BASE__;
  if (typeof override === "string" && override.trim()) {
    return override.trim().replace(/\/+$/, "") + "/";
  }
  return "api/";
}

/**
 * 去掉可选的 "page/" 前缀与多余斜杠，得到 api/ 下的干净路径。
 * @param path - 如 "memories/detail" 或 "/page/memories/detail"
 */
function buildEndpoint(this: any, path: string) {
  let cleanPath = String(path == null ? "" : path).trim();
  cleanPath = cleanPath.replace(/^\/+/, "").replace(/^page\//, "");
  cleanPath = cleanPath.replace(/\/{2,}/g, "/");
  return resolveApiBase() + cleanPath;
}

/*
 * 类字段一律写成 `declare`：只告诉类型层"这些字段存在"，编译产物里不落地。
 * 保留 JS 原有的写法，避免 class 字段的 define 语义（ES2022 默认）
 * 把构造函数里已经赋好的值用 undefined 再覆盖一遍。
 * 值是 null 的字段用初始化器表达（语义等价且 emit 最接近迁移前）。
 */
export class ApiClient {
  /*
   * 一律写成 declare：只声明类型，不生成 class 字段。
   *
   * 这是本项目看板模块的既定写法。tsconfig.web.json 开着 experimentalDecorators，
   * 而 TS 5.9 在该模式下会按旧版装饰器语义，把没有初始化器的字段从类体搬进
   * 构造函数里重新赋值——裸声明会退化成 `this.bridge = void 0`，
   * 把构造函数已经赋好的值覆盖掉。declare 字段在两套语义下都不落地，最稳。
   * 值是 null 的字段用初始化器表达（语义等价且不经过上述搬运）。
   */
  declare bridge: ApiBridge;
  declare _context: Record<string, any>;
  declare _pendingGets: Map<string, Promise<any>>;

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
        } catch (_: any) {
          return "zh";
        }
      },
    };
    this._context = {};
    this._pendingGets = new Map();
  }

  /**
   * 页面无需等待宿主，直接返回空上下文。
   */
  async ready() {
    return this._context;
  }

  /**
   * 获取当前上下文
   */
  getContext() {
    return this._context || {};
  }

  /**
   * 构建 endpoint 路径
   * @param path - 原始路径（如 "stats", "memories"）
   * @returns 带 api 前缀的路径（如 "api/stats"）
   */
  buildEndpoint(path: string) {
    return buildEndpoint(path);
  }

  /**
   * 通用 API 请求（带重试）
   * @param path - API 路径
   * @param options - 请求选项
   * @returns 原始 JSON 响应
   */
  async request(path: string, options: ApiRequestOptions = {}) {
    const method = options.method || "GET";
    const body = options.body;
    // GET 幂等可安全重试；POST 可能非幂等（如 memories/update 可能新建记忆），
    // 超时重试会造成重复写入，默认不重试，调用方显式传 retries 才重试
    const retries = options.retries ?? (method === "GET" ? 2 : 0);
    const url = buildEndpoint(path);

    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const init: RequestInit & { headers: Record<string, string> } = { method, headers: { accept: "application/json" } };
        if (method !== "GET" && body !== undefined) {
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body || {});
        }
        const response = await fetch(url, init);
        const text = await response.text();
        let payload: any;
        try {
          payload = text ? JSON.parse(text) : {};
        } catch (_: any) {
          throw new Error("HTTP " + response.status + " · 响应不是 JSON");
        }
        if (!response.ok) {
          const message =
            (payload && (payload.error || payload.message)) ||
            "HTTP " + response.status + " " + response.statusText;
          throw new Error(message);
        }
        return payload;
      } catch (e: any) {
        lastError = e;
        if (attempt === retries) throw e;
        // 指数退避
        await new Promise((resolve: any) => {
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
   * @param response - API 响应
   * @returns 解包后的数据
   */
  unwrapResponse(response: ApiEnvelope | null | undefined) {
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
   * @param path - API 路径
   * @param params - Query 参数
   * @returns 响应数据
   */
  async get(path: string, params: Record<string, any> = {}) {
    const query = new URLSearchParams(params);
    query.sort();
    const qs = query.toString();
    const fullPath = qs ? `${path}?${qs}` : path;
    if (!this._pendingGets.has(fullPath)) {
      const pending = this.request(fullPath, { method: "GET" })
        .then((response: any) => this.unwrapResponse(response))
        .finally(() => this._pendingGets.delete(fullPath));
      this._pendingGets.set(fullPath, pending);
    }
    return this._pendingGets.get(fullPath);
  }

  /**
   * POST 请求
   * @param path - API 路径
   * @param body - 请求体
   * @returns 响应数据
   */
  async post(path: string, body: any = {}, options: { retries?: number } = {}) {
    return this.unwrapResponse(await this.request(path, {
      method: "POST",
      body,
      retries: options.retries,
    }));
  }
}
