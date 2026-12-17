'use strict';

/**
 * embedding 前缀 / 文档向量空间签名 / 全量重嵌工具测试。
 *
 * 所有数据库都建在 os.tmpdir() 下的临时目录里，测试结束即删除；
 * 绝不读取或写入真实默认库（~/.dsh/dsh-livingmemory/...）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const DIST_SRC = path.join(ROOT, 'dist', 'src');
const DIST_READY = fs.existsSync(path.join(DIST_SRC, 'embedding.js'))
  && fs.existsSync(path.join(DIST_SRC, 'vector.js'))
  && fs.existsSync(path.join(DIST_SRC, 'db.js'));
const skip = DIST_READY ? false : 'dist 尚未构建 embedding/vector/db，请先 npm run build';

const embedding = DIST_READY ? require(path.join(DIST_SRC, 'embedding.js')) : null;
const vector = DIST_READY ? require(path.join(DIST_SRC, 'vector.js')) : null;
const dbm = DIST_READY ? require(path.join(DIST_SRC, 'db.js')) : null;
const llm = DIST_READY ? require(path.join(DIST_SRC, 'llm.js')) : null;
const backfill = DIST_READY ? require(path.join(ROOT, 'tools', 'backfill-vectors.cjs')) : null;

function makeTempDb(t, prefix = 'livingmemory-embed-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(root, 'memory.sqlite3');
  const opened = dbm.openDb(file);
  let closed = false;
  const close = () => { if (!closed) { closed = true; try { opened.close(); } catch { /* ignore */ } } };
  t.after(() => {
    close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file, opened, db: opened.db };
}

function cfgOf(over = {}) {
  return {
    embedding: 'full',
    embeddingModel: 'test-model',
    embeddingDim: 4,
    embeddingDocumentPrefix: '',
    embeddingQueryPrefix: '',
    ...over,
  };
}

/** 历史旧版无签名向量的默认空间：BAAI/bge-m3 + 1024 维 + 空 documentPrefix。 */
function legacyCfg(over = {}) {
  return cfgOf({
    embeddingModel: 'BAAI/bge-m3',
    embeddingDim: 1024,
    embeddingDocumentPrefix: '',
    ...over,
  });
}

/** 构造 1024 维旧向量值：首维放标记值，其余为 0。 */
function legacyValues(marker = 9) {
  const values = new Array(1024).fill(0);
  values[0] = marker;
  return values;
}

function blobOf(values) {
  return llm.toBlob(values);
}

function valuesOf(buffer) {
  return Array.from(llm.fromBlob(buffer));
}

function addMemory(db, content, values = null, status = 'active') {
  return dbm.insertMemory(db, {
    content,
    content_tokens: '',
    status,
    vector: values ? blobOf(values) : null,
  });
}

function rawVector(db, id) {
  return db.prepare('SELECT vector FROM memories WHERE id = ?').get(id).vector;
}

function signatureRaw(db) {
  return dbm.readMeta(db, dbm.EMBEDDING_SPACE_META_KEY);
}

function makeFakeEmbedder({ failWhen = null, dim = 4 } = {}) {
  const calls = [];
  const fn = async (text) => {
    calls.push(String(text));
    if (typeof failWhen === 'function' && failWhen(String(text))) throw new Error('fake embedding unavailable');
    // 首维为文本长度、末位固定 1，与旧向量 [9,0,0,0..] / 全零占位明显区分。
    const out = new Array(dim).fill(0);
    out[0] = String(text).length;
    out[dim - 1] = 1;
    return out;
  };
  return { fn, calls };
}

// ── 纯函数：前缀 ─────────────────────────────────────────────

test('applyEmbeddingPrefix：空前缀原样透传，query/document 各取各的前缀且不自动补分隔符', { skip }, () => {
  assert.equal(embedding.applyEmbeddingPrefix('原文', 'query', {}), '原文');
  assert.equal(embedding.applyEmbeddingPrefix('原文', 'document', {}), '原文');
  assert.equal(embedding.applyEmbeddingPrefix('原文', 'query'), '原文');
  const weird = '  前后空白\n\t保持原样  ';
  assert.equal(embedding.applyEmbeddingPrefix(weird, 'document', { embeddingQueryPrefix: 'query: ' }), weird);

  const cfg = { embeddingQueryPrefix: 'query: ', embeddingDocumentPrefix: 'passage: ' };
  assert.equal(embedding.applyEmbeddingPrefix('你好', 'query', cfg), 'query: 你好');
  assert.equal(embedding.applyEmbeddingPrefix('你好', 'document', cfg), 'passage: 你好');
  assert.equal(embedding.applyEmbeddingPrefix('你好', 'document', { embeddingQueryPrefix: 'query: ' }), '你好');

  // 不自动加空格 / 冒号：前缀按配置原样直接拼接。
  const tight = { embeddingQueryPrefix: 'Q:', embeddingDocumentPrefix: 'D:' };
  assert.equal(embedding.applyEmbeddingPrefix('text', 'query', tight), 'Q:text');
  assert.equal(embedding.applyEmbeddingPrefix('text', 'document', tight), 'D:text');
  assert.equal(embedding.embeddingPrefix('document', { embeddingDocumentPrefix: ' \n' }), ' \n');
  assert.equal(embedding.normalizeEmbeddingPrefix(null), '');
  assert.equal(embedding.normalizeEmbeddingPrefix(undefined), '');
  assert.equal(embedding.normalizeEmbeddingPrefix('  '), '  ');

  assert.throws(() => embedding.applyEmbeddingPrefix('x', 'doc', cfg), TypeError);
  assert.throws(() => embedding.applyEmbeddingPrefix('x', 'QUERY', cfg), TypeError);
});

// ── 纯函数：签名 ─────────────────────────────────────────────

