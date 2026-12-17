'use strict';
/**
 * 补齐 / 全量重嵌记忆向量
 *
 * 增量补齐（旧行为，只补 vector IS NULL 的行，默认 dry-run，--apply 才写）：
 *   node tools/backfill-vectors.cjs [--apply] [--limit=N] [--all-status] [--sleep=ms] [--db=<path>]
 *
 * 显式全量重嵌（所有状态、所有已有向量的行都重新 embedding）：
 *   node tools/backfill-vectors.cjs --full-reembed --apply [--sleep=ms]
 *                                   [--db=<path>] [--backup=<file>]
 *
 * 参数：
 *   --apply            真正写库；不加时只报告 / 预演（--dry 等价于不加 --apply）
 *   --full-reembed     全量重嵌模式（别名 --reembed-all）：--apply 时先在一个同步事务里
 *                      清空全部旧向量并把 meta.embedding_space_signature 写成当前配置的
 *                      新签名，成功提交后才开始请求 embedding。任一环节失败都不会留下
 *                      「旧向量 + 新向量」混合：已写的是新空间向量，失败 / 未处理行是 NULL。
 *                      不带 --apply 时只预演，不清库。
 *   --all-status       仅增量模式：连 forgotten/superseded 也补。全量重嵌本来就覆盖所有状态。
 *   --limit=N          仅增量模式有效（默认最多 30 条）。禁止与 --full-reembed / --reembed-all
 *                      同时使用：全量重嵌会先清空全库旧向量，只重嵌前 N 条既会留下残缺库，
 *                      重复执行还会清掉上一次已完成的向量，因此在打开数据库 / 清库前直接报错拒绝。
 *   --sleep=ms         每条之间的间隔（默认 120ms，避让限流；测试可设 0）。
 *   --db=<path>        显式指定库文件（优先于配置 / LM_DB_PATH）。测试必须指向临时库。
 *   --backup=<file>    全量 --apply 清库前先用 VACUUM INTO 生成一份一致快照；失败则中止，不清库。
 *
 * 前缀边界：
 *   文档文本在这里显式经 applyEmbeddingPrefix(content, 'document', cfg) 套上
 *   embeddingDocumentPrefix，然后才交给 llm.embed；llm.embed 本身不拼前缀。
 *   queryPrefix 不参与文档向量，改它不需要重嵌。
 *
 * 迁移 / 回滚说明（迁移前请先停用或卸载插件，至少确保没有并发写向量）：
 *   1) 预演：   node tools/backfill-vectors.cjs --full-reembed --db=<库路径>
 *      会显示当前库内签名、旧向量条数和目标签名，不清库、不联网。
 *   2) 备份：   node tools/db-maintenance.cjs --db <库路径> --backup-root <备份目录>
 *      或用本工具的 --backup=<文件>（VACUUM INTO 快照），都只读源库生成副本。
 *   3) 迁移：   node tools/backfill-vectors.cjs --full-reembed --apply --db=<库路径>
 *      旧向量被同步清空并写入新签名；中途失败时只有新向量 + NULL，不会新旧混用。
 *      失败后可直接重跑 --full-reembed --apply，或改用不带 --full-reembed 的增量补齐
 *      （签名已是新空间，NULL 行会被补成同一空间的新向量）。
 *   4) 回滚方式 A（整库回到迁移前，最干净）：停用插件，用第 2 步的备份文件覆盖回原库路径
 *      （同时清掉旁边的 -wal/-shm），再启动旧配置。仅限第 2 步确实做过备份。
 *   5) 回滚方式 B（重新生成旧空间，不依赖备份）：把插件配置 / 环境变量里的
 *      embeddingModel、embeddingDim、embeddingDocumentPrefix 改回迁移前的值，然后运行
 *      node tools/backfill-vectors.cjs --full-reembed --apply --db=<库路径>
 *      它会把新向量清空并重新建立旧空间签名 + 旧前缀向量；若迁移前是无签名旧库，
 *      回滚后会带上显式的旧空间签名（向量内容等价，均为旧前缀 / 旧模型重建）。
 *      注意回滚需要重新调用 embedding 服务；旧向量本身被清空后无法凭空恢复。
 */

const fs = require('node:fs');
const path = require('node:path');
const dbm = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');
const llmModule = require('../dist/src/llm');
const {
  applyEmbeddingPrefix,
  embeddingSpaceSignature,
  normalizeEmbeddingPrefix,
  describeEmbeddingSpaceSignature,
} = require('../dist/src/embedding');
const {
  inspectVectorSpace,
  resetVectorSpace,
  commitMemoryVector,
  assertEmbeddingDimension,
} = require('../dist/src/vector');

