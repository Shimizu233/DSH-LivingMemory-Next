'use strict';
process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const modes = require('../dist/src/session-mode');
const { readLastSessionModeFromFile } = require('../dist/src/sessionlog');
const dbmod = require('../dist/src/db');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');
const plugin = require('../dist/index.js');

test('三态解析、能力矩阵和命令状态都有明确边界', () => {
  assert.equal(modes.normalizeSessionMode('on'), 'enabled');
  assert.equal(modes.normalizeSessionMode('仅注入'), 'inject-only');
  assert.equal(modes.normalizeSessionMode('off'), 'disabled');
  assert.equal(modes.normalizeSessionMode('something-else'), null);
  assert.deepEqual(modes.parseSessionModeCommand(''), { kind: 'status' });
  assert.deepEqual(modes.parseSessionModeCommand('inject'), { kind: 'set', mode: 'inject-only' });
  assert.deepEqual(modes.parseSessionModeCommand('bad'), { kind: 'invalid' });
  assert.deepEqual(modes.sessionModeCapabilities('enabled'), {
    read: true, inject: true, write: true, capture: true, autoExtract: true,
  });
  assert.deepEqual(modes.sessionModeCapabilities('inject-only'), {
    read: true, inject: true, write: false, capture: false, autoExtract: false,
  });
  assert.deepEqual(modes.sessionModeCapabilities('disabled'), {
    read: false, inject: false, write: false, capture: false, autoExtract: false,
  });
});

test('会话投影只响应当前命令并保留最后显式模式', () => {
  const projection = modes.createSessionModeProjection();
  const initial = projection.init();
  assert.equal(initial.mode, 'enabled');
  assert.strictEqual(projection.apply(initial, { type: 'user/message' }), initial);
  const readOnly = projection.apply(initial, {
    type: 'command/run', data: { name: 'livingmemory', args: 'inject-only' },
  });
  assert.equal(readOnly.mode, 'inject-only');
  assert.deepEqual(projection.wire.view(readOnly), { mode: 'inject-only' });
  assert.strictEqual(projection.apply(readOnly, {
    type: 'command/run', data: { name: 'livingmemory', args: 'status' },
  }), readOnly);
  const off = projection.apply(readOnly, {
    type: 'command/run', data: { name: 'livingmemory', args: 'off' },
  });
  assert.equal(off.mode, 'disabled');
  assert.equal(modes.sessionModeFromEvents([
    { type: 'command/run', data: { name: 'livingmemory', args: 'on' } },
    { type: 'command/run', data: { name: 'other', args: 'off' } },
    { type: 'command/run', data: { name: 'livingmemory', args: 'read-only' } },
  ]), 'inject-only');
});

