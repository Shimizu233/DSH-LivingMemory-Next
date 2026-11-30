'use strict';
/**
 * 本地密钥存放（不进 git、不进 profile 配置）。
 *
 * 位置：`<dataDir>/secrets.json`（默认 ~/.dsh/dsh-livingmemory/secrets.json）
 * 结构：{ "LM_EMBED_KEY": "sk-...", "LM_RERANK_KEY": "sk-...", "LM_LLM_API_KEY": "sk-..." }
 *
 * 解析优先级（见 src/llm.js resolveKey）：DSH 凭据管理器 → 环境变量 → 本文件。
 * 文件权限：创建时尽力收紧为仅当前用户可读写（POSIX 0o600；Windows 依赖用户目录默认 ACL）。
 */

const fs = require('node:fs');
const path = require('node:path');

const FILE_MODE = 0o600;

function secretsPath(dataDir: any) {
  return path.join(dataDir, 'secrets.json');
}

/**
 * 读密钥表；文件不存在/损坏时返回空对象（不抛）。
 * @param {string} dataDir
 * @param {{logger?: {warn?: (msg: string) => void}|null}} [opts]
 * @returns {Record<string,string>}
 */
function readSecrets(dataDir: string, opts: { logger?: { warn?: (msg: string) => void } | null } = {}) {
  const p = secretsPath(dataDir);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      /** @type {Record<string,string>} */
      const out: any = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v) out[k] = v;
      }
      return out;
    }
  } catch (e: any) {
    if (e?.code !== 'ENOENT' && opts.logger?.warn) opts.logger.warn(`[livingmemory] 读取 secrets.json 失败: ${e?.message}`);
  }
  return {};
}

/**
 * 写入/覆盖若干密钥（保留其它键）。
 * @param {string} dataDir
 * @param {Record<string,string>} patch
 */
function writeSecrets(dataDir: any, patch: any) {
  const current = readSecrets(dataDir);
  const next: any = { ...current, ...patch };
  fs.mkdirSync(dataDir, { recursive: true });
  const p = secretsPath(dataDir);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: FILE_MODE });
  fs.renameSync(tmp, p);
  try { fs.chmodSync(p, FILE_MODE); } catch { /* Windows 上可能不支持 */ }
  return Object.keys(next);
}

module.exports = { secretsPath, readSecrets, writeSecrets };
