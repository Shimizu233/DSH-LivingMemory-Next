'use strict';
/**
 * 看板后端（dashboard）：静态资产 + HTTP JSON API。
 *
 * 移植来源：astrbot_plugin_livingmemory 2.8.1（AGPL-3.0-or-later）
 *   - upstream core/page_api.py                 → 路由表（原前缀 /{PLUGIN_NAME}/page，本移植改为 {basePath}/api）
 *   - upstream core/page_api_modules/*.py       → 各 handler 的入参/返回结构
 *   - upstream storage/graph_store_snapshot.py  → 图谱快照字段结构
 *   - upstream pages/dashboard/**               → 前端资产（已原样搬到仓库 web/ 目录）
 *
 * 设计要点
 *   1. 只 require 仓库内已有模块（./db、./jieba、./atom）；缺能力的部分用兜底 + 注释标注。
 *   2. 静态与 API 共用一个 prefix 路由：{basePath} 前缀注册一次，内部分流，
 *      这样天然幂等（同一 webServer 重复调用 registerRoutes 不会重复注册）。
 *   3. 所有 handler 都在 try/catch 里执行，绝不把异常抛回 webServer。
 *   4. 统一响应信封：{ok:true, data:...} / {ok:false, error:"..."}（前端 modules/api-client.js 同步适配）。
 *
 * 挂载方式（index.js 侧，本文件不负责调用）：
 *   const stop = require('./src/api').registerRoutes(webServer, ctx, { db, cfg, logger });
 *   ctx.effect(() => stop);   // stop 同时带 .dispose 属性，两种写法都可用
 */

const fs = require('node:fs');
const path = require('node:path');

const dbm = require('./db');
const diagModule = require('./diag');
const { tokenizeForIndex, tokenizeQuery, toFtsQuery } = require('./jieba');
const atom = require('./atom');

/*
 * 可选引擎模块：这些模块由其它 scope 分头落地，看板只在它们存在且导出函数时复用，
 * 缺失/加载失败就降级（recall → FTS 兜底；prompts → 内置最小目录；consolidate/extract/graph
 * 的 PPR → 501 / LIKE 回退）。用 try/catch 惰性 require，坏模块不能把看板整体带崩。
 * 另外每个能力都允许从 deps 注入实现（deps.resummarizeMemory / deps.personalizedPageRank），
 * 便于离线单测，也让宿主可以选择性覆盖。
 */
function tryRequire(id: any) {
  try {
    return require(id);
  } catch {
    return null;
  }
}

const recallModule = tryRequire('./recall');
const promptsModule = tryRequire('./prompts');
const consolidateModule = tryRequire('./consolidate');
const extractModule = tryRequire('./extract');
const graphModule = tryRequire('./graph');

// ── 常量 ────────────────────────────────────────────────────
const WEB_ROOT = path.join(__dirname, '..', 'web');
const API_SEGMENT = '/api';
const MAX_BODY_BYTES = 256 * 1024; // 请求体上限（防超大 JSON 打爆内存）
const MAX_PAGE_SIZE = 500;
const META_PROMPTS_KEY = 'dashboard.prompts';
const MAX_UPDATE_HISTORY = 20;
const MAX_RESUMMARIZE_BATCH = 20; // 单次重总结最多处理的记忆条数（对齐上游批量上限）

/** webServer → { basePath, dispose }，用于 registerRoutes 幂等。 */
const REGISTRY = new WeakMap();

// ── 通用小工具（对应 upstream core/page_api_modules/utils.py）────────

function num(v: any, dflt: any) {
  // 注意：Number(null) === 0，所以 null/undefined/空串必须先落到默认值
  if (v === null || v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function clamp(v: any, lo: any, hi: any) {
  return Math.min(hi, Math.max(lo, v));
}

function clampInt(v: any, lo: any, hi: any, dflt: any) {
  if (v === null || v === undefined || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return clamp(Math.trunc(n), lo, hi);
}

/** upstream PageApiUtils.optional_text */
function optionalText(v: any) {
  if (v === null || v === undefined) return null;
  const text = String(v).trim();
  if (!text) return null;
  if (['none', 'null', 'undefined'].includes(text.toLowerCase())) return null;
  return text;
}

function isPlainObject(v: any) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseJson(text: any, dflt: any) {
  if (typeof text !== 'string' || !text) return dflt;
  try {
    const parsed = JSON.parse(text);
    return parsed === null || parsed === undefined ? dflt : parsed;
  } catch {
    return dflt;
  }
}

function safeJsonDict(v: any) {
  if (isPlainObject(v)) return v;
  const parsed = parseJson(v, {});
  return isPlainObject(parsed) ? parsed : {};
}

function pad2(n: any) {
  return n < 10 ? `0${n}` : String(n);
}

/** 秒级时间戳 → "YYYY-MM-DD HH:mm:ss"（本地时区，前端直接展示）。 */
function fmtTime(sec: any) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '--';
  const d = new Date(n * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function escapeLike(token: any) {
  return String(token).replace(/[%_\\]/g, '');
}

// ── 类型/状态/重要性映射（upstream 文档型 ↔ 本地 atom 型）─────────────

/** 本地 atom_type → 看板展示用的上游 doc type。 */
const DOC_TYPE_BY_ATOM: Record<string, any> = Object.freeze({
  factual: 'FACTUAL',
  episodic: 'EPISODIC',
  preference: 'PREFERENCE',
  relational: 'RELATIONAL',
  planned: 'PLANNED',
  unknown: 'GENERAL',
});

/** 上游 doc type → 本地 atom_type（type 过滤/更新都用它）。 */
function atomTypeFromDocType(value: any) {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return null;
  switch (raw) {
    case 'FACT':
    case 'FACTUAL':
      return atom.AtomType.FACTUAL;
    case 'EVENT':
    case 'EPISODIC':
      return atom.AtomType.EPISODIC;
    case 'PREFERENCE':
      return atom.AtomType.PREFERENCE;
    case 'RELATIONAL':
      return atom.AtomType.RELATIONAL;
    case 'PLANNED':
      return atom.AtomType.PLANNED;
    case 'OPINION':
      return 'opinion'; // 本地 AtomType 无 opinion，保留原值以便展示
    case 'GENERAL':
    case 'GENERIC':
    case 'UNKNOWN':
      return atom.AtomType.UNKNOWN;
    default: {
      const lowered = raw.toLowerCase();
      return Object.values(atom.AtomType).includes(lowered) ? lowered : null;
    }
  }
}

function docTypeOf(atomType: any) {
  return DOC_TYPE_BY_ATOM[String(atomType || '').toLowerCase()] || String(atomType || 'GENERAL').toUpperCase();
}

/*
 * 状态映射：本地 AtomStatus（active/dormant/superseded/expired/forgotten）
 * → 看板的三档状态词（active/archived/deleted，前端过滤器与 pill 只认这三个）。
 * 真实 atom 状态保留在 metadata.atom_status 与详情里。
 */
const DISPLAY_STATUS_BY_ATOM: Record<string, any> = Object.freeze({
  active: 'active',
  dormant: 'archived',
  superseded: 'archived',
  expired: 'deleted',
  forgotten: 'deleted',
});

function displayStatusOf(dbStatus: any) {
  return DISPLAY_STATUS_BY_ATOM[String(dbStatus || '').toLowerCase()] || String(dbStatus || 'active');
}

/** 展示状态 → 本地库中可能命中的状态数组（过滤器用）。 */
function dbStatusesForDisplay(status: any) {
  const raw = String(status || '').trim().toLowerCase();
  if (!raw || raw === 'all') return [];
  if (raw === 'active') return ['active'];
  if (raw === 'archived') return ['dormant', 'superseded'];
  if (raw === 'deleted') return ['expired', 'forgotten'];
  return [raw];
}

/** 展示状态 → 写库状态（更新接口用）。 */
function dbStatusForDisplay(status: any) {
  const raw = String(status || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'active') return atom.AtomStatus.ACTIVE;
  if (raw === 'archived') return atom.AtomStatus.DORMANT;
  if (raw === 'deleted') return atom.AtomStatus.EXPIRED;
  return Object.values(atom.AtomStatus).includes(raw) ? raw : null;
}

/** upstream utils.importance_to_display：0-1 → 0-10 展示值。 */
function importanceToDisplay(value: any) {
  let parsed = Number(value);
  if (!Number.isFinite(parsed)) parsed = 0.5;
  if (parsed <= 1) parsed *= 10;
  return Math.round(clamp(parsed, 0, 10) * 100) / 100;
}

/** upstream MemoryHandler._normalize_importance_update：入参 → 0-1 存储值。 */
function normalizeImportanceUpdate(value: any, valueScale: any = 'auto') {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new HttpError(400, '重要性必须是数字');
  const scale = String(valueScale || 'auto').trim().toLowerCase();
  if (['display', '0-10', 'ten'].includes(scale)) {
    if (parsed < 0 || parsed > 10) throw new HttpError(400, '重要性必须在 0-10 范围内');
    return parsed / 10;
  }
  if (['stored', 'normalized', '0-1'].includes(scale)) {
    if (parsed < 0 || parsed > 1) throw new HttpError(400, '重要性必须在 0-1 范围内');
    return parsed;
  }
  if (parsed >= 0 && parsed <= 1) return parsed;
  if (parsed >= 0 && parsed <= 10) return parsed / 10;
  throw new HttpError(400, '重要性必须在 0-1 或 0-10 范围内');
}

/** upstream PageApiUtils._normalize_edit_list（topics / key_facts）。 */
function normalizeEditList(value: any, field: any) {
  if (!Array.isArray(value)) throw new HttpError(400, `${field} 必须是字符串列表`);
  const out: any = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') throw new HttpError(400, `${field} 必须是字符串列表`);
    const text = item.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  if (out.length > 5) throw new HttpError(400, `${field} 最多允许 5 项`);
  return out;
}

/** upstream PageApiUtils.append_update_history（最多保留 20 条）。 */
function appendUpdateHistory(metadata: any, { field, oldValue, newValue, reason, timestamp }: any) {
  const history = Array.isArray(metadata.update_history) ? metadata.update_history : [];
  const next = history.slice(-19).filter((item: any) => isPlainObject(item));
  const short = (v: any) => {
    const text = String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ');
    return text.length <= 64 ? text : `${text.slice(0, 61)}...`;
  };
  next.push({
    timestamp,
    field,
    old_value: typeof oldValue === 'object' ? JSON.stringify(oldValue) : oldValue,
    new_value: typeof newValue === 'object' ? JSON.stringify(newValue) : newValue,
    reason,
    description: `${field}: ${short(oldValue)} → ${short(newValue)}${reason ? ` (${reason})` : ''}`,
  });
  return next.slice(-MAX_UPDATE_HISTORY);
}

// ── 响应信封 ────────────────────────────────────────────────

class HttpError extends Error {
  [key: string]: any;
  constructor(status: any, message: any) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function sendJson(res: any, status: any, payload: any) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function sendOk(res: any, data: any) {
  sendJson(res, 200, { ok: true, data: data === undefined ? null : data });
}

function sendFail(res: any, status: any, error: any) {
  sendJson(res, status, { ok: false, error: String(error || '请求失败') });
}

// ── 请求体读取（带大小上限 + try/catch）──────────────────────

function readBody(req: any) {
  return new Promise((resolve: any, reject: any) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks: any = [];
    let size = 0;
    let settled = false;
    const done = (fn: any, arg: any) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    req.on('data', (chunk: any) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done(reject, new HttpError(413, `请求体超过 ${MAX_BODY_BYTES} 字节上限`));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => done(resolve, Buffer.concat(chunks)));
    req.on('error', (err: any) => done(reject, err));
    req.on('aborted', () => done(reject, new HttpError(400, '请求已中断')));
  });
}

async function readJsonBody(req: any) {
  const buf: any = await readBody(req);
  if (!buf.length) return {};
  let parsed: any;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (!isPlainObject(parsed)) throw new HttpError(400, '请求体必须是 JSON 对象');
  return parsed;
}

// ── 静态资源 ────────────────────────────────────────────────

const MIME: Record<string, any> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
});

function contentTypeFor(filePath: any) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

/**
 * 把 URL 里的相对子路径解析成 web/ 内的真实文件路径。
 * 目录穿越防护：解析后必须仍落在 WEB_ROOT 之内，否则抛 403。
 * @param {string} relPath - 已去掉 basePath 的相对路径（可能含 ../、%2e%2e 等）
 * @returns {string} 绝对路径
 */
function resolveWebPath(relPath: any) {
  const raw = String(relPath || '');
  // 显式拒绝 NUL 与 Windows 盘符 / UNC 形式
  if (raw.includes('\0')) throw new HttpError(400, '非法路径');
  let decoded: any;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, '路径编码非法');
  }
  if (decoded.includes('\0')) throw new HttpError(400, '非法路径');
  const normalized = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return path.join(WEB_ROOT, 'index.html');
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith('//')) {
    throw new HttpError(403, '禁止访问');
  }
  const target = path.resolve(WEB_ROOT, normalized);
  const root = path.resolve(WEB_ROOT);
  // 只允许 web/ 内的文件（含 web/ 自身）
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new HttpError(403, '禁止访问');
  }
  return target;
}

function statOrNull(target: any) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