test('离线日志读取找回最后模式，供重启补跑门禁使用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-session-mode-log-'));
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  try {
    const events = [
      { type: 'command/run', data: { name: 'livingmemory', args: 'off' } },
      { type: 'command/run', data: { name: 'livingmemory', args: 'status' } },
      { type: 'command/run', data: { name: 'livingmemory', args: 'inject' } },
      { type: 'command/done', data: { commandId: 'x', kind: 'success' } },
    ];
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n')));
    assert.equal(readLastSessionModeFromFile(file), 'inject-only');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Host 三态隔离工具、提示词、召回和采集，不影响另一会话', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-session-mode-host-'));
  const dbPath = path.join(dir, 'memory.sqlite3');
  let disposePlugin = () => {};
  try {
    const { ctx, reg, createAgent, reCreateAgent, dispose } = makeFakeCtx({ apiKey: '' });
    disposePlugin = dispose;
    plugin.apply(ctx, { dataDir: dir, dbPath, capture: true, autoRecall: true, dashboard: false });
    const a = createAgent('session-a');
    const b = createAgent('session-b');
    const command = reg.commands.find(item => item.name === 'livingmemory');
    assert.ok(command, '必须注册当前会话模式命令');
    assert.ok(reg.projections.some(item => item.key === 'livingmemoryMode'));

    const writeA = a.agentReg.tools.find(item => item.name === 'memory_write');
    const readA = a.agentReg.tools.find(item => item.name === 'memory');
    const writeB = b.agentReg.tools.find(item => item.name === 'memory_write');
    const readB = b.agentReg.tools.find(item => item.name === 'memory');

    await command.handler({ agent: a.agent, rawInput: 'inject' });
    const deniedWrite = await writeA.execute({ content: '仅注入时不应写入' }, {});
    assert.equal(deniedWrite.ok, false);
    assert.equal(deniedWrite.errorCode, 'READONLY_MODE');
    assert.equal((await readA.execute({ action: 'stats' }, {})).ok, true);
    const deniedForget = await readA.execute({ action: 'forget', id: 1 }, {});
    assert.equal(deniedForget.ok, false);
    assert.equal(deniedForget.text, deniedWrite.text, '仅注入的读取工具与写入工具应使用同一拒绝文案');
    assert.equal((await writeB.execute({ content: '另一会话仍可正常写入', type: 'factual' }, {})).ok, true);
    const explicit = await readB.execute({ action: 'search', query: '另一会话' }, {});
    assert.equal(explicit.ok, true);
    assert.doesNotMatch(explicit.text, /<RAG-Faiss-Memory>/);
    assert.match(explicit.text, /action=search/);
    assert.match(explicit.text, /score=/);
    assert.equal(typeof explicit.items[0].signals, 'object');
    const repeated = await readB.execute({ action: 'search', query: '另一会话' }, {});
    assert.deepEqual(repeated.items.map(item => item.id), explicit.items.map(item => item.id),
      '显式重复查询不得因上一次读取而改变顺序');
    const id = explicit.items[0].id;
    const rowLine = text => text.split('\n').find(line => line.includes(`#${id}]`));
    assert.equal(rowLine(repeated.text), rowLine(explicit.text), '读取后内容时间标签必须保持不变');
    assert.match(reg.sections[0].text({ session: a.agent.session }), /仅注入/);
    assert.deepEqual(a.agentReg.restrictions.at(-1)?.deny, ['memory_write']);

    const preStep = reg.events.find(item => item.evt === 'agent/pre-step').fn;
    const baseDecision = {
      kind: 'enter',
      messages: [{ role: 'user', content: '测试禁用时不召回', source: { kind: 'user' } }],
    };
    await command.handler({ agent: a.agent, rawInput: 'off' });
    assert.equal((await readA.execute({ action: 'stats' }, {})).ok, false);
    assert.equal((await readA.execute({ action: 'stats' }, {})).errorCode, 'SESSION_DISABLED');
    assert.equal(reg.sections[0].text({ session: a.agent.session }), '');
    assert.strictEqual(await preStep({ agent: a.agent }, async () => baseDecision), baseDecision);
    assert.deepEqual(a.agentReg.restrictions.at(-1)?.deny, ['memory', 'memory_write']);
    assert.equal(b.agentReg.restrictions.length, 0, '另一会话不应收到工具限制');

    // 同一 agent 重建时必须重新注入限制，且不能叠加两份。
    reCreateAgent(a.agent);
    assert.equal(a.agentReg.restrictions.length, 1);
    assert.deepEqual(a.agentReg.restrictions[0].deny, ['memory', 'memory_write']);
    const disposed = reg.events.find(item => item.evt === 'agent/disposed');
    assert.equal(disposed.opts?.global, true);
    disposed.fn({ agent: a.agent });
    assert.equal(a.agentReg.restrictions.length, 0, 'agent 销毁后应释放限制');

    // 让后续恢复启用断言继续使用同一 agent；重新创建会重建跟踪关系。
    reCreateAgent(a.agent);

    const captureListeners = reg.events.filter(item => item.evt === 'session/event');
    for (const listener of captureListeners) {
      listener.fn(a.agent.session, {
        type: 'user/message', data: { role: 'user', content: '禁用状态不应采集', source: { kind: 'user' } },
      });
    }
    let handle = dbmod.openDb(dbPath);
    assert.equal(handle.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?').get('session-a').c, 0);
    handle.close();

    await command.handler({ agent: a.agent, rawInput: 'on' });
    assert.match(reg.sections[0].text({ session: a.agent.session }), /memory_write/);
    assert.equal((await writeA.execute({ content: '重新启用后恢复写入', type: 'factual' }, {})).ok, true);
    assert.equal(a.agentReg.restrictions.length, 0);
  } finally {
    // 插件根 effect 持有 SQLite；先走真实 dispose 路径，再删 Windows 临时目录。
    disposePlugin();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('提取等待期间切到只读，不落记忆也不推进消息游标', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-session-mode-extract-'));
  let handle;
  try {
    handle = dbmod.openDb(path.join(dir, 'memory.sqlite3'));
    dbmod.appendMessage(handle.db, {
      session_id: 'session-race', role: 'user', content: '这条消息不应在切换后被写入长期记忆',
      timestamp: Date.now() / 1000, metadata: { source: 'user' },
    });
    const { MemoryExtractor } = require('../dist/src/extract');
    let enabled = true;
    const extractor = new MemoryExtractor({
      db: handle.db,
      cfg: { extractTriggerTurns: 1, embedding: 'off' },
      canWrite: () => enabled,
    });
    // 模拟模型调用刚开始时仍启用，返回结果前用户已切到仅注入。
    extractor._complete = async () => {
      enabled = false;
      return {
        atoms: [{ content: '不允许落库的测试记忆', type: 'factual', importance: 0.6 }],
        key_facts: [], topics: [], participants: [], superseded_memory_ids: [],
      };
    };
    const result = await extractor.run('session-race', { force: true });
    assert.equal(result.reason, 'session-mode');
    assert.equal(result.created, 0);
    assert.equal(handle.db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, 0);
    assert.equal(handle.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE extracted = 0').get().c, 1);
  } finally {
    handle?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
