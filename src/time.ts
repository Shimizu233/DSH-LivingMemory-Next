'use strict';

/** 时间戳最大秒数（2100-01-01），同时用于识别秒/毫秒/微秒。 */
const MAX_TIMESTAMP_SEC = 4102444800;

/** 显式拒绝布尔值、空值和非有限数，避免脏数据进入展示与排序。 */
function finiteNumber(value: any, fallback: any) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/** 将秒、毫秒或微秒时间戳规范为秒；非法、占位和超范围值返回 null。 */
function normalizeTimestampSeconds(value: any) {
  const numeric = finiteNumber(value, NaN);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  if (numeric <= MAX_TIMESTAMP_SEC) return numeric;
  if (numeric <= MAX_TIMESTAMP_SEC * 1e3) return numeric / 1e3;
  if (numeric <= MAX_TIMESTAMP_SEC * 1e6) return numeric / 1e6;
  return null;
}

module.exports = { finiteNumber, normalizeTimestampSeconds, MAX_TIMESTAMP_SEC };
