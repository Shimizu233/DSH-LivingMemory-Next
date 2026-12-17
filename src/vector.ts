'use strict';

const dbm = require('./db');
const embedding = require('./embedding');

/** 明确的「需要先全量重嵌」诊断码；vectorChannel 可据此跳过整个向量路并上报。 */
const MIGRATION_REQUIRED = 'migration_required';

/**
 * 历史旧版（无签名 meta 之前）唯一能默认认定的文档向量空间：
 * 旧版默认 embeddingModel = 'BAAI/bge-m3'、embeddingDim = 1024、文档无前缀。
 * 无签名旧库只有在当前完整 cfg 恰好落在这个历史默认空间时才继续 legacy 兼容；
 * 其它模型 / 维度（即使维度碰巧相同）都无法证明与旧向量同空间，必须显式迁移。
 */
const LEGACY_DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-m3';
const LEGACY_DEFAULT_EMBEDDING_DIM = 1024;

/** 返回合法向量，否则明确拒绝；维度变化不能静默变成 cosine=0 或污染旧库。 */
function assertEmbeddingDimension(vectors: any, expectedDim: any) {
  const expected = Number(expectedDim);
  if (!Number.isInteger(expected) || expected <= 0) return vectors;
  const list = Array.isArray(vectors) ? vectors : [];
  for (const vector of list) {
    if (!Array.isArray(vector) && !ArrayBuffer.isView(vector)) throw new Error('embedding 返回的向量形状非法');
    const length = Number(Reflect.get(vector, 'length'));
    if (length !== expected) {
      throw new Error(`embedding 维度变化：期望 ${expected}，实际 ${length}；请重建向量索引，勿混用不同维度`);
    }
  }
  return vectors;
}

/**
 * 带诊断信息的向量空间错误。code 固定 / 通常为 'migration_required'，
 * diagnostics 即 inspectVectorSpace 的结构化结果，便于日志 / API / 测试读取。
 */
class EmbeddingSpaceError extends Error {
  code: string;
  diagnostics: any;
  constructor(diagnostics: any, code: string = MIGRATION_REQUIRED) {
    super(typeof diagnostics === 'string'
      ? diagnostics
      : String(diagnostics?.diagnostic || `${code}: 向量空间不兼容`));
    this.name = 'EmbeddingSpaceError';
    this.code = code;
    this.diagnostics = typeof diagnostics === 'string' ? null : diagnostics;
  }
}

function vectorStats(db: any, expectedDim: number, checkDimensions: boolean) {
  if (!checkDimensions) {
    const row = db.prepare('SELECT COUNT(*) AS vectors FROM memories WHERE vector IS NOT NULL').get();
    return { vectorCount: Number(row?.vectors || 0), dimensionMismatchCount: 0 };
  }
  const row = db.prepare(`SELECT COUNT(*) AS vectors,
      COALESCE(SUM(CASE WHEN length(vector) <> ? THEN 1 ELSE 0 END), 0) AS mismatched
    FROM memories WHERE vector IS NOT NULL`).get(expectedDim * 4);
  return {
    vectorCount: Number(row?.vectors || 0),
    dimensionMismatchCount: Number(row?.mismatched || 0),
  };
}

/**
 * 解析当前配置的目标签名。正常解析后的 cfg 永远合法；但单测 / 直接调用方可能只传
 * 部分 cfg（例如 { embedding: 'full' } 配注入 embedder，没有 embeddingDim）。
 * 此时不抛错、不阻断旧行为：返回 targetValid=false 的尽力目标，由 inspect 按
 * 「未声明维度不作约束、不写签名」处理。
 */
function resolveTarget(cfg: any) {
  try {
    return { target: embedding.embeddingSpaceSignature(cfg), targetValid: true, targetError: null as string | null };
  } catch (error: any) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const dimRaw = Number(c.embeddingDim);
    return {
      target: {
        model: c.embeddingModel === undefined || c.embeddingModel === null ? '' : String(c.embeddingModel),
        dim: Number.isFinite(dimRaw) && dimRaw > 0 ? dimRaw : 0,
        documentPrefix: embedding.normalizeEmbeddingPrefix(c.embeddingDocumentPrefix),
      },
      targetValid: false,
      targetError: String(error?.message || error) as string | null,
    };
  }
}

