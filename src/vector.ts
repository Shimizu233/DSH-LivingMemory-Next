'use strict';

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

module.exports = { assertEmbeddingDimension };
