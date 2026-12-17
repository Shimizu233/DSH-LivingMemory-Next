'use strict';

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dbm = require('../dist/src/db');
const recall = require('../dist/src/recall');
const inject = require('../dist/src/inject');
const jieba = require('../dist/src/jieba');
const plugin = require('../dist/index.js');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-recall-enhancements-'));
const handles = [];
let sequence = 0;

function freshDb() {
  const handle = dbm.openDb(path.join(tmpRoot, `case-${++sequence}.sqlite3`));
  handles.push(handle);
  return handle;
}

function addMemory(db, content, {
  sessionId = 's1',
  scope = 'global',
  personaId = null,
  status = 'active',
  importance = 0.5,
} = {}) {
  const now = dbm.nowSec();
  return dbm.insertMemory(db, {
    atom_type: 'factual',
    content,
    content_tokens: jieba.tokenizeForIndex(content),
    entities: [],
    importance,
    confidence: 0.8,
    decay_type: 'exponential',
    base_ttl_days: 180,
    status,
    session_id: sessionId,
    persona_id: personaId,
    scope,
    created_at: now,
    updated_at: now,
    last_accessed_at: now,
  });
}

after(() => {
  for (const handle of handles) {
    try { handle.close(); } catch { /* already closed */ }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('短追问判定只放行带追问特征且不超长的输入', () => {
  for (const text of [
    '那呢', '那它叫什么', '多少钱？', '大概什么时候出发', '为什么呢', '怎么办呀', '然后呢',
    '这个呢？', '那款多少钱', '后来怎么样了', '是不是很贵', '为什么会这样',
  ]) {
    assert.equal(inject.isFollowupText(text), true, `应识别为短追问: ${text}`);
  }
  for (const text of [
    '你好', '您好呀', '早安', '晚安啦', '谢谢', '好的呢', '在吗', '哈哈哈', '嗯嗯', '收到',
    '今天天气不错', '帮我写一个排序算法', '明天上午十点开会', '这是一段完全独立的短陈述',
    '', '   ', '那' + '很长的追问补充说明'.repeat(4) + '多少钱',
  ]) {
    assert.equal(inject.isFollowupText(text), false, `不应携带: ${text}`);
  }
  assert.equal(inject.isFollowupText('那款多少钱', 5), true);
  assert.equal(inject.isFollowupText('那款多少钱', 4), false, '长度上限按码点严格限制');
  assert.equal(inject.isFollowupText('为什么呢', 0), false);
  assert.deepEqual(inject.followupCarrySettings({}), {
    enabled: false, ttlSec: 300, maxChars: 24,
  });
  assert.deepEqual(inject.followupCarrySettings({
    recallFollowupCarry: 'true', recallFollowupTtlSec: '120', recallFollowupMaxChars: '32',
  }), { enabled: true, ttlSec: 120, maxChars: 32 });
  assert.equal(inject.followupCarrySettings({ recallFollowupCarry: 'off' }).enabled, false);
});

test('身份键只用显式 sender/persona，缺失时退化，不读取显示名或提示词', () => {
  assert.equal(inject.senderIdOfMessage({ sender_name: '张三', source: { kind: 'user' } }), null);
  assert.equal(inject.senderIdOfMessage({
    sender_id: 'u1', sender_name: '张三', source: { kind: 'user' },
  }), 'u1');
  assert.equal(inject.senderIdOfMessage({ sender: { id: 'u2' } }), 'u2');
  assert.equal(inject.senderIdOfMessage({ source: { sender: { id: 42 } } }), '42');
  assert.equal(inject.personaIdOf({ cfg: { persona: '你是一只猫娘，这不是身份键' } }), null);
  assert.equal(inject.personaIdOf({
    payload: { agent: { personaId: 'p1' } }, cfg: { persona: '提示词' },
  }), 'p1');
  assert.equal(inject.personaIdOf({ cfg: { personaId: 'p2' } }), 'p2');
  assert.equal(inject.carryIdentityOf({ senderId: 'u1' }), null, '没有 session 不建立槽位');
  const base = inject.carryIdentityOf({ sessionId: 's1' });
  assert.equal(base.personaId, null);
  assert.equal(base.senderId, null);
  const otherSender = inject.carryIdentityOf({ sessionId: 's1', senderId: 'u1' });
  const otherPersona = inject.carryIdentityOf({ sessionId: 's1', personaId: 'p1' });
  const full = inject.carryIdentityOf({ sessionId: 's1', personaId: 'p1', senderId: 'u1' });
  assert.equal(new Set([base.key, otherSender.key, otherPersona.key, full.key]).size, 4);
  assert.equal(inject.pickUserInputs([{ role: 'user', content: 'x', source: { kind: 'user' } }]).length, 1);
  assert.equal(inject.pickUserInputs([{ role: 'user', content: 'x', source: { kind: 'livingmemory' } }]).length, 0);
});

test('FollowupCarry 单次消费、TTL 到期即失效、身份和会话隔离', () => {
  const carry = new inject.FollowupCarry();
  const a = inject.carryIdentityOf({ sessionId: 's1', senderId: 'u1' });
  const b = inject.carryIdentityOf({ sessionId: 's1', senderId: 'u2' });
  const c = inject.carryIdentityOf({ sessionId: 's2', senderId: 'u1' });
  assert.equal(carry.remember(a, 7, 1000), true);
  assert.equal(carry.consume(b, { ttlSec: 300, nowSec: 1001 }), null);
  assert.equal(carry.peek(a).memoryId, 7, '别的身份消费不命中也不清除');
  assert.equal(carry.consume(c, { ttlSec: 300, nowSec: 1001 }), null);
  assert.equal(carry.peek(a).memoryId, 7);
  const used = carry.consume(a, { ttlSec: 300, nowSec: 1299 });
  assert.equal(used.memoryId, 7);
  assert.equal(carry.consume(a, { ttlSec: 300, nowSec: 1299.5 }), null, '只能消费一次');
  assert.equal(carry.remember(a, 8, 1000), true);
  assert.equal(carry.consume(a, { ttlSec: 300, nowSec: 1300 }), null, '恰好在 TTL 边界过期');
  assert.equal(carry.peek(a), null, '过期锚点也被消费掉');
  carry.remember(a, 9, 5000);
  carry.remember(inject.carryIdentityOf({ sessionId: 's1' }), 10, 5000);
  carry.remember(c, 11, 5000);
  carry.clearSessionExcept(b);
  assert.equal(carry.size, 1, '同会话旧身份锚点被清理，其他会话不受影响');
  assert.equal(carry.peek(b), null);
  assert.equal(carry.peek(a), null);
  assert.equal(carry.peek(c).memoryId, 11);
  carry.remember(b, 12, 5000);
  carry.remember(a, 9, 5000);
  carry.clearSessionExcept(b);
  assert.equal(carry.size, 2);
  assert.equal(carry.peek(b).memoryId, 12);
  assert.equal(carry.peek(a), null);
  carry.clearSession('s1');
  assert.equal(carry.peek(c).memoryId, 11);
  carry.clearAll();
  assert.equal(carry.size, 0);
});

test('单 CJK 字保留前缀命中，并受控补出词中场景', async () => {
  const { db } = freshDb();
  const catGirl = addMemory(db, '猫娘有敏锐的听觉');
  const cat = addMemory(db, '猫咪喜欢在窗台晒太阳');
  const tea = addMemory(db, '主人喜欢喝茶');
  const unrelated = addMemory(db, '今天修理自行车并检查了天气预报');
  assert.deepEqual(jieba.singleCjkQueryChar(['猫']), '猫');
  assert.equal(jieba.singleCjkQueryChar(['喝茶']), null);
  assert.equal(jieba.singleCjkQueryChar(['猫', '狗']), null);
  assert.equal(recall.singleCjkSubstringEnabled({}), true);
  assert.equal(recall.singleCjkSubstringEnabled({ recallSingleCjkSubstring: false }), false);

  const cats = recall.ftsChannel(db, ['猫'], { limit: 20 });
  assert.deepEqual(new Set(cats.map(hit => hit.id)), new Set([catGirl, cat]));
  const teaRaw = recall.ftsChannel(db, ['茶'], { limit: 20 });
  assert.ok(teaRaw.some(hit => hit.id === tea), '“茶”应通过词中子串命中“喝茶”');
  assert.ok(!teaRaw.some(hit => hit.id === unrelated));

  const found = await recall.searchMemories(db, {
    query: '茶', limit: 10, sessionId: 's1', cfg: { rerank: false, embedding: 'off' },
  });
  assert.ok(found.hits.some(hit => hit.id === tea));
  assert.ok(!found.hits.some(hit => hit.id === unrelated));
  assert.ok(found.hits.find(hit => hit.id === tea).signals.fts > 0);

  const disabled = await recall.searchMemories(db, {
    query: '茶', limit: 10, sessionId: 's1',
    cfg: { rerank: false, embedding: 'off', recallSingleCjkSubstring: false },
  });
  assert.ok(!disabled.hits.some(hit => hit.id === tea), '开关关闭后不能走词中兜底');
  const multi = await recall.searchMemories(db, {
    query: '茶壶', limit: 10, sessionId: 's1', cfg: { rerank: false, embedding: 'off' },
  });
  assert.ok(!multi.hits.some(hit => hit.id === tea), '兜底只针对单个 CJK 字');
});

test('单字兜底严格限量并遵守状态与 scope，不拉入无关记忆', async () => {
  const { db } = freshDb();
  const s1 = addMemory(db, '本会话喜欢喝茶', { sessionId: 's1', scope: 'session' });
  const dormant = addMemory(db, '休眠中仍喜欢喝茶', { sessionId: 's1', scope: 'session', status: 'dormant' });
  const s2 = addMemory(db, '别的会话喜欢喝茶', { sessionId: 's2', scope: 'session' });
  const global = addMemory(db, '全局都爱喝茶', { sessionId: null, scope: 'global' });
  const expired = addMemory(db, '已过期喜欢喝茶', { sessionId: 's1', scope: 'session', status: 'expired' });
  const unrelated = addMemory(db, '最新鲜的高重要性自行车记忆', { sessionId: 's1', scope: 'session', importance: 1 });

  const only = await recall.searchMemories(db, {
    query: '茶', limit: 20, sessionId: 's1', statuses: ['active', 'dormant'],
    cfg: { rerank: false, embedding: 'off', recallScope: 'session-only' },
  });
  assert.deepEqual(new Set(only.hits.map(hit => hit.id)), new Set([s1, dormant]));
  const first = await recall.searchMemories(db, {
    query: '茶', limit: 20, sessionId: 's1', statuses: ['active', 'dormant'],
    cfg: { rerank: false, embedding: 'off', recallScope: 'session-first' },
  });
  assert.deepEqual(new Set(first.hits.map(hit => hit.id)), new Set([s1, dormant, global]));
  for (const hit of [...only.hits, ...first.hits]) {
    assert.ok(![s2, expired, unrelated].includes(hit.id));
  }
  const direct = recall.ftsChannel(db, ['茶'], {
    limit: 20, statuses: ['active', 'dormant'], sessionId: 's1', scope: 'session-only',
  });
  assert.ok(direct.some(hit => hit.id === s1));
  assert.ok(!direct.some(hit => [s2, expired, unrelated].includes(hit.id)));

  const crowded = freshDb().db;
  const ids = [];
  for (let i = 0; i < 12; i += 1) {
    ids.push(addMemory(crowded, `喜欢喝茶的记录编号${i}`, { sessionId: 's1', scope: 'session' }));
  }
  const noDecay = addMemory(crowded, '与查询无关但最新最重要', { sessionId: 's1', scope: 'session', importance: 1 });
  const limited = recall.ftsChannel(crowded, ['茶'], {
    limit: 30, statuses: ['active'], sessionId: 's1', scope: 'session-first',
  });
  assert.equal(limited.length, recall.DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT);
  assert.ok(limited.every(hit => ids.includes(hit.id)));
  const results = await recall.searchMemories(crowded, {
    query: '茶', limit: 20, sessionId: 's1', cfg: { rerank: false, embedding: 'off' },
  });
  assert.equal(results.hits.length, recall.DEFAULT_SINGLE_CJK_SUBSTRING_LIMIT);
  assert.ok(results.hits.every(hit => ids.includes(hit.id)));
  assert.ok(!results.hits.some(hit => hit.id === noDecay), '衰减路不得把无关近期记忆带进来');
  assert.ok(recall.ftsChannel(crowded, ['茶'], {
    limit: 3, statuses: ['active'], sessionId: 's1', scope: 'session-first',
  }).length <= 3, '总结果也不得超过调用方 limit');
});

test('受控主 FTS 先过滤再算容量：expired/越 scope 前缀命中不能饿死合法单字兜底', async () => {
  const { db } = freshDb();
  for (let i = 0; i < 50; i += 1) {
    addMemory(db, `茶会旧安排${i}`, { sessionId: 's1', scope: 'session', status: 'expired' });
    addMemory(db, `茶会别处安排${i}`, { sessionId: 's2', scope: 'session', status: 'active' });
  }
  const activeTea = addMemory(db, '晚饭后喜欢喝茶', { sessionId: 's1', scope: 'session', status: 'active' });
  for (const limit of [1, 2]) {
    const direct = recall.ftsChannel(db, ['茶'], {
      limit, statuses: ['active', 'dormant'], sessionId: 's1', scope: 'session-first',
    });
    assert.deepEqual(direct.map(hit => hit.id), [activeTea], `limit=${limit} 应命中文中候选`);
    assert.ok(direct[0].score > 0 && direct[0].score <= 1);
    const result = await recall.searchMemories(db, {
      query: '茶', limit, statuses: ['active', 'dormant'], sessionId: 's1',
      cfg: { rerank: false, embedding: 'off', recallScope: 'session-first' },
    });
    assert.deepEqual(result.hits.map(hit => hit.id), [activeTea], `混合召回 limit=${limit} 也不得饥饿`);
    assert.ok(!result.hits.some(hit => hit.memory.status === 'expired'));
    assert.ok(result.hits.every(hit => hit.memory.session_id === 's1'));
  }
  const blockedPrefix = recall.ftsChannel(db, ['茶会'], {
    limit: 20, statuses: ['active', 'dormant'], sessionId: 's1', scope: 'session-first',
  });
  assert.equal(blockedPrefix.length, 0, 'expired/越 scope 前缀行不得漏进合法结果');
  const negative = await recall.searchMemories(db, {
    query: '咖啡', limit: 2, statuses: ['active', 'dormant'], sessionId: 's1',
    cfg: { rerank: false, embedding: 'off', recallScope: 'session-first' },
  });
  assert.equal(negative.hits.length, 0, '无关负例仍零命中');
});

test('追问锚点只读校验：active/dormant、scope、persona、去重豁免且不写访问计数', () => {
  const { db } = freshDb();
  const id = addMemory(db, '龙井茶礼盒售价两百元', { sessionId: 's1', scope: 'session', personaId: 'p1' });
  const identity = inject.carryIdentityOf({ sessionId: 's1', personaId: 'p1' });
  const before = db.prepare('SELECT access_count, last_accessed_at, updated_at FROM memories WHERE id = ?').get(id);
  const recent = new Set([id]);
  const hit = recall.resolveFollowupAnchor(db, {
    memoryId: id, identity, scope: 'session-only', recentIds: recent,
  });
  assert.ok(hit);
  assert.equal(hit.id, id);
  assert.equal(hit.followupCarry, true);
  assert.equal(hit.carriedFromRecent, true);
  assert.deepEqual(
    db.prepare('SELECT access_count, last_accessed_at, updated_at FROM memories WHERE id = ?').get(id),
    before,
    '只读恢复不改动访问计数、访问时间或更新时间',
  );
  assert.equal(recall.resolveFollowupAnchor(db, {
    memoryId: id, identity: inject.carryIdentityOf({ sessionId: 's1', personaId: 'p2' }), scope: 'session-only',
  }), null, '不同 persona 不能取回');
  assert.equal(recall.resolveFollowupAnchor(db, {
    memoryId: id, identity: inject.carryIdentityOf({ sessionId: 's2', personaId: 'p1' }), scope: 'session-only',
  }), null, '不同 session 不能取回');
  assert.ok(recall.resolveFollowupAnchor(db, {
    memoryId: id, identity, scope: 'global',
  }), 'global 是放宽作用域，沿用现有 inScope 语义');

  dbm.updateMemory(db, id, { status: 'dormant' });
  assert.ok(recall.resolveFollowupAnchor(db, { memoryId: id, identity, scope: 'session-only' }));
  for (const status of ['superseded', 'forgotten', 'expired']) {
    dbm.updateMemory(db, id, { status });
    assert.equal(recall.resolveFollowupAnchor(db, { memoryId: id, identity, scope: 'session-only' }), null, status);
  }
  dbm.updateMemory(db, id, { status: 'active', merged_into: 999 });
  assert.equal(recall.resolveFollowupAnchor(db, { memoryId: id, identity, scope: 'session-only' }), null);
  dbm.updateMemory(db, id, { merged_into: null });
  assert.ok(recall.resolveFollowupAnchor(db, { memoryId: id, identity, scope: 'session-only' }));

  const globalId = addMemory(db, '全局共享的茶知识', { sessionId: null, scope: 'global' });
  const base = inject.carryIdentityOf({ sessionId: 's1' });
  assert.ok(recall.resolveFollowupAnchor(db, { memoryId: globalId, identity: base, scope: 'session-first' }));
  assert.equal(recall.resolveFollowupAnchor(db, { memoryId: globalId, identity: base, scope: 'session-only' }), null);
  const after = db.prepare('SELECT access_count, last_accessed_at, updated_at FROM memories WHERE id = ?').get(id);
  assert.equal(after.access_count, before.access_count);
  assert.equal(after.last_accessed_at, before.last_accessed_at);
});

function seedDb(dbPath, memories) {
  const handle = dbm.openDb(dbPath);
  const ids = {};
  for (const item of memories) {
    const id = addMemory(handle.db, item.content, item);
    ids[item.key] = id;
  }
  handle.close();
  return ids;
}

function userDecision(text, extra = {}) {
  return {
    kind: 'enter',
    messages: [{
      id: `m-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', ...(extra.source || {}) },
      ...(extra.senderId ? { senderId: extra.senderId } : {}),
      ...(extra.sender_id ? { sender_id: extra.sender_id } : {}),
    }],
  };
}

function injectedRecallText(out) {
  const block = out.messages.find(message => message.source?.kind === 'livingmemory' && message.source?.form === 'recall');
  if (!block) return '';
  return block.content.map(item => typeof item === 'string' ? item : item.text || '').join('\n');
}

function readOnlySnapshot(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      logs: db.prepare('SELECT COUNT(*) AS c FROM recall_log').get().c,
      accesses: db.prepare('SELECT id, access_count, last_accessed_at, updated_at FROM memories ORDER BY id').all(),
      messages: db.prepare('SELECT COUNT(*) AS c FROM messages').get().c,
      sessions: db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c,
      ops: db.prepare('SELECT COUNT(*) AS c FROM write_ops').get().c,
    };
  } finally {
    db.close();
  }
}

function runtimePlugin(name, memories, overrides = {}) {
  const dir = path.join(tmpRoot, `runtime-${name}-${++sequence}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'memory.sqlite3');
  const ids = seedDb(dbPath, memories);
  const { ctx, reg, createAgent, dispose } = makeFakeCtx({ apiKey: '' });
  plugin.apply(ctx, {
    dataDir: dir, dbPath, capture: false, autoRecall: true, dashboard: false,
    embedding: 'off', rerank: false, recallTopK: 1, recallFollowupCarry: true,
    recallFollowupTtlSec: 300, recallFollowupMaxChars: 24,
    ...overrides,
  });
  const preStep = reg.events.find(item => item.evt === 'agent/pre-step').fn;
  const command = reg.commands.find(item => item.name === 'livingmemory');
  let turn = 0;
  return {
    ids, dbPath, ctx, reg, createAgent, command,
    async run(agent, text, extra = {}) {
      turn += 1;
      return preStep(
        { agent, turn, step: 1, signal: { aborted: false } },
        async () => userDecision(text, extra),
      );
    },
    dispose() {
      dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ANCHOR_TEXT = '龙井茶礼盒的售价是两百元';
const ANCHOR_MEMORIES = [
  { key: 'tea', content: ANCHOR_TEXT, sessionId: null, scope: 'global' },
  { key: 'other', content: '今天的晚霞特别漂亮', sessionId: null, scope: 'global' },
];

test('自动召回：普通轮留锚点，短追问不足 topK 时补回一次，不链式携带', async () => {
  const rt = runtimePlugin('carry', ANCHOR_MEMORIES);
  try {
    const { agent } = rt.createAgent('session-a');
    const first = await rt.run(agent, '龙井茶');
    assert.match(injectedRecallText(first), /龙井茶礼盒的售价是两百元/);
    const followup = await rt.run(agent, '那多少钱？');
    const carriedText = injectedRecallText(followup);
    assert.match(carriedText, /龙井茶礼盒的售价是两百元/, '应补回上轮正常结果的 anchor');
    assert.ok(carriedText.includes(`#${rt.ids.tea}]`));
    assert.ok(!carriedText.includes('晚霞'), '只补一条，不把上轮所有结果整包搬回');
    const snap = readOnlySnapshot(rt.dbPath);
    assert.equal(snap.logs, 2, '正常 enabled 轮仍记录 recall_log');
    assert.ok(snap.accesses.every(row => row.access_count === 0), '自动携带不累加访问计数');
    const noChain = await rt.run(agent, '为什么呢？');
    assert.equal(injectedRecallText(noChain), '', '消费一次后下一轮不得链式携带');
    const fullNormal = await rt.run(agent, '晚霞');
    assert.match(injectedRecallText(fullNormal), /今天的晚霞特别漂亮/, '普通轮仍按正常召回工作并建立新锚点');
  } finally {
    rt.dispose();
  }
});

test('自动召回：inject-only 可携带但召回日志与所有数据库状态只读', async () => {
  const rt = runtimePlugin('readonly', ANCHOR_MEMORIES);
  try {
    const { agent } = rt.createAgent('session-inject');
    await rt.command.handler({ agent, rawInput: 'inject' });
    const before = readOnlySnapshot(rt.dbPath);
    const normal = await rt.run(agent, '龙井茶');
    assert.match(injectedRecallText(normal), /龙井茶礼盒的售价是两百元/);
    const followup = await rt.run(agent, '那多少钱？');
    assert.match(injectedRecallText(followup), /龙井茶礼盒的售价是两百元/);
    assert.deepEqual(readOnlySnapshot(rt.dbPath), before, 'inject-only 不得写 recall_log、锚点或任何其他 DB 状态');
  } finally {
    rt.dispose();
  }
});

test('自动召回：disabled 清空 anchor 且不注入；重新启用后不会复用它', async () => {
  const rt = runtimePlugin('disabled', ANCHOR_MEMORIES);
  try {
    const { agent } = rt.createAgent('session-off');
    assert.match(injectedRecallText(await rt.run(agent, '龙井茶')), /龙井茶礼盒的售价是两百元/);
    const beforeOff = readOnlySnapshot(rt.dbPath);
    await rt.command.handler({ agent, rawInput: 'off' });
    const off = await rt.run(agent, '那多少钱？');
    assert.equal(injectedRecallText(off), '');
    assert.deepEqual(readOnlySnapshot(rt.dbPath), beforeOff, 'disabled 不记日志');
    await rt.command.handler({ agent, rawInput: 'on' });
    const again = await rt.run(agent, '那多少钱？');
    assert.equal(injectedRecallText(again), '', 'disabled 已清 anchor，重新启用不能取回旧锚点');
  } finally {
    rt.dispose();
  }
});

test('自动召回：不同显式 sender 不共享同会话锚点，缺失 sender 不伪造', async () => {
  const rt = runtimePlugin('sender', ANCHOR_MEMORIES);
  try {
    const { agent } = rt.createAgent('session-sender');
    assert.match(injectedRecallText(await rt.run(agent, '龙井茶', { senderId: 'u1' })), /龙井茶礼盒/);
    const other = await rt.run(agent, '那多少钱？', { senderId: 'u2' });
    assert.equal(injectedRecallText(other), '', 'u2 不能消费 u1 的锚点');
    const later = await rt.run(agent, '那多少钱？', { senderId: 'u1' });
    assert.equal(injectedRecallText(later), '', '中间换了 sender，u1 的旧锚点不再属于上一轮');
    const missingAgent = rt.createAgent('session-sender-missing').agent;
    const missing = await rt.run(missingAgent, '龙井茶');
    assert.match(injectedRecallText(missing), /龙井茶礼盒/);
    const missingAgain = await rt.run(missingAgent, '那多少钱？');
    assert.match(injectedRecallText(missingAgain), /龙井茶礼盒/, '无 sender 信息时退化为 session/persona 键仍工作');
  } finally {
    rt.dispose();
  }
});

test('自动召回：不满足追问特征或正常结果已满 topK 时不携带', async () => {
  const rt = runtimePlugin('gates', ANCHOR_MEMORIES);
  try {
    const { agent } = rt.createAgent('session-gates');
    assert.match(injectedRecallText(await rt.run(agent, '龙井茶')), /龙井茶礼盒/);
    const chat = await rt.run(agent, '今天天气不错');
    assert.equal(injectedRecallText(chat), '', '普通短聊天不触发携带');
    // 换一个新会话重新建立锚点：带追问特征但正常召回已有新结果填满 topK，不应再补旧锚点。
    const fresh = rt.createAgent('session-gates-full').agent;
    assert.match(injectedRecallText(await rt.run(fresh, '龙井茶')), /龙井茶礼盒/);
    const full = await rt.run(fresh, '那晚霞多少钱？');
    const fullText = injectedRecallText(full);
    assert.match(fullText, /今天的晚霞特别漂亮/);
    assert.ok(!fullText.includes('龙井茶礼盒'), '正常命中已满 topK 时不应额外携带');
    assert.equal((fullText.match(/#/g) || []).length, 1, '只应有一条正常命中');
  } finally {
    rt.dispose();
  }
});

test('自动召回：首轮没有旧锚点时不发生承接，正常结果仍可成为下一轮锚点', async () => {
  const rt = runtimePlugin('first-followup', ANCHOR_MEMORIES, { recallTopK: 2 });
  try {
    const { agent } = rt.createAgent('session-first-followup');
    const first = await rt.run(agent, '那晚霞多少钱？');
    assert.match(injectedRecallText(first), /今天的晚霞特别漂亮/);
    const second = await rt.run(agent, '那后来呢？');
    assert.match(injectedRecallText(second), /今天的晚霞特别漂亮/, '下一轮可承接上一轮真实正常结果');
    const third = await rt.run(agent, '那为什么呢？');
    assert.equal(injectedRecallText(third), '', '承接成功后仍禁止链式携带');
  } finally {
    rt.dispose();
  }
});
