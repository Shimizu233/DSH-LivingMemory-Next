'use strict';
/**
 * extract 质量与窗口测试（B06 / R09、R10、O05、O13、O16、O17；B05 兼容直连 O19）。
 *
 * 设计原则：
 *   1. **不联网**：LLM 与 fetch 全部用注入的假实现。
 *   2. **不依赖 dist 之外的黑盒**：纯函数直接从 dist/src/extract 取；
 *      需要真实 DB 的部分用 node:sqlite 内存库。
 *   3. 断言行为而不是实现细节：窗口条数、重试范围、拒绝原因这类可观察事实。
 *
 * 这些用例与 test/engine.test.cjs 的既有契约**不冲突**：
 * classifyAtom / validateSummaryQuality 的签名与返回类型都保持向后兼容。
 */

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const extract = require('../dist/src/extract');
const dbm = require('../dist/src/db');
const llmModule = require('../dist/src/llm');
const { DatabaseSync } = require('node:sqlite');

const BASE_TS = 1_770_000_000;
const DAY = 86400;

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

/** 新建内存库并建好表结构。 */
function freshDb() {
  const db = new DatabaseSync(':memory:');
  dbm.ensureSchema(db);
  return db;
}

function addMessage(db, sessionId, role, content, { ts = BASE_TS, sender = 'u1', name = '张三', source = 'user', extra = {} } = {}) {
  dbm.appendMessage(db, {
    session_id: sessionId,
    role,
    content,
    sender_id: sender,
    sender_name: name,
    timestamp: ts,
    metadata: { source, ...extra },
  });
}

/** 假 LLM：记录每次送进去的对话文本，按开关决定成功/失败。 */
function fakeLlm({ fail = false, summaryTail = '' } = {}) {
  const state = { fail, seen: [] };
  const client = {
    resolveKey: async () => 'test-key',
    async chatJson(request) {
      const conversation = String(request?.messages?.[request.messages.length - 1]?.content || '');
      state.seen.push(conversation);
      if (state.fail) throw new Error('simulated llm failure');
      return {
        value: {
          summary: `张三与我在讨论抽取窗口与分段策略${summaryTail}`,
          key_facts: ['抽取窗口重试范围固定', '大 backlog 按天分段'],
          importance: 0.6,
          atoms: [{ content: '抽取窗口重试范围固定', type: 'factual', importance: 0.6 }],
        },
      };
    },
    toBlob: (vector) => Buffer.from(new Float32Array(vector).buffer),
  };
  return { client, state };
}

function makeExtractor(db, llm, cfg = {}) {
  return new extract.MemoryExtractor({
    db,
    cfg: {
      llmRoute: 'fixed',
      llmBaseUrl: 'https://example.invalid/v1',
      llmModel: 'test-model',
      extractTriggerTurns: 2,
      embedding: 'off',
      dedupeCosine: 0.99,
      ...cfg,
    },
    logger: silentLog,
    llm,
  });
}

// ══════════════════════════════════════════════════════════════════════
// R09：原子分类质量
// ══════════════════════════════════════════════════════════════════════

test('R09：未来事件判 planned，且解析出事件时间', () => {
  const now = BASE_TS;
  const planned = extract.classifyAtom('明天下午3点开会讨论团建', now);
  assert.equal(planned.type, 'planned');
  assert.ok(planned.eventTime !== null, 'planned 应解析出事件时间');
  assert.ok(planned.eventTime > now, '未来事件时间应晚于现在');
});

test('R09：过去完成态不再被判成 planned', () => {
  const now = BASE_TS;
  // 「昨天」+ 动作词同时命中，但事件已发生 → 必须是 episodic 而不是 planned
  assert.equal(extract.classifyAtom('昨天已经完成调试', now).type, 'episodic');
  assert.equal(extract.classifyAtom('上周五去看过医生', now).type, 'episodic');
  // 完成态动词本身就是过去信号
  assert.equal(extract.classifyAtom('已经提交了申请', now).type, 'episodic');
});

