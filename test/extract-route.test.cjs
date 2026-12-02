'use strict';

process.env.LM_EMBEDDING = 'off';
process.env.LM_RERANK = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const { callLlmJson } = require('../dist/src/extract');
const { LlmError } = require('../dist/src/llm');

function fakeHostRoute(responseText = '{"ok":true}') {
  const calls = [];
  const service = {
    async prepareCall(controls) {
      calls.push(controls);
      return {
        config: { ...controls },
        async *stream() {
          yield { type: 'text-delta', text: responseText };
        },
      };
    },
  };
  return { calls, service };
}

const directClient = {
  resolveKey: async () => 'test-key',
  chatJson: async () => { throw new Error('direct connection must not be used'); },
};

test('fixed extraction uses the selected DSH provider and model', async () => {
  const { calls, service } = fakeHostRoute();
  const value = await callLlmJson({
    llm: directClient,
    llmService: service,
    cfg: {
      llmRoute: 'fixed',
      llmProvider: 'example-provider',
      llmModel: 'example-model',
      llmReasoningEffort: 'off',
      llmTemperature: 0.2,
      llmMaxTokens: 321,
    },
    system: 'Return JSON.',
    user: '{}',
  });
  assert.deepEqual(value, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'example-provider');
  assert.equal(calls[0].model, 'example-model');
  assert.equal(calls[0].reasoningEffort, 'off');
  assert.equal(calls[0].temperature, 0.2);
  assert.equal(calls[0].maxTokens, 321);
});

test('session extraction uses the conversation route', async () => {
  const { calls, service } = fakeHostRoute('{"source":"session"}');
  const value = await callLlmJson({
    llm: directClient,
    llmService: service,
    route: { provider: 'session-provider', model: 'session-model' },
    cfg: { llmRoute: 'session', llmProvider: 'fixed-provider', llmModel: 'fixed-model' },
    system: 'Return JSON.',
    user: '{}',
  });
  assert.deepEqual(value, { source: 'session' });
  assert.equal(calls[0].provider, 'session-provider');
  assert.equal(calls[0].model, 'session-model');
});

test('compatible direct connection remains available as a fallback', async () => {
  const service = {
    async prepareCall() { throw new Error('route unavailable'); },
  };
  const requests = [];
  const client = {
    resolveKey: async () => 'test-key',
    chatJson: async (request) => {
      requests.push(request);
      return { value: { fallback: true } };
    },
  };
  const value = await callLlmJson({
    llm: client,
    llmService: service,
    cfg: {
      llmRoute: 'fixed',
      llmProvider: 'missing-provider',
      llmModel: 'legacy-model',
      llmBaseUrl: 'https://example.invalid/v1',
    },
    system: 'Return JSON.',
    user: '{}',
    logger: { warn() {}, debug() {}, info() {}, error() {} },
  });
  assert.deepEqual(value, { fallback: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'legacy-model');
});

test('fixed mode with no selected DSH provider goes direct without a doomed host call', async () => {
  const service = {
    async prepareCall() { throw new Error('DSH must not be called for an empty provider'); },
  };
  let serviceCalls = 0;
  service.prepareCall = async () => { serviceCalls += 1; throw new Error('unexpected'); };
  const value = await callLlmJson({
    llm: {
      resolveKey: async () => 'test-key',
      chatJson: async () => ({ value: { direct: true } }),
    },
    llmService: service,
    cfg: { llmRoute: 'fixed', llmProvider: '', llmModel: 'deepseek-chat' },
    system: 'Return JSON.', user: '{}',
  });
  assert.deepEqual(value, { direct: true });
  assert.equal(serviceCalls, 0);
});

test('宿主返回坏 JSON 时不切换到直连重复计费', async () => {
  const { calls, service } = fakeHostRoute('this is not JSON');
  let directCalls = 0;
  await assert.rejects(() => callLlmJson({
    llm: {
      resolveKey: async () => 'test-key',
      chatJson: async () => { directCalls += 1; return { value: {} }; },
    },
    llmService: service,
    cfg: { llmRoute: 'fixed', llmProvider: 'p', llmModel: 'm' },
    system: 'Return JSON.', user: '{}',
  }), /JSON/);
  assert.equal(calls.length, 1);
  assert.equal(directCalls, 0);
});

test('宿主明确返回普通 4xx 时不切换到直连', async () => {
  let hostCalls = 0;
  let directCalls = 0;
  const service = {
    async prepareCall() {
      hostCalls += 1;
      throw new LlmError('HTTP 400: invalid request', { status: 400, code: 'http_error' });
    },
  };
  await assert.rejects(() => callLlmJson({
    llm: {
      resolveKey: async () => 'test-key',
      chatJson: async () => { directCalls += 1; return { value: {} }; },
    },
    llmService: service,
    cfg: { llmRoute: 'fixed', llmProvider: 'p', llmModel: 'm' },
    system: 'Return JSON.', user: '{}',
  }), /400/);
  assert.equal(hostCalls, 1);
  assert.equal(directCalls, 0);
});

test('宿主已实际发起请求且直连为同一路由时不重复回退', async () => {
  let hostCalls = 0;
  let directCalls = 0;
  const service = {
    async prepareCall() {
      hostCalls += 1;
      return {
        config: {},
        async *stream() { throw new Error('Request timed out.'); },
      };
    },
  };
  await assert.rejects(() => callLlmJson({
    llm: {
      resolveKey: async () => 'test-key',
      chatJson: async () => { directCalls += 1; return { value: {} }; },
    },
    llmService: service,
    cfg: {
      llmRoute: 'fixed', llmProvider: 'same-provider', llmModel: 'same-model',
      llmBaseUrl: 'https://same.example/v1',
    },
    system: 'Return JSON.', user: '{}',
    logger: { warn() {}, debug() {}, info() {}, error() {} },
  }), /timed out/);
  assert.equal(hostCalls, 1);
  assert.equal(directCalls, 0);
});