function signatureLabel(sig: any): string {
  if (sig && Number.isInteger(sig.dim) && sig.dim > 0) return embedding.describeEmbeddingSpaceSignature(sig);
  if (!sig) return '(无有效签名)';
  return `model=${JSON.stringify(sig.model ?? '')} dim=${Number(sig.dim) > 0 ? Number(sig.dim) : '未指定'} documentPrefix=${JSON.stringify(sig.documentPrefix ?? '')}`;
}

function migrationDiagnostic({ reason, stored, target, vectorCount, dimensionMismatchCount }: any): string {
  const storedText = stored
    ? signatureLabel(stored)
    : '(无签名旧向量，视为空 documentPrefix 遗留空间)';
  const targetText = signatureLabel(target);
  const command = 'node tools/backfill-vectors.cjs --full-reembed --apply';
  const head = `${MIGRATION_REQUIRED}: `;
  const tail = ` 请先备份数据库并停止并发写入，再运行 \`${command}\` 全量重嵌（开始前会同步清空旧向量并写入新签名）。`;
  if (reason === 'legacy_vectors_require_reembed') {
    return `${head}库内已有 ${vectorCount} 条无签名的旧向量（${storedText}），但当前配置启用了非空 documentPrefix（${targetText}）；旧向量与新向量不在同一空间，拒绝混用。${tail}`;
  }
  if (reason === 'legacy_space_unverified') {
    return `${head}库内 ${vectorCount} 条旧向量没有向量空间签名，旧版只能默认认定为历史空间 model=${JSON.stringify(LEGACY_DEFAULT_EMBEDDING_MODEL)} dim=${LEGACY_DEFAULT_EMBEDDING_DIM} documentPrefix=""；当前完整配置为 ${targetText}，与之不一致（即使维度相同也无法证明同空间），拒绝把新向量写入旧库或拿新查询向量去匹配旧向量。${tail}`;
  }
  if (reason === 'invalid_stored_signature') {
    return `${head}meta.${dbm.EMBEDDING_SPACE_META_KEY} 不是合法签名，而库内已有 ${vectorCount} 条向量，无法确认它们的向量空间（当前配置 ${targetText}）。${tail}`;
  }
  if (reason === 'legacy_dimension_mismatch') {
    return `${head}库内 ${vectorCount} 条无签名旧向量中有 ${dimensionMismatchCount} 条字节长度与当前配置 ${targetText}（${target.dim} 维 / ${target.dim * 4} 字节）不符，不能继续按空 documentPrefix 兼容旧库使用。${tail}`;
  }
  if (reason === 'stored_vector_dimension_mismatch') {
    return `${head}签名匹配（${targetText}），但库内 ${vectorCount} 条向量中有 ${dimensionMismatchCount} 条字节长度不是 ${target.dim * 4}；向量数据已损坏或混入了其他维度。${tail}`;
  }
  return `${head}文档向量空间签名不一致：库内为 ${storedText}；当前配置为 ${targetText}；库内已有 ${vectorCount} 条旧向量，不能与新向量混用。${tail}`;
}