test('R09：完整日期表达式可解析（2025-01-14 / 2025/01/14 / 2025年1月14日）', () => {
  const now = BASE_TS;
  const a = extract.parseEventTime('2025-01-14 的会议', now);
  const b = extract.parseEventTime('2025/01/14 的会议', now);
  const c = extract.parseEventTime('2025年1月14日 的会议', now);
  for (const [label, value] of [['dash', a], ['slash', b], ['cn', c]]) {
    assert.ok(value !== null, `${label} 形式应能解析`);
    const d = new Date(value * 1000);
    assert.equal(d.getFullYear(), 2025, `${label} 年份`);
    assert.equal(d.getMonth(), 0, `${label} 月份`);
    assert.equal(d.getDate(), 14, `${label} 日`);
  }
});

test('R09：偏好词不再被姓名误伤（爱丽丝不是「爱」）', () => {
  // 旧实现把单字「爱」做关键词，姓名「爱丽丝」会被判成 preference。
  // 关键断言：凡是只因为姓名里含「爱」的句子，都**不能**落到 preference。
  assert.notEqual(extract.classifyAtom('爱丽丝是负责这次上线的人').type, 'preference');
  assert.notEqual(extract.classifyAtom('爱丽丝明天来开会').type, 'unknown');
  assert.equal(extract.classifyAtom('爱丽丝是负责这次上线的人').type, 'factual', '命中「是」→ factual');
  // 真正的偏好表达仍然要认得出来
  assert.equal(extract.classifyAtom('张三喜欢滑雪').type, 'preference');
  assert.equal(extract.classifyAtom('李四爱喝美式').type, 'preference');
});

test('R09：质量校验返回具体原因而不是笼统 low', () => {
  assert.equal(extract.summaryQualityRejection({ summary: '聊了天', key_facts: ['x'], importance: 0.5 }), 'summary_too_short');
  assert.equal(extract.summaryQualityRejection({ summary: '这是一段足够长的摘要内容', key_facts: [], importance: 0.5 }), 'missing_key_facts');
  assert.equal(extract.summaryQualityRejection({ summary: '这是一段足够长的摘要内容', key_facts: ['，'], importance: 0.5 }), 'invalid_key_fact');
  assert.equal(extract.summaryQualityRejection({ summary: '这是一段足够长的摘要内容', key_facts: ['a'], importance: 1.7 }), 'invalid_importance');
  assert.equal(extract.summaryQualityRejection({
    summary: '张三说要改架构方案，先做小范围验证再全量上线',
    key_facts: ['张三要改架构'],
    importance: 0.6,
  }), null);
});

test('R09：中文 key_fact 不被误判为纯标点（JS \\w 只认 ASCII）', () => {
  // 若照搬 Python 的 \w 语义，中文会被判成「没有实际文字」，整条校验链失效
  const verdict = extract.summaryQualityRejection({
    summary: '张三与我在讨论抽取窗口与分段策略',
    key_facts: ['抽取窗口重试范围固定'],
    importance: 0.6,
  });
  assert.equal(verdict, null, '中文 key_fact 应当被认为是有效内容');
});

test('R09：validateSummaryQuality 保持旧契约（normal|low）', () => {
  assert.equal(extract.validateSummaryQuality({ summary: '话', key_facts: ['a'], importance: 0.5 }), 'low');
  assert.equal(extract.validateSummaryQuality({
    summary: '张三与我在讨论抽取窗口与分段策略',
    key_facts: ['固定窗口'],
    importance: 0.6,
  }), 'normal');
});

test('R09：normalizeParsedSummary 附带 quality_reason', () => {
  const ok = extract.normalizeParsedSummary({ summary: '张三与我在讨论抽取窗口与分段策略', key_facts: ['固定窗口'], importance: 0.6 });
  assert.equal(ok.quality, 'normal');
  assert.equal(ok.quality_reason, null);
  const bad = extract.normalizeParsedSummary({ summary: '某用户说要去开会讨论新方案', key_facts: ['x'], importance: 0.6 });
  assert.equal(bad.quality, 'low');
  assert.match(String(bad.quality_reason), /^generic_term=/);
});

// ══════════════════════════════════════════════════════════════════════
// O17：泛称语境判断
// ══════════════════════════════════════════════════════════════════════

