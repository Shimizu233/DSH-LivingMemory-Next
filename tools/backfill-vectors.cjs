'use strict';
/**
 * 补齐记忆向量：node tools/backfill-vectors.cjs [--apply] [--limit N] [--all-status] [--dry]
 *
 * 用于补齐历史记忆缺失的向量，使已有内容也能参与向量召回。
 *
 * 本工具幂等：只处理 `vector IS NULL` 的行；默认 dry-run 只报告，`--apply` 才写。
 *   --limit N      本次最多处理 N 条（默认 30，避免一次打太多 embedding 请求）
 *   --all-status   连 forgotten/superseded 也补（默认只补 active/dormant）
 *   --sleep ms     每条之间的间隔（默认 120ms，避让限流）
 */

const { openDb } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');
const extract = require('../dist/src/extract');

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const allStatus = argv.includes('--all-status');
const limitArg = Number((argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]);
const limit = Number.isFinite(limitArg) && limitArg > 0 ? limitArg : 30;
const sleepArg = Number((argv.find((a) => a.startsWith('--sleep=')) || '').split('=')[1]);
const sleepMs = Number.isFinite(sleepArg) && sleepArg >= 0 ? sleepArg : 120;

const statuses = allStatus ? null : ['active', 'dormant'];

(async () => {
  const cfg = resolveConfig({});
  console.log(`库: ${cfg.dbPath}`);
  console.log(`embedding 模式: ${cfg.embedding} | 模型: ${cfg.embeddingModel || '(默认)'}`);

  const { db, close } = openDb(cfg.dbPath);
  const total = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
  const where = statuses ? `vector IS NULL AND status IN (${statuses.map(() => '?').join(',')})` : 'vector IS NULL';
  const args = statuses || [];
  const missingTotal = db.prepare(`SELECT COUNT(*) c FROM memories WHERE ${where}`).get(...args).c;
  const covered = db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c;
  console.log(`总记忆 ${total} · 有向量 ${covered} · 待补 ${missingTotal}（本次上限 ${limit}）\n`);

  if (!missingTotal) { console.log('没有缺口 ✅'); close(); return; }
  if (cfg.embedding !== 'full') {
    console.log(`⚠ embedding 模式为 ${cfg.embedding}，写不了向量。先检查插件配置 / LM_EMBED_KEY。`);
    close();
    process.exitCode = 2;
    return;
  }

  const rows = db.prepare(`SELECT id, content FROM memories WHERE ${where} ORDER BY id LIMIT ?`).all(...args, limit);
  let ok = 0; let failed = 0;
  for (const row of rows) {
    if (!apply) {
      console.log(`[dry] #${row.id} ${String(row.content).slice(0, 42)}`);
      continue;
    }
    const done = await extract.writeMemoryVector(db, {
      memoryId: Number(row.id),
      text: row.content,
      cfg,
      credentials: null,
      logger: { warn: (m) => console.log('   warn:', m) },
    });
    if (done) { ok += 1; console.log(`✅ #${row.id} ${String(row.content).slice(0, 36)}`); }
    else { failed += 1; console.log(`❌ #${row.id} 向量写入失败`); }
    if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
  }

  if (apply) {
    const afterCovered = db.prepare('SELECT COUNT(*) c FROM memories WHERE vector IS NOT NULL').get().c;
    const still = db.prepare(`SELECT COUNT(*) c FROM memories WHERE ${where}`).get(...args).c;
    console.log(`\n本次成功 ${ok} · 失败 ${failed}`);
    console.log(`覆盖 ${afterCovered}/${total}；仍待补 ${still}${still ? '（再跑一次本命令继续）' : ' ✅'}`);
  } else {
    console.log(`\n[dry-run] 预计补 ${Math.min(rows.length, limit)} 条；加 --apply 落盘`);
  }
  close();
  process.exitCode = failed ? 1 : 0;
})();