async function serveStatic(req: any, res: any, relPath: any) {
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let target = resolveWebPath(relPath);
  let stat = statOrNull(target);
  if (stat && stat.isDirectory()) {
    target = path.join(target, 'index.html');
    stat = statOrNull(target);
  }
  if (!stat || !stat.isFile()) {
    // 未知静态路径：返回 404（不泄露目录结构）
    sendFail(res, 404, '资源不存在');
    return;
  }
  const headers: any = {
    'content-type': contentTypeFor(target),
    'content-length': stat.size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  let body: any;
  try {
    body = fs.readFileSync(target);
  } catch (err: any) {
    sendFail(res, 500, `读取静态资源失败: ${err && err.message}`);
    return;
  }
  res.writeHead(200, headers);
  res.end(body);
}

// ── 记忆行 → 看板文档结构 ────────────────────────────────────

function metaOf(row: any) {
  return safeJsonDict(row.meta || row.metadata);
}

function entitiesOf(row: any) {
  const parsed = parseJson(row.entities, []);
  return Array.isArray(parsed) ? parsed : [];
}

/** 组装 upstream 风格的 metadata（前端 memory-page / peek-panel 直接消费）。 */
function docMetadata(row: any) {
  const meta = metaOf(row);
  return {
    ...meta,
    persona_summary: meta.persona_summary || row.content || '',
    canonical_summary: meta.canonical_summary || meta.persona_summary || '',
    memory_type: docTypeOf(row.atom_type),
    atom_type: row.atom_type,
    importance: num(row.importance, 0.5),
    confidence: num(row.confidence, 0.7),
    status: displayStatusOf(row.status),
    atom_status: row.status,
    create_time: num(row.created_at, 0),
    updated_at: num(row.updated_at, 0),
    last_access_time: num(row.last_accessed_at, 0) || null,
    session_id: row.session_id || null,
    persona_id: row.persona_id || null,
    scope: row.scope || 'global',
    entities: entitiesOf(row),
    key_facts: Array.isArray(meta.key_facts) ? meta.key_facts : [],
    topics: Array.isArray(meta.topics) ? meta.topics : [],
    memory_origin: meta.memory_origin || 'auto_extract',
    summary_quality: meta.summary_quality || '',
    consolidated_from: Array.isArray(meta.consolidated_from) ? meta.consolidated_from : [],
    update_history: Array.isArray(meta.update_history) ? meta.update_history : [],
    access_count: num(row.access_count, 0),
    reinforced_count: num(row.reinforced_count, 0),
    merged_into: row.merged_into === null || row.merged_into === undefined ? null : Number(row.merged_into),
  };
}

/** 列表项（upstream memory_handler.list_memories 的 item 结构）。 */
function docItem(row: any) {
  return {
    id: Number(row.id),
    doc_id: String(row.id),
    text: row.content || '',
    metadata: docMetadata(row),
    created_at: fmtTime(row.created_at),
    updated_at: fmtTime(row.updated_at),
  };
}

function connOf(deps: any) {
  const raw = deps && deps.db;
  if (raw && typeof raw.prepare === 'function') return raw; // 直接给 DatabaseSync
  if (raw && raw.db && typeof raw.db.prepare === 'function') return raw.db; // openDb() 的返回值
  throw new HttpError(503, '数据库未就绪');
}

function dbPathOf(deps: any) {
  const raw = deps && deps.db;
  if (raw && typeof raw.path === 'string') return raw.path;
  if (deps && deps.cfg && deps.cfg.dbPath) return deps.cfg.dbPath;
  return null;
}

// ── 记忆查询（db.js 的 listMemories 没有关键词过滤，这里同样 hydration 铺开）──

const SORT_SQL: Record<string, any> = Object.freeze({
  created_desc: 'created_at DESC, id DESC',
  created_asc: 'created_at ASC, id ASC',
  updated_desc: 'updated_at DESC, id DESC',
  updated_asc: 'updated_at ASC, id ASC',
  importance_desc: 'importance DESC, id DESC',
  importance_asc: 'importance ASC, id ASC',
  type_asc: 'atom_type ASC, created_at DESC',
});

function sortSqlFor(key: any) {
  const raw = String(key || '').trim().toLowerCase();
  return SORT_SQL[raw] || SORT_SQL.created_desc;
}

function buildMemoryWhere(conn: any, { sessionId, keyword, status, atomType }: any) {
  const where: any = [];
  const args: any = [];
  if (sessionId) {
    where.push('session_id = ?');
    args.push(sessionId);
  }
  const dbStatuses = dbStatusesForDisplay(status);
  if (dbStatuses.length === 1) {
    where.push('status = ?');
    args.push(dbStatuses[0]);
  } else if (dbStatuses.length > 1) {
    where.push(`status IN (${dbStatuses.map(() => '?').join(',')})`);
    args.push(...dbStatuses);
  }
  if (atomType) {
    where.push('atom_type = ?');
    args.push(atomType);
  }
  if (keyword) {
    if (/^\d+$/.test(keyword)) {
      where.push('id = ?');
      args.push(Number(keyword));
    } else {
      const ftsQuery = toFtsQuery(tokenizeQuery(keyword));
      const hits = ftsQuery ? dbm.searchFts(conn, ftsQuery, 500) : [];
      if (hits.length) {
        where.push(`id IN (${hits.map(() => '?').join(',')})`);
        args.push(...hits.map((h: any) => h.id));
      } else {
        // 兜底：FTS 无命中时按子串匹配原文
        where.push('(content LIKE ? OR raw_quote LIKE ?)');
        const like = `%${escapeLike(keyword)}%`;
        args.push(like, like);
      }
    }
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

function queryMemoriesPage(conn: any, opts: any) {
  const { sql, args } = buildMemoryWhere(conn, opts);
  const total = Number(conn.prepare(`SELECT COUNT(*) AS c FROM memories ${sql}`).get(...args).c || 0);
  const rows = conn.prepare(
    `SELECT * FROM memories ${sql} ORDER BY ${opts.orderSql} LIMIT ? OFFSET ?`,
  ).all(...args, opts.limit, opts.offset);
  return { total, rows: rows.map((r: any) => dbm.hydrate(r)) };
}

// ── 图谱快照（结构对齐 upstream storage/graph_store_snapshot.py）──────────

function graphCounts(conn: any) {
  const one = (sql: any, ...args: any[]) => Number((conn.prepare(sql).get(...args) || {}).c || 0);
  return {
    graph_nodes: one('SELECT COUNT(*) AS c FROM graph_nodes'),
    graph_edges: one("SELECT COUNT(*) AS c FROM graph_edges WHERE status = 'active'"),
    graph_entries: one('SELECT COUNT(*) AS c FROM graph_entries'),
  };
}

/* 以下是快照的字段映射：LIKE 子图与 PPR 子图共用，保证前端 verbatim 拿到的结构完全一致。 */

function nodeObjOf(row: any) {
  return {
    id: Number(row.id),
    key: row.node_key,
    type: row.node_type,
    label: row.node_value,
    canonical_value: row.canonical_value,
    metadata: safeJsonDict(row.metadata),
    entry_count: 0,
    memory_count: 0,
    degree: 0,
    weight: 0,
  };
}

function edgeObjOf(row: any) {
  return {
    id: Number(row.id),
    key: row.edge_key,
    source: Number(row.source_node_id),
    target: Number(row.target_node_id),
    relation_type: row.relation_type,
    memory_id: Number(row.source_memory_id),
    weight: Number(row.weight) || 0,
    confidence: Number(row.confidence) || 0,
    status: row.status,
    metadata: safeJsonDict(row.metadata),
  };
}

function entryObjOf(row: any, nodeIds: any) {
  return {
    id: Number(row.id),
    memory_id: Number(row.source_memory_id),
    entry_type: row.entry_type,
    relation_type: row.relation_type,
    content: row.content,
    metadata: safeJsonDict(row.metadata),
    session_id: row.session_id,
    persona_id: row.persona_id,
    edge_id: row.edge_id === null || row.edge_id === undefined ? null : Number(row.edge_id),
    node_ids: nodeIds || [],
  };
}

/**
 * 把已按目标顺序排好的节点/边/条目装配成快照：
 * 补 degree/weight/entry_count/memory_count 聚合，并按条目+边反查涉及到的记忆摘要。
 * @returns {{nodes:Array, edges:Array, entries:Array, memories:Array}}
 */
function shapeSnapshot(conn: any, { nodes, edges, entries, memoryIds }: any) {
  const nodeById = new Map<any, any>(nodes.map((n: any) => [n.id, n]));

  for (const edge of edges) {
    const src = nodeById.get(edge.source);
    const dst = nodeById.get(edge.target);
    if (src) {
      src.degree += 1;
      src.weight += edge.weight;
    }
    if (dst) {
      dst.degree += 1;
      dst.weight += edge.weight;
    }
  }

  for (const entry of entries) {
    for (const nid of entry.node_ids) {
      const node = nodeById.get(nid);
      if (node) node.entry_count += 1;
    }
  }

  // 记忆聚合：entry_count / edge_count / node_ids / entry_types
  const aggregates = new Map();
  for (const entry of entries) {
    if (!aggregates.has(entry.memory_id)) {
      aggregates.set(entry.memory_id, {
        memory_id: entry.memory_id,
        entry_count: 0,
        edge_count: 0,
        node_ids: new Set(),
        entry_types: new Set(),
      });
    }
    const agg = aggregates.get(entry.memory_id);
    agg.entry_count += 1;
    agg.entry_types.add(entry.entry_type || 'unknown');
    for (const nid of entry.node_ids) agg.node_ids.add(nid);
  }
  for (const edge of edges) {
    const agg = aggregates.get(edge.memory_id);
    if (agg) agg.edge_count += 1;
  }
  for (const node of nodes) {
    node.memory_count = entries
      .filter((entry: any) => entry.node_ids.includes(node.id))
      .map((entry: any) => entry.memory_id)
      .filter((v: any, i: any, arr: any) => arr.indexOf(v) === i).length;
  }

  const seeds: any = [...new Set([
    ...(memoryIds || []).map((v: any) => Number(v)).filter((n: any) => Number.isFinite(n)),
    ...aggregates.keys(),
  ])];
  const memoryRows = seeds.length
    ? conn.prepare(`SELECT * FROM memories WHERE id IN (${seeds.map(() => '?').join(',')})`).all(...seeds)
    : [];
  const memories = memoryRows.map((row: any) => {
    const meta = metaOf(row);
    const agg = aggregates.get(Number(row.id));
    return {
      memory_id: Number(row.id),
      summary: meta.canonical_summary || meta.persona_summary || row.content || '',
      session_id: row.session_id || null,
      persona_id: row.persona_id || null,
      importance: num(row.importance, 0),
      entry_count: agg ? agg.entry_count : 0,
      edge_count: agg ? agg.edge_count : 0,
      node_ids: agg ? [...agg.node_ids] : [],
      entry_types: agg ? [...agg.entry_types] : [],
      status: displayStatusOf(row.status),
    };
  });

  return { nodes, edges, entries, memories };
}

/**
 * 子图快照。移植 upstream get_subgraph_for_memories 的读取顺序：
 * memories → graph_entries → graph_entry_nodes → graph_nodes → 节点间 active 边 → 记忆聚合。
 * @returns {{nodes:Array, edges:Array, entries:Array, memories:Array}}
 */
function buildSubgraphSnapshot(conn: any, memoryIds: any, options: any = {}) {
  const limitEntries = clampInt(options.limitEntries, 1, 200, 20);
  const limitNodes = clampInt(options.limitNodes, 1, 200, 20);
  const limitEdges = clampInt(options.limitEdges, 1, 400, 30);
  const ids: any = [...new Set((memoryIds || []).map((v: any) => Number(v)).filter((n: any) => Number.isFinite(n)))];
  const empty: any = { nodes: [], edges: [], entries: [], memories: [] };
  if (!ids.length) return empty;

  const ph = ids.map(() => '?').join(',');
  const entryRows = conn.prepare(
    `SELECT * FROM graph_entries WHERE source_memory_id IN (${ph}) ORDER BY id ASC LIMIT ?`,
  ).all(...ids, limitEntries);

  const entryIds = entryRows.map((r: any) => Number(r.id));
  const nodeIdsByEntry = new Map();
  const orderedNodeIds: any = [];
  if (entryIds.length) {
    const ph2 = entryIds.map(() => '?').join(',');
    const links = conn.prepare(
      `SELECT entry_id, node_id FROM graph_entry_nodes WHERE entry_id IN (${ph2}) ORDER BY entry_id ASC, node_id ASC`,
    ).all(...entryIds);
    for (const link of links) {
      const entryId = Number(link.entry_id);
      const nodeId = Number(link.node_id);
      if (!nodeIdsByEntry.has(entryId)) nodeIdsByEntry.set(entryId, []);
      nodeIdsByEntry.get(entryId).push(nodeId);
      if (!orderedNodeIds.includes(nodeId)) orderedNodeIds.push(nodeId);
    }
  }

  const keptNodeIds = orderedNodeIds.slice(0, limitNodes);
  const keptSet = new Set(keptNodeIds);
  const nodeRows = keptNodeIds.length
    ? conn.prepare(
      `SELECT * FROM graph_nodes WHERE id IN (${keptNodeIds.map(() => '?').join(',')})`,
    ).all(...keptNodeIds)
    : [];

  let edgeRows: any = [];
  if (keptNodeIds.length) {
    const marks = keptNodeIds.map(() => '?').join(',');
    edgeRows = conn.prepare(
      `SELECT * FROM graph_edges
        WHERE status = 'active'
          AND source_node_id IN (${marks}) AND target_node_id IN (${marks})
        ORDER BY weight DESC, id ASC LIMIT ?`,
    ).all(...keptNodeIds, ...keptNodeIds, limitEdges);
  }

  const nodes = nodeRows.map(nodeObjOf);
  const edges = edgeRows
    .filter((row: any) => keptSet.has(Number(row.source_node_id)) && keptSet.has(Number(row.target_node_id)))
    .map(edgeObjOf);

  const entries = entryRows
    .map((row: any) => entryObjOf(
      row,
      (nodeIdsByEntry.get(Number(row.id)) || []).filter((nid: any) => keptSet.has(nid)),
    ))
    .filter((entry: any) => entry.node_ids.length > 0 || entry.entry_type === 'summary');

  return shapeSnapshot(conn, { nodes, edges, entries, memoryIds: ids });
}

/**
 * 全量图谱快照：不按「种子记忆」收缩，直接取所有节点与节点间 active 边。
 *
 * 之前 `full_graph` 只是把 limit 从 24/80/120 抬到 80/80/120，几千条记忆也只看得到
 * 几十个节点。这里给真正的全量路径，上限由调用方给（默认 3000 节点 / 12000 边）。
 */
function buildFullGraphSnapshot(conn: any, options: any = {}) {
  const limitNodes = clampInt(options.limitNodes, 1, 6000, 3000);
  const limitEdges = clampInt(options.limitEdges, 1, 40000, 12000);
  const limitMemories = clampInt(options.limitMemories, 1, 5000, 1000);

  const nodeRows = conn.prepare('SELECT * FROM graph_nodes ORDER BY id ASC LIMIT ?').all(limitNodes);
  const keptIds = nodeRows.map((row: any) => Number(row.id)).filter((n: any) => Number.isFinite(n));
  const keptSet = new Set(keptIds);

  let edgeRows: any = [];
  if (keptIds.length) {
    const marks = keptIds.map(() => '?').join(',');
    edgeRows = conn.prepare(
      `SELECT * FROM graph_edges
        WHERE status = 'active'
          AND source_node_id IN (${marks}) AND target_node_id IN (${marks})
        ORDER BY weight DESC, id ASC LIMIT ?`,
    ).all(...keptIds, ...keptIds, limitEdges);
  }

  const nodes = nodeRows.map(nodeObjOf);
  const edges = edgeRows
    .filter((row: any) => keptSet.has(Number(row.source_node_id)) && keptSet.has(Number(row.target_node_id)))
    .map(edgeObjOf);
  const memoryIds = [...new Set(edgeRows
    .map((row: any) => Number(row.source_memory_id))
    .filter((n: any) => Number.isFinite(n)))].slice(0, limitMemories);

  return shapeSnapshot(conn, { nodes, edges, entries: [], memoryIds });
}

/** PPR 分值表归一化：接受 Map<number,number> 或 {id: score} 普通对象。 */
function toRankMap(raw: any) {
  if (!raw) return null;
  if (raw instanceof Map) {
    const out = new Map();
    for (const [key, value] of raw.entries()) {
      const id = Number(key);
      const score = Number(value);
      if (Number.isFinite(id) && Number.isFinite(score)) out.set(id, score);
    }
    return out.size ? out : null;
  }
  if (isPlainObject(raw)) {
    const out = new Map();
    for (const [key, value] of Object.entries(raw)) {
      const id = Number(key);
      const score = Number(value);
      if (Number.isFinite(id) && Number.isFinite(score)) out.set(id, score);
    }
    return out.size ? out : null;
  }
  return null;
}

/**
 * 用 Personalized PageRank 的分值重排子图（替代 upstream 的 LIKE + 权重排序）：
 *   - 节点：按 PPR 分降序（limitNodes 生效）；
 *   - 边：两端都在保留集合内，按两端 PPR 分之和降序（limitEdges 生效）；
 *   - 条目：其命中节点的 PPR 分之和降序（limitEntries 生效）。
 * 字段结构与本文件 buildSubgraphSnapshot 完全一致（前端 verbatim 依赖）。
 * @param {import('node:sqlite').DatabaseSync} conn
 * @param {{memoryIds:number[], nodeRank:Map<number,number>, limits:{limitNodes:number,limitEdges:number,limitEntries:number}}} opts
 */
function buildPprSnapshot(conn: any, { memoryIds, nodeRank, limits }: any) {
  const limitNodes = clampInt(limits && limits.limitNodes, 1, 200, 48);
  const limitEdges = clampInt(limits && limits.limitEdges, 1, 400, 72);
  const limitEntries = clampInt(limits && limits.limitEntries, 1, 200, 36);
  const empty: any = { nodes: [], edges: [], entries: [], memories: [] };
  const rank = toRankMap(nodeRank);
  if (!rank || !rank.size) return empty;

  const rankedNodeIds = [...rank.entries()]
    .filter(([, score]: any) => score > 0)
    .sort((a: any, b: any) => b[1] - a[1] || a[0] - b[0])
    .map(([id]: any) => id);
  if (!rankedNodeIds.length) return empty;

  // 只取前 limitNodes 个候选（PPR 表可能覆盖全图，这里按需裁剪）
  const candidateIds = rankedNodeIds.slice(0, limitNodes);
  const nodeRowsById = new Map(
    conn.prepare(`SELECT * FROM graph_nodes WHERE id IN (${candidateIds.map(() => '?').join(',')})`)
      .all(...candidateIds)
      .map((row: any) => [Number(row.id), row]),
  );
  const nodes = candidateIds
    .map((id: any) => nodeRowsById.get(id))
    .filter(Boolean)
    .map(nodeObjOf);
  const keptSet = new Set(nodes.map((n: any) => n.id));
  if (!nodes.length) return empty;

  // 边：先按 SQL 权重预取一批（避免全表），再按两端 PPR 分之和重排
  const nodeMarks = [...keptSet].map(() => '?').join(',');
  const preEdgeCap = Math.max(limitEdges * 20, 500);
  const edgeRows = conn.prepare(
    `SELECT * FROM graph_edges
      WHERE status = 'active'
        AND source_node_id IN (${nodeMarks}) AND target_node_id IN (${nodeMarks})
      ORDER BY weight DESC, id ASC LIMIT ?`,
  ).all(...keptSet, ...keptSet, preEdgeCap);
  const rankOf = (id: any) => num(rank.get(Number(id)), 0);
  const edges = edgeRows
    .filter((row: any) => keptSet.has(Number(row.source_node_id)) && keptSet.has(Number(row.target_node_id)))
    .map((row: any) => ({ row, rank: rankOf(row.source_node_id) + rankOf(row.target_node_id) }))
    .sort((a: any, b: any) => (b.rank - a.rank) || (Number(b.row.weight) - Number(a.row.weight)) || (Number(a.row.id) - Number(b.row.id)))
    .slice(0, limitEdges)
    .map((item: any) => edgeObjOf(item.row));

  // 条目：命中节点的 PPR 分之和降序
  const links = conn.prepare(
    `SELECT entry_id, node_id FROM graph_entry_nodes WHERE node_id IN (${nodeMarks})`,
  ).all(...keptSet);
  const nodesByEntry = new Map();
  const entryRank = new Map();
  for (const link of links) {
    const entryId = Number(link.entry_id);
    const nodeId = Number(link.node_id);
    if (!keptSet.has(nodeId)) continue;
    if (!nodesByEntry.has(entryId)) nodesByEntry.set(entryId, []);
    nodesByEntry.get(entryId).push(nodeId);
    entryRank.set(entryId, num(entryRank.get(entryId), 0) + rankOf(nodeId));
  }
  const rankedEntryIds = [...entryRank.entries()]
    .sort((a: any, b: any) => (b[1] - a[1]) || (a[0] - b[0]))
    .slice(0, Math.max(limitEntries * 2, 40))
    .map(([id]: any) => id);
  let entryRows: any = [];
  if (rankedEntryIds.length) {
    const byId = new Map(
      conn.prepare(`SELECT * FROM graph_entries WHERE id IN (${rankedEntryIds.map(() => '?').join(',')})`)
        .all(...rankedEntryIds)
        .map((row: any) => [Number(row.id), row]),
    );
    entryRows = rankedEntryIds.map((id: any) => byId.get(id)).filter(Boolean);
  }
  const entries = entryRows
    .map((row: any) => entryObjOf(row, nodesByEntry.get(Number(row.id)) || []))
    .filter((entry: any) => entry.node_ids.length > 0 || entry.entry_type === 'summary')
    .slice(0, limitEntries);

  return shapeSnapshot(conn, { nodes, edges, entries, memoryIds });
}

/** 一批记忆命中的图谱节点（PPR 种子）。 */
function nodeIdsForMemories(conn: any, memoryIds: any, cap: any = 2000) {
  const ids: any = [...new Set((memoryIds || []).map((v: any) => Number(v)).filter((n: any) => Number.isFinite(n)))];
  if (!ids.length) return [];
  const rows = conn.prepare(
    `SELECT DISTINCT gen.node_id
       FROM graph_entry_nodes gen
       JOIN graph_entries ge ON ge.id = gen.entry_id
      WHERE ge.source_memory_id IN (${ids.map(() => '?').join(',')})
      ORDER BY gen.node_id ASC
      LIMIT ?`,
  ).all(...ids, clampInt(cap, 1, 5000, 2000));
  return rows.map((row: any) => Number(row.node_id)).filter((n: any) => Number.isFinite(n));
}

/**
 * PPR 实现：deps 注入优先，其次 src/graph.js 的导出。
 * `deps.personalizedPageRank === false` 表示显式禁用（宿主选择 / 单测模拟模块缺失）。
 */
function resolvePprFn(deps: any) {
  if (deps) {
    if (deps.personalizedPageRank === false) return null;
    if (typeof deps.personalizedPageRank === 'function') return deps.personalizedPageRank;
  }
  if (graphModule && typeof graphModule.personalizedPageRank === 'function') return graphModule.personalizedPageRank;
  return null;
}

/**
 * 记忆重总结实现：deps 注入优先，其次 src/extract.js 的导出。
 * `deps.resummarizeMemory === false` 表示显式禁用（宿主选择 / 单测模拟模块缺失）。
 */
function resolveResummarizeFn(deps: any) {
  if (deps) {
    if (deps.resummarizeMemory === false) return null;
    if (typeof deps.resummarizeMemory === 'function') return deps.resummarizeMemory;
  }
  if (extractModule && typeof extractModule.resummarizeMemory === 'function') return extractModule.resummarizeMemory;
  return null;
}

/**
 * 图谱语义检索负载（`GET api/graph?q=` 与 `POST api/graph/query` 共用）：
 *   召回命中记忆 → 这些记忆关联的 graph_entry_nodes 节点作为 PPR 种子
 *   → Personalized PageRank 定序 → 按 PPR 分降序裁出节点/边/条目。
 * PPR 不可用（模块缺失 / 抛错 / 空结果）时 fail-open 回落到原来的 LIKE + 权重排序，
 * 并在 `summary.ranking` 里标出实际口径（'ppr' / 'like'），前端结构保持不变。
 */
async function graphQueryPayload(ctx: any, { query, sessionId, limits, limitMemories }: any) {
  const graphStats = graphCounts(ctx.conn);
  const filters: any = { session_id: sessionId, ...limits, limit_memories: limitMemories };
  const recallRes = await recallSearch(ctx.conn, ctx.deps, { query, k: limitMemories, sessionId });
  const retrievalItems = recallRes.results.map((item: any) => ({
    memory_id: item.memory_id,
    content: item.content,
    metadata: item.metadata,
    final_score: item.similarity_score,
    rrf_score: item.rrf === undefined ? null : item.rrf,
    bm25_score: item.score_breakdown.fts === undefined ? null : item.score_breakdown.fts,
    vector_score: item.score_breakdown.vector === undefined ? null : item.score_breakdown.vector,
    score_breakdown: item.score_breakdown,
  }));
  const matchedMemoryIds = retrievalItems.map((item: any) => item.memory_id);
  const base: any = { enabled: true, mode: 'query', query, filters, retrievalItems };

  // ① PPR 排序
  const pprFn = resolvePprFn(ctx.deps);
  if (pprFn) {
    // 种子数量按 limitNodes 放大（PPR 会扩散到邻居节点），避免种子过少导致排序退化
    const seedNodeIds = nodeIdsForMemories(ctx.conn, matchedMemoryIds, Math.max(limits.limitNodes * 8, 200));
    if (seedNodeIds.length) {
      let rank: any = null;
      try {
        const raw = await Promise.resolve(pprFn(ctx.conn, seedNodeIds, { damping: 0.85, iters: 20, limit: 5000 }));
        rank = toRankMap(raw);
      } catch (err: any) {
        // fail-open：PPR 是增强项，算不出来不能拖垮图谱页
        rank = null;
        if (ctx.logger && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn(`[dsh-livingmemory-next] PPR 排序失败，退回 LIKE 排序: ${(err && err.message) || err}`);
        }
      }
      if (rank) {
        const snapshot = buildPprSnapshot(ctx.conn, { memoryIds: matchedMemoryIds, nodeRank: rank, limits });
        if (snapshot.nodes.length) {
          const graphMemoryIds = snapshot.memories.map((m: any) => Number(m.memory_id));
          const mergedMemoryIds: any = [...new Set([...matchedMemoryIds, ...graphMemoryIds])];
          return buildGraphViewPayload(snapshot, graphStats, {
            ...base,
            ranking: 'ppr',
            nodeRank: rank,
            seedNodeCount: seedNodeIds.length,
            matchedNodeIds: snapshot.nodes.map((node: any) => node.id),
            matchedMemoryIds: mergedMemoryIds,
          });
        }
      }
    }
  }

  // ② LIKE 回退：原口径（词面匹配节点 + 命中记忆的条目子图，按边权/度数排序）
  const tokens = tokenizeQuery(query).slice(0, 12);
  const nodeHits = searchNodesByTokens(ctx.conn, tokens, Math.max(8, Math.min(limits.limitNodes, 24)));
  const matchedNodeIds = nodeHits.map((hit: any) => hit.id);

  // 节点命中的记忆也纳入快照（upstream get_entries_for_node_ids 的简化）
  if (matchedNodeIds.length) {
    const marks = matchedNodeIds.map(() => '?').join(',');
    const extra = ctx.conn.prepare(
      `SELECT DISTINCT source_memory_id FROM graph_entries
         WHERE id IN (SELECT entry_id FROM graph_entry_nodes WHERE node_id IN (${marks}))
         LIMIT ?`,
    ).all(...matchedNodeIds, Math.max(8, Math.min(limits.limitEntries, 24)));
    for (const row of extra) {
      const mid = Number(row.source_memory_id);
      if (!matchedMemoryIds.includes(mid)) matchedMemoryIds.push(mid);
    }
  }

  const snapshot = buildSubgraphSnapshot(ctx.conn, matchedMemoryIds.slice(0, limitMemories), limits);
  return buildGraphViewPayload(snapshot, graphStats, {
    ...base,
    ranking: 'like',
    matchedNodeIds,
    matchedMemoryIds,
  });
}

/**
 * 图谱视图负载。移植 upstream PageApiUtils.build_graph_view_payload，
 * 补统计/分类/高亮/检索信息，前端 graph-ui.js 直接消费。
 */
function buildGraphViewPayload(snapshot: any, graphStats: any, opts: any = {}) {
  const matchedNodeIds = new Set((opts.matchedNodeIds || []).map((v: any) => Number(v)));
  const retrievalItems = Array.isArray(opts.retrievalItems) ? opts.retrievalItems : [];
  const retrievalLookup = new Map();
  for (const item of retrievalItems) {
    if (item && item.memory_id !== undefined && item.memory_id !== null) {
      retrievalLookup.set(Number(item.memory_id), item);
    }
  }

  const nodeTypeBreakdown: any = {};
  const relationBreakdown: any = {};
  const nodes = (snapshot.nodes || []).map((node: any) => {
    const copy: any = { ...node, highlighted: matchedNodeIds.has(Number(node.id)) };
    const type = String(copy.type || 'unknown') || 'unknown';
    nodeTypeBreakdown[type] = (nodeTypeBreakdown[type] || 0) + 1;
    return copy;
  });
  const edges = (snapshot.edges || []).map((edge: any) => {
    const relation = String(edge.relation_type || 'related') || 'related';
    relationBreakdown[relation] = (relationBreakdown[relation] || 0) + 1;
    return { ...edge };
  });
  const entries = (snapshot.entries || []).map((entry: any) => ({ ...entry }));
  const memories = (snapshot.memories || []).map((memory: any) => {
    const copy: any = { ...memory };
    const retrieval = retrievalLookup.get(Number(copy.memory_id));
    if (retrieval) copy.retrieval = retrieval;
    return copy;
  });

  /*
   * top_nodes 排序：默认按 权重/度数；PPR 排序模式下按 PPR 分降序（前端「高频节点」卡片
   * 期望看到图谱中心性最高的节点，而不是边权之和）。
   */
  const pprRank = opts.nodeRank ? toRankMap(opts.nodeRank) : null;
  const rankOfNode = (node: any) => (pprRank ? num(pprRank.get(Number(node.id)), 0) : 0);
  const topNodes = [...nodes].sort((a: any, b: any) => (
    (pprRank ? (rankOfNode(b) - rankOfNode(a)) : 0)
    || (num(b.weight, 0) - num(a.weight, 0))
    || (num(b.degree, 0) - num(a.degree, 0))
    || String(a.label || '').localeCompare(String(b.label || ''))
  )).slice(0, 8);
  const topMemories = [...memories].sort((a: any, b: any) => (
    (num((b.retrieval || {}).final_score, -1) - num((a.retrieval || {}).final_score, -1))
    || (num(b.entry_count, 0) - num(a.entry_count, 0))
    || (num(b.node_count, 0) - num(a.node_count, 0))
    || (num(b.edge_count, 0) - num(a.edge_count, 0))
    || (num(b.importance, 0) - num(a.importance, 0))
  )).slice(0, 8);

  const summary: Record<string, any> = {
    visible_node_count: nodes.length,
    visible_edge_count: edges.length,
    visible_entry_count: entries.length,
    visible_memory_count: memories.length,
    graph_node_count: num(graphStats.graph_nodes, 0),
    graph_edge_count: num(graphStats.graph_edges, 0),
    graph_entry_count: num(graphStats.graph_entries, 0),
    graph_memory_enabled: Boolean(opts.enabled),
    node_type_breakdown: nodeTypeBreakdown,
    relation_breakdown: relationBreakdown,
    /*
     * 排序口径（前端可据此显示提示）：
     *   'ppr'  = Personalized PageRank 语义排序；
     *   'like' = PPR 不可用时的 LIKE + 权重降级；
     *   'none' = 概览/记忆聚焦，不涉及查询排序。
     */
    ranking: opts.ranking || 'none',
  };
  if (opts.ranking === 'ppr') summary.ppr_seed_count = num(opts.seedNodeCount, 0);

  const matchedMemoryIds = (opts.matchedMemoryIds && opts.matchedMemoryIds.length)
    ? opts.matchedMemoryIds.map((v: any) => Number(v))
    : retrievalItems.map((item: any) => Number(item.memory_id)).filter((n: any) => Number.isFinite(n));

  return {
    enabled: Boolean(opts.enabled),
    mode: opts.mode || 'overview',
    query: opts.query || null,
    memory_id: opts.memoryId === undefined ? null : opts.memoryId,
    filters: opts.filters || {},
    summary,
    matched_node_ids: [...matchedNodeIds],
    matched_memory_ids: matchedMemoryIds,
    top_nodes: topNodes,
    top_memories: topMemories,
    retrieval: { total: retrievalItems.length, items: retrievalItems },
    snapshot: { nodes, edges, entries, memories },
  };
}

/** 概览种子：作用域内最近的活跃记忆（对齐 upstream get_graph_snapshot 的 limit_memories 语义）。 */
function pickSeedMemoryIds(conn: any, { sessionId, limit }: any) {
  const where: any = ["status = 'active'"];
  const args: any = [];
  if (sessionId) {
    where.push('session_id = ?');
    args.push(sessionId);
  }
  return conn.prepare(
    `SELECT id FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`,
  ).all(...args, limit).map((r: any) => Number(r.id));
}

/** 用查询词搜图谱节点（upstream search_nodes_by_tokens 的 LIKE 简化版）。 */
function searchNodesByTokens(conn: any, tokens: any, limit: any) {
  const out: any = [];
  const seen = new Set();
  const stmt = conn.prepare(
    `SELECT id, node_key, node_type, node_value, canonical_value
       FROM graph_nodes
      WHERE lower(canonical_value) LIKE ? OR lower(node_value) LIKE ?
      ORDER BY id ASC LIMIT ?`,
  );
  for (const token of tokens || []) {
    const pattern = `%${escapeLike(String(token).toLowerCase())}%`;
    if (!pattern || pattern === '%%') continue;
    for (const row of stmt.all(pattern, pattern, limit)) {
      const id = Number(row.id);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, key: row.node_key, type: row.node_type, label: row.node_value, canonical_value: row.canonical_value });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// ── 召回（优先复用 src/recall.js 的混合召回，缺失时 FTS 兜底）──────────

/** 混合召回命中 → 看板召回结果（上游 recall_handler 的字段名）。 */
function recallItemOf(hit: any) {
  const memory = hit.memory || {};
  const meta = docMetadata(memory);
  const score = clamp(num(hit.score, 0), 0, 1);
  const breakdown: any = {};
  const signals = isPlainObject(hit.signals) ? hit.signals : {};
  for (const [key, value] of Object.entries(signals)) {
    const n = Number(value);
    if (Number.isFinite(n)) breakdown[key] = Math.round(n * 1e6) / 1e6;
  }
  return {
    memory_id: Number(hit.id),
    content: memory.content || '',
    similarity_score: Math.round(score * 10000) / 10000,
    score_percentage: Math.round(score * 10000) / 100,
    metadata: {
      session_id: meta.session_id,
      persona_id: meta.persona_id,
      importance: meta.importance,
      memory_type: meta.memory_type,
      status: meta.status,
      create_time: meta.create_time,
    },
    score_breakdown: breakdown,
    rrf: hit.rrf === undefined ? null : hit.rrf,
    ranks: isPlainObject(hit.ranks) ? hit.ranks : null,
  };
}

/**
 * 召回测试。优先用 src/recall.js 的 searchMemories（FTS+衰减+图谱+向量 RRF 融合）；
 * 该模块缺失或抛错时退回 db.searchFts 的单通道兜底，响应里 engine 标明走了哪条路。
 * @param {import('node:sqlite').DatabaseSync} conn
 * @param {{cfg?:Record<string, any>, logger?:Record<string, any>}} deps
 * @param {{query:string,k:number,sessionId?:string|null}} opts
 */
async function recallSearch(conn: any, deps: any, { query, k, sessionId }: any) {
  const started = process.hrtime.bigint();
  const trimmed = String(query || '').trim();
  const cfg = (deps && deps.cfg) || {};
  const logger = (deps && deps.logger) || null;

  if (recallModule && typeof recallModule.searchMemories === 'function') {
    try {
      const res = await recallModule.searchMemories(conn, {
        query: trimmed,
        cfg,
        sessionId: sessionId || null,
        limit: k,
        statuses: ['active', 'dormant'],
        logger: logger || undefined,
      });
      const hits = Array.isArray(res && res.hits) ? res.hits : [];
      const results = hits.slice(0, k).map(recallItemOf);
      const elapsedMs = num(res && res.elapsedMs, Number(process.hrtime.bigint() - started) / 1e6);
      return {
        results,
        total: results.length,
        query: trimmed,
        k,
        session_id_filter: sessionId || null,
        elapsed_time_ms: Math.round(elapsedMs * 100) / 100,
        engine: 'hybrid',
        diagnostics: (res && res.diagnostics) || null,
      };
    } catch (err: any) {
      // 混合召回失败不应该让"召回测试"直接 500：降级并记录
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[dsh-livingmemory-next] 混合召回失败，退回 FTS: ${(err && err.message) || err}`);
      }
    }
  }

  const hits: any = [];
  const seen = new Set();

  if (/^\d+$/.test(trimmed)) {
    const row = conn.prepare('SELECT * FROM memories WHERE id = ?').get(Number(trimmed));
    if (row) {
      seen.add(Number(row.id));
      hits.push({ row: dbm.hydrate(row), score: 1, breakdown: { exact_id: 1 } });
    }
  }

  const ftsQuery = toFtsQuery(tokenizeQuery(trimmed));
  if (ftsQuery) {
    for (const hit of dbm.searchFts(conn, ftsQuery, Math.max(k * 4, 20))) {
      if (seen.has(hit.id)) continue;
      const row = conn.prepare('SELECT * FROM memories WHERE id = ?').get(hit.id);
      if (!row) continue;
      if (sessionId && row.session_id && row.session_id !== sessionId) continue;
      if (row.status !== 'active' && displayStatusOf(row.status) === 'deleted') continue;
      seen.add(hit.id);
      hits.push({ row: dbm.hydrate(row), score: hit.score, breakdown: { fts: hit.score } });
    }
  }

  const results = hits
    .map((hit: any) => {
      const importance = num(hit.row.importance, 0.5);
      const finalScore = clamp(hit.score * 0.85 + importance * 0.15, 0, 1);
      const meta = docMetadata(hit.row);
      return {
        memory_id: Number(hit.row.id),
        content: hit.row.content || '',
        similarity_score: Math.round(finalScore * 10000) / 10000,
        score_percentage: Math.round(finalScore * 10000) / 100,
        metadata: {
          session_id: meta.session_id,
          persona_id: meta.persona_id,
          importance,
          memory_type: meta.memory_type,
          status: meta.status,
          create_time: meta.create_time,
        },
        score_breakdown: {
          ...hit.breakdown,
          importance,
        },
      };
    })
    .sort((a: any, b: any) => b.similarity_score - a.similarity_score)
    .slice(0, k);

  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    results,
    total: results.length,
    query: trimmed,
    k,
    session_id_filter: sessionId || null,
    elapsed_time_ms: Math.round(elapsedMs * 100) / 100,
    engine: 'fts-fallback',
  };
}

// ── 统计（upstream StatsHandler.get_stats）────────────────────────────

function statsPayload(conn: any, deps: any) {
  const base = dbm.stats(conn);
  const statusRows = conn.prepare('SELECT status, COUNT(*) AS c FROM memories GROUP BY status').all();
  const statusBreakdown: any = { active: 0, archived: 0, deleted: 0 };
  for (const row of statusRows) {
    const key = displayStatusOf(row.status);
    statusBreakdown[key] = (statusBreakdown[key] || 0) + Number(row.c || 0);
  }

  const typeRows = conn.prepare('SELECT atom_type, COUNT(*) AS c FROM memories GROUP BY atom_type').all();
  const atomBreakdown: any = {};
  for (const row of typeRows) atomBreakdown[row.atom_type] = Number(row.c || 0);

  const distribution: any = {};
  for (let i = 0; i < 10; i += 1) distribution[`${i}-${i + 1}`] = 0;
  const importances = conn.prepare('SELECT importance FROM memories').all();
  for (const row of importances) {
    const value = clamp(num(row.importance, 0.5), 0, 1);
    const bin = Math.min(9, Math.floor(value * 10));
    distribution[`${bin}-${bin + 1}`] += 1;
  }

  const sessionRows = conn.prepare(
    'SELECT session_id, message_count FROM sessions ORDER BY last_active_at DESC LIMIT 50',
  ).all();
  const sessions: any = {};
  for (const row of sessionRows) sessions[row.session_id] = Number(row.message_count || 0);

  const graph = graphCounts(conn);

  let dbSizeBytes = 0;
  const dbFile = dbPathOf(deps);
  if (dbFile) {
    try {
      dbSizeBytes = fs.statSync(dbFile).size;
    } catch {
      dbSizeBytes = 0;
    }
  }

  return {
    // 前端 app.js（图谱页概览）与 system-page.js（系统页）字段并集
    total_memories: base.total,
    active_count: base.active,
    last_24h: base.last24h,
    total: base.total,
    active: base.active,
    last24h: base.last24h,
    status_breakdown: statusBreakdown,
    by_status: base.byStatus,
    atom_count: base.total,
    atom_breakdown: atomBreakdown,
    by_type: base.byType,
    importance_distribution: distribution,
    graph_nodes: graph.graph_nodes,
    graph_edges: graph.graph_edges,
    graph_entries: graph.graph_entries,
    sessions,
    recent_sessions: sessionRows.map((row: any) => ({
      session_id: row.session_id,
      message_count: Number(row.message_count || 0),
    })),
    messages: base.messages,
    pending_messages: base.pendingMessages,
    recalls: base.recalls,
    db_size_bytes: dbSizeBytes,
    engine: 'sqlite-fts5',
    generated_at: dbm.nowSec(),
  };
}

/**
 * 模板目录：优先复用 src/prompts.js 的 PROMPT_REGISTRY / PROMPT_CATEGORIES（与抽取、注入链路同源），
 * 该模块不可用时退回本文件里的最小内置目录，保证看板不空白。
 */
const PROMPT_CATEGORIES_FALLBACK: Record<string, any> = Object.freeze({
  memory_processing: {
    name: '记忆处理',
    name_en: 'Memory processing',
    description: '控制记忆提取与结构化总结的提示词',
    description_en: 'Prompts for memory extraction and structured summarisation',
  },
  system_prompt: {
    name: '系统提示词',
    name_en: 'System prompts',
    description: '记忆链路内部使用的系统提示词模板',
    description_en: 'System prompt templates used inside the memory pipeline',
  },
  memory_injection: {
    name: '记忆注入',
    name_en: 'Memory injection',
    description: '向上下文注入历史记忆时的说明与提醒文本',
    description_en: 'Header and footer text injected around recalled memories',
  },
});

const PROMPT_CATALOG_FALLBACK: readonly any[] = Object.freeze([
  {
    id: 'private_chat_prompt',
    category: 'memory_processing',
    name: '私聊记忆总结 Prompt',
    name_en: 'Private chat memory prompt',
    usage_note: '必须要求 LLM 输出 JSON：summary/topics/key_facts/sentiment/importance。',
    variables: ['{conversation}', '{current_date}'],
  },
  {
    id: 'memory_system_prompt_base',
    category: 'system_prompt',
    name: '记忆处理器基础 System Prompt',
    name_en: 'Memory processor base system prompt',
    usage_note: '每次记忆总结时作为 system prompt 发送给 LLM。',
    variables: ['{current_date}'],
  },
  {
    id: 'memory_injection_header',
    category: 'memory_injection',
    name: '记忆注入头部文本',
    name_en: 'Memory injection header',
    usage_note: '不是 JSON 输出模板，只做说明。',
    variables: [],
  },
  {
    id: 'memory_injection_footer',
    category: 'memory_injection',
    name: '记忆注入尾部文本',
    name_en: 'Memory injection footer',
    usage_note: '提醒模型以当前对话为准。',
    variables: [],
  },
]);

const PROMPT_DEFAULT_FALLBACK: Record<string, any> = Object.freeze({
  private_chat_prompt: '（src/prompts.js 不可用时的占位模板）请总结下面的对话并输出 JSON。\n{conversation}',
  memory_system_prompt_base: '你是 LivingMemory 记忆处理器。不要臆造对话中不存在的信息。',
  memory_injection_header: '以下是检索到的历史记忆，仅供参考；若与当前对话冲突，以当前对话为准。',
  memory_injection_footer: '（以上为历史记忆，请以当前对话为准。）',
});

/** 上游 PROMPT_REGISTRY 里的说明文案（registry 本身只带 id/name/category/variables）。 */
const PROMPT_NOTES: Record<string, any> = Object.freeze({
  group_chat_prompt: {
    name_en: 'Group chat memory prompt',
    description: '群聊场景下总结对话历史、提取结构化记忆的提示词模板',
    description_en: 'Summarise group-chat history into structured memories',
    usage_note: '⚠️ 必须要求 LLM 输出 JSON：summary/topics/key_facts/sentiment/importance/participants。',
  },
  private_chat_prompt: {
    name_en: 'Private chat memory prompt',
    description: '私聊场景下总结对话历史、提取结构化记忆的提示词模板',
    description_en: 'Summarise private-chat history into structured memories',
    usage_note: '⚠️ 必须要求 LLM 输出 JSON：summary/topics/key_facts/sentiment/importance。',
  },
  memory_system_prompt_base: {
    name_en: 'Memory processor base system prompt',
    description: '记忆总结时使用的系统提示词基础模板（无人格附加内容）',
    description_en: 'Base system prompt for memory summarisation',
    usage_note: '默认保持固定内容，当前时间在对话提示词末尾提供，利于前缀缓存。',
  },
  memory_system_prompt_with_persona: {
    name_en: 'Memory processor persona system prompt',
    description: '记忆总结时使用的系统提示词完整模板，包含人格设定部分',
    description_en: 'Full system prompt with the persona section',
    usage_note: '仅当配置了 Bot 人格时使用。{base_prompt}/{persona_prompt}/{current_date} 会被替换。',
  },
  memory_injection_header: {
    name_en: 'Memory injection header',
    description: '向 LLM 注入历史记忆时使用的头部说明文本',
    description_en: 'Header text explaining recalled memories to the model',
    usage_note: '在自动召回块前拼接，告知 LLM 这些是历史记忆。不是 JSON 输出模板。',
  },
  memory_injection_footer: {
    name_en: 'Memory injection footer',
    description: '记忆注入尾部提醒文本',
    description_en: 'Footer reminder appended after recalled memories',
    usage_note: '提醒 LLM 以上是历史记录，应以当前对话为准。不是 JSON 输出模板。',
  },
  agent_recall_policy: {
    name_en: 'Agentic recall policy (Beta)',
    description: '自主多轮回忆注入给主对话模型的规则',
    description_en: 'Rules injected for agentic multi-turn recall (beta)',
    usage_note: '仅在主动回忆工具与 Beta 开关同时开启时注入；{available_tools} 会被替换。',
  },
});

function promptCategoriesList() {
  const source: Record<string, any> = promptsModule && isPlainObject(promptsModule.PROMPT_CATEGORIES)
    ? promptsModule.PROMPT_CATEGORIES
    : PROMPT_CATEGORIES_FALLBACK;
  return Object.entries(source).map(([id, info]: any) => ({
    id,
    name: (info && info.name) || id,
    name_en: (info && info.name_en) || (PROMPT_NOTES[id] || {}).name_en || id,
    description: (info && info.description) || '',
    description_en: (info && info.description_en) || '',
  }));
}

/** 模板目录（列表项）。 */
function promptCatalogList() {
  const registry: Record<string, any> | null = promptsModule && isPlainObject(promptsModule.PROMPT_REGISTRY)
    ? promptsModule.PROMPT_REGISTRY
    : null;
  if (registry) {
    return Object.entries(registry).map(([id, info]: any) => {
      const notes = PROMPT_NOTES[id] || {};
      return {
        id,
        category: (info && info.category) || 'other',
        name: (info && info.name) || id,
        name_en: notes.name_en || id,
        description: notes.description || '',
        description_en: notes.description_en || '',
        usage_note: notes.usage_note || '',
        variables: Array.isArray(info && info.variables) ? [...info.variables] : [],
      };
    });
  }
  return PROMPT_CATALOG_FALLBACK.map((entry: any) => ({
    ...entry,
    description: (PROMPT_NOTES[entry.id] || {}).description || '',
    description_en: (PROMPT_NOTES[entry.id] || {}).description_en || '',
    usage_note: entry.usage_note || (PROMPT_NOTES[entry.id] || {}).usage_note || '',
  }));
}

function promptsOverrideMap(conn: any) {
  const row = conn.prepare('SELECT value FROM meta WHERE key = ?').get(META_PROMPTS_KEY);
  const parsed = row ? parseJson(row.value, {}) : {};
  return isPlainObject(parsed) ? parsed : {};
}

function savePromptsOverrideMap(conn: any, map: any) {
  const value = JSON.stringify(map || {});
  conn.prepare(
    `INSERT INTO meta(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(META_PROMPTS_KEY, value);
}

/** 内置默认内容（不含用户覆盖）。 */
function defaultPromptContent(id: any) {
  if (promptsModule && typeof promptsModule.getPrompt === 'function') {
    try {
      const content = promptsModule.getPrompt(id);
      if (typeof content === 'string' && content) return content;
    } catch {
      /* 落到下面的兜底 */
    }
  }
  return PROMPT_DEFAULT_FALLBACK[id] || '';
}

/** 生效内容 = meta 覆盖（若有）否则内置默认。 */
function promptContent(conn: any, id: any) {
  const overrides = promptsOverrideMap(conn);
  if (typeof overrides[id] === 'string') return overrides[id];
  return defaultPromptContent(id);
}

function promptEntry(entry: any, overrides: any) {
  const override = overrides[entry.id];
  return {
    id: entry.id,
    category: entry.category,
    name: entry.name,
    name_en: entry.name_en,
    description: entry.description,
    description_en: entry.description_en,
    usage_note: entry.usage_note,
    usage_note_en: entry.usage_note_en || '',
    variables: [...(entry.variables || [])],
    is_custom: typeof override === 'string' && override.length > 0,
  };
}

function findPromptEntry(id: any) {
  return promptCatalogList().find((entry: any) => entry.id === id) || null;
}

// ── 整合 / 备份 状态 ─────────────────────────────────────────

function consolidationStatus(conn: any, cfg: any) {
  const archived = Number(conn.prepare(
    "SELECT COUNT(*) AS c FROM memories WHERE status IN ('dormant','superseded')",
  ).get().c || 0);
  const consolidated = Number(conn.prepare(
    'SELECT COUNT(*) AS c FROM memories WHERE merged_into IS NOT NULL',
  ).get().c || 0);
  const intervalMs = num(cfg.consolidateIntervalMs, 0);
  return {
    config: {
      enabled: intervalMs > 0,
      trigger: 'daily',
      granularity: 'session',
      keep_original: 'archive',
      interval_hours: Math.round((intervalMs / 3600000) * 100) / 100,
      dedupe_cosine: num(cfg.dedupeCosine, 0.92),
      merge_cosine: num(cfg.mergeCosine, 0.88),
      dormant_threshold: num(cfg.dormantThreshold, 0.22),
      expired_threshold: num(cfg.expiredThreshold, 0.05),
    },
    consolidated_count: consolidated,
    archived_count: archived,
    runnable: Boolean(consolidateModule && typeof consolidateModule.consolidate === 'function'),
    reason: consolidateModule && typeof consolidateModule.consolidate === 'function'
      ? '手动整合可用：POST api/consolidation/run 会立即跑一轮 src/consolidate.js 的去重/合并。'
      : '记忆整合模块 src/consolidate.js 不可用，看板只能展示状态。',
  };
}

/**
 * 手动跑一轮整合（移植 upstream consolidation_handler.run，force 忽略冷却）。
 * 直接复用 src/consolidate.js 的 consolidate(db, cfg, {logger})。
 */
function runConsolidationNow(conn: any, cfg: any, logger: any) {
  if (!consolidateModule || typeof consolidateModule.consolidate !== 'function') {
    throw new HttpError(501, '记忆整合模块 src/consolidate.js 不可用，只能查看状态。');
  }
  let raw: any;
  try {
    raw = consolidateModule.consolidate(conn, cfg, { logger: logger || undefined });
  } catch (err: any) {
    throw new HttpError(500, `整合执行失败: ${(err && err.message) || err}`);
  }
  const result = isPlainObject(raw) ? raw : {};
  return {
    skipped: false,
    candidates: num(result.scanned, 0),
    groups: num(result.groups, 0),
    merged: num(result.merged, 0),
    archived: num(result.superseded, 0),
    deleted: 0,
    failed: 0,
    edges_added: num(result.edgesAdded, 0),
    total_superseded: num(result.totalSuperseded, num(result.merged, 0) + num(result.superseded, 0)),
    message: `整合完成：扫描 ${num(result.scanned, 0)} 条，合并 ${num(result.merged, 0)} 组，归档 ${num(result.superseded, 0)} 条`,
  };
}

function backupStatus(deps: any) {
  const dataDir = deps && deps.cfg && deps.cfg.dataDir ? String(deps.cfg.dataDir) : '';
  const backupsDir = dataDir ? path.join(dataDir, 'backups') : '';
  const backups: any = [];
  if (backupsDir && fs.existsSync(backupsDir)) {
    let names: any = [];
    try {
      names = fs.readdirSync(backupsDir, { withFileTypes: true })
        .filter((entry: any) => entry.isDirectory())
        .map((entry: any) => entry.name)
        .sort();
    } catch {
      names = [];
    }
    for (const name of names) {
      const dir = path.join(backupsDir, name);
      let stat: any = null;
      try {
        stat = fs.statSync(dir);
      } catch {
        stat = null;
      }
      let fileCount = 0;
      try {
        fileCount = fs.readdirSync(dir, { withFileTypes: true }).filter((e: any) => e.isFile()).length;
      } catch {
        fileCount = 0;
      }
      const unixTime = stat ? Math.round(stat.mtimeMs / 1000) : 0;
      backups.push({
        name,
        directory: dir,
        backup_timestamp: fmtTime(unixTime),
        backup_unix_time: unixTime,
        file_count: fileCount,
        files_copied: fileCount,
      });
    }
  }
  return {
    backups,
    total: backups.length,
    data_dir: dataDir || null,
    backups_dir: backupsDir || null,
    supported: Boolean(dataDir),
    reason: 'DSH 移植版尚未实现自动备份；存在 <dataDir>/backups 时按目录列出。',
  };
}

// ── 配置视图（upstream settings_handler 的只读最小移植）────────────────

const CONFIG_GROUPS: readonly any[] = Object.freeze([
  { key: 'storage', title: '存储', keys: ['dataDir', 'dbPath', 'role'] },
  { key: 'recall', title: '召回', keys: ['autoRecall', 'recallTopK', 'recallTokenBudget', 'recallMinScore', 'recallDedupTurns', 'recallScope', 'injectSource'] },
  { key: 'capture', title: '采集与抽取', keys: ['capture', 'extractTriggerTurns', 'extractMaxBufferChars', 'extractOnCompaction', 'extractTimeoutMs'] },
  { key: 'llm', title: 'LLM', keys: ['llmProvider', 'llmBaseUrl', 'llmModel', 'llmApiKeyRef', 'llmTemperature', 'llmMaxTokens'] },
  { key: 'embedding', title: '向量通道', keys: ['embedding', 'embeddingBaseUrl', 'embeddingModel', 'embeddingDim', 'embeddingBatch', 'embeddingApiKeyRef'] },
  { key: 'lifecycle', title: '生命周期与整合', keys: ['decaySweepIntervalMs', 'patrolEnabled', 'patrolHour', 'dormantThreshold', 'expiredThreshold', 'reinforcementBoost', 'accessBoost', 'dedupeCosine', 'mergeCosine', 'consolidateIntervalMs'] },
  { key: 'dashboard', title: '看板', keys: ['dashboard', 'dashboardBasePath', 'clientTab', 'clientTabLabel'] },
  { key: 'debug', title: '调试', keys: ['debug'] },
]);

function fieldTypeOf(value: any) {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  return 'text';
}

function configSections(cfg: any) {
  return CONFIG_GROUPS.map((group: any) => ({
    key: group.key,
    title: group.title,
    fields: group.keys
      .filter((key: any) => Object.prototype.hasOwnProperty.call(cfg || {}, key))
      .map((key: any) => ({
        path: key,
        label: key,
        type: fieldTypeOf(cfg[key]),
        value: cfg[key],
        hint: 'DSH 插件配置项（只读）：如需修改请编辑插件配置后重载。',
      })),
  })).filter((section: any) => section.fields.length > 0);
}

// ── 记忆更新（upstream MemoryHandlerUpdateMixin）──────────────────────

const EDITABLE_FIELDS: readonly any[] = Object.freeze([
  'content', 'structured', 'status', 'type', 'importance', 'topics', 'key_facts',
]);

function readMemoryOr404(conn: any, id: any) {
  const row = conn.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, '记忆不存在');
  return row;
}

/**
 * 应用一次单字段（或结构化）更新。
 * @param {Record<string, any>} conn - DatabaseSync
 * @param {number} memoryId
 * @param {{field:string, value:*, valueScale:string, reason:string}} change
 * @returns {{memoryId:number, changed:string[]}}
 */
function applyMemoryUpdate(conn: any, memoryId: any, change: any) {
  const row = readMemoryOr404(conn, memoryId);
  const meta = metaOf(row);
  const patch: Record<string, any> = {};
  const changed: any = [];
  const now = dbm.nowSec();
  const reason = String(change.reason || '');

  const record = (field: any, oldValue: any, newValue: any) => {
    meta.update_history = appendUpdateHistory(meta, {
      field, oldValue, newValue, reason, timestamp: now,
    });
    changed.push(field);
  };

  const applyScalar = (field: any, rawValue: any) => {
    if (field === 'status') {
      const next = dbStatusForDisplay(rawValue);
      if (!next) throw new HttpError(400, '状态必须是 active、archived 或 deleted');
      if (next !== row.status) {
        patch.status = next;
        record('status', displayStatusOf(row.status), displayStatusOf(next));
      }
      return;
    }
    if (field === 'type') {
      const next = atomTypeFromDocType(rawValue);
      if (!next) throw new HttpError(400, '类型不能为空');
      if (next !== row.atom_type) {
        patch.atom_type = next;
        const ttl = atom.ttlConfigFor(next);
        patch.decay_type = ttl.decayType;
        patch.base_ttl_days = ttl.baseTtl;
        record('type', docTypeOf(row.atom_type), docTypeOf(next));
      }
      return;
    }
    if (field === 'importance') {
      const next = normalizeImportanceUpdate(rawValue, change.valueScale);
      if (Math.abs(next - num(row.importance, 0.5)) > 1e-6) {
        patch.importance = next;
        record('importance', importanceToDisplay(row.importance), importanceToDisplay(next));
      }
      return;
    }
    if (field === 'content') {
      const text = String(rawValue === null || rawValue === undefined ? '' : rawValue).trim();
      if (!text) throw new HttpError(400, '记忆内容不能为空');
      if (text !== row.content) {
        patch.content = text;
        patch.content_tokens = tokenizeForIndex(text);
        record('content', row.content, text);
      }
      return;
    }
    if (field === 'topics' || field === 'key_facts') {
      const next = normalizeEditList(rawValue, field);
      const current = Array.isArray(meta[field]) ? meta[field] : [];
      if (JSON.stringify(current) !== JSON.stringify(next)) {
        meta[field] = next;
        record(field, current.join(' | '), next.join(' | '));
      }
      return;
    }
    throw new HttpError(400, `不支持编辑字段: ${field}`);
  };

  if (change.field === 'structured') {
    const value = change.value;
    if (!isPlainObject(value)) throw new HttpError(400, 'structured value 必须是对象');
    for (const key of ['content', 'status', 'type', 'importance', 'topics', 'key_facts']) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined && value[key] !== null) {
        applyScalar(key, value[key]);
      }
    }
  } else if (change.field) {
    if (!EDITABLE_FIELDS.includes(change.field)) {
      throw new HttpError(400, `不支持编辑字段: ${change.field}`);
    }
    applyScalar(change.field, change.value);
  } else {
    // REST 风格：直接给字段补丁 {content, status, type, importance, topics, key_facts}
    const body = change.patch || {};
    for (const key of ['content', 'status', 'type', 'importance', 'topics', 'key_facts']) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined && body[key] !== null) {
        applyScalar(key, body[key]);
      }
    }
    if (!changed.length && !Object.keys(body).length) {
      throw new HttpError(400, '需要指定 field 和 value');
    }
  }

  if (!changed.length) return { memoryId, changed };
  patch.meta = JSON.stringify(meta);
  dbm.updateMemory(conn, memoryId, patch);
  return { memoryId, changed };
}

// ── 导出 / 导入（upstream memory_handler_io.py 的简化移植）─────────────

function exportableMemory(row: any) {
  const meta = metaOf(row);
  return {
    id: Number(row.id),
    atom_type: row.atom_type,
    memory_type: docTypeOf(row.atom_type),
    content: row.content,
    importance: num(row.importance, 0.5),
    confidence: num(row.confidence, 0.7),
    status: row.status,
    session_id: row.session_id,
    persona_id: row.persona_id,
    scope: row.scope,
    entities: entitiesOf(row),
    topics: Array.isArray(meta.topics) ? meta.topics : [],
    key_facts: Array.isArray(meta.key_facts) ? meta.key_facts : [],
    raw_quote: row.raw_quote,
    created_at: num(row.created_at, 0),
    updated_at: num(row.updated_at, 0),
    metadata: meta,
  };
}

function csvEscape(value: any) {
  const text = String(value === null || value === undefined ? '' : value);
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(items: any) {
  const header: any = ['id', 'memory_type', 'atom_type', 'content', 'importance', 'status', 'session_id', 'created_at'];
  const lines: any = [header.join(',')];
  for (const item of items) {
    lines.push([
      item.id,
      item.memory_type,
      item.atom_type,
      item.content,
      item.importance,
      item.status,
      item.session_id || '',
      fmtTime(item.created_at),
    ].map(csvEscape).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function parseImportRows(content: any, format: any) {
  const text = String(content || '');
  if (!text.trim()) throw new HttpError(400, '导入内容为空');
  if (format === 'csv') {
    // 极简 CSV：只认表头 content/importance/memory_type/atom_type/status
    const lines = text.split(/\r?\n/).filter((line: any) => line.trim());
    if (lines.length < 2) return [];
    const header = lines[0].split(',').map((h: any) => h.trim().replace(/^"|"$/g, ''));
    const rows: any = [];
    for (const line of lines.slice(1)) {
      const cells: any = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            current += '"';
            i += 1;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === ',' && !inQuotes) {
          cells.push(current);
          current = '';
        } else {
          current += ch;
        }
      }
      cells.push(current);
      const row: any = {};
      header.forEach((key: any, index: any) => { row[key] = cells[index]; });
      rows.push(row);
    }
    return rows;
  }
  const parsed = parseJson(text, null);
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObject(parsed) && Array.isArray(parsed.memories)) return parsed.memories;
  throw new HttpError(400, '导入内容必须是记忆数组（或 {memories:[]}）');
}

function normalizeImportRow(raw: any) {
  if (!isPlainObject(raw)) return null;
  const content = String(
    raw.content || raw.text || raw.summary || (raw.metadata && raw.metadata.persona_summary) || '',
  ).trim();
  if (!content) return null;
  const meta = safeJsonDict(raw.metadata);
  const atomType = atomTypeFromDocType(raw.memory_type || raw.atom_type || meta.memory_type) || atom.AtomType.UNKNOWN;
  const status = dbStatusForDisplay(raw.status || meta.status) || atom.AtomStatus.ACTIVE;
  return {
    atom_type: atomType,
    content,
    content_tokens: tokenizeForIndex(content),
    entities: Array.isArray(raw.entities) ? raw.entities : [],
    importance: clamp(num(raw.importance ?? meta.importance, 0.5), 0, 1),
    confidence: clamp(num(raw.confidence ?? meta.confidence, 0.7), 0, 1),
    status,
    session_id: raw.session_id || meta.session_id || null,
    persona_id: raw.persona_id || meta.persona_id || null,
    scope: raw.scope || meta.scope || 'global',
    raw_quote: raw.raw_quote || null,
    event_time: num(raw.event_time, 0) || null,
    created_at: num(raw.created_at ?? meta.create_time, 0) || undefined,
    meta: {
      ...meta,
      topics: Array.isArray(raw.topics) ? raw.topics : (Array.isArray(meta.topics) ? meta.topics : []),
      key_facts: Array.isArray(raw.key_facts) ? raw.key_facts : (Array.isArray(meta.key_facts) ? meta.key_facts : []),
      memory_origin: meta.memory_origin || 'memory_import',
    },
  };
}

// ── 路由实现 ────────────────────────────────────────────────

/**
 * 生成 API handler 集合。每个 handler 签名 (ctx) => data，
 * ctx = { conn, deps, cfg, logger, query, body, params, method }。
 * 抛 HttpError 即映射成对应状态码。
 */
function buildHandlers(): Record<string, (...args: any[]) => any> {
  return {
    // ── 统计 ──
    stats(ctx: any) {
      return statsPayload(ctx.conn, ctx.deps);
    },

    /** 只读诊断：复用当前连接，绝不写入或清理数据库。 */
    diag(ctx: any) {
      return diagModule.buildDiag({ db: ctx.conn, dbPath: ctx.cfg.dbPath, cfg: ctx.cfg }, {
        backupRoot: ctx.query.get('backup_root') || undefined,
        keep: clampInt(ctx.query.get('keep'), 1, 100, 5),
      });
    },

    // ── 记忆列表 ──
    listMemories(ctx: any) {
      const q = ctx.query;
      const page = clampInt(q.get('page'), 1, 1e6, 1);
      const pageSize = clampInt(q.get('page_size'), 1, MAX_PAGE_SIZE, 20);
      const sessionId = optionalText(q.get('session_id'));
      const keyword = String(q.get('keyword') || q.get('q') || '').trim();
      const status = String(q.get('status') || 'all').trim();
      const typeRaw = optionalText(q.get('type'));
      const atomType = typeRaw && typeRaw.toLowerCase() !== 'all' ? atomTypeFromDocType(typeRaw) : null;
      if (typeRaw && typeRaw.toLowerCase() !== 'all' && !atomType) {
        throw new HttpError(400, `不支持的记忆类型: ${typeRaw}`);
      }
      const orderSql = sortSqlFor(q.get('sort'));
      const { rows, total } = queryMemoriesPage(ctx.conn, {
        sessionId,
        keyword,
        status,
        atomType,
        orderSql,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      return {
        items: rows.map(docItem),
        total,
        page,
        page_size: pageSize,
        has_more: (page - 1) * pageSize + rows.length < total,
        filters: { session_id: sessionId, keyword, status, type: atomType },
        sort: String(q.get('sort') || 'created_desc'),
      };
    },

    // ── 记忆详情（两种入参：/memories/:id 与 /memories/detail?memory_id=）──
    memoryDetail(ctx: any) {
      const id = resolveMemoryId(ctx);
      const row = readMemoryOr404(ctx.conn, id);
      const meta = docMetadata(row);
      const sourceIds = parseJson(row.source_turns, []);
      let sourceMessages: any = [];
      if (Array.isArray(sourceIds) && sourceIds.length) {
        const ids = sourceIds.map((v: any) => Number(v)).filter((n: any) => Number.isFinite(n)).slice(0, 200);
        if (ids.length) {
          sourceMessages = ctx.conn.prepare(
            `SELECT id, session_id, role, content, sender_id, sender_name, timestamp
               FROM messages WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY timestamp ASC, id ASC`,
          ).all(...ids);
        }
      }
      const snapshot = buildSubgraphSnapshot(ctx.conn, [id], { limitEntries: 20, limitNodes: 20, limitEdges: 30 });
      return {
        memory_id: id,
        doc_id: String(id),
        text: row.content || '',
        summary: meta.canonical_summary || meta.persona_summary || row.content || '',
        created_at: fmtTime(row.created_at),
        updated_at: fmtTime(row.updated_at),
        metadata: meta,
        memory_type: meta.memory_type,
        importance: num(row.importance, 0.5),
        importance_scale: 'stored',
        status: meta.status,
        atom_status: row.status,
        session_id: row.session_id || null,
        persona_id: row.persona_id || null,
        scope: row.scope || 'global',
        key_facts: meta.key_facts,
        topics: meta.topics,
        create_time: num(row.created_at, 0),
        last_access_time: num(row.last_accessed_at, 0) || null,
        update_history: meta.update_history,
        raw_quote: row.raw_quote || '',
        source_messages: sourceMessages,
        consolidated_from: meta.consolidated_from,
        consolidated_at: meta.consolidated_at || null,
        graph_context: snapshot.nodes.length
          ? { nodes: snapshot.nodes, edges: snapshot.edges, entries: snapshot.entries }
          : null,
      };
    },

    // ── 更新 ──
    updateMemory(ctx: any) {
      const body = ctx.body || {};
      const id = resolveMemoryId(ctx, body);
      const change: any = {
        field: body.field ? String(body.field).trim() : '',
        value: body.value,
        valueScale: body.value_scale,
        reason: body.reason,
        patch: body,
      };
      const result = applyMemoryUpdate(ctx.conn, id, change);
      return {
        memory_id: result.memoryId,
        new_memory_id: result.memoryId, // 就地更新，ID 不变（上游会物理替换，这里不重建）
        updated_fields: result.changed,
        changed: result.changed.length > 0,
        message: result.changed.length ? '记忆已更新' : '没有需要更新的字段',
      };
    },

    // ── 删除 ──
    deleteMemory(ctx: any) {
      const id = resolveMemoryId(ctx);
      readMemoryOr404(ctx.conn, id);
      removeMemories(ctx.conn, [id]);
      return { deleted_count: 1, deleted_ids: [id], failed_count: 0, failed_ids: [] as any[], message: '记忆已删除' };
    },

    batchDelete(ctx: any) {
      const ids = Array.isArray(ctx.body.memory_ids) ? ctx.body.memory_ids : null;
      if (!ids || !ids.length) throw new HttpError(400, '需要提供记忆 ID 列表');
      const { deleted, failedIds } = removeMemories(ctx.conn, ids);
      return {
        deleted_count: deleted,
        deleted_ids: ids.filter((v: any) => !failedIds.includes(v)),
        failed_count: failedIds.length,
        failed_ids: failedIds,
        message: `已删除 ${deleted} 条记忆`,
      };
    },

    batchUpdate(ctx: any) {
      const body = ctx.body || {};
      const ids = Array.isArray(body.memory_ids) ? body.memory_ids : null;
      if (!ids || !ids.length) throw new HttpError(400, '需要提供记忆 ID 列表');
      const field = String(body.field || '').trim();
      if (!field) throw new HttpError(400, '需要指定 field 和 value');
      if (!['status', 'type', 'importance'].includes(field)) {
        throw new HttpError(400, `批量更新不支持字段: ${field}`);
      }
      let updated = 0;
      const failedIds: any = [];
      for (const rawId of ids) {
        const id = Number(rawId);
        try {
          if (!Number.isFinite(id)) throw new Error('bad id');
          applyMemoryUpdate(ctx.conn, id, { field, value: body.value, valueScale: body.value_scale, reason: body.reason });
          updated += 1;
        } catch {
          failedIds.push(rawId);
        }
      }
      return {
        updated_count: updated,
        failed_count: failedIds.length,
        failed_ids: failedIds,
        message: `已更新 ${updated} 条记忆`,
      };
    },

    exportMemories(ctx: any) {
      const body = ctx.body || {};
      const format = String(body.format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
      const ids = Array.isArray(body.memory_ids) ? body.memory_ids.map(Number).filter(Number.isFinite) : [];
      const rows = ids.length
        ? ctx.conn.prepare(`SELECT * FROM memories WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`).all(...ids)
        : ctx.conn.prepare('SELECT * FROM memories ORDER BY id ASC').all();
      const items = rows.map((row: any) => exportableMemory(dbm.hydrate(row)));
      const stamp = fmtTime(dbm.nowSec()).replace(/[-: ]/g, '').slice(0, 14);
      if (format === 'csv') {
        return {
          content: toCsv(items),
          filename: `livingmemory-export-${stamp}.csv`,
          mime_type: 'text/csv; charset=utf-8',
          memory_count: items.length,
          format,
        };
      }
      return {
        content: JSON.stringify({ version: 1, exported_at: dbm.nowSec(), memories: items }, null, 2),
        filename: `livingmemory-export-${stamp}.json`,
        mime_type: 'application/json; charset=utf-8',
        memory_count: items.length,
        format,
      };
    },

    importMemories(ctx: any) {
      const body = ctx.body || {};
      const format = String(body.format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
      const dryRun = Boolean(body.dry_run);
      const strategy = String(body.duplicate_strategy || 'skip').toLowerCase() === 'allow' ? 'allow' : 'skip';
      const rawRows = parseImportRows(body.content, format);

      let valid = 0;
      let invalid = 0;
      let duplicate = 0;
      let planned = 0;
      let summaryRequired = 0;
      const candidates: any = [];
      const existing = new Set(
        ctx.conn.prepare('SELECT content FROM memories').all().map((row: any) => String(row.content || '').trim()),
      );
      for (const raw of rawRows) {
        const normalized = normalizeImportRow(raw);
        if (!normalized) {
          invalid += 1;
          continue;
        }
        valid += 1;
        const key = normalized.content.trim();
        if (existing.has(key)) {
          duplicate += 1;
          if (strategy === 'skip') continue;
        }
        candidates.push(normalized);
        planned += 1;
        // 缺结构化摘要（topics/key_facts 都为空）的条目，导入后仍需 LLM 重新总结
        const keyFacts = Array.isArray(normalized.meta.key_facts) ? normalized.meta.key_facts : [];
        const topics = Array.isArray(normalized.meta.topics) ? normalized.meta.topics : [];
        if (!keyFacts.length && !topics.length) summaryRequired += 1;
      }

      if (dryRun) {
        return {
          preview: true,
          valid_count: valid,
          planned_import_count: planned,
          duplicate_count: duplicate,
          invalid_count: invalid,
          summary_required_count: summaryRequired,
          duplicate_strategy: strategy,
        };
      }

      let imported = 0;
      let failed = 0;
      const failedItems: any = [];
      for (const item of candidates) {
        try {
          dbm.insertMemory(ctx.conn, item);
          imported += 1;
        } catch (err: any) {
          failed += 1;
          failedItems.push({ content: item.content.slice(0, 80), error: String(err && err.message) });
        }
      }
      return {
        preview: false,
        imported_count: imported,
        skipped_duplicate_count: duplicate,
        failed_count: failed,
        failed_items: failedItems,
        invalid_count: invalid,
        message: `导入 ${imported} 条，跳过重复 ${duplicate} 条，失败 ${failed} 条`,
      };
    },

    /**
     * 记忆重总结（移植 upstream memory_handler.resummarize_memory）：
     * 逐条交给 src/extract.js 的 resummarizeMemory（LLM 依据原文重写这条记忆），
     * 单条失败不影响其它条目，整体仍返回 200 + 明细。
     */
    async resummarize(ctx: any) {
      const fn = resolveResummarizeFn(ctx.deps);
      if (typeof fn !== 'function') {
        throw new HttpError(
          501,
          '重新总结依赖 src/extract.js 导出的 resummarizeMemory（LLM 重写单条记忆），当前构建没有该能力。',
        );
      }
      const ids = collectMemoryIds(ctx);
      if (!ids.length) throw new HttpError(400, '需要提供 id、ids 或 memory_id');
      const capped = ids.slice(0, MAX_RESUMMARIZE_BATCH);
      const pluginCtx = ctx.pluginCtx || null;   // 仅保留给需要 logger 的分支；**不要**从这里读服务
      // 只从 deps 取 credentials：插件根作用域没有 inject 'credentials'，
      // 直接读 pluginCtx.credentials 会抛 "cannot get property ... without inject"（cordis 4 硬约束）。
      const credentials = (ctx.deps && ctx.deps.credentials !== undefined && ctx.deps.credentials !== null)
        ? ctx.deps.credentials
        : null;
      const llm = ctx.deps ? ctx.deps.llm : undefined;

      const items: any = [];
      let updated = 0;
      let failed = 0;
      for (const memoryId of capped) {
        try {
          const result = await fn({
            db: ctx.conn,
            memoryId,
            cfg: ctx.cfg,
            logger: ctx.logger,
            credentials,
            llm,
          });
          const ok = !(result && result.ok === false);
          const changed = Boolean(result && result.changed);
          const nextId = result && Number.isFinite(Number(result.id)) ? Number(result.id) : memoryId;
          if (ok) updated += 1;
          else failed += 1;
          const item: Record<string, any> = { id: memoryId, ok, changed };
          if (ok) {
            if (nextId !== memoryId) item.new_id = nextId;
            if (result && typeof result.memory === 'string') item.memory = result.memory;
          } else {
            item.error = String((result && result.error) || '重新总结失败');
          }
          items.push(item);
        } catch (err: any) {
          failed += 1;
          items.push({
            id: memoryId,
            ok: false,
            changed: false,
            error: String((err && err.message) || err),
          });
        }
      }

      return {
        items,
        updated,
        failed,
        requested: ids.length,
        processed: capped.length,
        limit: MAX_RESUMMARIZE_BATCH,
        truncated: ids.length > capped.length,
      };
    },

    // ── 召回测试 ──
    async recall(ctx: any) {
      const isPost = ctx.method === 'POST';
      const src = isPost ? (ctx.body || {}) : Object.fromEntries(ctx.query.entries());
      const query = String(src.query || src.q || '').trim();
      if (!query) throw new HttpError(400, '查询内容不能为空');
      const k = clampInt(src.k, 1, 50, 5);
      const sessionId = optionalText(src.session_id);
      return recallSearch(ctx.conn, ctx.deps, { query, k, sessionId });
    },

    // ── 图谱 ──
    async graph(ctx: any) {
      const q = ctx.query;
      const limitMemories = clampInt(q.get('limit_memories') ?? q.get('limit'), 1, 300, 12);
      const limits: any = {
        limitEntries: clampInt(q.get('limit_entries'), 1, 200, 36),
        limitNodes: clampInt(q.get('limit_nodes'), 1, 200, 48),
        limitEdges: clampInt(q.get('limit_edges'), 1, 400, 72),
      };
      const sessionId = optionalText(q.get('session_id'));
      const query = String(q.get('q') || q.get('query') || '').trim();

      // GET api/graph?q= 等价于 POST api/graph/query（PPR 排序的语义检索）
      if (query) {
        return graphQueryPayload(ctx, { query, sessionId, limits, limitMemories });
      }

      const fullGraph = ['1', 'true', 'yes', 'on'].includes(String(q.get('full_graph') || '').toLowerCase());
      let snapshot: any;
      if (fullGraph) {
        // 真·全量：不受种子记忆限制，直接取整张图（上限可用 query 覆盖）
        snapshot = buildFullGraphSnapshot(ctx.conn, {
          limitNodes: clampInt(q.get('limit_nodes'), 1, 6000, 3000),
          limitEdges: clampInt(q.get('limit_edges'), 1, 40000, 12000),
          limitMemories: clampInt(q.get('limit_memories') ?? q.get('limit'), 1, 5000, 1000),
        });
      } else {
        const seeds = pickSeedMemoryIds(ctx.conn, { sessionId, limit: limitMemories });
        snapshot = buildSubgraphSnapshot(ctx.conn, seeds, limits);
      }
      return buildGraphViewPayload(snapshot, graphCounts(ctx.conn), {
        enabled: true,
        mode: 'overview',
        ranking: 'none',
        filters: { session_id: sessionId, full_graph: fullGraph, ...limits, limit_memories: limitMemories },
      });
    },

    async graphQuery(ctx: any) {
      const body = ctx.body || {};
      const query = String(body.query || '').trim();
      const sessionId = optionalText(body.session_id);
      const limits: any = {
        limitEntries: clampInt(body.limit_entries, 1, 200, 40),
        limitNodes: clampInt(body.limit_nodes, 1, 200, 56),
        limitEdges: clampInt(body.limit_edges, 1, 400, 96),
      };
      const limitMemories = clampInt(body.limit_memories, 1, 300, 10);
      const filters: any = { session_id: sessionId, ...limits, limit_memories: limitMemories };
      const graphStats = graphCounts(ctx.conn);

      if (body.memory_id !== undefined && body.memory_id !== null && body.memory_id !== '') {
        const memoryId = Number(body.memory_id);
        if (!Number.isFinite(memoryId)) throw new HttpError(400, 'memory_id 必须是整数');
        const snapshot = buildSubgraphSnapshot(ctx.conn, [memoryId], limits);
        return buildGraphViewPayload(snapshot, graphStats, {
          enabled: true,
          mode: 'memory_focus',
          memoryId,
          ranking: 'none',
          filters,
        });
      }

      if (!query) {
        const seeds = pickSeedMemoryIds(ctx.conn, { sessionId, limit: limitMemories });
        const snapshot = buildSubgraphSnapshot(ctx.conn, seeds, limits);
        return buildGraphViewPayload(snapshot, graphStats, {
          enabled: true,
          mode: 'overview',
          ranking: 'none',
          filters,
        });
      }

      return graphQueryPayload(ctx, { query, sessionId, limits, limitMemories });
    },

    graphEntry(ctx: any) {
      const id = Number(ctx.params[0]);
      if (!Number.isFinite(id)) throw new HttpError(400, 'entry id 必须是整数');
      const row = ctx.conn.prepare('SELECT * FROM graph_entries WHERE id = ?').get(id);
      if (!row) throw new HttpError(404, '图谱条目不存在');
      const links = ctx.conn.prepare('SELECT node_id FROM graph_entry_nodes WHERE entry_id = ?').all(id)
        .map((r: any) => Number(r.node_id));
      const nodes = links.length
        ? ctx.conn.prepare(`SELECT * FROM graph_nodes WHERE id IN (${links.map(() => '?').join(',')})`).all(...links)
          .map((node: any) => ({
            id: Number(node.id),
            key: node.node_key,
            type: node.node_type,
            label: node.node_value,
            canonical_value: node.canonical_value,
            metadata: safeJsonDict(node.metadata),
          }))
        : [];
      const edgeRow = row.edge_id === null || row.edge_id === undefined
        ? null
        : ctx.conn.prepare('SELECT * FROM graph_edges WHERE id = ?').get(row.edge_id);
      const memoryRow = ctx.conn.prepare('SELECT * FROM memories WHERE id = ?').get(Number(row.source_memory_id));
      return {
        entry: {
          id: Number(row.id),
          key: row.entry_key,
          memory_id: Number(row.source_memory_id),
          entry_type: row.entry_type,
          relation_type: row.relation_type,
          content: row.content,
          metadata: safeJsonDict(row.metadata),
          session_id: row.session_id,
          persona_id: row.persona_id,
          edge_id: row.edge_id === null || row.edge_id === undefined ? null : Number(row.edge_id),
          node_ids: links,
          created_at: row.created_at,
          updated_at: row.updated_at,
        },
        nodes,
        edge: edgeRow
          ? {
            id: Number(edgeRow.id),
            key: edgeRow.edge_key,
            source: Number(edgeRow.source_node_id),
            target: Number(edgeRow.target_node_id),
            relation_type: edgeRow.relation_type,
            memory_id: Number(edgeRow.source_memory_id),
            weight: Number(edgeRow.weight) || 0,
            confidence: Number(edgeRow.confidence) || 0,
            status: edgeRow.status,
            metadata: safeJsonDict(edgeRow.metadata),
          }
          : null,
        memory: memoryRow
          ? {
            memory_id: Number(memoryRow.id),
            summary: metaOf(memoryRow).canonical_summary || memoryRow.content || '',
            status: displayStatusOf(memoryRow.status),
            importance: num(memoryRow.importance, 0),
            session_id: memoryRow.session_id || null,
          }
          : null,
      };
    },

    // ── 提示词 ──
    listPrompts(ctx: any) {
      const overrides = promptsOverrideMap(ctx.conn);
      return {
        prompts: promptCatalogList().map((entry: any) => promptEntry(entry, overrides)),
        categories: promptCategoriesList(),
      };
    },

    promptDetail(ctx: any) {
      const id = String(ctx.query.get('id') || (ctx.params && ctx.params[0]) || '').trim();
      if (!id) throw new HttpError(400, '缺少参数: id');
      const entry = findPromptEntry(id);
      if (!entry) throw new HttpError(404, `未知提示词: ${id}`);
      const overrides = promptsOverrideMap(ctx.conn);
      return {
        ...promptEntry(entry, overrides),
        content: promptContent(ctx.conn, id),
        default_content: defaultPromptContent(id),
      };
    },

    promptDefault(ctx: any) {
      const id = String(ctx.query.get('id') || '').trim();
      if (!id) throw new HttpError(400, '缺少参数: id');
      const entry = findPromptEntry(id);
      if (!entry) throw new HttpError(404, `未知提示词: ${id}`);
      return { id, content: defaultPromptContent(id) };
    },

    savePrompt(ctx: any) {
      const body = ctx.body || {};
      const id = String(body.id || '').trim();
      if (!id) throw new HttpError(400, '缺少参数: id');
      const entry = findPromptEntry(id);
      if (!entry) throw new HttpError(404, `未知提示词: ${id}`);
      const reset = body.reset === true || body.content === null || body.content === undefined || body.content === '';
      const overrides = promptsOverrideMap(ctx.conn);
      if (reset) {
        delete overrides[id];
        savePromptsOverrideMap(ctx.conn, overrides);
        return { id, content: defaultPromptContent(id), is_custom: false, message: '提示词已恢复为默认值' };
      }
      const content = String(body.content);
      if (content.length > MAX_BODY_BYTES) throw new HttpError(413, '提示词内容过长');
      overrides[id] = content;
      savePromptsOverrideMap(ctx.conn, overrides);
      return { id, content, is_custom: true, message: '提示词已保存' };
    },

    // ── 整合 / 备份 / 配置 ──
    consolidationStatus(ctx: any) {
      return consolidationStatus(ctx.conn, ctx.cfg);
    },

    runConsolidation(ctx: any) {
      return runConsolidationNow(connOf(ctx.deps), ctx.cfg, ctx.logger);
    },

    backupStatus(ctx: any) {
      return backupStatus(ctx.deps);
    },

    backups(ctx: any) {
      const status = backupStatus(ctx.deps);
      return { backups: status.backups, total: status.total };
    },

    config(ctx: any) {
      return { sections: configSections(ctx.cfg), readonly: true };
    },

    updateConfig() {
      throw new HttpError(
        501,
        'DSH 无配置中心，请改 profile 的 cordis.patch.yml 后重启（看板不支持在线改配置）。',
      );
    },
  };
}

function resolveMemoryId(ctx: any, body: any = null) {
  const fromParams = ctx.params && ctx.params.length ? Number(ctx.params[0]) : null;
  if (Number.isFinite(fromParams)) return fromParams;
  const candidates: any = [
    ctx.query && ctx.query.get('memory_id'),
    ctx.query && ctx.query.get('id'),
    body && body.memory_id,
    body && body.id,
  ];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === '') continue;
    const value = Number(candidate);
    if (Number.isFinite(value)) return value;
  }
  throw new HttpError(400, 'memory_id 必须是整数');
}

/**
 * 收集批量接口的记忆 ID 列表：body `{id}` / `{ids:[...]}` / `{memory_id}`（也支持 query 上的
 * `id`、`ids`（逗号分隔）、`memory_id`）。去重保序，非法值丢弃。
 * @returns {number[]}
 */
function collectMemoryIds(ctx: any) {
  const body = (ctx && ctx.body) || {};
  const query = (ctx && ctx.query) || null;
  const raw: any = [];
  const push = (value: any) => {
    if (value === null || value === undefined || value === '') return;
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    if (typeof value === 'string' && value.includes(',')) {
      for (const part of value.split(',')) push(part);
      return;
    }
    raw.push(value);
  };
  push(body.ids);
  push(body.id);
  push(body.memory_id);
  if (query) {
    push(query.get('ids'));
    push(query.get('id'));
    push(query.get('memory_id'));
  }
  const out: any = [];
  for (const item of raw) {
    const id = Number(item);
    if (!Number.isFinite(id) || id <= 0) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** 删除记忆 + 清理它名下的图谱派生数据（graph_entries 没有 FK 指向 memories）。 */
function removeMemories(conn: any, rawIds: any) {
  let deleted = 0;
  const failedIds: any = [];
  for (const rawId of rawIds) {
    const id = Number(rawId);
    if (!Number.isFinite(id)) {
      failedIds.push(rawId);
      continue;
    }
    try {
      const entryIds = conn.prepare('SELECT id FROM graph_entries WHERE source_memory_id = ?').all(id)
        .map((row: any) => Number(row.id));
      if (entryIds.length) {
        const marks = entryIds.map(() => '?').join(',');
        conn.prepare(`DELETE FROM graph_entry_nodes WHERE entry_id IN (${marks})`).run(...entryIds);
        conn.prepare(`DELETE FROM graph_entries WHERE id IN (${marks})`).run(...entryIds);
      }
      conn.prepare('DELETE FROM graph_edges WHERE source_memory_id = ?').run(id);
      dbm.deleteMemory(conn, id);
      deleted += 1;
    } catch {
      failedIds.push(rawId);
    }
  }
  return { deleted, failedIds };
}

// ── 路由表（method + 段匹配，字面段优先于 :param）────────────────────

const ROUTE_TABLE: any = [
  // stats
  { method: 'GET', segs: ['stats'], key: 'stats' },
  { method: 'GET', segs: ['diag'], key: 'diag' },
  // memories
  { method: 'GET', segs: ['memories'], key: 'listMemories' },
  { method: 'GET', segs: ['memories', 'detail'], key: 'memoryDetail' },
  { method: 'POST', segs: ['memories', 'update'], key: 'updateMemory' },
  { method: 'POST', segs: ['memories', 'batch-delete'], key: 'batchDelete' },
  { method: 'POST', segs: ['memories', 'batch-update'], key: 'batchUpdate' },
  { method: 'POST', segs: ['memories', 'export'], key: 'exportMemories' },
  { method: 'POST', segs: ['memories', 'import'], key: 'importMemories' },
  { method: 'POST', segs: ['memories', 'resummarize'], key: 'resummarize' },
  { method: 'GET', segs: ['memories', ':id'], key: 'memoryDetail' },
  { method: 'POST', segs: ['memories', ':id'], key: 'updateMemory' },
  { method: 'PATCH', segs: ['memories', ':id'], key: 'updateMemory' },
  { method: 'DELETE', segs: ['memories', ':id'], key: 'deleteMemory' },
  // recall
  { method: 'GET', segs: ['recall'], key: 'recall' },
  { method: 'POST', segs: ['recall'], key: 'recall' },
  { method: 'POST', segs: ['recall', 'test'], key: 'recall' },
  { method: 'GET', segs: ['recall', 'test'], key: 'recall' },
  // graph
  { method: 'GET', segs: ['graph'], key: 'graph' },
  { method: 'GET', segs: ['graph', 'overview'], key: 'graph' },
  { method: 'POST', segs: ['graph', 'query'], key: 'graphQuery' },
  { method: 'GET', segs: ['graph', 'entry', ':id'], key: 'graphEntry' },
  // prompts
  { method: 'GET', segs: ['prompts'], key: 'listPrompts' },
  { method: 'POST', segs: ['prompts'], key: 'savePrompt' },
  { method: 'POST', segs: ['prompts', 'update'], key: 'savePrompt' },
  { method: 'POST', segs: ['prompts', 'reset'], key: 'savePrompt' },
  { method: 'GET', segs: ['prompts', 'detail'], key: 'promptDetail' },
  { method: 'GET', segs: ['prompts', 'default'], key: 'promptDefault' },
  { method: 'GET', segs: ['prompts', ':id'], key: 'promptDetail' },
  // consolidation / backup / config
  { method: 'GET', segs: ['consolidation', 'status'], key: 'consolidationStatus' },
  { method: 'POST', segs: ['consolidation', 'run'], key: 'runConsolidation' },
  { method: 'GET', segs: ['backup', 'status'], key: 'backupStatus' },
  { method: 'GET', segs: ['backups'], key: 'backups' },
  { method: 'GET', segs: ['config'], key: 'config' },
  { method: 'POST', segs: ['config', 'update'], key: 'updateConfig' },
];

function matchRoute(method: any, segs: any) {
  const allowed: any = [];
  for (const route of ROUTE_TABLE) {
    if (route.segs.length !== segs.length) continue;
    const params: any = [];
    let ok = true;
    for (let i = 0; i < route.segs.length; i += 1) {
      const pattern = route.segs[i];
      if (pattern.startsWith(':')) {
        params.push(segs[i]);
        continue;
      }
      if (pattern !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (route.method !== method) {
      allowed.push(route.method);
      continue;
    }
    return { route, params };
  }
  return { allowed };
}

// ── 主分发 ──────────────────────────────────────────────────

function splitUrl(req: any) {
  // 注意：这里刻意不解码、不做 URL 规范化，保留原始路径用于目录穿越检查
  const raw = String(req.url || '/');
  const queryIndex = raw.indexOf('?');
  const rawPath = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? '' : raw.slice(queryIndex + 1);
  let query: any;
  try {
    query = new URLSearchParams(rawQuery);
  } catch {
    query = new URLSearchParams('');
  }
  return { rawPath, query };
}

function createRouteHandler(deps: any, basePath: any, pluginCtx: any) {
  const handlers = buildHandlers();
  const logger = deps.logger || (pluginCtx && pluginCtx.logger) || (deps.ctx && deps.ctx.logger) || null;

  const respond = async (req: any, res: any, { rawPath, query }: any) => {
    // 1) 前缀检查（大小写不敏感地容错尾斜杠）
    const pathOnly = rawPath.replace(/\/+$/, '');
    let rest = '';
    if (pathOnly === basePath) {
      rest = '';
    } else if (rawPath.startsWith(`${basePath}/`)) {
      rest = rawPath.slice(basePath.length);
    } else {
      sendFail(res, 404, '未找到看板资源');
      return;
    }

    // 2) API 分流
    if (rest === API_SEGMENT || rest.startsWith(`${API_SEGMENT}/`)) {
      const apiPath = rest.slice(API_SEGMENT.length) || '/';
      const segs = apiPath.split('/').filter(Boolean).map((seg: any) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          throw new HttpError(400, '路径编码非法');
        }
      });
      const method = String(req.method || 'GET').toUpperCase();

      // OPTIONS：给前端留个 CORS/PATCH 预检的口子
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          allow: 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type',
        });
        res.end();
        return;
      }

      const { route, params, allowed } = matchRoute(method, segs);
      if (!route) {
        if (allowed && allowed.length) {
          res.writeHead(405, { allow: [...new Set(allowed)].join(', '), 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: `方法不被支持: ${method}` }));
          return;
        }
        sendFail(res, 404, `未知接口: ${apiPath}`);
        return;
      }

      const handler = handlers[route.key];
      if (typeof handler !== 'function') {
        sendFail(res, 501, `接口未实现: ${apiPath}`);
        return;
      }
      const body = method === 'GET' || method === 'HEAD' ? {} : await readJsonBody(req);
      const data = await handler({
        conn: connOf(deps),
        deps,
        cfg: deps.cfg || {},
        logger,
        pluginCtx, // 插件上下文：resummarize 取 credentials 用
        query,
        body,
        params,
        method,
      });
      sendOk(res, data);
      return;
    }

    // 3) 静态资产
    await serveStatic(req, res, rest);
  };

  return (req: any, res: any) => {
    // handler 不允许把异常抛回 webServer：这里兜住一切。
    // 返回值是 Promise<void>（宿主两种签名都接受），也便于测试 await 完整响应。
    const task = Promise.resolve().then(() => respond(req, res, splitUrl(req)));
    return task.catch((err: any) => {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof HttpError ? err.message : `内部错误: ${(err && err.message) || err}`;
        if (!(err instanceof HttpError) && logger && typeof logger.warn === 'function') {
          logger.warn(`[dsh-livingmemory-next] dashboard 请求失败 ${req && req.url}: ${message}`);
        }
        if (res.headersSent) {
          try {
            res.end();
          } catch {
            /* 连接已断，忽略 */
          }
          return;
        }
        try {
          sendFail(res, status, message);
        } catch {
          /* 响应已不可写，忽略 */
        }
      });
  };
}

/**
 * 注册看板的静态资产与 JSON API 路由。
 *
 * @param {Record<string, any>} webServer - DSH 宿主服务（ctx.get('webServer')），可为 undefined
 * @param {Record<string, any>} ctx - DSH 插件上下文（用于日志；可为 null）
 * @param {{db: any, cfg: Record<string, any>, logger?: Record<string, any>}} deps
 * @returns {(() => void) & {dispose: () => void}} 幂等的 dispose()（调用后注销路由）
 */
function registerRoutes(webServer: any, ctx: any, deps: any) {
  const cfg = (deps && deps.cfg) || {};
  const logger = (deps && deps.logger) || (ctx && ctx.logger) || null;
  const rawBase = cfg.dashboardBasePath || '/livingmemory';
  const basePath = `/${String(rawBase).replace(/^\/+|\/+$/g, '')}`;

  let dispose: any = () => {};
  dispose.dispose = dispose;

  if (!webServer || typeof webServer.register !== 'function') {
    if (logger && typeof logger.info === 'function') {
      logger.info('[dsh-livingmemory-next] 宿主未提供 webServer，看板 HTTP 路由跳过注册');
    }
    return dispose;
  }

  if (cfg.dashboard === false) {
    if (logger && typeof logger.info === 'function') {
      logger.info('[dsh-livingmemory-next] cfg.dashboard=false，跳过看板路由注册');
    }
    return dispose;
  }

  // 幂等：同一 webServer + 同一 basePath 重复调用时直接复用已有注册
  const existing = REGISTRY.get(webServer);
  if (existing && existing.basePath === basePath) return existing.dispose;
  if (existing && typeof existing.dispose === 'function') {
    try {
      existing.dispose();
    } catch {
      /* 旧注册已失效，忽略 */
    }
    REGISTRY.delete(webServer);
  }

  const handler = createRouteHandler({ ...deps, cfg, logger }, basePath, ctx);
  const stops: any = [];
  const register = (route: any) => {
    try {
      const stop = webServer.register(route);
      if (typeof stop === 'function') stops.push(stop);
      return true;
    } catch (err: any) {
      // 路由冲突（例如别的插件已占用同前缀）不应打断插件启动
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[dsh-livingmemory-next] 注册看板路由失败 ${route.path}: ${(err && err.message) || err}`);
      }
      return false;
    }
  };

  let registered = false;
  /*
   * 只注册一条 prefix 路由：webServer 的 prefix 语义是「p 与 p/<任意> 都命中」，
   * 因此 {basePath}、{basePath}/、{basePath}/assets/x.js、{basePath}/api/stats
   * 全部由同一个 handler 内部分流（静态 vs JSON API）。
   * 单条注册也天然满足「重复 registerRoutes 不重复注册」的幂等要求。
   */
  registered = register({ kind: 'prefix', path: basePath, handler });
  if (!registered) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[dsh-livingmemory-next] 看板路由整体注册失败（basePath=${basePath}）`);
    }
    return dispose;
  }

  dispose = () => {
    while (stops.length) {
      const stop = stops.pop();
      try {
        stop();
      } catch {
        /* dispose 期间忽略 */
      }
    }
    if (REGISTRY.get(webServer) && REGISTRY.get(webServer).basePath === basePath) {
      REGISTRY.delete(webServer);
    }
  };
  dispose.dispose = dispose;
  REGISTRY.set(webServer, { basePath, dispose });

  if (logger && typeof logger.info === 'function') {
    logger.info(`[dsh-livingmemory-next] 看板已挂载：${basePath}/ （静态 web/ + JSON API ${basePath}/api/*）`);
  }
  return dispose;
}

module.exports = {
  registerRoutes,
  /** 看板提示词覆盖在 meta 表里的键（抽取/注入链路接入自定义模板时读它）。 */
  META_PROMPTS_KEY,
  // 便于测试/复用（不是稳定的公开 API）
  WEB_ROOT,
  MAX_BODY_BYTES,
  buildGraphViewPayload,
  buildSubgraphSnapshot,
  resolveWebPath,
  recallSearch,
  statsPayload,
};