const DEFAULT_LIMIT = 30;
const DEFAULT_SLEEP_MS = 120;

const USAGE = `用法:
  node tools/backfill-vectors.cjs [--apply] [--limit=N] [--all-status] [--sleep=ms] [--db=<path>]
  node tools/backfill-vectors.cjs --full-reembed --apply [--sleep=ms] [--db=<path>] [--backup=<file>]

  --apply           真正写库（默认 dry-run）
  --full-reembed    显式全量重嵌：先同步清空全部旧向量并确立新签名，再重嵌所有记忆
  --all-status      增量模式也处理 forgotten/superseded（全量模式本就覆盖所有状态）
  --limit=N         仅增量模式：最多处理 N 条（默认 ${DEFAULT_LIMIT}）；与 --full-reembed 同时使用会直接报错
  --sleep=ms        每条 embedding 间隔（默认 ${DEFAULT_SLEEP_MS}ms）
  --db=<path>       指定数据库文件（默认取配置 / LM_DB_PATH；测试只用临时库）
  --backup=<file>   全量 --apply 前用 VACUUM INTO 备份到该文件
  --dry             只预演（等同于不加 --apply）
  --help            显示本说明

回滚: 迁移前用 --backup=<file> 或 tools/db-maintenance.cjs 做快照；回滚可还原快照，
或把配置改回旧 model/dim/documentPrefix 后再执行 --full-reembed --apply。
`;

function parsePositiveInt(raw, name) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 需要正整数，收到 ${JSON.stringify(raw)}`);
  return value;
}

function parseNonNegativeNumber(raw, name) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} 需要非负数，收到 ${JSON.stringify(raw)}`);
  return value;
}

function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const out = {
    apply: false,
    dry: false,
    fullReembed: false,
    allStatus: false,
    help: false,
    limit: null,
    sleepMs: null,
    dbPath: null,
    backupPath: null,
  };
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    if (arg === '--apply') { out.apply = true; continue; }
    if (arg === '--dry') { out.dry = true; continue; }
    if (arg === '--full-reembed' || arg === '--reembed-all') { out.fullReembed = true; continue; }
    if (arg === '--all-status') { out.allStatus = true; continue; }
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : null;
    const takeValue = () => {
      if (inline !== null) return inline;
      if (i + 1 >= list.length) throw new Error(`${name} 缺少参数`);
      i += 1;
      return String(list[i]);
    };
    if (name === '--limit') { out.limit = parsePositiveInt(takeValue(), '--limit'); continue; }
    if (name === '--sleep') { out.sleepMs = parseNonNegativeNumber(takeValue(), '--sleep'); continue; }
    if (name === '--db') {
      const value = takeValue();
      if (!value) throw new Error('--db 缺少路径');
      out.dbPath = value;
      continue;
    }
    if (name === '--backup') {
      const value = takeValue();
      if (!value) throw new Error('--backup 缺少文件路径');
      out.backupPath = value;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }
  if (out.fullReembed && out.limit !== null) {
    throw new Error('--limit 不能与 --full-reembed / --reembed-all 同时使用：全量重嵌会先同步清空全部旧向量，只重嵌前 N 条会留下残缺库，重复执行还会再次清空上一次已完成的向量。请去掉 --limit 一次全量重嵌；如需补齐缺失向量，请改用不带 --full-reembed 的增量模式。');
  }
  return out;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 与 extract.embeddingMode 的 full 口径一致（兼容 true / 'full' / 'on' 等配置写法）。 */
function isFullEmbeddingMode(cfg) {
  const raw = cfg ? cfg.embedding : undefined;
  if (raw === true) return true;
  if (typeof raw !== 'string') return false;
  return ['full', 'write', 'all', 'on', 'true', '1', 'yes'].includes(raw.trim().toLowerCase());
}

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

function shortText(text, max) {
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, max);
}

