'use strict';
/**
 * 记忆原子（MemoryAtom）模型与生命周期计算。
 * 忠实移植 upstream core/models/memory_atom.py 的类型/默认 TTL/衰减公式。
 */

/** 原子类型枚举（冻结，值为字符串字面量）。 */
const AtomType: Record<string, any> = Object.freeze({
  EPISODIC: 'episodic',
  FACTUAL: 'factual',
  RELATIONAL: 'relational',
  PREFERENCE: 'preference',
  PLANNED: 'planned',
  UNKNOWN: 'unknown',
});

const DecayType: Record<string, any> = Object.freeze({
  LINEAR: 'linear',
  EXPONENTIAL: 'exponential',
  STEP: 'step',
});

const AtomStatus: Record<string, any> = Object.freeze({
  ACTIVE: 'active',
  DORMANT: 'dormant',
  SUPERSEDED: 'superseded',
  EXPIRED: 'expired',
  FORGOTTEN: 'forgotten',
});

/** 每种原子的 base_ttl(天) 与衰减曲线（同上游 _ATOM_TTL_CONFIG）。 */
const ATOM_TTL_CONFIG: Record<string, any> = Object.freeze({
  [AtomType.EPISODIC]: { baseTtl: 7, decayType: DecayType.EXPONENTIAL },
  [AtomType.PLANNED]: { baseTtl: 2, decayType: DecayType.STEP },
  [AtomType.FACTUAL]: { baseTtl: 180, decayType: DecayType.EXPONENTIAL },
  [AtomType.RELATIONAL]: { baseTtl: 90, decayType: DecayType.LINEAR },
  [AtomType.PREFERENCE]: { baseTtl: 60, decayType: DecayType.EXPONENTIAL },
  [AtomType.UNKNOWN]: { baseTtl: 30, decayType: DecayType.EXPONENTIAL },
});

/** 校验模型给的类型；不认识就 UNKNOWN。 */
const warnedUnknownTypes = new Set();
/** 仅测试使用：清空去重告警状态，不修改任何记忆数据。 */
function resetUnknownTypeWarnings() { warnedUnknownTypes.clear(); }
function normalizeAtomType(v: any, opts: any = {}) {
  const s = String(v || '').trim().toLowerCase();
  // 用 some 而不是 includes：AtomType 的值被推成字符串字面量联合，
  // includes 的参数会被收窄成同一联合，传任意 string 不合法。
  const isKnown = Object.keys(AtomType).some((k: any) => /** @type {Record<string,string>} */ (AtomType)[k] === s);
  if (isKnown) return s;
  if (opts.warn && !warnedUnknownTypes.has(s)) {
    warnedUnknownTypes.add(s);
    opts.warn(`[livingmemory] 未知 atom_type=${JSON.stringify(s)}，已降级为 unknown`);
  }
  return AtomType.UNKNOWN;
}

function ttlConfigFor(atomType: any) {
  return ATOM_TTL_CONFIG[atomType] || ATOM_TTL_CONFIG[AtomType.UNKNOWN];
}

/**
 * 衰减乘子（0..1）。linear：线性归零；step：超期直接 0.05；exponential：半衰期 = ttl/2。
 * @param {string} decayType
 * @param {number} ttlDays
 * @param {number} daysSince
 */
function computeDecayScore(decayType: any, ttlDays: any, daysSince: any) {
  const effectiveTtl = Math.max(1, Number(ttlDays) || 1);
  const days = Math.max(0, Number(daysSince) || 0);
  const kind = String(decayType || DecayType.EXPONENTIAL).toLowerCase();
  if (kind === DecayType.LINEAR) return Math.max(0, 1 - days / effectiveTtl);
  if (kind === DecayType.STEP) return days <= effectiveTtl ? 1 : 0.05;
  const halfLife = effectiveTtl / 2;
  return Math.exp((-Math.log(2) * days) / Math.max(0.5, halfLife));
}

/**
 * 综合权重：衰减 × 重要性 × 置信度 ×（1 + 访问/强化的小幅加成）。
 * @param {{atom_type:string, decay_type:string, base_ttl_days:number, importance:number,
 *          confidence:number, last_accessed_at?:number|null, reinforced_count?:number,
 *          created_at:number}} row
 * @param {number} nowSec
 */
function weightOf(row: any, nowSec: any) {
  const anchorSec = Number(row.last_accessed_at || row.created_at || nowSec);
  const daysSince = Math.max(0, (nowSec - anchorSec) / 86400);
  const decay = computeDecayScore(row.decay_type, row.base_ttl_days, daysSince);
  const importance = clamp(Number(row.importance ?? 0.5), 0, 1);
  const confidence = clamp(Number(row.confidence ?? 0.7), 0, 1);
  const reinforced = Math.max(0, Number(row.reinforced_count) || 0);
  const boost = 1 + Math.min(0.5, 0.05 * reinforced);
  return decay * importance * confidence * boost;
}

/**
 * 检索排序专用内容权重：以内容更新时间计算衰减，不让“刚被读取”抬高分值。
 * 生命周期巡检仍用 weightOf 的 last_accessed_at 保留活跃记忆，两者互不混用。
 */
function rankingWeightOf(row: any, nowSec: any) {
  const contentAnchor = Number(row?.updated_at || row?.created_at || nowSec);
  return weightOf({ ...row, created_at: contentAnchor, last_accessed_at: null }, nowSec);
}

/**
 * 依据权重决定下一状态（同 upstream atom_lifecycle_manager 的阈值语义）。
 * @param {number} weight
 * @param {string} currentStatus
 * @param {{dormantThreshold?:number, expiredThreshold?:number}} cfg
 */
function statusForWeight(weight: any, currentStatus: any, cfg: { dormantThreshold?: number; expiredThreshold?: number } = {}) {
  const dormant = Number(cfg.dormantThreshold ?? 0.22);
  const expired = Number(cfg.expiredThreshold ?? 0.05);
  if (currentStatus === AtomStatus.SUPERSEDED || currentStatus === AtomStatus.FORGOTTEN) return currentStatus;
  if (weight <= expired) return AtomStatus.EXPIRED;
  if (weight <= dormant) return AtomStatus.DORMANT;
  return AtomStatus.ACTIVE;
}

function clamp(n: any, lo: any, hi: any) {
  return Math.min(hi, Math.max(lo, n));
}

module.exports = {
  AtomType,
  DecayType,
  AtomStatus,
  ATOM_TTL_CONFIG,
  normalizeAtomType,
  resetUnknownTypeWarnings,
  ttlConfigFor,
  computeDecayScore,
  weightOf,
  rankingWeightOf,
  statusForWeight,
  clamp,
};