test('O17：泛称只在指代语境才判违规，正常叙述不误伤', () => {
  const base = (summary, names) => extract.summaryQualityRejection({ summary, key_facts: ['甲'], importance: 0.6 }, names);
  // 指代不清 → 违规，并给出具体泛称
  assert.equal(base('有人提出要把窗口切小一点，避免大 backlog 一次塞满'), 'generic_term=有人');
  assert.equal(base('群成员说要等下周一再开始这次迁移工作'), 'generic_term=群成员');
  assert.equal(base('某用户希望默认使用 3D 空间来展示'), 'generic_term=某用户');
  // 正常叙述 → 不违规
  assert.equal(base('晚上有人敲门，张三去开门了'), null);
  assert.equal(base('张三说要改架构方案，先做小范围验证再全量上线'), null);
});

test('O17：真实昵称里含泛称词时豁免，不误判', () => {
  // 群成员昵称就叫「用户研究员小王」，摘要是具名引用，不该被判成泛化
  const verdict = extract.summaryQualityRejection(
    { summary: '用户研究员小王说要改架构方案', key_facts: ['改架构'], importance: 0.6 },
    ['用户研究员小王'],
  );
  assert.equal(verdict, null);
  // 裸占位词不当昵称豁免，否则规则形同虚设
  assert.equal(
    extract.summaryQualityRejection(
      { summary: '有人说要改架构方案，先把窗口切小', key_facts: ['改架构'], importance: 0.6 },
      ['有人'],
    ),
    'generic_term=有人',
  );
});

test('O17：低质量会写诊断事件与带原因的警告日志', async () => {
  const db = freshDb();
  const events = [];
  const warns = [];
  const llm = fakeLlm();
  // 让模型返回一个明显用了泛称的摘要
  llm.client.chatJson = async (request) => {
    llm.state.seen.push(String(request?.messages?.[1]?.content || ''));
    return {
      value: {
        summary: '某用户说要重构整个抽取管道并立刻上线',
        key_facts: ['重构抽取管道'],
        importance: 0.6,
      },
    };
  };
  const extractor = new extract.MemoryExtractor({
    db,
    cfg: { llmRoute: 'fixed', llmBaseUrl: 'https://example.invalid/v1', llmModel: 'm', extractTriggerTurns: 1, embedding: 'off' },
    logger: { debug() {}, info() {}, warn: (...args) => warns.push(args.join(' ')), error() {} },
    llm: llm.client,
    diag: (info) => events.push(info),
  });
  addMessage(db, 's-q', 'user', '我们要重构抽取管道');
  const result = await extractor.run('s-q', { force: true });
  assert.ok(!result.failed);
  const qualityEvent = events.find((e) => e.ev === 'summary-quality-low');
  assert.ok(qualityEvent, '应记录 summary-quality-low 诊断事件');
  assert.match(String(qualityEvent.reason), /generic_term=/);
  assert.ok(warns.some((line) => line.includes('reason=') && line.includes('generic_term')), '警告日志应带上具体原因');
  db.close();
});

// ══════════════════════════════════════════════════════════════════════
// O13：DSH 真实 source.kind 的合成消息过滤
// ══════════════════════════════════════════════════════════════════════

test('O13：按 source.kind 过滤合成消息', () => {
  const rows = [
    { id: 1, role: 'user', content: '帮我查下天气', metadata: JSON.stringify({ source: 'user' }) },
    { id: 2, role: 'assistant', content: '好的', metadata: JSON.stringify({ source: 'model' }) },
    { id: 3, role: 'user', content: 'AGENTS.md 指令', metadata: JSON.stringify({ source: 'agent-instructions' }) },
    { id: 4, role: 'user', content: '目标续轮', metadata: JSON.stringify({ source: 'goal' }) },
    { id: 5, role: 'user', content: '选了选项', metadata: JSON.stringify({ source: 'user-question-reply' }) },
    { id: 6, role: 'user', content: '召回块', metadata: JSON.stringify({ source: 'livingmemory' }) },
    { id: 7, role: 'user', content: '定时任务', metadata: JSON.stringify({ source: 'schedule' }) },
  ];
  const { kept, dropped } = extract.filterSyntheticMessages(rows);
  assert.deepEqual(kept.map((m) => m.id), [1, 2, 5], '真人输入 + assistant + 提问回答保留');
  assert.deepEqual(dropped.map((d) => d.id), [3, 4, 6, 7], '注入/目标续轮/召回块/定时任务被跳过');
});

