'use strict';
// 测试一律离线：屏蔽向量/重排序通道，避免命中本机 secrets.json 里的真实 key
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

/**
 * 端到端集成测试（离线，不联网、不启服务）：
 *   apply（根作用域）→ agent/created（agent 作用域注册工具）→ 采集 → 工具写入
 *   → agent/pre-step 自动召回注入 → 看板 HTTP 路由
 * 运行：node test/integration.cjs
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-int-'));
const dbPath = path.join(tmpDir, 'memory.sqlite3');

/** 极简 req/res：api.js 用 req.url / req.method / res.writeHead / res.end */
function call(route, url, method = 'GET', body = null) {
  return new Promise((resolve) => {
    const headers = {};
    let payload = '';
    const res = {
      statusCode: 0,
      writeHead(code, h) { this.statusCode = code; Object.assign(headers, h || {}); return this; },
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      end(chunk) {
        if (chunk) payload += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        resolve({ status: this.statusCode, headers, body: payload });
      },
      getHeader(k) { return headers[k.toLowerCase()]; },
    };
    const req = {
      url,
      method,
      headers: { host: '127.0.0.1:3080' },
      on(evt, cb) { if (evt === 'data' && body) cb(Buffer.from(body)); if (evt === 'end') cb(); return this; },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body); },
    };
    try {
      route.handler(req, res);
    } catch (e) {
      resolve({ status: 500, headers, body: 'handler threw: ' + e.message });
    }
  });
}

const results = [];
function check(name, fn) {
  try { fn(); results.push([true, name]); } catch (e) { results.push([false, name, e]); }
}
async function acheck(name, fn) {
  try { await fn(); results.push([true, name]); } catch (e) { results.push([false, name, e]); }
}

