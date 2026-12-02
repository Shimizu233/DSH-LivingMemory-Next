'use strict';
/**
 * 自检工具：node tools/doctor.cjs
 * 检查运行环境、schema、分词、模型通道配置、可选模块、以及当前记忆统计。
 * 不联网（真实连通性用 node tools/probe-models.cjs）。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');

function section(title) {
  console.log(`\n== ${title} ==`);
}

function packageManifestFor(modulePath) {
  let current = path.dirname(modulePath);
  while (true) {
    const candidate = path.join(current, 'package.json');
    try {
      const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (manifest.name === '@deepseek-ai/schemastery') return manifest;
    } catch { /* 继续向包根查找 */ }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function main() {
  section('运行时');
  console.log('node          ', process.version);
  console.log('platform      ', `${process.platform}/${process.arch}`);
  console.log('cwd           ', process.cwd());

  section('node:sqlite 与 FTS5');
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
    db.exec("INSERT INTO t VALUES('记忆 测试')");
    const n = db.prepare("SELECT count(*) c FROM t WHERE t MATCH '记忆'").get().c;
    console.log('node:sqlite   OK    FTS5 OK  命中', n);
    db.close();
  } catch (e) {
    console.log('node:sqlite   FAIL ', e.message);
  }

  section('jieba 分词');
  try {
    const { tokenizeForIndex } = require('../dist/src/jieba');
    console.log('分词示例      ', tokenizeForIndex('本地长期记忆通过混合召回注入后续对话。'));
  } catch (e) {
    console.log('jieba         FAIL ', e.message);
  }

  section('配置');
  const { resolveConfig } = require('../dist/src/config');
  const cfg = resolveConfig({});
  const configIssues = require('../dist/src/config').diagnoseEnvironment(process.env);
  if (configIssues.length) {
    for (const issue of configIssues) console.log(`CONFIG WARN   ${issue.name}（${issue.key}）: ${issue.reason}`);
  } else console.log('CONFIG        环境变量类型检查通过');
  console.log('db            ', cfg.dbPath);
  console.log('autoRecall    ', cfg.autoRecall, '| capture', cfg.capture, '| dashboard', cfg.dashboard);
  console.log('llm           ', `${cfg.llmModel} @ ${cfg.llmBaseUrl}`, '| keyRef', cfg.llmApiKeyRef);
  console.log('embedding     ', cfg.embedding, '|', cfg.embeddingModel, '@', cfg.embeddingBaseUrl);
  console.log('rerank        ', cfg.rerank, '|', cfg.rerankModel, '@', cfg.rerankBaseUrl, `| weight ${cfg.rerankWeight}`);

  section('模型通道 key（不联网）');
  const llm = require('../dist/src/llm');
  const mask = (k) => (k ? `****${String(k).slice(-4)}` : 'MISSING');
  const opts = { dataDir: cfg.dataDir };
  const embedKey = await llm.resolveKey(cfg.embeddingApiKeyRef, null, opts);
  const rerankKey = await llm.resolveKey(cfg.rerankApiKeyRef, null, opts);
  const llmKey = await llm.resolveKey(cfg.llmApiKeyRef, null, opts);
  console.log('embedding key ', mask(embedKey));
  console.log('rerank key    ', mask(rerankKey));
  console.log('llm key       ', mask(llmKey));
  console.log('（真实连通性：node tools/probe-models.cjs）');

  section('可选模块');
  for (const m of ['recall', 'graph', 'extract', 'decay', 'consolidate', 'api']) {
    const p = path.join(__dirname, '..', 'dist', 'src', `${m}.js`);
    let stat = 'MISSING';
    if (fs.existsSync(p)) {
      try { require(p); stat = 'OK'; } catch (e) { stat = `ERROR ${e.message}`; }
    }
    console.log(`${m.padEnd(13)} ${stat}`);
  }

  section('宿主 peer 解析');
  try {
    const hostDeps = require('../dist/src/host-deps');
    hostDeps.requireFromDsh('@deepseek-ai/schemastery');
    const resolved = hostDeps.resolveFromDsh('@deepseek-ai/schemastery');
    const manifest = packageManifestFor(resolved);
    let hostResolved = null;
    let hostError = null;
    try {
      const home = require('./dsh-home.cjs').dshHome({ profile: process.env.DSH_PROFILE || 'web' });
      hostResolved = createRequire(path.join(home, 'package.json')).resolve('@deepseek-ai/schemastery');
    } catch (e) { hostError = e; }
    const hostSingleInstance = hostResolved && path.resolve(hostResolved) === path.resolve(resolved);
    console.log(`schemastery  OK ${manifest?.version || '版本未知'}（${hostSingleInstance ? 'DSH 单实例' : 'profile/项目解析，未能确认宿主单实例'}）`);
    console.log('resolved      ', resolved);
    if (hostResolved && !hostSingleInstance) {
      console.log('DSH resolved  ', hostResolved);
      console.log('PEER WARN     当前解析路径与 DSH 锚点不同，请检查 profile 中的重复副本');
    }
    if (!hostResolved) {
      console.log(`DSH 未定位，已跳过宿主对照：${String(hostError?.message || hostError || '未知原因')}`);
    }
  } catch (e) {
    console.log('schemastery  FAIL', e.message);
    process.exitCode = 1;
  }

  section('DSH 残留锁（检查已退出进程留下的 .lock 文件）');
  try {
    const dshHome = path.join(os.homedir(), '.dsh');
    const locks = fs.readdirSync(dshHome).filter((f) => f.endsWith('.lock'));
    if (!locks.length) console.log('无 .lock 文件 ✅');
    for (const f of locks) {
      const full = path.join(dshHome, f);
      let pid = NaN;
      try { pid = Number(fs.readFileSync(full, 'utf8').trim()); } catch { /* ignore */ }
      let alive = false;
      if (Number.isFinite(pid) && pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      }
      const age = ((Date.now() - fs.statSync(full).mtimeMs) / 60000).toFixed(1);
      if (alive) console.log(`  ${f}: 持有者 pid=${pid} 存活 → 正常（不要删）`);
      else console.log(`  ${f}: 持有者 pid=${pid || '?'} 已死 · ${age} 分钟前 → 残留，可删：Remove-Item "${full}"`);
    }
  } catch (e) {
    console.log('  检查失败:', e.message);
  }

  section('抽取链路（extract.log 最近 5 条）');
  try {
    const f = path.join(os.homedir(), '.dsh', 'dsh-livingmemory', 'extract.log');
    if (!fs.existsSync(f)) {
      console.log('  还没有抽取记录 —— 说明抽取从未被触发（聊满阈值后才会跑，或重启后会补跑）');
    } else {
      for (const line of fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-5)) {
        let r = {};
        try { r = JSON.parse(line); } catch { /* ignore */ }
        const extra = r.error ? ' │ 错误: ' + String(r.error).slice(0, 80) : (r.created !== undefined ? ` │ created=${r.created} embedded=${r.embedded ?? 0}` : '');
        console.log(`  ${r.t || '?'}  ${r.ev || '?'}${r.reason ? ' (' + r.reason + ')' : ''}${extra}`);
      }
    }
  } catch (e) {
    console.log('  读取失败:', e.message);
  }

  section('数据库');
  const dbmod = require('../dist/src/db');
  if (fs.existsSync(cfg.dbPath)) {
    const { db, close } = dbmod.openDb(cfg.dbPath);
    const s = dbmod.stats(db);
    const size = (fs.statSync(cfg.dbPath).size / 1048576).toFixed(2);
    console.log('size          ', `${size} MB`);
    console.log('memories      ', s.total, '│ active', s.active, '│ 24h', s.last24h);
    console.log('byStatus      ', JSON.stringify(s.byStatus));
    console.log('byType        ', JSON.stringify(s.byType));
    console.log('graph         ', `nodes ${s.graphNodes} │ edges ${s.graphEdges}`);
    console.log('messages      ', s.messages, '│ 待抽取', s.pendingMessages);
    console.log('recalls       ', s.recalls);
    close();
  } else {
    console.log('（还没有数据库，插件首次运行时创建）');
  }

  console.log('\n自检完成。');
}

main().catch((e) => {
  console.error('自检失败:', e);
  process.exitCode = 1;
});
