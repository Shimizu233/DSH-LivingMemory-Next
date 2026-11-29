'use strict';
/**
 * 清理垃圾会话：node tools/clean-sessions.cjs [--yes] [--min-age-minutes 10]
 *
 * 「垃圾会话」判据（三条同时满足才删）：
 *   · 该会话消息数 ≤ 3（不足抽取阈值，正常情况下永远不会被抽取）
 *   · 全部消息都还没被抽取（extracted = 0）
 *   · 最后一条消息至少 N 分钟前（默认 10，避免误删刚开始的新会话）
 *
 * 默认 dry-run，只打印；加 --yes 才真删（删 messages + sessions 行，不动 memories）。
 */

const { openDb } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');

const yes = process.argv.includes('--yes');
const argIdx = process.argv.indexOf('--min-age-minutes');
const minAgeMinutes = argIdx > 0 ? Number(process.argv[argIdx + 1]) || 10 : 10;
const cfg = resolveConfig({});
const { db, close } = openDb(cfg.dbPath);

const cutoff = Date.now() / 1000 - minAgeMinutes * 60;
const junk = db.prepare(`
  SELECT session_id,
         COUNT(*) AS total,
         SUM(CASE WHEN extracted = 0 THEN 1 ELSE 0 END) AS pending,
         MAX(timestamp) AS last_at
  FROM messages
  GROUP BY session_id
  HAVING total <= 3 AND pending = total AND last_at < ?
  ORDER BY last_at
`).all(cutoff);

console.log(`库: ${cfg.dbPath}`);
console.log(`判据：消息 ≤3 条 且 全部未抽取 且 最后一条早于 ${minAgeMinutes} 分钟前`);
console.log(`命中 ${junk.length} 个会话${yes ? '' : '（dry-run，加 --yes 才删）'}\n`);

let msgs = 0;
for (const j of junk) {
  const t = new Date(j.last_at * 1000).toISOString().slice(0, 19).replace('T', ' ');
  console.log(`  ${j.session_id}  消息 ${j.total}  最后 ${t}`);
  msgs += j.total;
}

if (!junk.length) {
  close();
  process.exit(0);
}

if (!yes) {
  console.log(`\n将删除 ${junk.length} 个会话 / ${msgs} 条消息。确认无误后执行：node tools/clean-sessions.cjs --yes`);
  close();
  process.exit(0);
}

const delMsgs = db.prepare('DELETE FROM messages WHERE session_id = ?');
const delSess = db.prepare('DELETE FROM sessions WHERE session_id = ?');
let deletedMsgs = 0;
for (const j of junk) {
  const r = delMsgs.run(j.session_id);
  deletedMsgs += Number(r.changes || 0);
  delSess.run(j.session_id);
}
close();
console.log(`\n已删除 ${junk.length} 个会话 / ${deletedMsgs} 条消息（memories 未动）`);
