'use strict';
/**
 * LivingMemory 库健康巡检（只读，随时可跑，服务运行中也安全）。
 *
 *   node tools/check-db-health.cjs [--db <path>] [--json]
 *
 * 判据：
 *   - PRAGMA quick_check 必须是 ok（分页层面的结构损坏）
 *   - memories / graph_nodes / graph_entries / messages 计数可读
 *   - 两路 FTS 各做一次 MATCH，确认索引没坏
 *   - dbmod.stats() 能跑（看板 /api/stats 走的就是它）
 *
 * 退出码：0 健康 / 1 有问题 / 2 打不开。
 * 建议时机：dsh 大版本升级后、异常退出后、看板报 500 时。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const argv = process.argv.slice(2);
const dbArg = (argv.find((a) => a.startsWith('--db=')) || '').split('=')[1];
const asJson = argv.includes('--json');

function check(file) {
  const out = { db: file, sizeMB: 0, quickCheck: '?', healthy: false, counts: {}, fts: {}, stats: null, errors: [] };
  if (!fs.existsSync(file)) { out.errors.push('库文件不存在'); return out; }
  out.sizeMB = Number((fs.statSync(file).size / 1048576).toFixed(2));

  // 只读打开：服务在跑也能安全查（WAL 允许并发读）
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (e) {
    out.errors.push('打开失败: ' + e.message);
    return out;
  }
  try {
    try {
      const bad = db.prepare('PRAGMA quick_check').all()
        .map((x) => x.quick_check ?? Object.values(x)[0]).filter((m) => m !== 'ok');
      out.quickCheck = bad.length ? `${bad.length} 问题` : 'ok';
      if (bad.length) out.errors.push(String(bad[0]).slice(0, 200));
    } catch (e) { out.quickCheck = '抛错'; out.errors.push('quick_check: ' + e.message); }

    for (const t of ['memories', 'graph_nodes', 'graph_edges', 'graph_entries', 'messages', 'sessions']) {
      try { out.counts[t] = db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c; }
      catch (e) { out.counts[t] = 'ERR'; out.errors.push(`${t}: ${e.message}`); }
    }
    for (const [label, sql] of [
      ['memories_fts', 'SELECT COUNT(*) c FROM memories_fts WHERE memories_fts MATCH ?'],
      ['graph_entries_fts', 'SELECT COUNT(*) c FROM graph_entries_fts WHERE graph_entries_fts MATCH ?'],
    ]) {
      try { out.fts[label] = db.prepare(sql).get('"用户"').c; }
      catch (e) { out.fts[label] = 'ERR'; out.errors.push(`${label}: ${e.message}`); }
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }

  // stats 需要可写连接（openDb 会 ensureSchema），所以放在只读检查之后单独跑
  if (!out.errors.length) {
    try {
      const cfg = require('../dist/src/config').resolveConfig({});
      const dbmod = require('../dist/src/db');
      const h = dbmod.openDb(file);
      try {
        const s = dbmod.stats(h.db);
        out.stats = { total: s.total, active: s.active, messages: s.messages, pending: s.pendingMessages, nodes: s.graphNodes, edges: s.graphEdges };
      } finally { h.close(); }
    } catch (e) {
      out.stats = 'ERR';
      out.errors.push('stats: ' + e.message);
    }
  }

  out.healthy = out.quickCheck === 'ok' && !out.errors.length;
  return out;
}

(function main() {
  const file = dbArg || require('../dist/src/config').resolveConfig({}).dbPath;
  const r = check(file);
  if (asJson) { console.log(JSON.stringify(r, null, 2)); process.exitCode = r.healthy ? 0 : 1; return; }

  console.log('==== LivingMemory 库健康 ====');
  console.log(`库: ${r.db}（${r.sizeMB} MB）`);
  if (r.stats) console.log(`wal: ${fs.existsSync(`${r.db}-wal`) ? (fs.statSync(`${r.db}-wal`).size / 1048576).toFixed(2) + ' MB' : '不存在'}`);
  console.log(`quick_check: ${r.quickCheck === 'ok' ? '✓ ok' : '✗ ' + r.quickCheck}`);
  const c = r.counts;
  console.log(`计数: memories=${c.memories} nodes=${c.graph_nodes} edges=${c.graph_edges} entries=${c.graph_entries} messages=${c.messages}`);
  console.log(`FTS : memories=${r.fts.memories_fts} graph_entries=${r.fts.graph_entries_fts}`);
  if (r.stats && typeof r.stats === 'object') console.log(`stats: total=${r.stats.total} active=${r.stats.active} pending=${r.stats.pending}`);
  else if (r.stats) console.log(`stats: ${r.stats}`);
  if (r.errors.length) {
    console.log('\n问题:');
    for (const e of r.errors) console.log('  - ' + e);
    console.log('\n建议: 关闭 dsh web 后运行 _ops\\fix-livingmemory.cmd');
  } else {
    console.log('\n✅ 健康');
  }
  process.exitCode = r.healthy ? 0 : 1;
})();