function readCounts(db) {
  const row = db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN vector IS NOT NULL THEN 1 ELSE 0 END), 0) AS covered
    FROM memories`).get();
  const total = Number(row && row.total || 0);
  const covered = Number(row && row.covered || 0);
  return { total, covered, missing: total - covered };
}

/**
 * 原始 embedding 调用（不拼前缀）：注入 embedder 优先，否则走 llm.embed + resolveKey。
 * 文档前缀由调用方（runBackfill 的 embedDocument）显式 applyEmbeddingPrefix 后传入。
 */
function createRawEmbedder({ cfg, llm = llmModule, credentials = null, embedder = null }) {
  const expectedDim = Number(cfg.embeddingDim);
  if (typeof embedder === 'function') {
    return async (text, { signal } = {}) => {
      const vector = await embedder(text, { signal });
      if (!vector || !vector.length) throw new Error('embedding 返回空向量');
      assertEmbeddingDimension([vector], expectedDim);
      return vector;
    };
  }
  const client = llm && typeof llm.embed === 'function' ? llm : llmModule;
  const timeoutRaw = Number(cfg.embeddingTimeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 30000;
  return async (text, { signal } = {}) => {
    const resolver = typeof client.resolveKey === 'function' ? client.resolveKey : llmModule.resolveKey;
    const apiKey = await resolver(cfg.embeddingApiKeyRef, credentials);
    if (!apiKey) throw new Error(`缺少 embedding API key（${cfg.embeddingApiKeyRef || 'embeddingApiKeyRef'} 未解析到值）`);
    const vectors = await client.embed({
      baseUrl: cfg.embeddingBaseUrl,
      model: cfg.embeddingModel,
      apiKey,
      input: [String(text)],
      timeoutMs,
      signal,
    });
    if (!Array.isArray(vectors) || !vectors.length) throw new Error('embedding 响应为空');
    assertEmbeddingDimension([vectors[0]], expectedDim);
    return vectors[0];
  };
}

function writeBackupSnapshot(db, backupPath, log) {
  const target = path.resolve(backupPath);
  if (fs.existsSync(target)) throw new Error(`备份目标已存在，拒绝覆盖: ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  db.prepare('VACUUM INTO ?').run(target);
  const stat = fs.statSync(target);
  if (!stat.isFile() || stat.size <= 0) throw new Error(`备份文件为空或不可读: ${target}`);
  log(`已备份旧库快照: ${target}（${stat.size} 字节）`);
  return target;
}

function makeDocumentEmbedder({ cfg, llm, credentials, embedder }) {
  const rawEmbed = createRawEmbedder({ cfg, llm, credentials, embedder });
  // 调用边界显式套文档前缀；查询前缀与文档向量无关，绝不用于这里。
  return async (content, opts = {}) => rawEmbed(applyEmbeddingPrefix(content, 'document', cfg), opts);
}

function makeBlobConverter(llm) {
  const client = llm && typeof llm.toBlob === 'function' ? llm : llmModule;
  return (vector) => client.toBlob(vector);
}

/**
 * 进程内入口（测试注入 cfg / embedder / llm / log 时不会读真实默认库）。
 * @returns {Promise<{exitCode:number, mode?:string, [key:string]:any}>}
 */
async function runBackfill(options = {}) {
  const log = typeof options.log === 'function' ? options.log : console.log;
  const parsed = parseArgs(options.argv || []);
  if (parsed.help) {
    log(USAGE);
    return { exitCode: 0, help: true };
  }
  const apply = Boolean(parsed.apply) && !parsed.dry;
  const cfg = options.cfg ? { ...options.cfg } : resolveConfig({});
  if (parsed.dbPath) cfg.dbPath = path.resolve(parsed.dbPath);
  if (!cfg.dbPath) throw new Error('缺少 dbPath：请传 --db=<path> 或设置 LM_DB_PATH（测试只用临时库）');
  const sleepMs = parsed.sleepMs !== null ? parsed.sleepMs : DEFAULT_SLEEP_MS;

  const target = embeddingSpaceSignature(cfg);
  const queryPrefix = normalizeEmbeddingPrefix(cfg.embeddingQueryPrefix);
  log(`库: ${cfg.dbPath}`);
  log(`embedding 模式: ${cfg.embedding} | 模型: ${target.model || '(默认)'} | dim: ${target.dim}`);
  log(`documentPrefix: ${JSON.stringify(target.documentPrefix)} | queryPrefix: ${JSON.stringify(queryPrefix)}`);

  const openDb = typeof options.openDb === 'function' ? options.openDb : dbm.openDb;
  const opened = openDb(cfg.dbPath);
  const { db, close } = opened;
  try {
    if (parsed.fullReembed) return await runFullReembed({
      db, cfg, target, parsed, apply, sleepMs, options, log,
    });
    return await runIncremental({
      db, cfg, target, parsed, apply, sleepMs, options, log,
    });
  } finally {
    try { close(); } catch { /* ignore */ }
  }
}

