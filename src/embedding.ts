'use strict';
/**
 * Embedding 前缀与「文档向量空间」签名。
 *
 * 这里只做纯字符串 / 纯配置计算，不碰数据库、不碰网络，也**不会**在 llm.embed
 * 里隐式拼前缀。调用方必须在 embedding 请求边界显式区分：
 *   - 文档入库（新增记忆向量、批量写向量、全量重嵌）→ kind = 'document'
 *   - 查询召回（vectorChannel 的查询向量）          → kind = 'query'
 *
 * 前缀按配置原样直接拼接，不自动补空格 / 冒号 / 换行；需要分隔符就写进配置
 * 字符串本身（例如 embeddingDocumentPrefix: 'passage: '）。前缀为空串时原文
 * 原样透传，行为与没有前缀功能的旧版本完全一致。
 *
 * 文档向量空间签名只包含 model、dim、documentPrefix：
 *   - 它描述的是「库里已存的文档向量」所在的空间；
 *   - queryPrefix 只影响查询时临时算出的查询向量，不改变任何已存向量，
 *     所以刻意不进入签名——改 queryPrefix 不要求重嵌文档；
 *   - 改 documentPrefix / model / dim 中任一项都会改变签名，必须全量重嵌。
 */

type EmbeddingKind = 'query' | 'document';

interface EmbeddingSpaceSignature {
  model: string;
  dim: number;
  documentPrefix: string;
}

/** 配置里的前缀值归一化为字符串；缺省 / null 即空串，不 trim、不改写空白。 */
function normalizeEmbeddingPrefix(value: any): string {
  if (value === undefined || value === null) return '';
  return String(value);
}

/** 校验前缀作用对象，返回对应的 cfg 键与归一化前缀。 */
function prefixForKind(kind: any, cfg: any): { key: 'embeddingQueryPrefix' | 'embeddingDocumentPrefix'; prefix: string } {
  let key: 'embeddingQueryPrefix' | 'embeddingDocumentPrefix';
  if (kind === 'query') key = 'embeddingQueryPrefix';
  else if (kind === 'document') key = 'embeddingDocumentPrefix';
  else throw new TypeError(`applyEmbeddingPrefix: kind 必须是 "query" 或 "document"，收到 ${JSON.stringify(kind)}`);
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  return { key, prefix: normalizeEmbeddingPrefix(c[key]) };
}

/** 读取某一类请求实际生效的前缀（query / document）。 */
function embeddingPrefix(kind: any, cfg: any = {}): string {
  return prefixForKind(kind, cfg).prefix;
}

/**
 * 给一段文本套上 embedding 指令前缀。
 *
 * @param text 原始文本（调用方保证是字符串；空前缀时原样透传，完全保持旧行为）
 * @param kind 'query' 读取 cfg.embeddingQueryPrefix；'document' 读取 cfg.embeddingDocumentPrefix
 * @param cfg  已解析配置（缺省视为空前缀）
 * @returns 前缀 + 原文；前缀为空串时返回原 text，不加任何分隔符或改动
 */
function applyEmbeddingPrefix(text: any, kind: any, cfg: any = {}): any {
  const { prefix } = prefixForKind(kind, cfg);
  if (prefix === '') return text;
  return prefix + String(text ?? '');
}

/**
 * 当前配置对应的文档向量空间签名。
 * 不含 queryPrefix；model 原样保留（不 trim，避免与实际发给 API 的模型名不一致）。
 */
function embeddingSpaceSignature(cfg: any = {}): EmbeddingSpaceSignature {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const model = c.embeddingModel === undefined || c.embeddingModel === null ? '' : String(c.embeddingModel);
  const dim = Number(c.embeddingDim);
  if (!Number.isInteger(dim) || dim <= 0) {
    throw new RangeError(`embeddingSpaceSignature: embeddingDim 必须为正整数，收到 ${JSON.stringify(c.embeddingDim)}`);
  }
  return {
    model,
    dim,
    documentPrefix: normalizeEmbeddingPrefix(c.embeddingDocumentPrefix),
  };
}

/**
 * 把外部输入（JSON 字符串或对象）收窄成规范签名；形状不合法返回 null。
 * 只认 model:string、dim:正整数、documentPrefix:string，额外字段一律丢弃。
 */
function parseEmbeddingSpaceSignature(input: any): EmbeddingSpaceSignature | null {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.model !== 'string') return null;
  if (!Number.isInteger(value.dim) || value.dim <= 0) return null;
  if (typeof value.documentPrefix !== 'string') return null;
  return { model: value.model, dim: value.dim, documentPrefix: value.documentPrefix };
}

/** 两个签名是否代表同一文档向量空间（model、dim、documentPrefix 全等）。 */
function sameEmbeddingSpace(a: any, b: any): boolean {
  const left = parseEmbeddingSpaceSignature(a);
  const right = parseEmbeddingSpaceSignature(b);
  if (!left || !right) return false;
  return left.model === right.model && left.dim === right.dim && left.documentPrefix === right.documentPrefix;
}

/** 规范序列化（固定键序），用于写 meta；非法签名直接抛错，避免写入半个签名。 */
function serializeEmbeddingSpaceSignature(signature: any): string {
  const canonical = parseEmbeddingSpaceSignature(signature);
  if (!canonical) throw new TypeError('serializeEmbeddingSpaceSignature: 非法向量空间签名');
  return JSON.stringify({ model: canonical.model, dim: canonical.dim, documentPrefix: canonical.documentPrefix });
}

/** 给人看的签名摘要（前缀用 JSON.stringify 显示空白，方便排查 'passage: ' 与 'passage:'）。 */
function describeEmbeddingSpaceSignature(signature: any): string {
  const canonical = parseEmbeddingSpaceSignature(signature);
  if (!canonical) return '(无有效签名)';
  return `model=${JSON.stringify(canonical.model)} dim=${canonical.dim} documentPrefix=${JSON.stringify(canonical.documentPrefix)}`;
}

module.exports = {
  normalizeEmbeddingPrefix,
  embeddingPrefix,
  applyEmbeddingPrefix,
  embeddingSpaceSignature,
  parseEmbeddingSpaceSignature,
  sameEmbeddingSpace,
  serializeEmbeddingSpaceSignature,
  describeEmbeddingSpaceSignature,
};