test('embeddingSpaceSignature：含 model/dim/documentPrefix；queryPrefix 变化不改变签名', { skip }, () => {
  const baseCfg = {
    embeddingModel: 'BAAI/bge-m3',
    embeddingDim: 1024,
    embeddingDocumentPrefix: 'passage: ',
    embeddingQueryPrefix: 'query: ',
  };
  const base = embedding.embeddingSpaceSignature(baseCfg);
  assert.deepEqual(base, { model: 'BAAI/bge-m3', dim: 1024, documentPrefix: 'passage: ' });
  assert.equal('queryPrefix' in base, false);

  const otherQuery = embedding.embeddingSpaceSignature({ ...baseCfg, embeddingQueryPrefix: '另一套查询指令：' });
  assert.deepEqual(otherQuery, base);
  assert.equal(embedding.sameEmbeddingSpace(base, otherQuery), true);

  assert.equal(embedding.sameEmbeddingSpace(base, embedding.embeddingSpaceSignature({ ...baseCfg, embeddingDocumentPrefix: '' })), false);
  assert.equal(embedding.sameEmbeddingSpace(base, embedding.embeddingSpaceSignature({ ...baseCfg, embeddingDocumentPrefix: 'passage:' })), false);
  assert.equal(embedding.sameEmbeddingSpace(base, embedding.embeddingSpaceSignature({ ...baseCfg, embeddingModel: 'other' })), false);
  assert.equal(embedding.sameEmbeddingSpace(base, embedding.embeddingSpaceSignature({ ...baseCfg, embeddingDim: 768 })), false);
  assert.equal(embedding.sameEmbeddingSpace(base, null), false);

  // 缺省前缀 = 空串
  assert.deepEqual(
    embedding.embeddingSpaceSignature({ embeddingModel: 'm', embeddingDim: 4 }),
    { model: 'm', dim: 4, documentPrefix: '' },
  );
  assert.throws(() => embedding.embeddingSpaceSignature({ embeddingModel: 'm', embeddingDim: 0 }), RangeError);
  assert.throws(() => embedding.embeddingSpaceSignature({ embeddingModel: 'm', embeddingDim: 3.5 }), RangeError);

  const serialized = embedding.serializeEmbeddingSpaceSignature(base);
  assert.equal(serialized, '{"model":"BAAI/bge-m3","dim":1024,"documentPrefix":"passage: "}');
  assert.deepEqual(embedding.parseEmbeddingSpaceSignature(serialized), base);
  assert.deepEqual(embedding.parseEmbeddingSpaceSignature({ ...base, extra: 'ignored' }), base);
  assert.equal(embedding.parseEmbeddingSpaceSignature('{bad'), null);
  assert.equal(embedding.parseEmbeddingSpaceSignature({ model: 'm', dim: '4', documentPrefix: '' }), null);
  assert.equal(embedding.parseEmbeddingSpaceSignature({ model: 'm', dim: 4 }), null);
  assert.equal(embedding.parseEmbeddingSpaceSignature({ model: 'm', dim: -1, documentPrefix: '' }), null);
  assert.equal(embedding.describeEmbeddingSpaceSignature(base).includes('documentPrefix="passage: "'), true);
});

// ── db meta 读写 / 校验 ─────────────────────────────────────

test('db meta：向量空间签名可写、可读、三态校验（missing/ok/invalid）', { skip }, (t) => {
  const { db } = makeTempDb(t);
  assert.equal(dbm.EMBEDDING_SPACE_META_KEY, 'embedding_space_signature');
  assert.equal(dbm.readEmbeddingSpaceState(db).status, 'missing');
  assert.equal(dbm.readEmbeddingSpaceSignature(db), null);

  const sig = { model: 'm1', dim: 4, documentPrefix: 'passage: ' };
  const written = dbm.writeEmbeddingSpaceSignature(db, sig);
  assert.deepEqual(written, sig);
  assert.equal(signatureRaw(db), '{"model":"m1","dim":4,"documentPrefix":"passage: "}');
  assert.deepEqual(dbm.readEmbeddingSpaceState(db), {
    status: 'ok', signature: sig, raw: signatureRaw(db), error: null,
  });
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), sig);

  assert.throws(() => dbm.writeEmbeddingSpaceSignature(db, { model: 'm1', dim: 0, documentPrefix: '' }), TypeError);
  assert.throws(() => dbm.writeEmbeddingSpaceSignature(db, null), TypeError);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), sig, '非法写入不能破坏已有签名');

  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('{not-json', dbm.EMBEDDING_SPACE_META_KEY);
  const broken = dbm.readEmbeddingSpaceState(db);
  assert.equal(broken.status, 'invalid');
  assert.equal(broken.signature, null);
  assert.match(broken.error, /JSON/);
  assert.equal(dbm.readEmbeddingSpaceSignature(db), null);

  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('{"model":"m1","dim":4}', dbm.EMBEDDING_SPACE_META_KEY);
  assert.equal(dbm.readEmbeddingSpaceState(db).status, 'invalid');

  dbm.writeEmbeddingSpaceSignature(db, sig);
  assert.equal(dbm.readEmbeddingSpaceState(db).status, 'ok');
  dbm.clearEmbeddingSpaceSignature(db);
  assert.equal(dbm.readEmbeddingSpaceState(db).status, 'missing');
});

// ── 兼容 / 迁移判定矩阵 ─────────────────────────────────────

test('inspectVectorSpace：空库任意前缀兼容；写路径需确立签名', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const plain = vector.inspectVectorSpace(db, cfgOf());
  assert.equal(plain.compatible, true);
  assert.equal(plain.status, 'empty');
  assert.equal(plain.establishOnWrite, true);
  assert.equal(plain.migrationRequired, false);
  assert.equal(plain.diagnostic, null);
  assert.equal(plain.skipReason, null);

  const prefixed = vector.inspectVectorSpace(db, cfgOf({ embeddingDocumentPrefix: 'passage: ', embeddingQueryPrefix: 'query: ' }));
  assert.equal(prefixed.compatible, true);
  assert.equal(prefixed.status, 'empty');
  assert.equal(prefixed.establishOnWrite, true);
  assert.equal(signatureRaw(db), null, '只读校验不能写 meta');
});

