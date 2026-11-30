'use strict';
/**
 * 生命周期巡检：按原子权重重算状态（active ⇄ dormant → expired），以及命中强化。
 *
 * 移植自 upstream：
 *   - core/managers/atom_lifecycle_manager.py（run_maintenance / run_manual_reinforcement）
 *   - core/schedulers/decay_scheduler.py（每日衰减执行、状态落库、patrol 记录）
 *   - storage/atom_store.py（expire_stale_atoms / reinforce 的字段语义）
 *   - core/models/memory_atom.py（compute_decay_score / compute_ttl）
 *
 * 与上游的差异：
 *   1. 上游把「衰减后的重要性」写进 documents.importance（apply_daily_decay）；
 *      本仓库保留 importance 不变，把时间衰减完全交给 atom.weightOf 现算，
 *      巡检只负责**状态迁移**（可逆：dormant/expired 在被访问/强化后可回流 active）。
 *   2. 上游分 TTL 过期（expires_at）与遗忘/清理（forget/purge）两段；这里只做
 *      状态迁移（superseded/forgotten 不参与），物理清理留给调用方。
 *   3. 强化沿用上游 EMA 思路：reinforced_count+1、last_reinforced_at=now、
 *      importance 朝 1 收敛（每次 + boost×(1-importance)，上限 1）。
 *
 * 上游为 AGPL-3.0，本仓库同为 AGPL-3.0。
 */

const dbm = require('./db');
const atom = require('./atom');

const DEFAULT_SWEEP_LIMIT = 5000;
const DEFAULT_REINFORCEMENT_BOOST = 0.18;
// 可迁移状态的记忆才参与巡检（superseded/forgotten 是终态）
const SWEEPABLE_STATUSES: readonly any[] = Object.freeze([
  atom.AtomStatus.ACTIVE,
  atom.AtomStatus.DORMANT,
  atom.AtomStatus.EXPIRED,
]);

const noopLogger: any = { debug() {}, info() {}, warn() {}, error() {} };

function num(value: any, fallback: any) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(n: any) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

/** 写一条 patrol_log（巡检/整理共用）。 */
function writePatrolLog(db: any, kind: any, detail: any) {
  try {
    db.prepare('INSERT INTO patrol_log(kind, detail, created_at) VALUES (?, ?, ?)')
      .run(kind, JSON.stringify(detail ?? {}), dbm.nowSec());
  } catch {
    /* 日志失败不影响主流程 */
  }
}

/**
 * 生命周期巡检：重算权重并按阈值迁移状态。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} [cfg] - {dormantThreshold, expiredThreshold, sweepLimit}
 * @param {{nowSec?:number, limit?:number, logger?:Record<string, any>, dryRun?:boolean}} [opts]
 * @returns {{scanned:number, dormant:number, expired:number, reactivated:number,
 *            unchanged:number, changes:Array<{id:number, from:string, to:string, weight:number}>}}
 */