test('O13：没有 source 记录的存量消息按历史行为保留', () => {
  const verdict = extract.classifyMessageSource({ id: 1, role: 'user', content: '老数据', metadata: '{}' });
  assert.equal(verdict.keep, true, '无 kind 的旧数据不能升级后被一次性丢弃');
  assert.equal(verdict.reason, 'unknown-source-kept');
});

test('O13：合成消息不占 pending、不撑大触发阈值', async () => {
  const db = freshDb();
  const llm = fakeLlm();
  const extractor = makeExtractor(db, llm.client, { extractTriggerTurns: 2 });
  const sid = 's-o13';
  // 注入 5 条合成消息（远超阈值），但没有真人输入
  for (let i = 0; i < 5; i += 1) {
    addMessage(db, sid, 'user', `注入提示 ${i}`, { ts: BASE_TS + i, source: 'agent-instructions' });
  }
  const r = await extractor.run(sid, {});
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'no-pending', '合成消息不该让抽取被触发');
  assert.equal(llm.state.seen.length, 0, '不该调用模型');
  // 合成消息被标记为已处理，不会无限占位
  assert.equal(dbm.pendingMessages(db, sid, 10).length, 0);
  db.close();
});

test('O13：真人消息与合成消息混排时只抽真人部分', async () => {
  const db = freshDb();
  const llm = fakeLlm();
  const extractor = makeExtractor(db, llm.client, { extractTriggerTurns: 2 });
  const sid = 's-o13-mix';
  addMessage(db, sid, 'user', '真人消息甲', { ts: BASE_TS });
  addMessage(db, sid, 'user', '注入的 AGENTS 指令', { ts: BASE_TS + 1, source: 'agent-instructions' });
  addMessage(db, sid, 'assistant', '我的回复', { ts: BASE_TS + 2, sender: 'bot', name: 'Bot', source: 'model' });
  await extractor.run(sid, { force: true });
  assert.equal(llm.state.seen.length, 1);
  const sent = llm.state.seen[0];
  assert.ok(sent.includes('真人消息甲'), '应包含真人消息');
  assert.ok(!sent.includes('注入的 AGENTS 指令'), '不应把注入内容送进模型');
  db.close();
});

// ══════════════════════════════════════════════════════════════════════
// O05：大 backlog 分段
// ══════════════════════════════════════════════════════════════════════

test('O05：超过条数上限时按上限切段', () => {
  const messages = Array.from({ length: 400 }, (_, i) => ({
    id: i + 1, timestamp: BASE_TS + i * 60, content: `消息${i + 1}`,
  }));
  const plan = extract.planExtractionSegment(messages, { maxMessages: 200 });
  assert.equal(plan.segment.length, 200);
  assert.equal(plan.pending, 200);
  assert.equal(plan.reason, 'limit');
});

test('O05：跨天在自然边界切分', () => {
  const messages = [
    ...Array.from({ length: 5 }, (_, i) => ({ id: i + 1, timestamp: BASE_TS + i * 60, content: `第一天${i + 1}` })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: i + 6, timestamp: BASE_TS + DAY + i * 60, content: `第二天${i + 1}` })),
  ];
  const plan = extract.planExtractionSegment(messages, { maxMessages: 200 });
  assert.equal(plan.segment.length, 5);
  assert.equal(plan.reason, 'day');
  assert.deepEqual(plan.segment.map((m) => m.id), [1, 2, 3, 4, 5]);
});

test('O05：长空闲间隔切分；短间隔不切', () => {
  const gap = [
    { id: 1, timestamp: BASE_TS, content: 'a' },
    { id: 2, timestamp: BASE_TS + 60, content: 'b' },
    { id: 3, timestamp: BASE_TS + 60 + 200 * 60, content: 'c' },
    { id: 4, timestamp: BASE_TS + 60 + 200 * 60 + 60, content: 'd' },
  ];
  assert.equal(extract.planExtractionSegment(gap, { maxMessages: 200, gapMinutes: 180 }).reason, 'gap');
  const tight = [
    { id: 1, timestamp: BASE_TS, content: 'a' },
    { id: 2, timestamp: BASE_TS + 30, content: 'b' },
  ];
  assert.equal(extract.planExtractionSegment(tight, { maxMessages: 200 }).reason, null);
});