test('部分 cfg（缺 embeddingDim，注入 embedder 的旧用法）：不阻断旧行为、不冒认签名，但已声明前缀冲突仍拦截', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const oldId = addMemory(db, '旧记忆', [9, 0, 0, 0]);
  // 旧测试常见写法：只给 { embedding: 'full' }，没有 model/dim。
  const partial = { embedding: 'full' };
  const legacy = vector.inspectVectorSpace(db, partial);
  assert.equal(legacy.compatible, true);
  assert.equal(legacy.status, 'unconstrained');
  assert.equal(legacy.targetValid, false);
  assert.equal(legacy.establishOnWrite, false);
  assert.equal(legacy.diagnostic, null);
  assert.equal(signatureRaw(db), null);

  // 兼容：允许继续按旧行为写入，但仍不写签名（没有合法 dim 可签）。
  const newId = addMemory(db, '新记忆', null);
  const committed = vector.commitMemoryVector(db, newId, blobOf([1, 2, 3, 4]), partial);
  assert.equal(committed.targetValid, false);
  assert.equal(committed.compatible, true);
  assert.equal(valuesOf(rawVector(db, newId))[3], 4);
  assert.equal(signatureRaw(db), null);
  assert.deepEqual(valuesOf(rawVector(db, oldId)), [9, 0, 0, 0]);

  // 即使缺 dim，显式启用非空 documentPrefix 仍不能混入无签名旧库。
  const prefixedPartial = vector.inspectVectorSpace(db, { embedding: 'full', embeddingDocumentPrefix: 'passage: ' });
  assert.equal(prefixedPartial.compatible, false);
  assert.equal(prefixedPartial.reason, 'legacy_vectors_require_reembed');
  assert.match(prefixedPartial.diagnostic, /^migration_required:/);
  assert.throws(() => vector.commitMemoryVector(db, newId, blobOf([0, 0, 0, 1]), { embedding: 'full', embeddingDocumentPrefix: 'passage: ' }), vector.EmbeddingSpaceError);
  assert.equal(valuesOf(rawVector(db, newId))[3], 4, '被拒绝的写入不能覆盖旧值');

  // 已签名库：部分 cfg 显式声明的 documentPrefix / model 与库内冲突也要拦截。
  dbm.writeEmbeddingSpaceSignature(db, { model: 'test-model', dim: 4, documentPrefix: '' });
  assert.equal(vector.inspectVectorSpace(db, partial).compatible, true);
  assert.equal(vector.inspectVectorSpace(db, { embedding: 'full', embeddingModel: 'test-model' }).compatible, true);
  const modelConflict = vector.inspectVectorSpace(db, { embedding: 'full', embeddingModel: 'other-model' });
  assert.equal(modelConflict.compatible, false);
  assert.equal(modelConflict.reason, 'signature_mismatch');
  const prefixConflict = vector.inspectVectorSpace(db, { embedding: 'full', embeddingDocumentPrefix: 'passage: ' });
  assert.equal(prefixConflict.compatible, false);
  assert.equal(prefixConflict.reason, 'signature_mismatch');
});

test('inspectVectorSpace：无签名旧库仅历史默认空间（BAAI/bge-m3 + 1024 + 空前缀）legacy 兼容；非空前缀明确 migration_required', { skip }, (t) => {
  assert.equal(vector.LEGACY_DEFAULT_EMBEDDING_MODEL, 'BAAI/bge-m3');
  assert.equal(vector.LEGACY_DEFAULT_EMBEDDING_DIM, 1024);
  const { db } = makeTempDb(t);
  const id = addMemory(db, '旧记忆', legacyValues(9));
  const legacy = vector.inspectVectorSpace(db, legacyCfg());
  assert.equal(legacy.compatible, true);
  assert.equal(legacy.status, 'legacy');
  assert.equal(legacy.migrationRequired, false);
  assert.equal(legacy.reason, null);
  assert.equal(legacy.establishOnWrite, false);
  assert.equal(legacy.storedStatus, 'missing');
  assert.equal(legacy.stored, null);
  assert.equal(legacy.vectorCount, 1);
  assert.equal(legacy.diagnostic, null);
  assert.equal(legacy.skipReason, null);
  assert.equal(legacy.dimensionMismatchCount, 0);
  const oldValues = valuesOf(rawVector(db, id));
  assert.equal(oldValues.length, 1024);
  assert.equal(oldValues[0], 9);

  // 只改 queryPrefix：文档空间不变，仍是兼容的历史默认旧库。
  const queryOnly = vector.inspectVectorSpace(db, legacyCfg({ embeddingQueryPrefix: 'query: ' }));
  assert.equal(queryOnly.compatible, true);
  assert.equal(queryOnly.status, 'legacy');

  // 非空 documentPrefix：旧向量绝不能静默混入新空间。
  const targetCfg = legacyCfg({ embeddingDocumentPrefix: 'passage: ', embeddingQueryPrefix: 'query: ' });
  const need = vector.inspectVectorSpace(db, targetCfg);
  assert.equal(need.compatible, false);
  assert.equal(need.migrationRequired, true);
  assert.equal(need.status, 'migration_required');
  assert.equal(need.reason, 'legacy_vectors_require_reembed');
  assert.equal(need.skipReason, 'migration_required');
  assert.equal(need.vectorCount, 1);
  assert.match(need.diagnostic, /^migration_required:/);
  assert.match(need.diagnostic, /--full-reembed --apply/);
  assert.equal(need.storedStatus, 'missing');
  assert.equal(signatureRaw(db), null, '判定只读，不改签名');
  assert.deepEqual(valuesOf(rawVector(db, id)), oldValues, '判定只读，不清旧向量');

  assert.equal(vector.assertVectorSpaceCompatible(db, legacyCfg()).status, 'legacy');
  assert.throws(
    () => vector.assertVectorSpaceCompatible(db, targetCfg),
    (error) => error instanceof vector.EmbeddingSpaceError
      && error.code === 'migration_required'
      && /^migration_required:/.test(error.message)
      && error.diagnostics.reason === 'legacy_vectors_require_reembed',
  );

  // 旧向量字节长度与当前 dim 不符：不能按旧行为静默 cosine=0。
  const dimChanged = vector.inspectVectorSpace(db, legacyCfg({ embeddingDim: 8 }));
  assert.equal(dimChanged.compatible, false);
  assert.equal(dimChanged.reason, 'legacy_dimension_mismatch');
  assert.equal(dimChanged.dimensionMismatchCount, 1);
  assert.match(dimChanged.diagnostic, /^migration_required:/);
});