function sweep(db: any, cfg: any = {}, { nowSec, limit, logger, dryRun = false }: any = {}) {
  const log = logger || noopLogger;
  const now = num(nowSec, dbm.nowSec());
  const maxRows = Math.max(1, num(limit, num(cfg.sweepLimit, DEFAULT_SWEEP_LIMIT)));
  const placeholders = SWEEPABLE_STATUSES.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, status, atom_type, decay_type, base_ttl_days, importance,
        confidence, created_at, last_accessed_at, reinforced_count
      FROM memories
      WHERE status IN (${placeholders})
      ORDER BY updated_at ASC
      LIMIT ?`).all(...SWEEPABLE_STATUSES, maxRows);

  const changes: any = [];
  let dormant = 0;
  let expired = 0;
  let reactivated = 0;
  let unchanged = 0;

  for (const row of rows) {
    const weight = atom.weightOf(row, now);
    const nextStatus = atom.statusForWeight(weight, row.status, cfg);
    if (nextStatus === row.status) {
      unchanged += 1;
      continue;
    }
    if (nextStatus === atom.AtomStatus.EXPIRED) expired += 1;
    else if (nextStatus === atom.AtomStatus.DORMANT) dormant += 1;
    else if (nextStatus === atom.AtomStatus.ACTIVE) reactivated += 1;
    changes.push({ id: Number(row.id), from: row.status, to: nextStatus, weight: Number(weight.toFixed(6)) });
    if (!dryRun) {
      try {
        dbm.updateMemory(db, Number(row.id), { status: nextStatus });
      } catch (e: any) {
        log.warn(`[decay] 状态迁移失败 id=${row.id}: ${e.message}`);
      }
    }
  }

  const result: any = { scanned: rows.length, dormant, expired, reactivated, unchanged, changes };
  if (!dryRun) {
    writePatrolLog(db, 'decay_sweep', {
      at: now,
      scanned: result.scanned,
      dormant,
      expired,
      reactivated,
      unchanged,
      dormantThreshold: num(cfg.dormantThreshold, 0.22),
      expiredThreshold: num(cfg.expiredThreshold, 0.05),
    });
  }
  log.debug(`[decay] 巡检完成 scanned=${result.scanned} dormant=${dormant} expired=${expired} reactivated=${reactivated}`);
  return result;
}

/**
 * 命中强化：reinforced_count+1、last_reinforced_at=now、importance 朝 1 收敛，
 * dormant/expired 的记忆重新激活（同上游 reinforce + 访问强化语义）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number|number[]} ids
 * @param {Record<string, any>} [cfg] - {reinforcementBoost}
 * @param {{nowSec?:number, logger?:Record<string, any>}} [opts]
 * @returns {number} 实际被强化的记忆条数
 */
function reinforce(db: any, ids: any, cfg: any = {}, { nowSec, logger }: any = {}) {
  const log = logger || noopLogger;
  const list: any = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite))];
  if (!list.length) return 0;
  const now = num(nowSec, dbm.nowSec());
  const boost = Math.min(1, Math.max(0, num(cfg.reinforcementBoost, DEFAULT_REINFORCEMENT_BOOST)));
  let updated = 0;
  for (const id of list) {
    const row = dbm.getMemory(db, id);
    if (!row) continue;
    const importance = clamp01(Number(row.importance) || 0.5);
    const nextImportance = Math.min(1, importance + boost * (1 - importance));
    const patch: Record<string, any> = {
      importance: nextImportance,
      reinforced_count: Number(row.reinforced_count || 0) + 1,
      last_reinforced_at: now,
      last_accessed_at: now,
    };
    if (row.status === atom.AtomStatus.DORMANT || row.status === atom.AtomStatus.EXPIRED) {
      patch.status = atom.AtomStatus.ACTIVE;
    }
    try {
      dbm.updateMemory(db, id, patch);
      updated += 1;
    } catch (e: any) {
      log.warn(`[decay] 强化失败 id=${id}: ${e.message}`);
    }
  }
  if (updated) {
    log.debug(`[decay] 强化 ${updated} 条记忆（boost=${boost}）`);
  }
  return updated;
}

/**
 * 只读巡检：返回每条可迁移记忆的当前权重与目标状态（不落库，供看板/调试）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} [cfg]
 * @param {{nowSec?:number, limit?:number}} [opts]
 * @returns {Array<{id:number, status:string, weight:number, nextStatus:string}>}
 */
function inspect(db: any, cfg: any = {}, { nowSec, limit }: any = {}) {
  const now = num(nowSec, dbm.nowSec());
  const maxRows = Math.max(1, num(limit, num(cfg.sweepLimit, DEFAULT_SWEEP_LIMIT)));
  const placeholders = SWEEPABLE_STATUSES.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, status, atom_type, decay_type, base_ttl_days, importance,
        confidence, created_at, last_accessed_at, reinforced_count
      FROM memories
      WHERE status IN (${placeholders})
      LIMIT ?`).all(...SWEEPABLE_STATUSES, maxRows);
  return rows.map((row: any) => {
    const weight = atom.weightOf(row, now);
    return {
      id: Number(row.id),
      status: row.status,
      weight: Number(weight.toFixed(6)),
      nextStatus: atom.statusForWeight(weight, row.status, cfg),
    };
  });
}

module.exports = {
  SWEEPABLE_STATUSES,
  writePatrolLog,
  sweep,
  reinforce,
  inspect,
};
