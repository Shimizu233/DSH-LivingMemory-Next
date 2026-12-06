'use strict';
/**
 * 从**会话日志**里读最后一次 `request/header`，用来补上 `session-not-in-store` 的缺口。
 *
 * 背景（2026-11-26）：
 * - `session/event` 只派发新事件，历史不重放 → 重启补跑时实时路由表是空的；
 * - 回落 `session.requestHeader()` 也拿不到，因为**会话没被 restore 进内存 store**
 *   （诊断日志 `llm-route-miss reason=session-not-in-store` 就是这一条）；
 * - 但日志文件里一直有 `request/header`（每个请求前都会写一条），所以直接从磁盘读。
 *
 * 日志是分帧 zstd（`session.v4.jsonl.zstd` 里串了很多帧），`zlib.zstdDecompressSync`
 * 一次只解一帧，所以要按帧魔数切开逐帧解。为了快，**从最后一帧往前扫**，
 * 命中即停（通常 1~2 帧就够）。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { SESSION_MODE_COMMAND, normalizeSessionMode } = require('./session-mode');

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const LOG_NAME = /^session.*\.jsonl\.zstd$/;

/** 默认会话根目录：`~/.dsh/sessions`（DSH 的默认 DSH_HOME 布局）。 */
function defaultSessionsRoot() {
  const dshHome = String(process.env.DSH_HOME || '').trim();
  if (dshHome) return path.resolve(dshHome, 'sessions');
  return path.join(os.homedir(), '.dsh', 'sessions');
}

/**
 * 在 `<root>/<group>/<sid>/` 里找到该会话的日志文件。
 * @returns {string|null}
 */
function findSessionLog(root: any, sid: any) {
  const id = String(sid || '');
  if (!id) return null;
  let groups: any;
  try {
    groups = fs.readdirSync(root, { withFileTypes: true }).filter((d: any) => d.isDirectory());
  } catch {
    return null;
  }
  for (const g of groups) {
    const dir = path.join(root, g.name, id);
    let names: any;
    try { names = fs.readdirSync(dir); } catch { continue; }
    // 优先 v4（新版正式件），否则退回任意 session*.jsonl.zstd
    const v4 = names.find((n: any) => n === 'session.v4.jsonl.zstd');
    const any = v4 || names.find((n: any) => LOG_NAME.test(n));
    if (any) return path.join(dir, any);
  }
  return null;
}

/** 返回文件里每个 zstd 帧的起始偏移。 */
function frameOffsets(buf: any) {
  const out: any = [];
  let i = buf.indexOf(ZSTD_MAGIC);
  while (i >= 0) {
    out.push(i);
    i = buf.indexOf(ZSTD_MAGIC, i + 4);
  }
  return out;
}

/**
 * 扫日志找最后一条 request/header。
 * @returns {{provider:string, model:string}|null}
 */
function readLastRequestHeaderFromFile(file: any) {
  let buf: any;
  try { buf = fs.readFileSync(file); } catch { return null; }
  const offsets = frameOffsets(buf);
  if (!offsets.length) return null;

  // 从后往前：后写的帧里更可能有较新的 header
  for (let k = offsets.length - 1; k >= 0; k -= 1) {
    const start = offsets[k];
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
    let text: any;
    try { text = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8'); } catch { continue; }
    if (!text.includes('request/header')) continue;
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.trim() || !line.includes('request/header')) continue;
      let ev: any;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type !== 'request/header') continue;
      const cfg = ev.data?.header?.config;
      if (cfg && cfg.provider && cfg.model) {
        return { provider: String(cfg.provider), model: String(cfg.model) };
      }
    }
  }
  return null;
}

/**
 * 对外入口：给定会话 id，从磁盘日志读它最后使用的 provider/model。
 * @param {string} sid
 * @param {{root?:string}} [opts] - root 省略时用 defaultSessionsRoot()
 * @returns {{provider:string, model:string}|null}
 */
function readLastRequestHeader(sid: string, opts: { root?: string } = {}) {
  const root = opts.root || defaultSessionsRoot();
  const file = findSessionLog(root, sid);
  if (!file) return null;
  return readLastRequestHeaderFromFile(file);
}

/** 从单个日志文件读最后一次显式记忆模式；状态查询和非法命令不改变模式。 */
function readLastSessionModeFromFile(file: any) {
  let buf: any;
  try { buf = fs.readFileSync(file); } catch { return null; }
  const offsets = frameOffsets(buf);
  for (let k = offsets.length - 1; k >= 0; k -= 1) {
    const start = offsets[k];
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
    let text: any;
    try { text = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8'); } catch { continue; }
    if (!text.includes(SESSION_MODE_COMMAND)) continue;
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.trim() || !line.includes(SESSION_MODE_COMMAND)) continue;
      let ev: any;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type !== 'command/run' || ev.data?.name !== SESSION_MODE_COMMAND) continue;
      const mode = normalizeSessionMode(ev.data?.args);
      if (mode) return mode;
    }
  }
  return null;
}

/** 会话尚未 restore 时，供启动补跑读取它的持久模式。 */
function readLastSessionMode(sid: string, opts: { root?: string } = {}) {
  const file = findSessionLog(opts.root || defaultSessionsRoot(), sid);
  return file ? readLastSessionModeFromFile(file) : null;
}

module.exports = {
  defaultSessionsRoot,
  findSessionLog,
  frameOffsets,
  readLastRequestHeaderFromFile,
  readLastRequestHeader,
  readLastSessionModeFromFile,
  readLastSessionMode,
};