test('inspectVectorSpace：无签名旧向量遇同维新 model / 非历史默认维度一律 migration_required（legacy_space_unverified）', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const id = addMemory(db, '旧记忆 1024', legacyValues(9));
  const oldValues = valuesOf(rawVector(db, id));

  // 同维（1024）但换了模型、空 documentPrefix：维度碰巧一致不能证明同空间。
  const sameDimNewModel = vector.inspectVectorSpace(db, legacyCfg({ embeddingModel: 'BAAI/bge-large-zh-v1.5' }));
  assert.equal(sameDimNewModel.compatible, false);
  assert.equal(sameDimNewModel.migrationRequired, true);
  assert.equal(sameDimNewModel.status, 'migration_required');
  assert.equal(sameDimNewModel.reason, 'legacy_space_unverified');
  assert.equal(sameDimNewModel.skipReason, 'migration_required');
  assert.equal(sameDimNewModel.vectorCount, 1);
  assert.equal(sameDimNewModel.dimensionMismatchCount, 0);
  assert.equal(sameDimNewModel.targetValid, true);
  assert.match(sameDimNewModel.diagnostic, /^migration_required:/);
  assert.match(sameDimNewModel.diagnostic, /BAAI\/bge-m3/);
  assert.match(sameDimNewModel.diagnostic, /1024/);
  assert.match(sameDimNewModel.diagnostic, /BAAI\/bge-large-zh-v1\.5/);
  assert.match(sameDimNewModel.diagnostic, /--full-reembed --apply/);
  assert.throws(
    () => vector.assertVectorSpaceCompatible(db, legacyCfg({ embeddingModel: 'BAAI/bge-large-zh-v1.5' })),
    (error) => error instanceof vector.EmbeddingSpaceError
      && error.code === 'migration_required'
      && error.diagnostics.reason === 'legacy_space_unverified',
  );
  assert.deepEqual(valuesOf(rawVector(db, id)), oldValues, '只读判定：旧向量不变');
  assert.equal(signatureRaw(db), null, '只读判定：不写签名');
  assert.equal(sameDimNewModel.storedStatus, 'missing');

  // 默认模型名但维度不是历史 1024：同样不能沿用 legacy 兼容。
  const defaultModelOtherDim = vector.inspectVectorSpace(db, legacyCfg({ embeddingDim: 8 }));
  assert.equal(defaultModelOtherDim.compatible, false);
  assert.equal(defaultModelOtherDim.migrationRequired, true);
  assert.match(defaultModelOtherDim.diagnostic, /^migration_required:/);

  // 另一类旧库：无签名旧向量本身就是 4 维（非历史 1024 默认）。
  const small = makeTempDb(t, 'livingmemory-embed-legacy-small-');
  const smallId = addMemory(small.db, '旧记忆 4 维', [9, 0, 0, 0]);
  const smallOld = valuesOf(rawVector(small.db, smallId));
  // 即使当前 cfg 的 dim 与旧向量字节长度完全一致（4 维，dimensionMismatch=0），
  // 只要不是历史默认空间就不能证明同空间。
  for (const probe of [
    cfgOf({ embeddingModel: 'test-model', embeddingDim: 4 }), // 同维新 model
    cfgOf({ embeddingModel: 'BAAI/bge-m3', embeddingDim: 4 }), // 默认模型名但非 1024 维
  ]) {
    const verdict = vector.inspectVectorSpace(small.db, probe);
    assert.equal(verdict.compatible, false);
    assert.equal(verdict.migrationRequired, true);
    assert.equal(verdict.status, 'migration_required');
    assert.equal(verdict.reason, 'legacy_space_unverified');
    assert.equal(verdict.dimensionMismatchCount, 0);
    assert.match(verdict.diagnostic, /^migration_required:/);
  }
  assert.deepEqual(valuesOf(rawVector(small.db, smallId)), smallOld);
  assert.equal(signatureRaw(small.db), null);
});

test('inspectVectorSpace：已签名库按 model/dim/documentPrefix 校验，queryPrefix 变化不影响兼容', { skip }, (t) => {
  const { db } = makeTempDb(t);
  addMemory(db, '旧记忆', [9, 0, 0, 0]);
  dbm.writeEmbeddingSpaceSignature(db, { model: 'test-model', dim: 4, documentPrefix: '' });

  const ok = vector.inspectVectorSpace(db, cfgOf());
  assert.equal(ok.compatible, true);
  assert.equal(ok.status, 'compatible');
  assert.equal(ok.storedStatus, 'ok');
  assert.equal(ok.establishOnWrite, false);
  assert.deepEqual(ok.stored, { model: 'test-model', dim: 4, documentPrefix: '' });

  assert.equal(vector.inspectVectorSpace(db, cfgOf({ embeddingQueryPrefix: 'query: ' })).compatible, true);

  const docChanged = vector.inspectVectorSpace(db, cfgOf({ embeddingDocumentPrefix: 'passage: ' }));
  assert.equal(docChanged.compatible, false);
  assert.equal(docChanged.reason, 'signature_mismatch');
  assert.match(docChanged.diagnostic, /^migration_required:/);
  assert.match(docChanged.diagnostic, /documentPrefix="passage: "/);
  assert.match(docChanged.diagnostic, /--full-reembed --apply/);

  const modelChanged = vector.inspectVectorSpace(db, cfgOf({ embeddingModel: 'other-model' }));
  assert.equal(modelChanged.compatible, false);
  assert.equal(modelChanged.reason, 'signature_mismatch');

  const dimChanged = vector.inspectVectorSpace(db, cfgOf({ embeddingDim: 8 }));
  assert.equal(dimChanged.compatible, false);
  assert.equal(dimChanged.reason, 'signature_mismatch');

  // 反向：已签名带前缀的空间，切回空前缀同样要重嵌。
  dbm.writeEmbeddingSpaceSignature(db, { model: 'test-model', dim: 4, documentPrefix: 'passage: ' });
  assert.equal(vector.inspectVectorSpace(db, cfgOf({ embeddingDocumentPrefix: 'passage: ', embeddingQueryPrefix: 'x' })).compatible, true);
  const backToPlain = vector.inspectVectorSpace(db, cfgOf());
  assert.equal(backToPlain.compatible, false);
  assert.equal(backToPlain.reason, 'signature_mismatch');
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'test-model', dim: 4, documentPrefix: 'passage: ' });
});

test('inspectVectorSpace：签名损坏 + 有向量 → migration_required；无向量可重新确立', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const id = addMemory(db, '旧记忆', [9, 0, 0, 0]);
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(dbm.EMBEDDING_SPACE_META_KEY, '{bad');

  const broken = vector.inspectVectorSpace(db, cfgOf());
  assert.equal(broken.compatible, false);
  assert.equal(broken.reason, 'invalid_stored_signature');
  assert.equal(broken.storedStatus, 'invalid');
  assert.match(broken.diagnostic, /^migration_required:/);
  assert.match(broken.diagnostic, /embedding_space_signature/);

  // 清掉全部向量后（例如外部重建），损坏签名不阻塞重新起步。
  db.prepare('UPDATE memories SET vector = NULL WHERE id = ?').run(id);
  const rebuilt = vector.inspectVectorSpace(db, cfgOf({ embeddingDocumentPrefix: 'passage: ' }));
  assert.equal(rebuilt.compatible, true);
  assert.equal(rebuilt.status, 'empty');
  assert.equal(rebuilt.establishOnWrite, true);
});

// ── 原子提交 / 清空 ──────────────────────────────────────────

