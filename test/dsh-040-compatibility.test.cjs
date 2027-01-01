'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const dbmod = require('../dist/src/db');
const plugin = require('../dist/index.js');
const { makeFakeCtx } = require('./helpers/fake-ctx.cjs');

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
}

test('engines.dsh 与 peerDependencies 宽范围声明和 lock、README 保持一致', () => {
  const manifest = readManifest();
  const range = manifest.engines.dsh;
  assert.equal(range, '>=0.2.3-alpha.3');
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '^4.2.0-alpha.2');
  assert.equal(manifest.peerDependencies['@deepseek-ai/schemastery'], '^3.20.0-alpha.2');

  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages[''].engines.dsh, range);
  assert.deepEqual(lock.packages[''].peerDependencies, manifest.peerDependencies);

  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.ok(readme.includes(`DeepSeek Harness \`${range}\``), 'README 环境要求必须与 engines.dsh 一致');
  assert.ok(readme.includes(`\`engines.dsh\` 声明为 \`${range}\``), 'README 兼容性小节必须与 engines.dsh 一致');
  assert.ok(readme.includes('| `0.4.0-alpha.1` |'), 'README 兼容列表必须列出 0.4.0-alpha.1');
  assert.ok(readme.includes('| `0.4.0-rc.1` |'), 'README 兼容列表必须列出 0.4.0-rc.1');
  assert.ok(readme.includes('| `0.4.1-alpha.2` |'), 'README 兼容列表必须列出 0.4.1-alpha.2');
});

