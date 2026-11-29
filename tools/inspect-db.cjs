'use strict';
/**
 * 记忆库巡检：node tools/inspect-db.cjs
 *
 * 只读体检正式记忆库，回答「为什么看板是空的」这类问题：
 *   · 各表规模（消息/待抽取/记忆/写入审计/召回日志）
 *   · 每个会话的消息数、待抽取数、时间范围
 *   · write_ops 里最近的失败原因（抽取失败会在这里留 error）
 *   · recall_log 最近注入记录
 *   · 少量记忆样本与 meta
 */

const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');

const cfg = resolveConfig({});
const dbPath = cfg.dbPath;
const { db, close } = openDb(dbPath);
const q = (sql, ...a) => {
  try { return db.prepare(sql).all(...a); } catch (e) { return [{ error: e.message }]; }
};
const one = (sql, ...a) => q(sql, ...a)[0];

console.log(`库: ${dbPath}\n`);

console.log('== 表规模 ==');
for (const t of ['memories', 'memories_fts', 'messages', 'sessions', 'write_ops', 'recall_log', 'patrol_log', 'graph_nodes', 'graph_edges']) {
  const r = one(`SELECT COUNT(*) c FROM ${t}`);
  console.log(`  ${t.padEnd(14)} ${r.c ?? r.error}`);
}

console.log('\n== 会话与待抽取 ==');
const rows = q(`SELECT session_id, COUNT(*) total, SUM(CASE WHEN extracted=0 THEN 1 ELSE 0 END) pending,
                       datetime(MIN(timestamp),'unixepoch','localtime') first_seen,
                       datetime(MAX(timestamp),'unixepoch','localtime') last_seen
                FROM messages GROUP BY session_id ORDER BY last_seen DESC LIMIT 10`);
if (!rows.length) console.log('  （没有任何消息被采集到）');
for (const r of rows) console.log(`  ${String(r.session_id).slice(0, 28).padEnd(30)} 消息 ${String(r.total).padStart(3)} │ 待抽取 ${String(r.pending).padStart(3)} │ ${r.first_seen} → ${r.last_seen}`);

console.log('\n== write_ops 最近 12 条（抽取失败原因看 err 列）==');
const ops = q(`SELECT id, op_type, status, step, retry_count,
                      substr(COALESCE(error,''),1,180) err,
                      datetime(created_at,'unixepoch','localtime') t
               FROM write_ops ORDER BY id DESC LIMIT 12`);
if (!ops.length) console.log('  （没有写入审计记录 → 抽取从未被触发过）');
for (const o of ops) console.log(`  #${o.id} ${o.op_type}/${o.status}/${o.step} retry=${o.retry_count} ${o.t}\n      ${o.err || '-'}`);

console.log('\n== recall_log 最近 5 条 ==');
const rl = q(`SELECT id, substr(query,1,40) q, hit_count, injected_chars,
                     datetime(created_at,'unixepoch','localtime') t
              FROM recall_log ORDER BY id DESC LIMIT 5`);
if (!rl.length) console.log('  （没有召回记录 → 还没注入过，或者一直没召回命中）');
for (const r of rl) console.log(`  #${r.id} ${r.t} hits=${r.hit_count} chars=${r.injected_chars} q="${r.q}"`);

console.log('\n== 记忆样本（最近 5 条）==');
const mem = q(`SELECT id, atom_type, status, substr(content,1,44) c FROM memories ORDER BY id DESC LIMIT 5`);
if (!mem.length) console.log('  （库里一条记忆都没有）');
for (const m of mem) console.log(`  #${m.id} [${m.atom_type}/${m.status}] ${m.c}`);

console.log('\n== 向量覆盖 ==');
const vec = one(`SELECT SUM(CASE WHEN vector IS NOT NULL THEN 1 ELSE 0 END) with_vec, COUNT(*) total FROM memories`);
console.log(`  有向量的记忆 ${vec.with_vec ?? 0} / ${vec.total ?? 0}`);

console.log('\n== meta ==');
for (const m of q(`SELECT key, substr(value,1,80) v FROM meta`)) console.log(`  ${m.key} = ${m.v}`);

close();
