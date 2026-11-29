'use strict';
/**
 * 存量记忆改写：node tools/restyle-memories.cjs [--dry]
 *
 * 两件事（只改已有数据，不动逻辑）：
 *   1. 称呼：把正文里的 TA / 用户 / 对方 统一成「用户」（复用 extract.applyAddressStyle）
 *   2. 评分：importance 全部相同时按启发式重算（复用 extract.heuristicImportance），
 *      让分数有区分度；已有区分度（极差 ≥0.05）的记忆只做小幅修正
 */
const { openDb, updateMemory } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');
const { tokenizeForIndex } = require('../dist/src/jieba');
const { applyAddressStyle, heuristicImportance, shortenAtomContent } = require('../dist/src/extract');

const dry = process.argv.includes('--dry');
const forceRescore = process.argv.includes('--force-rescore');  // 用新口径直接重算，不混合旧分
const cfg = resolveConfig({});
const maxChars = Math.max(12, Number(cfg.atomMaxChars) || 60);
const { db, close } = openDb(cfg.dbPath);
const rows = db.prepare('SELECT id, content, atom_type, importance FROM memories ORDER BY id').all();

const imps = rows.map((r) => Number(r.importance));
const uniform = imps.length > 1 && (Math.max(...imps) - Math.min(...imps)) < 0.05;
console.log(`库: ${cfg.dbPath}`);
console.log(`共 ${rows.length} 条；当前 importance ${uniform ? '全部相同（需要拉开）' : '已有区分度'}：${[...new Set(imps)].join(', ')}${forceRescore ? '（force-rescore：按新口径重算）' : ''}${dry ? '  【dry-run】' : ''}\n`);

let changed = 0;
for (const r of rows) {
  const short = shortenAtomContent(r.content, maxChars);
  const content = applyAddressStyle(short.content || r.content);
  const h = heuristicImportance(r.atom_type, content);
  const nextImp = (uniform || forceRescore)
    ? h
    : Math.min(0.95, Math.max(0.12, Number((0.6 * Number(r.importance) + 0.4 * h).toFixed(2))));
  const contentChanged = content !== r.content;
  const impChanged = Math.abs(nextImp - Number(r.importance)) >= 0.01;
  if (!contentChanged && !impChanged) continue;
  changed += 1;
  console.log(`#${r.id} 评分 ${Number(r.importance).toFixed(2)}→${nextImp.toFixed(2)}${contentChanged ? '（正文已改写称呼/压短）' : ''}`);
  console.log(`   新: ${content}`);
  if (!dry) {
    updateMemory(db, r.id, {
      content,
      content_tokens: tokenizeForIndex(content),
      importance: nextImp,
      ...(short.full ? { meta: { ...(JSON.parse((db.prepare('SELECT meta FROM memories WHERE id=?').get(r.id).meta) || '{}')), atom_full: short.full } } : {}),
    });
  }
}
close();
console.log(`\n${dry ? '将改写' : '已改写'} ${changed} 条`);