(async () => {
  const plugin = require('../dist/index.js');
  const { ctx, reg, createAgent } = makeFakeCtx({ apiKey: '' });
  plugin.apply(ctx, {
    dataDir: tmpDir,
    dbPath,
    capture: true,
    autoRecall: true,
    dashboard: true,
    dashboardBasePath: '/livingmemory',
    extractTriggerTurns: 2,
    decaySweepIntervalMs: 0,
    patrolEnabled: false,
  });

  check('根作用域 apply 不注册工具（tools 属 agent 作用域）', () => {
    assert.strictEqual(reg.tools.length, 0);
  });

  check('运行日志跟随自定义 dataDir', () => {
    assert.ok(fs.existsSync(path.join(tmpDir, 'activation.log')), 'activation.log 应写进本次实例 dataDir');
  });

  const { agentReg } = createAgent('sess-int-1');

  check('agent/created 后注册 memory / memory_write 工具', () => {
    const names = agentReg.tools.map((t) => t.name);
    assert.ok(names.includes('memory'), names.join(','));
    assert.ok(names.includes('memory_write'), names.join(','));
  });

  check('注册了系统提示段与两类钩子', () => {
    assert.ok(reg.sections.some((s) => s.name === 'livingmemory'));
    assert.ok(reg.events.some((e) => e.evt === 'agent/pre-step'));
    assert.ok(reg.events.some((e) => e.evt === 'session/event'));
  });

  check('看板注册了一条 prefix 路由', () => {
    assert.ok(reg.routes.length >= 1, '没有注册路由');
    const route = reg.routes[0];
    assert.strictEqual(route.kind, 'prefix');
    assert.strictEqual(route.path, '/livingmemory');
  });

  // ── 采集 ────────────────────────────────────────────────
  // 新增的模式跟踪器以 prepend 注册；这里仍取原来的对话采集监听器。
  const sessionEvent = reg.events.find((e) => e.evt === 'session/event' && e.opts?.prepend !== true).fn;
  const session = { id: 'sess-int-1' };
  sessionEvent(session, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '我们正在评估 LivingMemory 的记忆看板' }], source: { kind: 'user' } } });
  sessionEvent(session, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '收到，我来检查混合召回' }] } } });

  check('session/event 采集到原始对话', () => {
    const dbmod = require('../dist/src/db');
    const { db, close } = dbmod.openDb(dbPath);
    const rows = dbmod.recentMessages(db, 'sess-int-1', 10);
    close();
    assert.strictEqual(rows.length, 2, `期望 2 条，实际 ${rows.length}`);
    assert.strictEqual(rows[0].role, 'user');
  });

  await acheck('工具轮次保留 tool_calls 元数据', async () => {
    sessionEvent(session, {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [
        { type: 'text', text: '我来检索记忆。' },
        { type: 'tool-call', id: 'call-1', name: 'memory', arguments: '{"action":"search"}' },
      ] } },
    });
    const dbmod = require('../dist/src/db');
    const { db, close } = dbmod.openDb(dbPath);
    const row = db.prepare("SELECT metadata FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get();
    close();
    const metadata = JSON.parse(row.metadata || '{}');
    assert.deepStrictEqual(metadata.tool_calls, ['memory']);
    assert.strictEqual(metadata.tool_round, true);
  });

  // ── 工具写入 ─────────────────────────────────────────────
  const writeTool = agentReg.tools.find((t) => t.name === 'memory_write');
  await acheck('memory_write 工具可写入并落库', async () => {
    const r = await writeTool.execute({ content: '用户偏好 LivingMemory 的记忆看板与本地长期召回', type: 'factual', importance: 0.9, entities: ['DSH', 'livingmemory'] }, {});
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(r.id > 0);
  });

  // ── 自动召回 ─────────────────────────────────────────────
  const preStep = reg.events.find((e) => e.evt === 'agent/pre-step').fn;
  await acheck('agent/pre-step 召回命中并注入一条 <RAG-Faiss-Memory> 消息', async () => {
    const decision = {
      kind: 'enter',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: '记忆看板如何使用？' }], source: { kind: 'user' } }],
    };
    const out = await preStep({ agent: { session }, turn: 1, step: 1, signal: { aborted: false } }, async () => decision);
    assert.strictEqual(out.kind, 'enter');
    assert.ok(out.messages.length > decision.messages.length, '应追加注入消息');
    const injected = out.messages[out.messages.length - 1];
    const text = injected.content.map((b) => b.text || '').join('');
    assert.ok(text.includes('<RAG-Faiss-Memory>'), text.slice(0, 120));
    assert.ok(text.includes('LivingMemory'), '应召回刚写入的内容');
    assert.strictEqual(injected.source.kind, 'livingmemory');
  });

  await acheck('自动注入不强化，显式 memory.search 才更新访问计数', async () => {
    const dbmod = require('../dist/src/db');
    let handle = dbmod.openDb(dbPath);
    const before = handle.db.prepare("SELECT id, access_count FROM memories WHERE content LIKE '%LivingMemory%'").all();
    handle.close();
    assert.ok(before.length > 0);
    assert.ok(before.every(row => Number(row.access_count) === 0));

    const searchTool = agentReg.tools.find((tool) => tool.name === 'memory');
    const result = await searchTool.execute({ action: 'search', query: '记忆看板' }, {});
    assert.ok(result.ok, JSON.stringify(result));

    handle = dbmod.openDb(dbPath);
    const after = handle.db.prepare("SELECT id, access_count FROM memories WHERE content LIKE '%LivingMemory%'").all();
    handle.close();
    assert.ok(after.every(row => Number(row.access_count) === 1));
  });

  await acheck('pre-step 在无用户输入时不注入', async () => {
    const decision = { kind: 'enter', messages: [{ id: 'm2', role: 'user', content: [{ type: 'text', text: '插件注入的上下文' }], source: { kind: 'livingmemory' } }] };
    const out = await preStep({ agent: { session }, turn: 2, step: 1, signal: { aborted: false } }, async () => decision);
    assert.strictEqual(out.messages.length, decision.messages.length);
  });

  // ── 看板 HTTP ────────────────────────────────────────────
  const route = reg.routes[0];
  await acheck('GET /livingmemory/ 返回 HTML', async () => {
    const r = await call(route, '/livingmemory/');
    assert.strictEqual(r.status, 200, r.body.slice(0, 200));
    assert.match(String(r.headers['content-type'] || ''), /text\/html/);
    assert.ok(/<html|<!doctype/i.test(r.body));
  });

  await acheck('GET /livingmemory/api/stats 返回统计 JSON', async () => {
    const r = await call(route, '/livingmemory/api/stats');
    assert.strictEqual(r.status, 200, r.body.slice(0, 300));
    const j = JSON.parse(r.body);
    assert.ok(j.ok, r.body.slice(0, 200));
    const data = j.data || {};
    assert.ok((data.total ?? data.total_memories ?? 0) >= 1, r.body.slice(0, 300));
  });

  await acheck('GET /livingmemory/api/memories 返回列表', async () => {
    const r = await call(route, '/livingmemory/api/memories?page=1&page_size=10');
    assert.strictEqual(r.status, 200, r.body.slice(0, 300));
    assert.ok(JSON.parse(r.body).ok);
  });

  await acheck('GET /livingmemory/api/recall 走到混合召回', async () => {
    const r = await call(route, '/livingmemory/api/recall?q=' + encodeURIComponent('记忆看板'));
    assert.strictEqual(r.status, 200, r.body.slice(0, 300));
    assert.ok(JSON.parse(r.body).ok, r.body.slice(0, 300));
  });

  await acheck('目录穿越被拒', async () => {
    const r = await call(route, '/livingmemory/../../etc/passwd');
    assert.ok([400, 403, 404].includes(r.status), `status=${r.status}`);
  });

  await acheck('未知路由 404', async () => {
    const r = await call(route, '/livingmemory/api/definitely-not-a-route');
    assert.ok([404, 405].includes(r.status), `status=${r.status}`);
  });

  // ── 引擎协同 ─────────────────────────────────────────────
  await acheck('decay.sweep 与 consolidate 可跑并写 patrol_log', async () => {
    const dbmod = require('../dist/src/db');
    const { db, close } = dbmod.openDb(dbPath);
    const decay = require('../dist/src/decay');
    const { consolidate } = require('../dist/src/consolidate');
    const cfg = { dormantThreshold: 0.22, expiredThreshold: 0.05 };
    const s = decay.sweep(db, cfg);
    assert.ok(typeof s.scanned === 'number');
    const c = consolidate(db, cfg);
    assert.ok(typeof c.merged === 'number');
    const logs = db.prepare('SELECT kind, COUNT(*) c FROM patrol_log GROUP BY kind').all();
    close();
    assert.ok(logs.length >= 1, JSON.stringify(logs));
  });

  await acheck('无 LLM key 时抽取失败但不崩、消息保持未抽取', async () => {
    const dbmod = require('../dist/src/db');
    const extract = require('../dist/src/extract');
    const { db, close } = dbmod.openDb(dbPath);
    const ex = new extract.MemoryExtractor({ db, cfg: { extractTriggerTurns: 1, llmApiKeyRef: 'LM_NO_SUCH_KEY' }, credentials: { resolve: async () => '' } });
    const r = await ex.run('sess-int-1', { force: true });
    const pending = db.prepare('SELECT COUNT(*) c FROM messages WHERE extracted = 0').get().c;
    close();
    assert.ok(r.failed === true || r.created >= 0, JSON.stringify(r));
    assert.ok(pending >= 1, '失败后消息应保持未抽取');
  });

  for (const [ok, nm, err] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${nm}${ok ? '' : '  → ' + (err && err.message)}`);
  }
  const failed = results.filter((r) => !r[0]);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})();