test('O05：大 backlog 在一次运行内分段消费直到清空', async () => {
  const db = freshDb();
  const llm = fakeLlm();
  const extractor = makeExtractor(db, llm.client, { extractTriggerTurns: 2, extractMaxMessages: 200, extractMaxSegmentsPerRun: 10 });
  const sid = 's-o05';
  // 两天各 30 条，共 60 条；按天会切两段
  for (let i = 0; i < 30; i += 1) addMessage(db, sid, 'assistant', `第一天回复${i}`, { ts: BASE_TS + i * 60, sender: 'bot', name: 'Bot', source: 'model' });
  for (let i = 0; i < 30; i += 1) addMessage(db, sid, 'assistant', `第二天回复${i}`, { ts: BASE_TS + DAY + i * 60, sender: 'bot', name: 'Bot', source: 'model' });
  const r = await extractor.run(sid, { force: true });
  assert.ok(!r.failed, '不应失败');
  assert.ok(r.segments >= 2, `应当分多段消费，实际 segments=${r.segments}`);
  assert.equal(r.remaining, 0, '所有待抽取消息都应在本次运行内被消费');
  assert.equal(dbm.pendingMessages(db, sid, 100).length, 0);
  db.close();
});

test('O05：单次运行段数上限生效，剩余留到下次', async () => {
  const db = freshDb();
  const llm = fakeLlm();
  const extractor = makeExtractor(db, llm.client, { extractTriggerTurns: 2, extractMaxMessages: 200, extractMaxSegmentsPerRun: 1 });
  const sid = 's-o05-cap';
  for (let d = 0; d < 3; d += 1) {
    for (let i = 0; i < 4; i += 1) {
      addMessage(db, sid, 'assistant', `第${d}天回复${i}`, { ts: BASE_TS + d * DAY + i * 60, sender: 'bot', name: 'Bot', source: 'model' });
    }
  }
  const r = await extractor.run(sid, { force: true });
  assert.equal(r.segments, 1, '受 extractMaxSegmentsPerRun=1 限制只消费一段');
  assert.ok(r.remaining > 0, '应有剩余待下次处理');
  db.close();
});

// ══════════════════════════════════════════════════════════════════════
// R10：失败重试窗口不扩大
// ══════════════════════════════════════════════════════════════════════

test('R10：失败后游标不推进，且记录窗口与重试次数', async () => {
  const db = freshDb();
  const llm = fakeLlm({ fail: true });
  const extractor = makeExtractor(db, llm.client);
  const sid = 's-r10-fail';
  for (let i = 0; i < 4; i += 1) addMessage(db, sid, 'user', `原始消息${i + 1}`, { ts: BASE_TS + i * 60 });
  const r = await extractor.run(sid, { force: true });
  assert.equal(r.failed, true);
  // 消息保持未抽取
  assert.equal(dbm.pendingMessages(db, sid, 10).length, 4, '失败时游标不推进');
  const state = extract.readExtractState(db, sid);
  assert.ok(state.extract_pending, '应记录待重试窗口');
  assert.equal(state.extract_pending.retryCount, 1);
  assert.equal(state.extract_pending.lastId, 4, '窗口上界应是本段最后一条');
  db.close();
});

test('R10：重试只取原窗口，期间新到的消息不并入', async () => {
  const db = freshDb();
  const llm = fakeLlm({ fail: true });
  const extractor = makeExtractor(db, llm.client);
  const sid = 's-r10-window';
  for (let i = 0; i < 4; i += 1) addMessage(db, sid, 'user', `原始消息${i + 1}`, { ts: BASE_TS + i * 60 });
  await extractor.run(sid, { force: true });
  assert.equal(llm.state.seen.length, 1);

  // 失败期间又来了 6 条新消息
  for (let i = 0; i < 6; i += 1) addMessage(db, sid, 'user', `新到的消息${i + 1}`, { ts: BASE_TS + 3600 + i * 60 });

  const before = llm.state.seen.length;
  await extractor.run(sid, { force: true });
  const retryText = llm.state.seen[before] || '';
  const originalCount = (retryText.match(/原始消息/g) || []).length;
  const newCount = (retryText.match(/新到的消息/g) || []).length;
  assert.equal(originalCount, 4, '重试窗口应仍包含原来那 4 条');
  assert.equal(newCount, 0, '新消息不能被并入重试窗口（否则窗口越试越大）');

  // 重试次数递增
  const state = extract.readExtractState(db, sid);
  assert.equal(state.extract_pending.retryCount, 2);
  db.close();
});