async function runFullReembed({ db, cfg, target, parsed, apply, sleepMs, options, log }) {
  const before = readCounts(db);
  const currentSpace = inspectVectorSpace(db, cfg);
  // 全量模式固定重嵌所有状态的全部记忆；--limit 已在 parseArgs 阶段被拒绝。
  const rows = db.prepare('SELECT id, content, status FROM memories ORDER BY id').all();
  const planned = rows.length;
  log(`[full-reembed] 总记忆 ${before.total} · 当前有向量 ${before.covered} · 计划重嵌 ${planned} 条（不设条数上限；覆盖所有状态）`);
  log(`重嵌前库内状态: ${currentSpace.status}${currentSpace.stored ? ` · 已存签名 ${describeEmbeddingSpaceSignature(currentSpace.stored)}` : ` · ${currentSpace.storedStatus === 'invalid' ? `签名损坏（${currentSpace.storedError}）` : '无签名'}`}`);
  if (!currentSpace.compatible) log(`当前配置与库内旧向量不兼容: ${currentSpace.diagnostic}`);
  const modeReady = isFullEmbeddingMode(cfg);

  if (!apply) {
    if (planned > 0 && !modeReady) {
      log(`⚠ embedding 模式为 ${cfg.embedding}，写不了向量。先检查插件配置 / LM_EMBED_KEY。`);
    }
    log(`[dry-run] 加 --apply 后将先同步清空全部 ${before.covered} 条旧向量并写入新签名 ${describeEmbeddingSpaceSignature(target)}，再重嵌上述 ${planned} 条（文档前缀 ${JSON.stringify(target.documentPrefix)}）。本次未改库、未联网。`);
    return {
      exitCode: planned > 0 && !modeReady ? 2 : 0,
      mode: 'full-reembed',
      dryRun: true,
      target,
      planned,
      wouldClear: before.covered,
      covered: before.covered,
    };
  }

  if (planned > 0 && !modeReady) {
    log(`⚠ embedding 模式为 ${cfg.embedding}，写不了向量，未清库。先检查插件配置 / LM_EMBED_KEY。`);
    return { exitCode: 2, mode: 'full-reembed', aborted: 'embedding-mode', target, planned, covered: before.covered };
  }

  if (parsed.backupPath) writeBackupSnapshot(db, parsed.backupPath, log);
  else if (before.covered > 0) {
    log('⚠ 即将清空全部旧向量并写入新签名；未指定 --backup，旧向量清空后只能靠旧配置全量重嵌恢复。');
  }

  // 关键：同步事务里「清空全部旧向量 + 写入新签名」，提交后才开始任何 embedding 请求。
  const reset = resetVectorSpace(db, cfg);
  log(`✅ 已同步清空旧向量 ${reset.cleared} 条，并确立新签名: ${describeEmbeddingSpaceSignature(reset.signature)}`);

  if (!planned) {
    log('库里没有需要重嵌的记忆；签名已就绪 ✅');
    return { exitCode: 0, mode: 'full-reembed', target, cleared: reset.cleared, attempted: 0, ok: 0, failed: 0, planned: 0 };
  }

  const embedDocument = makeDocumentEmbedder({ cfg, llm: options.llm, credentials: options.credentials, embedder: options.embedder });
  const toBlob = makeBlobConverter(options.llm);
  let ok = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const vector = await embedDocument(row.content);
      if (!vector || !vector.length) throw new Error('embedding 返回空向量');
      assertEmbeddingDimension([vector], target.dim);
      commitMemoryVector(db, Number(row.id), toBlob(vector), cfg);
      ok += 1;
      log(`✅ #${row.id} ${shortText(row.content, 36)}`);
    } catch (error) {
      failed += 1;
      log(`❌ #${row.id} 向量写入失败: ${errorText(error)}`);
    }
    if (sleepMs) await delay(sleepMs);
  }

  const after = readCounts(db);
  const verified = inspectVectorSpace(db, cfg);
  log(`\n本次成功 ${ok} · 失败 ${failed}`);
  log(`覆盖 ${after.covered}/${after.total}；仍为 NULL ${after.missing}`);
  if (failed || after.missing > 0) {
    log(`⚠ 未全部完成：旧向量已清空，已写入的 ${after.covered} 条均为新向量空间，失败 / 未处理行保持 NULL，不会与旧向量混合。可重跑 --full-reembed --apply，或直接用增量补齐 NULL。`);
  } else {
    log('全量重嵌完成 ✅');
  }
  log(`当前向量空间校验: ${verified.status}${verified.compatible ? '（兼容）' : `（${verified.diagnostic}）`}`);
  return {
    exitCode: failed || !verified.compatible ? 1 : 0,
    mode: 'full-reembed',
    target,
    cleared: reset.cleared,
    planned,
    attempted: ok + failed,
    ok,
    failed,
    covered: after.covered,
    missing: after.missing,
    verified,
  };
}