test('session/disposed 在低于触发阈值时触发补抽，禁用会话不补抽', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-session-disposed-test-'));
  const dbPath = path.join(dir, 'memory.sqlite3');
  const previousEnv = process.env.LM_DISPOSED_TEST_KEY;
  process.env.LM_DISPOSED_TEST_KEY = 'dummy-local-test-key';
  let httpCalls = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/chat/completions') {
        httpCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: JSON.stringify({
                summary: '会话结束前补充记录了存储约定',
                key_facts: ['会话结束补抽记忆生效'],
                importance: 0.6,
                atoms: [{ content: '会话结束补抽记忆生效', type: 'factual', importance: 0.6 }],
              }),
            },
          }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  const { ctx, reg, createAgent, dispose } = makeFakeCtx({ apiKey: '' });
  const fakeSessionFor = (id) => {
    const events = [];
    return { id, ownEvents: () => events, snapshotEvents: () => events };
  };
  const fakeCommandAgent = (sid) => {
    const session = fakeSessionFor(sid);
    return { session, ctx: { inject() { return { dispose() {} }; } } };
  };

  try {
    plugin.apply(ctx, {
      dataDir: dir,
      dbPath,
      capture: true,
      autoRecall: false,
      dashboard: false,
      embedding: 'off',
      rerank: false,
      catchUpOnStart: false,
      decaySweepIntervalMs: 0,
      patrolEnabled: false,
      extractTriggerTurns: 100,
      extractTimeoutMs: 10000,
      llmRoute: 'fixed',
      llmBaseUrl: `http://127.0.0.1:${port}/v1`,
      llmApiKeyRef: 'LM_DISPOSED_TEST_KEY',
    });

    const command = reg.commands.find((item) => item.name === 'livingmemory');
    assert.ok(command, 'livingmemory command registered');
    const disposedListeners = reg.events.filter((item) => item.evt === 'session/disposed');
    const endListeners = reg.events.filter((item) => item.evt === 'session/end');
    assert.equal(disposedListeners.length, 1, 'session/disposed listener registered');
    assert.equal(endListeners.length, 1, 'legacy session/end listener kept');

    // 1) 禁用会话：session/disposed 不应发起模型请求或写入记忆
    const disabledSession = fakeSessionFor('sess-disposed-disabled');
    const disabledAgent = { session: disabledSession, ctx: fakeCommandAgent('sess-disposed-disabled').ctx };
    await command.handler({ agent: disabledAgent, rawInput: 'off' });
    for (const item of reg.events.filter((e) => e.evt === 'session/event')) {
      item.fn(disabledSession, { type: 'user/message', data: { role: 'user', content: '禁用会话内容不应抽取', source: { kind: 'user' } } });
    }
    // sessionModeFor(disabledSession) 通过 modeBySession 缓存识别 disabled
    for (const listener of disposedListeners) listener.fn(disabledSession);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(httpCalls, 0, 'disabled session must not call LLM on session/disposed');

    // 2) 启用会话：少量消息低于 extractTriggerTurns=100，session/disposed 强制抽取
    const enabledSession = fakeSessionFor('sess-disposed-enabled');
    const enabledAgent = { session: enabledSession, ctx: fakeCommandAgent('sess-disposed-enabled').ctx };
    await command.handler({ agent: enabledAgent, rawInput: 'on' });
    for (const item of reg.events.filter((e) => e.evt === 'session/event')) {
      item.fn(enabledSession, { type: 'user/message', data: { role: 'user', content: '存储方案已经换成新的了', source: { kind: 'user' } } });
      item.fn(enabledSession, { type: 'assistant/message', data: { message: { role: 'assistant', content: '好的，已了解新的存储方案。' } } });
    }
    for (const listener of disposedListeners) listener.fn(enabledSession);
    // 同时触发一次旧的 session/end，验证并发去重不会重复抽取同一批消息
    for (const listener of endListeners) listener.fn(enabledSession);

    let memoryCount = 0;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const handle = dbmod.openDb(dbPath);
      memoryCount = Number(handle.db.prepare('SELECT COUNT(*) AS c FROM memories').get().c || 0);
      handle.close();
      if (memoryCount >= 1) break;
    }
    // 等一小段确认不会重复插入第二条
    await new Promise((resolve) => setTimeout(resolve, 200));
    const check = dbmod.openDb(dbPath);
    memoryCount = Number(check.db.prepare('SELECT COUNT(*) AS c FROM memories').get().c || 0);
    check.close();
    assert.equal(memoryCount, 1, 'session/disposed must flush pending below-threshold messages exactly once');
    assert.ok(httpCalls >= 1, 'enabled session called local model server on teardown');
  } finally {
    dispose();
    await new Promise((resolve) => server.close(resolve));
    if (previousEnv === undefined) delete process.env.LM_DISPOSED_TEST_KEY;
    else process.env.LM_DISPOSED_TEST_KEY = previousEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory_write 向量写入通过可选注入的 credentials 服务解析密钥，不依赖根 ctx.credentials', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-embed-cred-test-'));
  const dbPath = path.join(dir, 'memory.sqlite3');
  let authHeaderSeen = null;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/embeddings') {
        authHeaderSeen = req.headers.authorization || null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: [0.5, 0.5, 0.5, 0.5] }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  const { ctx, createAgent, dispose } = makeFakeCtx({
    apiKey: 'injected-embed-secret',
    hasCredentials: true,
    hasWebServer: false,
  });
  Object.defineProperty(ctx, 'credentials', {
    get() {
      throw new Error('root ctx.credentials must not be accessed directly');
    },
  });

  try {
    plugin.apply(ctx, {
      dataDir: dir,
      dbPath,
      capture: false,
      autoRecall: false,
      dashboard: false,
      embedding: 'full',
      embeddingBaseUrl: `http://127.0.0.1:${port}/v1`,
      embeddingModel: 'test-embed',
      embeddingDim: 4,
      embeddingApiKeyRef: 'TEST_LM_EMBED_KEY',
      rerank: false,
      catchUpOnStart: false,
      decaySweepIntervalMs: 0,
      patrolEnabled: false,
    });

    const { agentReg } = createAgent('sess-embed-cred-test');
    const writeTool = agentReg.tools.find((tool) => tool.name === 'memory_write');
    assert.ok(writeTool, 'memory_write tool registered');
    const result = await writeTool.execute({ content: '测试可选注入密钥写入向量', type: 'factual' });
    assert.equal(result.ok, true);
    assert.equal(result.embedded, true);
    assert.equal(authHeaderSeen, 'Bearer injected-embed-secret');
  } finally {
    dispose();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