test('R10：恢复后先补原窗口再继续消化 backlog', async () => {
  const db = freshDb();
  const llm = fakeLlm({ fail: true });
  const extractor = makeExtractor(db, llm.client);
  const sid = 's-r10-recover';
  for (let i = 0; i < 3; i += 1) addMessage(db, sid, 'user', `原始消息${i + 1}`, { ts: BASE_TS + i * 60 });
  await extractor.run(sid, { force: true });
  for (let i = 0; i < 4; i += 1) addMessage(db, sid, 'user', `新到的消息${i + 1}`, { ts: BASE_TS + 3600 + i * 60 });

  llm.state.fail = false;
  const r = await extractor.run(sid, { force: true });
  assert.ok(!r.failed);
  assert.equal(r.remaining, 0, '恢复后应把 backlog 清空');
  assert.equal(dbm.pendingMessages(db, sid, 100).length, 0);
  assert.equal(extract.readExtractState(db, sid).extract_pending, null, '成功后清空待重试窗口');
  db.close();
});

test('R10：连续失败到上限后放弃该段并推进游标（不永久堵死）', async () => {
  const db = freshDb();
  const llm = fakeLlm({ fail: true });
  const extractor = makeExtractor(db, llm.client, { extractMaxSegmentRetries: 2 });
  const sid = 's-r10-abandon';
  for (let i = 0; i < 3; i += 1) addMessage(db, sid, 'user', `原始消息${i + 1}`, { ts: BASE_TS + i * 60 });

  await extractor.run(sid, { force: true });      // retry 1
  await extractor.run(sid, { force: true });      // retry 2
  await extractor.run(sid, { force: true });      // 超过上限 → 放弃并推进
  assert.equal(dbm.pendingMessages(db, sid, 100).length, 0, '超过重试上限后应推进游标，避免永久堵塞');
  db.close();
});

// ══════════════════════════════════════════════════════════════════════
// O16：工具轮次
// ══════════════════════════════════════════════════════════════════════

test('O16：无采集侧标记时不猜，按普通轮次处理', () => {
  const info = extract.toolRoundInfo({ id: 1, role: 'assistant', metadata: JSON.stringify({ source: 'model' }) });
  assert.equal(info.known, false);
  assert.equal(info.isToolRound, false);
});

