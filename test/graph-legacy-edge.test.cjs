'use strict';
/** 上游 2.16.2 #525：旧库跨记忆共享边的删除/重建/回滚回归。 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dbm = require('../dist/src/db');
const graph = require('../dist/src/graph');

const dirs = [];
test.after(() => {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

function fileDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-legacy-edge-'));
  dirs.push(dir);
  const handle = dbm.openDb(path.join(dir, 'memory.sqlite3'));
  t.after(() => handle.close());
  return handle.db;
}

function seedMemory(db) {
  const now = dbm.nowSec();
  return Number(db.prepare(`INSERT INTO memories(atom_type, content, status, created_at, updated_at)
    VALUES('factual', 'legacy owner', 'active', ?, ?)`).run(now, now).lastInsertRowid);
}

function seedEntry(db, memoryId, edgeId, sourceKey, targetKey) {
  const now = graph.nowIso();
  const content = `legacy evidence ${memoryId}`;
  const metadata = JSON.stringify({ graph_confidence: 0.6, canonical_summary: `Summary ${memoryId}` });
  const entryId = Number(db.prepare(`INSERT INTO graph_entries(
      entry_key, source_memory_id, session_id, persona_id, entry_type, relation_type,
      content, metadata, edge_id, vector_doc_id, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    `legacy-entry-${memoryId}`, memoryId, `scope-${memoryId}`, 'persona', 'edge', 'describes',
    content, metadata, edgeId, 100 + memoryId, now, now,
  ).lastInsertRowid);
  db.prepare('INSERT INTO graph_entries_fts(content, entry_id) VALUES(?, ?)')
    .run(dbm.tokenizeCjkText(content), entryId);
  for (const key of [sourceKey, targetKey]) {
    const nodeId = Number(db.prepare('SELECT id FROM graph_nodes WHERE node_key = ?').get(key).id);
    db.prepare('INSERT INTO graph_entry_nodes(entry_id, node_id) VALUES(?, ?)').run(entryId, nodeId);
  }
  return entryId;
}

function seedLegacyGraph(db) {
  const owner = seedMemory(db);
  const survivor = seedMemory(db);
  const existing = seedMemory(db);
  const sourceKey = 'topic:legacy-project';
  const targetKey = 'fact:legacy-release';
  const sharedEdge = graph.linkNodes(db, {
    memoryId: owner, sourceKey, targetKey, relationType: 'describes',
    weight: 4, confidence: 0.95, metadata: { summary: 'Owner aggregate' },
  });
  const existingEdge = graph.linkNodes(db, {
    memoryId: existing, sourceKey, targetKey, relationType: 'describes',
    weight: 2, confidence: 0.7, metadata: { summary: 'Existing evidence' },
  });
  const entries = {};
  for (const id of [owner, survivor, existing]) {
    entries[id] = seedEntry(db, id, sharedEdge, sourceKey, targetKey);
  }
  return { owner, survivor, existing, sharedEdge, existingEdge, entries };
}

function readEntry(db, memoryId) {
  return db.prepare(`SELECT entry.id, entry.source_memory_id, entry.vector_doc_id,
      entry.session_id, entry.persona_id, entry.edge_id,
      edge.source_memory_id AS edge_owner, edge.weight, edge.confidence, edge.metadata
    FROM graph_entries AS entry JOIN graph_edges AS edge ON edge.id = entry.edge_id
    WHERE entry.source_memory_id = ?`).get(memoryId);
}

function assertSurvivors(db, fixture, rollback = false) {
  const { owner, survivor, existing, sharedEdge, existingEdge, entries } = fixture;
  const repaired = readEntry(db, survivor);
  const reused = readEntry(db, existing);
  assert.ok(repaired, '幸存条目不能被级联删除');
  assert.ok(reused, '已有独立边的幸存条目不能被级联删除');
  assert.equal(repaired.id, entries[survivor]);
  assert.equal(reused.id, entries[existing]);
  assert.equal(repaired.vector_doc_id, 100 + survivor);
  assert.equal(repaired.session_id, `scope-${survivor}`);
  assert.equal(repaired.persona_id, 'persona');

  if (rollback) {
    assert.equal(repaired.edge_id, sharedEdge);
    assert.equal(reused.edge_id, sharedEdge);
    assert.ok(readEntry(db, owner), '重建失败时属主旧条目必须回滚');
  } else {
    assert.equal(repaired.edge_owner, survivor);
    assert.equal(reused.edge_owner, existing);
    assert.notEqual(repaired.edge_id, sharedEdge);
    assert.notEqual(repaired.edge_id, existingEdge);
    assert.equal(repaired.weight, 1);
    assert.equal(repaired.confidence, 0.6);
    assert.deepEqual(JSON.parse(repaired.metadata), { summary: `Summary ${survivor}` });
    assert.equal(reused.edge_id, existingEdge, '已有边按标准 edge_key 原样复用');
    assert.equal(reused.weight, 2);
    assert.deepEqual(JSON.parse(reused.metadata), { summary: 'Existing evidence' });
  }

  for (const id of [survivor, existing]) {
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM graph_entries_fts WHERE entry_id = ?')
      .get(entries[id]).n), 1, '幸存条目的 FTS 不应变化');
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

test('删除历史共享边属主时保留其他记忆条目', (t) => {
  const db = fileDb(t);
  const fixture = seedLegacyGraph(db);
  const removed = graph.deleteMemoryGraph(db, fixture.owner);
  assert.equal(removed.deletedEntries, 1);
  assert.equal(removed.deletedEdges, 1);
  assert.equal(readEntry(db, fixture.owner), undefined);
  assertSurvivors(db, fixture);
});

test('重建历史共享边属主时保留其他记忆条目', (t) => {
  const db = fileDb(t);
  const fixture = seedLegacyGraph(db);
  const replaced = graph.replaceMemoryGraph(db, {
    memoryId: fixture.owner,
    entities: [{ type: 'fact', value: 'replacement fact' }],
    content: 'replacement fact',
    summary: 'replacement fact',
  });
  assert.equal(replaced.removed.edges, 1);
  assert.ok(replaced.result.entryIds.length > 0);
  assertSurvivors(db, fixture);
});

test('重建失败时共享边保护与本批删除一起回滚', (t) => {
  const db = fileDb(t);
  const fixture = seedLegacyGraph(db);
  db.prepare(`CREATE TRIGGER reject_rebuild BEFORE INSERT ON graph_entries
    BEGIN SELECT RAISE(ABORT, 'cannot rebuild'); END`).run();
  assert.throws(() => graph.replaceMemoryGraph(db, {
    memoryId: fixture.owner,
    entities: [{ type: 'fact', value: 'replacement fact' }],
    content: 'replacement fact',
    summary: 'replacement fact',
  }), /cannot rebuild/);
  assertSurvivors(db, fixture, true);
});