test('commitMemoryVector：空库首次写入原子确立签名；不兼容时拒绝写入且旧向量保持原样', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const id = addMemory(db, '第一条', null);
  const prefixed = cfgOf({ embeddingDocumentPrefix: 'passage: ' });
  const first = vector.commitMemoryVector(db, id, blobOf([1, 2, 3, 4]), prefixed);
  assert.equal(first.status, 'empty');
  assert.equal(first.establishOnWrite, true);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'test-model', dim: 4, documentPrefix: 'passage: ' });
  assert.deepEqual(valuesOf(rawVector(db, id)), [1, 2, 3, 4]);

  // 同一空间继续写：允许。
  const second = vector.commitMemoryVector(db, id, blobOf([5, 6, 7, 8]), prefixed);
  assert.equal(second.compatible, true);
  assert.deepEqual(valuesOf(rawVector(db, id)), [5, 6, 7, 8]);

  // 改成另一套文档前缀：拒绝覆盖，不静默混入新向量。
  const otherDocPrefix = cfgOf({ embeddingDocumentPrefix: 'query: ' });
  assert.throws(
    () => vector.commitMemoryVector(db, id, blobOf([0, 0, 0, 1]), otherDocPrefix),
    (error) => error instanceof vector.EmbeddingSpaceError && error.code === 'migration_required',
  );
  assert.deepEqual(valuesOf(rawVector(db, id)), [5, 6, 7, 8]);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'test-model', dim: 4, documentPrefix: 'passage: ' });

  // 更换模型 / 维度同样拒绝。
  assert.throws(() => vector.commitMemoryVector(db, id, blobOf([0, 0, 0, 1]), cfgOf({ embeddingModel: 'other', embeddingDocumentPrefix: 'passage: ' })), vector.EmbeddingSpaceError);
  assert.deepEqual(valuesOf(rawVector(db, id)), [5, 6, 7, 8]);

  // 只改 queryPrefix：文档空间不变，允许写。
  const newQuery = cfgOf({ embeddingDocumentPrefix: 'passage: ', embeddingQueryPrefix: 'brand-new query prefix: ' });
  vector.commitMemoryVector(db, id, blobOf([1, 1, 1, 1]), newQuery);
  assert.deepEqual(valuesOf(rawVector(db, id)), [1, 1, 1, 1]);

  // blob 字节长度与声明维度不符：拒绝且不改向量。
  assert.throws(() => vector.commitMemoryVector(db, id, Buffer.alloc(8), newQuery), /字节/);
  assert.deepEqual(valuesOf(rawVector(db, id)), [1, 1, 1, 1]);
});

test('commitMemoryVector：无签名旧库仅历史默认空间空前缀允许写且不冒认签名；同维新 model / 非空前缀拒绝写入', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const oldId = addMemory(db, '旧', legacyValues(9));
  const newId = addMemory(db, '新', null);
  const oldValues = valuesOf(rawVector(db, oldId));

  assert.throws(
    () => vector.commitMemoryVector(db, newId, blobOf(legacyValues(1)), legacyCfg({ embeddingDocumentPrefix: 'passage: ' })),
    (error) => error instanceof vector.EmbeddingSpaceError && error.diagnostics.reason === 'legacy_vectors_require_reembed',
  );
  assert.equal(rawVector(db, newId), null);
  assert.equal(signatureRaw(db), null);
  assert.deepEqual(valuesOf(rawVector(db, oldId)), oldValues);

  // 同维新 model + 空 documentPrefix：旧库无签名、无法证明同空间，写前拒绝且旧向量不变。
  const sameDimNewModel = legacyCfg({ embeddingModel: 'new-model' });
  assert.throws(
    () => vector.commitMemoryVector(db, newId, blobOf(legacyValues(1)), sameDimNewModel),
    (error) => error instanceof vector.EmbeddingSpaceError
      && error.code === 'migration_required'
      && error.diagnostics.reason === 'legacy_space_unverified'
      && /^migration_required:/.test(error.message),
  );
  assert.equal(rawVector(db, newId), null, '被拒绝的新向量不能写入');
  assert.equal(signatureRaw(db), null);
  assert.deepEqual(valuesOf(rawVector(db, oldId)), oldValues, '被拒绝的写入不能改动旧向量');

  // 历史默认空间（BAAI/bge-m3 + 1024 + 空 documentPrefix）：允许按旧行为写，但不冒认签名。
  const space = vector.commitMemoryVector(db, newId, blobOf(legacyValues(1)), legacyCfg());
  assert.equal(space.status, 'legacy');
  assert.equal(space.compatible, true);
  const newValues = valuesOf(rawVector(db, newId));
  assert.equal(newValues.length, 1024);
  assert.equal(newValues[0], 1);
  assert.deepEqual(valuesOf(rawVector(db, oldId)), oldValues);
  assert.equal(signatureRaw(db), null, '旧库保持 legacy 身份，不把旧向量冒认成当前签名');

  // 写入后仍是无签名旧库：之后启用非空前缀或换同维新模型都必须显式迁移。
  assert.equal(vector.inspectVectorSpace(db, legacyCfg({ embeddingDocumentPrefix: 'passage: ' })).reason, 'legacy_vectors_require_reembed');
  assert.equal(vector.inspectVectorSpace(db, sameDimNewModel).reason, 'legacy_space_unverified');
});

test('commitMemoryVector：写失败时连同首次签名一起回滚', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const id = addMemory(db, '会被拦截', null);
  db.exec(`CREATE TRIGGER block_vector_write BEFORE UPDATE OF vector ON memories
    WHEN NEW.vector IS NOT NULL BEGIN SELECT RAISE(ABORT, 'vector write blocked'); END`);
  assert.throws(
    () => vector.commitMemoryVector(db, id, blobOf([1, 2, 3, 4]), cfgOf({ embeddingDocumentPrefix: 'passage: ' })),
    /vector write blocked/,
  );
  assert.equal(signatureRaw(db), null, '签名写入必须与向量写入同生共死');
  assert.equal(rawVector(db, id), null);
});

