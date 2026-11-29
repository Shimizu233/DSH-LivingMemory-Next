'use strict';
/**
 * 把现有记忆「压短 + meta 瘦身」：node tools/compact-memories.cjs [--dry]
 *
 * 背景：旧版抽取会把整段 summary / key_facts / persona_summary 复制进**每条**记忆的
 * meta（几百字），看板里每行看起来一模一样而且特别长。这个脚本把已有数据就地整理：
 *   · 正文超过 cfg.atomMaxChars（默认 60）→ 按句读截断，原文存 meta.atom_full
 *   · meta 只保留这条原子自己的字段（类型/重要性/实体/topics/情绪…），
 *     删掉 key_facts / persona_summary / canonical_summary
 */

const { openDb, updateMemory } = require('../dist/src/db');
const { resolveConfig } = require('../dist/src/config');
const { tokenizeForIndex } = require('../dist/src/jieba');

const dryRun = process.argv.includes('--dry');
const cfg = resolveConfig({});
const maxChars = Math.max(12, Number(cfg.atomMaxChars) || 60);

// 从 extract.js 里复用同一套短化规则（保持行为一致）
const extractPath = require.resolve('../dist/src/extract');
const extractSrc = require('node:fs').readFileSync(extractPath, 'utf8');
const reStart = extractSrc.indexOf('const DIALOG_META_PREFIX');
const fnStart = extractSrc.indexOf('function shortenAtomContent');
const fnEnd = extractSrc.indexOf('// ── 对话格式化');
const helperSrc = extractSrc.slice(reStart, fnStart) + extractSrc.slice(fnStart, fnEnd);
// eslint-disable-next-line no-new-func
const shortenAtomContent = new Function(`${helperSrc}; return shortenAtomContent;`)();

const { db, close } = openDb(cfg.dbPath);
const rows = db.prepare('SELECT id, content, meta FROM memories ORDER BY id').all();
console.log(`库: ${cfg.dbPath}`);
console.log(`共 ${rows.length} 条记忆，atomMaxChars=${maxChars}，${dryRun ? '【dry-run】' : '开始整理'}\n`);

const DROP_KEYS = ['key_facts', 'persona_summary', 'canonical_summary', 'participants'];
const KEEP_KEYS = ['source', 'atom_index', 'atom_type', 'confidence', 'importance', 'entities', 'topics', 'sentiment', 'interaction_type', 'summary_quality', 'summary_schema_version', 'atom_full', 'last_summary'];

let changed = 0;
for (const row of rows) {
  let meta = {};
  try { meta = JSON.parse(row.meta || '{}'); } catch { meta = {}; }

  const before = JSON.stringify(meta).length;
  const next = {};
  for (const k of KEEP_KEYS) {
    if (k in meta) next[k] = meta[k];
  }
  if (typeof next.last_summary === 'string') next.last_summary = next.last_summary.slice(0, 120);

  const short = shortenAtomContent(row.content, maxChars);
  const content = short.content || row.content;
  if (short.full && !next.atom_full) next.atom_full = short.full;
  if (!next.atom_type) {
    // 老数据可能没写类型，从 meta 里已有的信息兜底
    next.atom_type = meta.atom_type || 'unknown';
  }

  const contentChanged = content !== row.content;
  const metaChanged = JSON.stringify(next) !== JSON.stringify(meta);
  if (!contentChanged && !metaChanged) continue;
  changed += 1;

  console.log(`#${row.id} 正文 ${row.content.length}→${content.length} 字，meta ${before}→${JSON.stringify(next).length} B`);
  console.log(`   旧: ${row.content.slice(0, 70)}`);
  console.log(`   新: ${content}`);

  if (!dryRun) {
    updateMemory(db, row.id, {
      content,
      content_tokens: tokenizeForIndex(content),
      meta: next,
    });
  }
}

close();
console.log(`\n${dryRun ? '将整理' : '已整理'} ${changed} 条记忆${dryRun ? '（未写库，去掉 --dry 执行）' : ''}`);