test('O16：有 metadata.tool_calls 时标记为工具轮并改前缀', () => {
  const row = {
    id: 1,
    role: 'assistant',
    sender_id: 'bot',
    sender_name: 'Bot',
    timestamp: BASE_TS,
    metadata: JSON.stringify({ source: 'model', tool_calls: ['read_file'] }),
  };
  const info = extract.toolRoundInfo(row);
  assert.equal(info.known, true);
  assert.equal(info.isToolRound, true);
  assert.deepEqual(info.tools, ['read_file']);
  assert.match(extract.formatSenderInfo(row), /Bot·工具轮/);
  // 普通轮次前缀保持不变
  const plain = { ...row, metadata: JSON.stringify({ source: 'model' }) };
  assert.match(extract.formatSenderInfo(plain), /^\[Bot: /);
});

// ══════════════════════════════════════════════════════════════════════
// 向量维度守卫（src/vector.js 的 assertEmbeddingDimension 接线）
// ══════════════════════════════════════════════════════════════════════

test('维度守卫：单条 embedder 维度不符时明确抛错', async () => {
  const ok = extract.resolveEmbedder({ cfg: { embeddingDim: 4 }, embedder: async () => [1, 2, 3, 4] });
  assert.deepEqual(await ok('x'), [1, 2, 3, 4]);

  const bad = extract.resolveEmbedder({ cfg: { embeddingDim: 4 }, embedder: async () => [1, 2, 3] });
  await assert.rejects(() => bad('x'), /embedding 维度变化/);
});

test('维度守卫：批量 embedder 在每批返回后校验', async () => {
  const ok = extract.resolveBatchEmbedder({ cfg: { embeddingDim: 3 }, embedder: async (text) => [text.length, 0, 1] });
  assert.deepEqual(await ok(['a', 'bb']), [[1, 0, 1], [2, 0, 1]]);

  const bad = extract.resolveBatchEmbedder({ cfg: { embeddingDim: 3 }, embedder: async () => [1, 2] });
  await assert.rejects(() => bad(['a']), /embedding 维度变化/);
});

test('维度守卫：未配置或 0 时不干预（兼容旧行为）', async () => {
  assert.deepEqual(await extract.resolveEmbedder({ cfg: {}, embedder: async () => [1, 2] })('x'), [1, 2]);
  assert.deepEqual(await extract.resolveEmbedder({ cfg: { embeddingDim: 0 }, embedder: async () => [1, 2] })('x'), [1, 2]);
});

test('维度守卫：真实 llm.embed 换模型导致维度变化会被抓到', async () => {
  const client = { resolveKey: async () => 'k', embed: async () => [[0.1, 0.2, 0.3]] };
  const embedder = extract.resolveEmbedder({ llm: client, cfg: { embeddingDim: 1024 } });
  await assert.rejects(() => embedder('x'), /embedding 维度变化/);
});

// ══════════════════════════════════════════════════════════════════════
// O19：兼容直连备用端点（B05 直连部分）
// ══════════════════════════════════════════════════════════════════════

test('O19：端点列表去重并保序，主地址在前', () => {
  const list = extract.llmEndpointList({
    llmBaseUrl: 'https://primary.example/v1',
    llmBaseUrlFallbacks: ['https://backup.example/v1/', 'https://primary.example/v1'],
  });
  assert.deepEqual(list, ['https://primary.example/v1', 'https://backup.example/v1']);
});

test('O19：备用端点支持逗号/分号/换行分隔的字符串', () => {
  const list = extract.llmEndpointList({
    llmBaseUrl: 'https://primary.example/v1',
    llmBaseUrlFallbacks: 'https://a.example/v1, https://b.example/v1;\nhttps://c.example/v1',
  });
  assert.deepEqual(list, [
    'https://primary.example/v1',
    'https://a.example/v1',
    'https://b.example/v1',
    'https://c.example/v1',
  ]);
});

test('O19：llm.endpointList 对空配置给出默认端点', () => {
  assert.deepEqual(llmModule.endpointList(undefined), [llmModule.DEFAULT_BASE_URL]);
  assert.equal(llmModule.endpointList(['https://a/v1/'])[0], 'https://a/v1');
});

test('O19：主端点失败时自动切到备用端点，且请求体不含控制字段', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      if (String(url).startsWith('https://bad.example')) {
        return { ok: false, status: 503, text: async () => 'down' };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
      };
    };
    const failures = [];
    const value = await llmModule.chatJson({
      baseUrls: ['https://bad.example/v1', 'https://good.example/v1'],
      model: 'm',
      apiKey: 'k',
      messages: [{ role: 'user', content: 'hi' }],
      retries: 1,
      onEndpointFail: (info) => failures.push(info.baseUrl),
    });
    assert.deepEqual(value.value, { ok: true });
    assert.deepEqual(failures, ['https://bad.example/v1'], '主端点应报告失败');
    assert.ok(calls.some((c) => c.url.startsWith('https://good.example/v1')), '应实际请求到备用端点');
    // 控制字段绝不能进请求体
    for (const key of ['baseUrls', 'retries', 'onEndpointFail', 'baseUrl']) {
      assert.equal(key in calls[0].body, false, `请求体不应包含 ${key}`);
    }
    assert.deepEqual(Object.keys(calls[0].body).sort(), ['max_tokens', 'messages', 'model', 'stream', 'temperature']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('O19：所有端点都失败时如实抛错（不静默成功）', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'down' });
    await assert.rejects(
      () => llmModule.chatJson({
        baseUrls: ['https://bad.example/v1', 'https://worse.example/v1'],
        model: 'm',
        apiKey: 'k',
        messages: [],
        retries: 0,
      }),
      /503/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LLM 重试只覆盖瞬态故障，400 与坏响应不重复调用', async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    { response: { ok: false, status: 400, text: async () => 'bad request' }, match: /400/ },
    { response: { ok: true, status: 200, text: async () => 'not-json' }, match: /JSON/ },
  ];
  try {
    for (const item of cases) {
      let calls = 0;
      globalThis.fetch = async () => { calls += 1; return item.response; };
      await assert.rejects(() => llmModule.chatJson({
        baseUrls: ['https://one.example/v1', 'https://two.example/v1'],
        model: 'm', apiKey: 'k', messages: [],
      }), item.match);
      assert.equal(calls, 1, '永久错误既不能重试，也不能切备用端点');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(llmModule.classifyLlmError(new llmModule.LlmError('bad', { status: 401 })), 'permanent');
  assert.equal(llmModule.classifyLlmError(new llmModule.LlmError('down', { status: 503 })), 'transient');
  assert.equal(llmModule.classifyLlmError(new Error('socket hang up')), 'transient');
  assert.equal(llmModule.classifyLlmError(Object.assign(new Error('stop'), { name: 'AbortError' })), 'abort');
});

test('LLM 瞬态故障默认同端点仅补试一次，再进入备用端点', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).startsWith('https://bad.example')) return { ok: false, status: 503, text: async () => 'down' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }) };
    };
    const result = await llmModule.chatJson({
      baseUrls: ['https://bad.example/v1', 'https://good.example/v1'],
      model: 'm', apiKey: 'k', messages: [],
    });
    assert.deepEqual(result.value, { ok: true });
    assert.equal(calls.filter((url) => url.startsWith('https://bad.example')).length, 2);
    assert.equal(calls.filter((url) => url.startsWith('https://good.example')).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('O19：extract 兼容直连把端点列表透传给 llm 客户端', async () => {
  const seen = [];
  const client = {
    resolveKey: async () => 'test-key',
    async chatJson(request) {
      seen.push(request);
      return { value: { summary: '张三与我在讨论备用端点回退策略', key_facts: ['备用端点'], importance: 0.6 } };
    },
  };
  const value = await extract.callLlmJson({
    llm: client,
    cfg: {
      llmRoute: 'fixed',
      llmBaseUrl: 'https://primary.example/v1',
      llmBaseUrlFallbacks: ['https://backup.example/v1'],
      llmModel: 'm',
    },
    system: 'Return JSON.',
    user: '{}',
    logger: silentLog,
  });
  assert.deepEqual(value, { summary: '张三与我在讨论备用端点回退策略', key_facts: ['备用端点'], importance: 0.6 });
  assert.deepEqual(seen[0].baseUrls, ['https://primary.example/v1', 'https://backup.example/v1']);
  assert.equal(seen[0].baseUrl, 'https://primary.example/v1', 'baseUrl 仍保留主地址，兼容旧客户端');
});

test('O19：主 DSH 路由不受端点列表影响（DSH 优先且只调一次）', async () => {
  const hostCalls = [];
  const service = {
    async prepareCall(controls) {
      hostCalls.push(controls);
      return {
        config: { ...controls },
        async *stream() { yield { type: 'text-delta', text: '{"ok":true}' }; },
      };
    },
  };
  let directCalled = false;
  const client = {
    resolveKey: async () => 'k',
    async chatJson() { directCalled = true; return { value: {} }; },
  };
  const value = await extract.callLlmJson({
    llm: client,
    llmService: service,
    cfg: {
      llmRoute: 'fixed',
      llmProvider: 'p',
      llmModel: 'm',
      llmBaseUrl: 'https://primary.example/v1',
      llmBaseUrlFallbacks: ['https://backup.example/v1'],
    },
    system: 'Return JSON.',
    user: '{}',
    logger: silentLog,
  });
  assert.deepEqual(value, { ok: true });
  assert.equal(hostCalls.length, 1, 'DSH 路由应被调用一次');
  assert.equal(directCalled, false, 'DSH 路由成功时不该走兼容直连');
});