test('resetVectorSpace：单事务清空所有状态旧向量并写新签名；失败整体回滚', { skip }, (t) => {
  const { db } = makeTempDb(t);
  const a = addMemory(db, '活跃', [9, 0, 0, 0], 'active');
  const f = addMemory(db, '遗忘', [8, 0, 0, 0], 'forgotten');
  const n = addMemory(db, '本来就没向量', null, 'dormant');
  dbm.writeEmbeddingSpaceSignature(db, { model: 'old-model', dim: 4, documentPrefix: 'old: ' });

  // 先注入故障验证原子性：清空向量那一步失败时签名与旧向量都不变。
  db.exec(`CREATE TRIGGER block_vector_clear BEFORE UPDATE OF vector ON memories
    WHEN NEW.vector IS NULL BEGIN SELECT RAISE(ABORT, 'vector clear blocked'); END`);
  assert.throws(() => vector.resetVectorSpace(db, cfgOf({ embeddingModel: 'new-model', embeddingDocumentPrefix: 'passage: ' })), /vector clear blocked/);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'old-model', dim: 4, documentPrefix: 'old: ' });
  assert.deepEqual(valuesOf(rawVector(db, a)), [9, 0, 0, 0]);
  assert.deepEqual(valuesOf(rawVector(db, f)), [8, 0, 0, 0]);
  db.exec('DROP TRIGGER block_vector_clear');

  // 非法目标配置在开事务前就抛错，不碰库。
  assert.throws(() => vector.resetVectorSpace(db, cfgOf({ embeddingDim: 0 })), RangeError);
  assert.equal(rawVector(db, a) !== null, true);

  const targetCfg = cfgOf({ embeddingModel: 'new-model', embeddingDocumentPrefix: 'passage: ' });
  const reset = vector.resetVectorSpace(db, targetCfg);
  assert.equal(reset.cleared, 2);
  assert.deepEqual(reset.signature, { model: 'new-model', dim: 4, documentPrefix: 'passage: ' });
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), reset.signature);
  for (const id of [a, f, n]) assert.equal(rawVector(db, id), null);
  const rows = db.prepare('SELECT id, content, status FROM memories ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [Number(r.id), r.content, r.status]), [[a, '活跃', 'active'], [f, '遗忘', 'forgotten'], [n, '本来就没向量', 'dormant']]);

  const ready = vector.inspectVectorSpace(db, targetCfg);
  assert.equal(ready.compatible, true);
  assert.equal(ready.establishOnWrite, false, 'reset 已写好目标签名');
  assert.equal(ready.status, 'compatible');
  assert.equal(ready.vectorCount, 0);

  // 刚清空、尚无向量时任何配置都可作为新起点（旧签名会随新向量原子覆盖）。
  const otherCfg = cfgOf({ embeddingDocumentPrefix: 'other: ' });
  const emptyForOther = vector.inspectVectorSpace(db, otherCfg);
  assert.equal(emptyForOther.compatible, true);
  assert.equal(emptyForOther.status, 'empty');
  assert.equal(emptyForOther.establishOnWrite, true);

  // 一旦目标空间写入新向量，其它不兼容配置就必须显式迁移，不能悄悄混写。
  vector.commitMemoryVector(db, a, blobOf([2, 0, 0, 1]), targetCfg);
  const conflict = vector.inspectVectorSpace(db, otherCfg);
  assert.equal(conflict.compatible, false);
  assert.equal(conflict.reason, 'signature_mismatch');
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), reset.signature);
});

// ── 回填 / 全量重嵌工具核心 ─────────────────────────────────

test('backfill 工具：不兼容时增量拒绝写；全量预演不改库；失败不混入旧向量；增量补齐与回滚', { skip }, async (t) => {
  const { root, file, db } = makeTempDb(t);
  const old = [9, 0, 0, 0];
  const a = addMemory(db, 'alpha', old, 'active');
  const b = addMemory(db, 'beta', old, 'active');
  const c = addMemory(db, 'gamma', old, 'forgotten');
  const d = addMemory(db, 'delta', null, 'active');
  const cfg = cfgOf({
    dbPath: file,
    embeddingModel: 'new-model',
    embeddingDocumentPrefix: 'passage: ',
    embeddingQueryPrefix: 'query: ',
  });
  const logs = [];
  const log = (m) => logs.push(String(m));

  // 1) 增量补齐：无签名旧库 + 非空 documentPrefix → 明确 migration_required，绝不请求 embedding / 不写库。
  const refusedFake = makeFakeEmbedder();
  const refused = await backfill.runBackfill({ argv: ['--apply', '--sleep=0'], cfg, embedder: refusedFake.fn, log });
  assert.equal(refused.exitCode, 2);
  assert.equal(refused.mode, 'incremental');
  assert.equal(refused.migrationRequired, true);
  assert.equal(refused.diagnostics.reason, 'legacy_vectors_require_reembed');
  assert.equal(refusedFake.calls.length, 0);
  assert.ok(logs.some((line) => /^❌ migration_required:/.test(line)));
  assert.equal(signatureRaw(db), null);
  for (const id of [a, b, c]) assert.deepEqual(valuesOf(rawVector(db, id)), old);
  assert.equal(rawVector(db, d), null);

  // 2) 全量重嵌 dry-run：不清库、不联网、不写签名。
  logs.length = 0;
  const dryFake = makeFakeEmbedder();
  const dry = await backfill.runBackfill({ argv: ['--full-reembed', '--sleep=0'], cfg, embedder: dryFake.fn, log });
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.planned, 4);
  assert.equal(dry.wouldClear, 3);
  assert.equal(dryFake.calls.length, 0);
  assert.equal(signatureRaw(db), null);
  for (const id of [a, b, c]) assert.deepEqual(valuesOf(rawVector(db, id)), old);
  assert.ok(logs.some((line) => line.includes('[dry-run]')));

  // 3) 全量重嵌 --apply：同步清旧 + 立新签，第二条 embedding 失败也不留旧向量。
  logs.length = 0;
  const backupFile = path.join(root, 'pre-reembed.backup.sqlite3');
  const flakyFake = makeFakeEmbedder({ failWhen: (text) => text === 'passage: beta' });
  const partial = await backfill.runBackfill({
    argv: ['--full-reembed', '--apply', '--sleep=0', `--backup=${backupFile}`],
    cfg, embedder: flakyFake.fn, log,
  });
  assert.equal(partial.exitCode, 1);
  assert.equal(partial.mode, 'full-reembed');
  assert.equal(partial.cleared, 3, '所有状态（含 forgotten）的旧向量都清空');
  assert.equal(partial.ok, 3);
  assert.equal(partial.failed, 1);
  assert.equal(partial.covered, 3);
  assert.equal(partial.missing, 1);
  assert.deepEqual(flakyFake.calls, ['passage: alpha', 'passage: beta', 'passage: gamma', 'passage: delta']);
  assert.ok(flakyFake.calls.every((text) => text.startsWith('passage: ') && !text.startsWith('query: ')), '文档边界显式使用 documentPrefix，绝不使用 queryPrefix');
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'new-model', dim: 4, documentPrefix: 'passage: ' });
  for (const id of [a, c, d]) {
    const vals = valuesOf(rawVector(db, id));
    assert.equal(vals.length, 4);
    assert.equal(vals[3], 1, '已写入的必须都是新空间向量');
    assert.notDeepEqual(vals, old);
  }
  assert.equal(rawVector(db, b), null, '失败行保持 NULL');
  const afterPartial = vector.inspectVectorSpace(db, cfg);
  assert.equal(afterPartial.compatible, true);
  assert.equal(afterPartial.status, 'compatible');
  assert.equal(afterPartial.vectorCount, 3);
  assert.ok(logs.some((line) => line.includes('不会与旧向量混合')));
  assert.ok(logs.some((line) => line.includes('已同步清空旧向量 3 条')));

  // 3a) 备份快照保留迁移前的旧库（未签名 + 3 条旧向量），可用于整库回滚。
  assert.equal(fs.existsSync(backupFile), true);
  const snapshot = new DatabaseSync(backupFile, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('SELECT COUNT(*) AS c FROM memories WHERE vector IS NOT NULL').get().c, 3);
    assert.equal(snapshot.prepare('SELECT value FROM meta WHERE key = ?').get(dbm.EMBEDDING_SPACE_META_KEY), undefined);
    assert.deepEqual(valuesOf(snapshot.prepare('SELECT vector FROM memories WHERE id = ?').get(a).vector), old);
  } finally {
    snapshot.close();
  }

  // 4) 失败后增量补齐：签名已是新空间，只补 NULL 行，文本仍带 documentPrefix。
  logs.length = 0;
  const retryFake = makeFakeEmbedder();
  const filled = await backfill.runBackfill({ argv: ['--apply', '--sleep=0'], cfg, embedder: retryFake.fn, log });
  assert.equal(filled.exitCode, 0);
  assert.equal(filled.ok, 1);
  assert.equal(filled.failed, 0);
  assert.deepEqual(retryFake.calls, ['passage: beta']);
  for (const id of [a, b, c, d]) assert.equal(valuesOf(rawVector(db, id))[3], 1);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'new-model', dim: 4, documentPrefix: 'passage: ' });

  // 5) 回滚方式 B：配置改回旧空间（空 documentPrefix）再全量重嵌；清掉新向量、重建旧空间并写回旧签名。
  logs.length = 0;
  const oldCfg = cfgOf({ dbPath: file, embeddingModel: 'old-model', embeddingDocumentPrefix: '', embeddingQueryPrefix: '' });
  const rollbackFake = makeFakeEmbedder();
  const rolledBack = await backfill.runBackfill({ argv: ['--full-reembed', '--apply', '--sleep=0'], cfg: oldCfg, embedder: rollbackFake.fn, log });
  assert.equal(rolledBack.exitCode, 0);
  assert.equal(rolledBack.cleared, 4);
  assert.equal(rolledBack.ok, 4);
  assert.equal(rolledBack.failed, 0);
  assert.deepEqual(rollbackFake.calls, ['alpha', 'beta', 'gamma', 'delta'], '回滚到空前缀后按原始文本重嵌');
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'old-model', dim: 4, documentPrefix: '' });
  for (const id of [a, b, c, d]) {
    const vals = valuesOf(rawVector(db, id));
    assert.equal(vals.length, 4);
    assert.equal(vals[3], 1, '旧向量由旧配置重建（fake 的新生成值），不是迁移期带前缀的新空间残留');
  }
  assert.equal(vector.inspectVectorSpace(db, cfg).compatible, false, '旧空间签名与带前缀的新配置不再兼容');
  assert.equal(vector.inspectVectorSpace(db, cfg).reason, 'signature_mismatch');
});