async function runIncremental({ db, cfg, target, parsed, apply, sleepMs, options, log }) {
  const counts = readCounts(db);
  const statuses = parsed.allStatus ? null : ['active', 'dormant'];
  const where = statuses
    ? `vector IS NULL AND status IN (${statuses.map(() => '?').join(',')})`
    : 'vector IS NULL';
  const args = statuses || [];
  const missingTotal = Number(db.prepare(`SELECT COUNT(*) c FROM memories WHERE ${where}`).get(...args).c || 0);
  const limit = parsed.limit || DEFAULT_LIMIT;
  log(`总记忆 ${counts.total} · 有向量 ${counts.covered} · 待补 ${missingTotal}（本次上限 ${limit}）\n`);

  const space = inspectVectorSpace(db, cfg);
  if (!space.compatible) {
    log(`❌ ${space.diagnostic}`);
    log('未调用 embedding，未写入任何向量。增量模式不会把不兼容的新向量混进旧库。');
    return { exitCode: 2, mode: 'incremental', migrationRequired: true, diagnostics: space, target, covered: counts.covered };
  }

  if (!missingTotal) { log('没有缺口 ✅'); return { exitCode: 0, mode: 'incremental', ok: 0, failed: 0, covered: counts.covered, missing: counts.missing }; }
  if (!isFullEmbeddingMode(cfg)) {
    log(`⚠ embedding 模式为 ${cfg.embedding}，写不了向量。先检查插件配置 / LM_EMBED_KEY。`);
    return { exitCode: 2, mode: 'incremental', aborted: 'embedding-mode', target, covered: counts.covered };
  }

  const rows = db.prepare(`SELECT id, content, status FROM memories WHERE ${where} ORDER BY id LIMIT ?`).all(...args, limit);
  if (!apply) {
    for (const row of rows) log(`[dry] #${row.id} ${shortText(row.content, 42)}`);
    log(`\n[dry-run] 预计补 ${Math.min(rows.length, limit)} 条；加 --apply 落盘`);
    return { exitCode: 0, mode: 'incremental', dryRun: true, target, planned: rows.length, covered: counts.covered };
  }

  const embedDocument = makeDocumentEmbedder({ cfg, llm: options.llm, credentials: options.credentials, embedder: options.embedder });
  const toBlob = makeBlobConverter(options.llm);
  let ok = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const vector = await embedDocument(row.content);
      if (!vector || !vector.length) throw new Error('embedding 返回空向量');
      assertEmbeddingDimension([vector], target.dim);
      commitMemoryVector(db, Number(row.id), toBlob(vector), cfg);
      ok += 1;
      log(`✅ #${row.id} ${shortText(row.content, 36)}`);
    } catch (error) {
      failed += 1;
      log(`❌ #${row.id} 向量写入失败: ${errorText(error)}`);
    }
    if (sleepMs) await delay(sleepMs);
  }

  const after = readCounts(db);
  const still = Number(db.prepare(`SELECT COUNT(*) c FROM memories WHERE ${where}`).get(...args).c || 0);
  const verified = inspectVectorSpace(db, cfg);
  log(`\n本次成功 ${ok} · 失败 ${failed}`);
  log(`覆盖 ${after.covered}/${after.total}；仍待补 ${still}${still ? '（再跑一次本命令继续）' : ' ✅'}`);
  return {
    exitCode: failed || !verified.compatible ? 1 : 0,
    mode: 'incremental',
    target,
    planned: rows.length,
    attempted: ok + failed,
    ok,
    failed,
    covered: after.covered,
    still,
    verified,
  };
}

if (require.main === module) {
  runBackfill({ argv: process.argv.slice(2) })
    .then((result) => {
      if (result && Number.isInteger(result.exitCode)) process.exitCode = result.exitCode;
    })
    .catch((error) => {
      console.error(`backfill-vectors 失败: ${error && error.stack ? error.stack : errorText(error)}`);
      process.exitCode = 1;
    });
}

module.exports = {
  USAGE,
  parseArgs,
  createRawEmbedder,
  makeDocumentEmbedder,
  writeBackupSnapshot,
  runBackfill,
  runFullReembed,
  runIncremental,
};