/**
 * 校验「当前配置算出的查询 / 文档向量」能否与库里已存的 memories.vector 放在同一空间。
 *
 * 判定表（target = embeddingSpaceSignature(cfg)，不含 queryPrefix）：
 *  1. 有合法签名且与 target 相同：兼容（若存在字节长度不符的坏向量则要求重嵌）。
 *  2. 库内没有任何向量：兼容（空库 / 旧向量已清空）；写路径首次提交时原子写入 target 签名。
 *  3. 有合法签名但与 target 不同（model / dim / documentPrefix 任一变化）：migration_required。
 *  4. 签名存在但损坏：有向量即 migration_required，不当作无签名旧库放行。
 *  5. 无签名 + 有向量（旧版遗留库）：
 *       - 当前 documentPrefix 非空：migration_required（绝不静默把带前缀的新向量写进旧空间）；
 *       - 向量字节长度与当前 dim 不符：migration_required。
 *       - 以上都不成立时，只有当前完整配置恰好是历史默认空间
 *         model='BAAI/bge-m3'、dim=1024、documentPrefix='' 才兼容（legacy，写路径不冒认签名）；
 *         其它同维新模型 / 非 1024 维配置一律 migration_required（reason='legacy_space_unverified'）。
 *
 * 部分 cfg 缺少合法 embeddingDim（单测 / 注入 embedder 的旧用法）时，不阻断旧行为：
 * targetValid=false，不声明维度约束、不写签名；但已声明的 model/documentPrefix 冲突
 * 与「无签名旧向量 + 非空 documentPrefix」仍会明确 migration_required。
 *
 * 纯只读，不修改库。
 */
function inspectVectorSpace(db: any, cfg: any) {
  const { target, targetValid, targetError } = resolveTarget(cfg);
  const storedState = dbm.readEmbeddingSpaceState(db);
  const { vectorCount, dimensionMismatchCount } = vectorStats(db, target.dim, targetValid);
  const stored = storedState.status === 'ok' ? storedState.signature : null;
  let status: 'compatible' | 'legacy' | 'unconstrained' | 'empty' | 'migration_required';
  let compatible: boolean;
  let reason: string | null = null;
  let establishOnWrite = false;

  if (!targetValid) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const explicitModel = c.embeddingModel === undefined || c.embeddingModel === null ? null : String(c.embeddingModel);
    if (vectorCount === 0) {
      status = 'empty'; compatible = true;
    } else if (storedState.status === 'invalid') {
      status = 'migration_required'; compatible = false; reason = 'invalid_stored_signature';
    } else if (storedState.status === 'ok') {
      const modelConflict = explicitModel !== null && stored!.model !== explicitModel;
      const prefixConflict = stored!.documentPrefix !== target.documentPrefix;
      if (modelConflict || prefixConflict) {
        status = 'migration_required'; compatible = false; reason = 'signature_mismatch';
      } else {
        status = 'unconstrained'; compatible = true;
      }
    } else if (target.documentPrefix !== '') {
      status = 'migration_required'; compatible = false; reason = 'legacy_vectors_require_reembed';
    } else {
      status = 'unconstrained'; compatible = true;
    }
  } else if (storedState.status === 'ok' && embedding.sameEmbeddingSpace(stored, target)) {
    if (vectorCount > 0 && dimensionMismatchCount > 0) {
      status = 'migration_required'; compatible = false; reason = 'stored_vector_dimension_mismatch';
    } else {
      status = 'compatible'; compatible = true;
    }
  } else if (vectorCount === 0) {
    // 空库（或旧向量已全部清空）：没有可混用的旧向量，允许用当前配置起步并落下签名。
    status = 'empty'; compatible = true; establishOnWrite = true;
  } else if (storedState.status === 'ok') {
    status = 'migration_required'; compatible = false; reason = 'signature_mismatch';
  } else if (storedState.status === 'invalid') {
    status = 'migration_required'; compatible = false; reason = 'invalid_stored_signature';
  } else if (target.documentPrefix !== '') {
    status = 'migration_required'; compatible = false; reason = 'legacy_vectors_require_reembed';
  } else if (dimensionMismatchCount > 0) {
    status = 'migration_required'; compatible = false; reason = 'legacy_dimension_mismatch';
  } else if (target.model !== LEGACY_DEFAULT_EMBEDDING_MODEL || target.dim !== LEGACY_DEFAULT_EMBEDDING_DIM) {
    // 同维新模型 / 非历史默认维度：无签名旧库无法证明同空间，绝不静默混库。
    status = 'migration_required'; compatible = false; reason = 'legacy_space_unverified';
  } else {
    // 旧版无签名库 + 历史默认空间（BAAI/bge-m3 / dim1024 / 空 documentPrefix）：
    // 兼容旧行为，保持 legacy 身份（不把旧向量冒认成当前签名）。
    status = 'legacy'; compatible = true;
  }

  const diagnostic = compatible ? null : migrationDiagnostic({
    reason, stored, target, vectorCount, dimensionMismatchCount,
  });
  return {
    compatible,
    migrationRequired: !compatible,
    status,
    reason,
    target,
    targetValid,
    targetError,
    stored,
    storedStatus: storedState.status,
    storedError: storedState.error,
    vectorCount,
    dimensionMismatchCount,
    establishOnWrite,
    diagnostic,
    /** 可直接放进 vectorChannel 返回值 skipped 的诊断码（兼容时为 null）。 */
    skipReason: compatible ? null : MIGRATION_REQUIRED,
  };
}