test('backfill 工具：历史默认空间 + 空 documentPrefix 兼容无签名旧库；同维新 model 增量拒绝且不联网', { skip }, async (t) => {
  const { file, db } = makeTempDb(t);
  const oldId = addMemory(db, '旧记忆', legacyValues(9), 'active');
  const newId = addMemory(db, '待补记忆', null, 'active');
  const oldValues = valuesOf(rawVector(db, oldId));
  const cfg = legacyCfg({ dbPath: file, embeddingDocumentPrefix: '', embeddingQueryPrefix: 'query: ' });
  const fake = makeFakeEmbedder({ dim: 1024 });
  const logs = [];
  const res = await backfill.runBackfill({ argv: ['--apply', '--sleep=0'], cfg, embedder: fake.fn, log: (m) => logs.push(String(m)) });
  assert.equal(res.exitCode, 0);
  assert.equal(res.ok, 1);
  assert.deepEqual(fake.calls, ['待补记忆'], '空文档前缀原样传原文，查询前缀不作用于文档');
  assert.deepEqual(valuesOf(rawVector(db, oldId)), oldValues, '已有旧向量不重写');
  const filledValues = valuesOf(rawVector(db, newId));
  assert.equal(filledValues.length, 1024);
  assert.equal(filledValues[0], String('待补记忆').length);
  assert.equal(filledValues[1023], 1);
  assert.equal(signatureRaw(db), null, '无签名旧库不冒认签名');
  assert.equal(res.verified.status, 'legacy');

  // 同一个无签名旧库，换成同维新模型 + 空 documentPrefix：增量模式联网前拒绝。
  const missingAgain = addMemory(db, '又一条待补', null, 'active');
  const newModelCfg = legacyCfg({ dbPath: file, embeddingModel: 'BAAI/bge-large-zh-v1.5' });
  const refusedFake = makeFakeEmbedder({ dim: 1024 });
  const refusedLogs = [];
  const refused = await backfill.runBackfill({
    argv: ['--apply', '--sleep=0'],
    cfg: newModelCfg,
    embedder: refusedFake.fn,
    log: (m) => refusedLogs.push(String(m)),
  });
  assert.equal(refused.exitCode, 2);
  assert.equal(refused.mode, 'incremental');
  assert.equal(refused.migrationRequired, true);
  assert.equal(refused.diagnostics.reason, 'legacy_space_unverified');
  assert.match(refused.diagnostics.diagnostic, /^migration_required:/);
  assert.ok(refusedLogs.some((line) => /^❌ migration_required:/.test(line)));
  assert.equal(refusedFake.calls.length, 0, '拒绝发生在任何 embedding 请求之前');
  assert.equal(rawVector(db, missingAgain), null);
  assert.deepEqual(valuesOf(rawVector(db, oldId)), oldValues);
  assert.deepEqual(valuesOf(rawVector(db, newId)), filledValues);
  assert.equal(signatureRaw(db), null);
});

