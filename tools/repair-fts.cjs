'use strict';
/**
 * 修复 LivingMemory 的派生 FTS 索引损坏。
 *
 *   node tools/repair-fts.cjs [--db <path>] [--apply] [--target graph_entries|memories|all]
 *
 * 背景（2026-11-26）：库报 `database disk image is malformed`，定位到
 * `graph_entries_fts_data`（FTS5 影子表）页损坏，其余表全部可读。FTS 是**派生索引**，
 * 原始数据在 graph_entries / memories 里都完好，所以正确修法是「丢掉索引、重建、按原文
 * 重新分词回填」，而不是抢救数据。
 *
 * 默认 dry-run；`--apply` 才动手。动手前请停掉 dsh web（避免并发写）。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const dbArg = (argv.find((a) => a.startsWith('--db=')) || '').split('=')[1];
const targetArg = ((argv.find((a) => a.startsWith('--target=')) || '').split('=')[1] || 'graph_entries').toLowerCase();

const { openDb } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');
const { tokenizeForIndex } = require('../dist/src/jieba');

/** 每张 FTS 表的定义：虚拟表 DDL + 源数据查询 + 回填字段。 */
const TARGETS = {
  graph_entries: {
    ddl: "CREATE VIRTUAL TABLE graph_entries_fts USING fts5(content, entry_id UNINDEXED, tokenize='unicode61')",
    select: 'SELECT id, content FROM graph_entries',
    insert: 'INSERT INTO graph_entries_fts(content, entry_id) VALUES (?, ?)',
    // graph.js 里写的是「content=分词文本, entry_id=entry.id」
    row: (r) => [tokenizeForIndex(r.content), Number(r.id)],
    shadow: ['graph_entries_fts_data', 'graph_entries_fts_idx', 'graph_entries_fts_content', 'graph_entries_fts_docsize', 'graph_entries_fts_config'],
  },
  memories: {
    ddl: null, // memories_fts 是 external-content 风格，先看实际情况再决定；这里只做重建检查
    select: 'SELECT id, content FROM memories',
    insert: null,
    row: null,
    shadow: ['memories_fts_data', 'memories_fts_idx', 'memories_fts_content', 'memories_fts_docsize', 'memories_fts_config'],
  },
};

function probe(db, names) {
  const out = [];
  for (const n of names) {
    try {
      db.prepare(`SELECT COUNT(*) c FROM "${n}"`).get();
      out.push({ name: n, ok: true });
    } catch (e) {
      out.push({ name: n, ok: false, error: e.message });
    }
  }
  return out;
}

(function main() {
  const cfg = resolveConfig({});
  const dbPath = dbArg || cfg.dbPath;
  console.log(`库: ${dbPath}`);
  console.log(`模式: ${apply ? 'APPLY' : 'dry-run'} | 目标: ${targetArg}\n`);
  if (!fs.existsSync(dbPath)) { console.error('库文件不存在'); process.exit(1); }

  const { db, close } = openDb(dbPath);
  const targets = targetArg === 'all' ? Object.keys(TARGETS) : [targetArg];
  let damaged = 0;
  let repaired = 0;

  for (const name of targets) {
    const spec = TARGETS[name];
    if (!spec) { console.log(`跳过未知目标: ${name}`); continue; }
    console.log(`== ${name} ==`);
    const shadowState = probe(db, spec.shadow);
    const bad = shadowState.filter((s) => !s.ok);
    if (!bad.length) { console.log('  影子表全部可读，无需修复\n'); continue; }
    damaged += 1;
    for (const b of bad) console.log(`  损坏: ${b.name} — ${b.error}`);

    if (!spec.ddl || !spec.insert) {
      console.log('  该表没有注册重建方案，跳过（需要手工处理）\n');
      continue;
    }

    const rows = db.prepare(spec.select).all();
    console.log(`  源数据可读: ${rows.length} 行`);
    if (!apply) { console.log('  [dry] 将 DROP + 重建虚拟表并从源数据回填\n'); continue; }

    const t0 = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`DROP TABLE IF EXISTS ${name}_fts`);
      db.exec(spec.ddl);
      const stmt = db.prepare(spec.insert);
      let inserted = 0;
      for (const r of rows) {
        const args = spec.row(r);
        if (!args[0]) continue; // 分词为空则不索引（与写入路径一致）
        stmt.run(...args);
        inserted += 1;
      }
      db.exec('COMMIT');
      console.log(`  已重建: ${inserted}/${rows.length} 行入索引，用时 ${Date.now() - t0}ms`);
      repaired += 1;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      console.log(`  重建失败并回滚: ${e.message}`);
    }
    console.log('');
  }

  // 完整性复查
  try {
    const res = db.prepare('PRAGMA quick_check').all().map((x) => x.quick_check ?? Object.values(x)[0]);
    const bad = res.filter((m) => m !== 'ok');
    console.log(bad.length ? `quick_check: ${bad.length} 条问题` : 'quick_check: ok ✅');
    for (const m of bad.slice(0, 8)) console.log('   ', String(m).slice(0, 160));
  } catch (e) {
    console.log('quick_check 抛错:', e.message);
  }

  close();
  console.log(`\n损坏 ${damaged} 处 / ${apply ? '已修复' : '待修复'} ${repaired} 处`);
  if (!apply && damaged) console.log('确认后加 --apply 执行');
  process.exitCode = damaged && !apply ? 2 : 0;
})();