/** inspectVectorSpace 的断言版：不兼容时抛 EmbeddingSpaceError(code='migration_required')。 */
function assertVectorSpaceCompatible(db: any, cfg: any) {
  const space = inspectVectorSpace(db, cfg);
  if (!space.compatible) throw new EmbeddingSpaceError(space);
  return space;
}

/**
 * 原子写入一条记忆的向量 blob，并在同一事务里守护向量空间：
 *   - 不兼容（migration_required）→ 抛 EmbeddingSpaceError，不写向量、不改签名；
 *   - 空库 / 无向量 → 首次写入时顺手落下当前签名；
 *   - 无签名旧库 + 空前缀 → 允许按旧行为写，但不冒认签名。
 *
 * @returns inspectVectorSpace 结果（写入前的判定）
 */
function commitMemoryVector(db: any, memoryId: any, blob: any, cfg: any) {
  if (blob === undefined || blob === null) throw new TypeError('commitMemoryVector: 向量 blob 不能为空');
  return dbm.transaction(db, () => {
    const space = inspectVectorSpace(db, cfg);
    if (!space.compatible) throw new EmbeddingSpaceError(space);
    if (space.targetValid) {
      const byteLength = typeof blob?.byteLength === 'number' ? Number(blob.byteLength) : NaN;
      const expectedBytes = space.target.dim * 4;
      if (byteLength !== expectedBytes) {
        throw new Error(`commitMemoryVector: 向量 blob 长度 ${Number.isFinite(byteLength) ? byteLength : '未知'} 字节，与当前维度 ${space.target.dim}（${expectedBytes} 字节）不符`);
      }
      if (space.establishOnWrite) dbm.writeEmbeddingSpaceSignature(db, space.target);
    }
    dbm.updateMemory(db, memoryId, { vector: blob });
    return space;
  });
}

/**
 * 显式全量重嵌的起点：在**一个同步事务**里清空所有 memories.vector（不分状态），
 * 并把 meta 签名覆盖为当前配置对应的 target。任何一步失败整体回滚，不会留下
 * 「旧向量 + 新签名」或「新向量 + 旧签名」。之后写入的新向量都必须匹配新签名，
 * 失败行保持 NULL，因此不会出现新旧向量混合。
 *
 * @returns {{signature: any, cleared: number}}
 */
function resetVectorSpace(db: any, cfg: any) {
  const target = embedding.embeddingSpaceSignature(cfg);
  return dbm.transaction(db, () => {
    const info = db.prepare('UPDATE memories SET vector = NULL WHERE vector IS NOT NULL').run();
    const cleared = Number(info?.changes ?? 0);
    const signature = dbm.writeEmbeddingSpaceSignature(db, target);
    return { signature, cleared };
  });
}

module.exports = {
  MIGRATION_REQUIRED,
  LEGACY_DEFAULT_EMBEDDING_MODEL,
  LEGACY_DEFAULT_EMBEDDING_DIM,
  EmbeddingSpaceError,
  assertEmbeddingDimension,
  inspectVectorSpace,
  assertVectorSpaceCompatible,
  commitMemoryVector,
  resetVectorSpace,
};