test('backfill 工具：空库 + 非空 documentPrefix 增量首次写入即确立签名；非 full 模式拒绝清库', { skip }, async (t) => {
  const { file, db } = makeTempDb(t);
  const id = addMemory(db, '唯一记忆', null, 'active');
  const cfg = cfgOf({ dbPath: file, embeddingDocumentPrefix: 'passage: ' });
  const fake = makeFakeEmbedder();
  const res = await backfill.runBackfill({ argv: ['--apply', '--sleep=0'], cfg, embedder: fake.fn, log: () => {} });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(fake.calls, ['passage: 唯一记忆']);
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), { model: 'test-model', dim: 4, documentPrefix: 'passage: ' });
  assert.equal(valuesOf(rawVector(db, id))[3], 1);
  assert.equal(res.verified.status, 'compatible');

  // embedding 非 full：全量 --apply 不得清空旧向量。
  const t2 = await (async () => {
    const made = makeTempDb(t, 'livingmemory-embed-mode-');
    addMemory(made.db, '保留我', [9, 0, 0, 0], 'active');
    return made;
  })();
  const offCfg = cfgOf({ dbPath: t2.file, embedding: 'off', embeddingModel: 'next-model' });
  const offFake = makeFakeEmbedder();
  const off = await backfill.runBackfill({ argv: ['--full-reembed', '--apply', '--sleep=0'], cfg: offCfg, embedder: offFake.fn, log: () => {} });
  assert.equal(off.exitCode, 2);
  assert.equal(off.aborted, 'embedding-mode');
  assert.equal(offFake.calls.length, 0);
  assert.equal(signatureRaw(t2.db), null);
  assert.equal(t2.db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c, 1);
});

test('backfill 工具：--full-reembed + --limit 在打开 / 清库前直接拒绝，旧向量与签名原封不动', { skip }, async (t) => {
  const { file, db } = makeTempDb(t);
  const a = addMemory(db, 'alpha 旧向量', [9, 0, 0, 0], 'active');
  const b = addMemory(db, 'beta 旧向量', [8, 0, 0, 0], 'active');
  const c = addMemory(db, 'gamma 旧向量', [7, 0, 0, 0], 'forgotten');
  const oldA = valuesOf(rawVector(db, a));
  const oldB = valuesOf(rawVector(db, b));
  const oldC = valuesOf(rawVector(db, c));
  // 给旧库一个与当前配置一致的合法签名：没有拒绝逻辑时全量本来可以正常清库重嵌。
  const sig = { model: 'test-model', dim: 4, documentPrefix: '' };
  dbm.writeEmbeddingSpaceSignature(db, sig);
  const rawBefore = signatureRaw(db);
  const cfg = cfgOf({ dbPath: file });
  const fake = makeFakeEmbedder();
  let opened = 0;
  const spyOpenDb = () => { opened += 1; throw new Error('拒绝组合不应打开数据库'); };

  for (const argv of [
    ['--full-reembed', '--apply', '--limit=1', '--sleep=0'],
    ['--limit', '2', '--apply', '--full-reembed', '--sleep=0'],
    ['--reembed-all', '--apply', '--limit=1', '--db', file],
    ['--full-reembed', '--limit=1'], // 预演同样直接拒绝
  ]) {
    await assert.rejects(
      () => backfill.runBackfill({ argv, cfg, embedder: fake.fn, log: () => {}, openDb: spyOpenDb }),
      (error) => /--limit 不能与 --full-reembed/.test(error.message) && /清空/.test(error.message),
    );
  }
  assert.equal(opened, 0, '参数组合在 openDb 之前就被拒绝');
  assert.equal(fake.calls.length, 0, '没有发出任何 embedding 请求');
  assert.equal(dbm.readMeta(db, dbm.EMBEDDING_SPACE_META_KEY), rawBefore, '签名未被改写');
  assert.deepEqual(dbm.readEmbeddingSpaceSignature(db), sig);
  assert.equal(dbm.readEmbeddingSpaceSignature(db).documentPrefix, '');
  assert.deepEqual(valuesOf(rawVector(db, a)), oldA);
  assert.deepEqual(valuesOf(rawVector(db, b)), oldB);
  assert.deepEqual(valuesOf(rawVector(db, c)), oldC);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c, 3);
  // 同一库去掉 --limit 后全量 dry-run 正常，说明失败只因组合被拒绝。
  const dry = await backfill.runBackfill({ argv: ['--full-reembed', '--sleep=0'], cfg, embedder: fake.fn, log: () => {} });
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.planned, 3);
  assert.equal(fake.calls.length, 0);
});

test('backfill 工具：参数解析与 --help 不触碰数据库', { skip }, (t) => {
  const parsed = backfill.parseArgs(['--full-reembed', '--apply', '--sleep=0', '--db', 'tmp.sqlite3', '--backup=bak.sqlite3']);
  assert.equal(parsed.fullReembed, true);
  assert.equal(parsed.apply, true);
  assert.equal(parsed.sleepMs, 0);
  assert.equal(parsed.limit, null);
  assert.equal(parsed.dbPath, 'tmp.sqlite3');
  assert.equal(parsed.backupPath, 'bak.sqlite3');
  assert.equal(backfill.parseArgs(['--reembed-all']).fullReembed, true);
  const incremental = backfill.parseArgs(['--apply', '--limit=5', '--sleep=0']);
  assert.equal(incremental.fullReembed, false);
  assert.equal(incremental.limit, 5);
  assert.throws(() => backfill.parseArgs(['--full-reembed', '--limit=5']), /--limit 不能与 --full-reembed/);
  assert.throws(() => backfill.parseArgs(['--reembed-all', '--limit', '5', '--apply']), /--limit 不能与 --full-reembed/);
  assert.throws(() => backfill.parseArgs(['--nope']), /未知参数/);
  assert.throws(() => backfill.parseArgs(['--limit=0']), /正整数/);

  const toolPath = path.join(ROOT, 'tools', 'backfill-vectors.cjs');
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'livingmemory-embed-help-'));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  const env = { ...process.env, LM_DATA_DIR: tempHome, LM_DB_PATH: path.join(tempHome, 'never-created.sqlite3') };
  const help = spawnSync(process.execPath, [toolPath, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--full-reembed/);
  assert.match(help.stdout, /--backup=<file>/);
  assert.match(help.stdout, /--full-reembed --apply \[--sleep=ms\]/, 'USAGE 的全量用法不再带 --limit');
  assert.match(help.stdout, /仅增量模式/);
  assert.equal(fs.existsSync(path.join(tempHome, 'never-created.sqlite3')), false, '--help 不打开 / 创建任何库');
});
