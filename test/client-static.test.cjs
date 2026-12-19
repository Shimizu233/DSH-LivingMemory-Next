'use strict';
/**
 * dist/client.js 的静态契约测试（不启动浏览器、不装插件）。
 *
 * 这些断言对应的是「宿主加载器会不会把这个文件用起来」的硬条件，
 * 这些断言锁定宿主加载与发布边界：
 *
 *   1. 产物存在且是官方 loader 形态（id / factory / Symbol.toStringTag）；
 *   2. id 等于包名 —— loader 用 id 做模块表键，写错标签页静默消失；
 *   3. inject 声明的服务一个都不少（少一个 Cordis 就不会调用 apply）；
 *   4. 两个槽位名（settings.section / conversation.view）与 id 原样在产物里；
 *   5. 没有本机个人路径（提交到仓库/别处复用时不泄露用户名布局）；
 *   6. 没有未解析的相对 require（宿主的 require 只认包名）；
 *   7. 只用得到宿主确实提供的运行时模块（react / react/jsx-runtime）。
 *
 * 运行：node --test test/client-static.test.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const CLIENT_FILE = path.join(ROOT, 'dist', 'client.js');
const PACKAGE_FILE = path.join(ROOT, 'package.json');
const SOURCE_FILE = path.join(ROOT, 'client', 'index.tsx');

const pkg = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));

/** 读取产物；不存在时给出「先构建」的明确指引。 */
function readClient() {
  assert.ok(fs.existsSync(CLIENT_FILE), `missing ${CLIENT_FILE}; run: npx tsc -p tsconfig.client.json && node tools/build-client.mjs`);
  return fs.readFileSync(CLIENT_FILE, 'utf8');
}

/**
 * 宿主实际提供的运行时模块的最小替身。
 * 只实现本插件用到的导出（jsx / jsxs / Fragment 与三个 Hook），
 * 足够让 factory 跑完并拿到 exports。
 */
const HOST_MODULES = {
  'react/jsx-runtime': {
    jsx: () => ({}),
    jsxs: () => ({}),
    jsxDEV: () => ({}),
    Fragment: {},
  },
  react: {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
  },
};

/** 真跑一次 loader 垫片，拿回模块导出（顺带证明文件能被解析执行）。 */
function loadModule(source) {
  const registered = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { registered.push(spec); },
      },
    },
  };
  vm.runInNewContext(source, sandbox, { filename: CLIENT_FILE, timeout: 10_000 });
  assert.equal(registered.length, 1, 'the bundle must call window.__ModuleLoader__.load exactly once');
  const spec = registered[0];
  const requested = [];
  const hostRequire = (name) => {
    requested.push(name);
    const mod = HOST_MODULES[name];
    assert.ok(mod !== undefined, `factory required "${name}", which the host module table does not serve`);
    return mod;
  };
  const exports = spec.factory(hostRequire);
  return { spec, exports, requested };
}

test('build output exists and is non-trivial', () => {
  const source = readClient();
  assert.ok(source.length > 1000, `dist/client.js looks truncated (${source.length} bytes)`);
});

test('bundle uses the official loader shape', () => {
  const source = readClient();
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/);
  assert.match(source, /factory:\s*\(require\)\s*=>\s*\{/);
  assert.match(source, /var module = \{ exports: \{\} \};/);
  assert.match(source, /var exports = module\.exports;/);
  assert.match(source, /Object\.defineProperty\(exports, Symbol\.toStringTag, \{ value: 'Module' \}\);/);
  assert.match(source, /return module\.exports;/);
});

test('module id equals the package name', () => {
  const { spec } = loadModule(readClient());
  assert.equal(spec.id, pkg.name, 'loader id must equal the package name');
  assert.equal(spec.id, 'dsh-livingmemory-next');
});

test('entry exports inject + apply', () => {
  const { exports } = loadModule(readClient());
  assert.equal(typeof exports.apply, 'function', 'exports.apply must be a function');
  assert.ok(Array.isArray(exports.inject), 'exports.inject must be an array');
  for (const service of [
    'slots',
    'locale',
    'configForms',
    'remote',
    'remote.settings',
    'remote.llm',
    'remote.credentials',
    'remote.session',
    'remote.commands',
  ]) {
    assert.ok(exports.inject.includes(service), `inject must declare "${service}"`);
  }
});

test('apply does not poll ctx.get()', () => {
  const source = fs.readFileSync(SOURCE_FILE, 'utf8');
  // 注释里允许出现「旧 client.js 用 ctx.get 重试」这类说明文字，只检查真实代码。
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.doesNotMatch(code, /ctx\.get\(/, 'apply must rely on inject, not ctx.get() retries');
  assert.doesNotMatch(code, /setTimeout\(/, 'no mount-retry loop may come back');
});

test('settings.section registration is present', () => {
  const source = readClient();
  assert.match(source, /['"]settings\.section['"]/, 'settings.section must be registered');
  // 产物里 id 走常量：`const SECTION_ID = 'livingmemory'`。
  assert.match(source, /SECTION_ID = 'livingmemory'/, 'settings section id must be "livingmemory"');
  assert.match(source, /order:\s*60/, 'settings section order must be 60');
});

test('conversation.view registration is present', () => {
  const source = readClient();
  assert.match(source, /['"]conversation\.view['"]/, 'conversation.view must be registered');
  assert.match(source, /BOARD_VIEW_ID = 'livingmemory-board'/, 'conversation view id must be "livingmemory-board"');
});

test('session control exposes three modes with keyboard-friendly group semantics', () => {
  const source = fs.readFileSync(SOURCE_FILE, 'utf8');
  assert.match(source, /sessionControl:\s*'记忆注入'/);
  assert.match(source, /sessionControlEnabled:\s*'记忆注入 · 读写'/);
  assert.match(source, /sessionControlInjectOnly:\s*'记忆注入 · 仅注入'/);
  assert.match(source, /sessionControlDisabled:\s*'注入已关闭'/);
  assert.match(source, /sessionInjectOnly:\s*'仅注入'/);
  assert.match(source, /sessionDisabled:\s*'禁用'/);
  assert.match(source, /role:\s*'switch'/);
  assert.match(source, /role:\s*'group'/);
  assert.match(source, /'aria-pressed':\s*mode === option\.mode/);
  assert.match(source, /'data-livingmemory-session':\s*mode/);
  assert.match(source, /children:\s*sessionControlLabel\(t, mode\)/, 'the trigger text must describe the current mode');
  assert.match(source, /\.lm-session-pill\{[^}]*background:transparent/, 'the container stays transparent in every mode');
  assert.doesNotMatch(source, /\.lm-session-pill\[data-mode=(?:enabled|inject-only)\]/, 'no enabled highlight may remain');
  assert.doesNotMatch(source, /lm-session-current/, 'the old inject-only highlight badge must be removed');
  assert.doesNotMatch(source, /role:\s*'menuitemradio'/, 'plain buttons in a group keep Tab navigation valid');
});

test('locale baseline registers zh and en', () => {
  const source = readClient();
  assert.match(source, /locale\.register\(/, 'locale.register must be called');
  // 双语基线：两份字典都必须进产物（键名恰好成对出现）。
  assert.match(source, /nav:\s*'记忆'/);
  assert.match(source, /nav:\s*'Memory'/);
});

test('all settings fields are referenced', () => {
  const source = readClient();
  const fields = [
    'llmRoute', 'llmProvider', 'llmModel', 'llmReasoningEffort', 'llmBaseUrl', 'llmApiKeyRef',
    'llmExtraBody', 'llmTemperature', 'llmMaxTokens',
    'embedding', 'embeddingBaseUrl', 'embeddingModel', 'embeddingApiKeyRef', 'embeddingBatch', 'embeddingTimeoutMs',
    'rerank', 'rerankBaseUrl', 'rerankModel', 'rerankApiKeyRef', 'rerankWeight', 'rerankTopN',
    'rerankCandidateK', 'rerankTimeoutMs',
    'recallTopK', 'recallTokenBudget', 'recallMinScore', 'recallScope',
    'extractTriggerTurns', 'extractMaxMessages', 'extractTimeoutMs', 'userTitle',
    'dashboard', 'dashboardBasePath', 'clientTabLabel',
    'capture', 'autoRecall', 'debug',
  ];
  const missing = fields.filter(field => !source.includes(`'${field}'`) && !source.includes(`"${field}"`));
  assert.deepEqual(missing, [], `client must reference every settings field, missing: ${missing.join(', ')}`);
});

test('extraction settings keep the simplified three-level layout', () => {
  const source = fs.readFileSync(SOURCE_FILE, 'utf8');
  assert.match(source, /extract:\s*\[\]/, 'the old flat extraction group must not render below the new layout');
  assert.match(source, /'llm-source'/);
  assert.match(source, /'llm-fixed'/);
  assert.match(source, /'llm-extra'/);
  assert.match(source, /const LLM_EXTRA_KEYS[^=]*=\s*\['llmReasoningEffort', 'llmTemperature', 'llmMaxTokens'\]/);
  assert.match(source, /const REF_FIELDS[^=]*=\s*\['embeddingApiKeyRef', 'rerankApiKeyRef'\]/);
  assert.match(source, /JSON\.stringify\(\[providerGroup\.id, modelEntry\.id\]\)/);
});

test('credential writes stay batched at 64 and never echo values', () => {
  const source = fs.readFileSync(SOURCE_FILE, 'utf8');
  assert.match(source, /DESCRIBE_BATCH\s*=\s*64/, 'credentials.describe batches must cap at 64');
  assert.match(source, /credentials\.describe\(/, 'describe must be used for the badges');
  assert.match(source, /credentials\.set\(/, 'credentials.set must be used to store a secret');
  assert.match(source, /credentials\.unset\(/, 'credentials.unset must be used to clear a secret');
  // 密钥输入框是 password 且写入后立刻清空，产物里不该出现回填明文的路径。
  assert.match(source, /type: 'password'/, 'the secret field must be a password input');
});

/**
 * 个人绝对路径的通用形态（样本不引用任何真实用户名）：
 *   · Windows：盘符下的系统用户目录；
 *   · macOS：系统用户目录下的个人路径；
 *   · Linux：普通用户或超级用户目录下的个人路径。
 * 只匹配「盘符/根 + 系统用户目录 + 一段名字」，普通文案里的 /livingmemory 之类不会误报。
 */
const PERSONAL_PATH_PATTERNS = [
  /[A-Za-z]:[\\/]+(?:Users|home)[\\/]+[^\\/\s'"]+/i,
  /\/Users\/[^/\s'"]+/,
  /\/home\/[^/\s'"]+/,
  /\/root\//,
  /\\\\[^\\\s]+\\(?:Users|home)\\/i,
];

test('no personal absolute paths leak into the bundle', () => {
  const source = readClient();
  for (const pattern of PERSONAL_PATH_PATTERNS) {
    const hit = source.match(pattern);
    assert.equal(hit, null, `bundle leaks a personal path: ${hit === null ? '' : hit[0]}`);
  }
});

test('the path check itself matches real home paths, not project prose', () => {
  // 反向自检：模式必须能抓住真实形态，又不能误伤插件自己的挂载路径。
  // 样本用 join 拼出来，文件里不出现任何成形的「盘符 + 用户目录」字面量，
  // 免得这个测试文件自己被发布扫描当成泄露。
  const win = (...parts) => parts.join('\\');
  const posix = (...parts) => parts.join('/');
  const mustCatch = [
    win('C:', 'Users', 'somebody', 'project', 'dist', 'client.js'),
    win('D:', 'home', 'somebody', 'app.js'),
    posix('', 'Users', 'somebody', 'dsh-livingmemory-next', 'dist', 'client.js'),
    posix('', 'home', 'somebody', 'app.js'),
    posix('', 'root', '.dsh', 'settings.yaml'),
  ];
  const mustPass = [
    posix('', 'livingmemory', ''),
    posix('', 'livingmemory', 'dashboard'),
    'https://api.siliconflow.cn/v1',
    'DEEPSEEK_API_KEY',
  ];
  for (const sample of mustCatch) {
    assert.ok(PERSONAL_PATH_PATTERNS.some(pattern => pattern.test(sample)), `pattern must catch ${sample}`);
  }
  for (const sample of mustPass) {
    assert.ok(!PERSONAL_PATH_PATTERNS.some(pattern => pattern.test(sample)), `pattern must not flag ${sample}`);
  }
});

test('no unresolved relative require survives', () => {
  const source = readClient();
  const relative = [...source.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g)].map(match => match[1]);
  assert.deepEqual(relative, [], `relative require() must be inlined, found: ${relative.join(', ')}`);
});

test('only host-served modules are required', () => {
  const source = readClient();
  const allowed = new Set(['react', 'react/jsx-runtime']);
  const specs = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1]);
  const extra = [...new Set(specs.filter(spec => !allowed.has(spec)))];
  assert.deepEqual(extra, [], `unexpected runtime requires: ${extra.join(', ')}`);
  for (const spec of specs) {
    assert.ok(allowed.has(spec), `require("${spec}") is not served by the host module table`);
  }
});

test('bundle carries no sourceMappingURL into the build tree', () => {
  const source = readClient();
  assert.doesNotMatch(source, /sourceMappingURL=.*\.client-build/, 'a dead map link must not ship');
});

/**
 * 让 apply() 真跑一次的假 Client 上下文。
 * 只实现本插件用到的那几面（slots / locale / configForms / remote / effect），
 * 用来验证「注册的槽位名、注册项字段、locale 命名空间、dashboard 开关」是否符合契约。
 */
function fakeContext(sectionValue, { catalogApi = 'legacy' } = {}) {
  const calls = { effect: [], localeRegister: [], inject: [], register: [], configFormsGet: [], catalog: [], contextInject: [] };
  let snapshot = {
    status: 'ready',
    value: sectionValue,
    base: undefined,
    user: undefined,
    revision: 3,
    writable: true,
  };
  const listeners = new Set();
  const form = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mutate: async () => true,
    set: async () => true,
    unset: async () => true,
  };
  const ctx = {
    slots: {
      inject(key, callback) {
        calls.inject.push(key);
        // 槽位已声明：立刻跑回调，模拟真实的 injection reconcile。
        const dispose = callback();
        return () => { if (typeof dispose === 'function') dispose(); };
      },
      register(options, component) {
        calls.register.push({ options, component });
        return () => {};
      },
    },
    locale: {
      register(ns, dicts) { calls.localeRegister.push({ ns, dicts }); return () => {}; },
      bind: () => (key) => key,
    },
    configForms: {
      get(id) { calls.configFormsGet.push(id); return form; },
    },
    remote: {
      ...(catalogApi === 'modern' ? {
        models: { catalog: async () => { calls.catalog.push('modern'); return { ok: true, value: { groups: [] } }; } },
      } : {}),
      session: catalogApi === 'legacy'
        ? { modelCatalog: async () => { calls.catalog.push('legacy'); return { ok: true, value: { groups: [] } }; } }
        : {},
      commands: { execute: async () => ({ ok: true, value: { result: { kind: 'success', text: 'livingmemory:enabled' } } }) },
      credentials: {
        describe: async () => ({ ok: true, value: {} }),
        set: async () => ({ ok: true, value: undefined }),
        unset: async () => ({ ok: true, value: undefined }),
      },
    },
    effect(callback, label) {
      calls.effect.push(label);
      const dispose = callback();
      return () => { if (typeof dispose === 'function') dispose(); };
    },
    inject(deps, callback) {
      calls.contextInject.push(deps);
      // 可选子作用域只在新 namespace 真实存在时启动；旧版不能读取它。
      if (deps.includes('remote.models') && catalogApi === 'modern') callback(ctx);
      return { dispose() {} };
    },
  };
  /** 模拟 Host 推送新的配置节。 */
  const push = (next) => {
    snapshot = { ...snapshot, value: next, revision: snapshot.revision + 1 };
    for (const listener of [...listeners]) listener();
  };
  return { ctx, calls, push };
}

test('模型目录优先使用 DSH alpha.4 的 remote.models.catalog', async () => {
  const { ctx, calls } = fakeContext({ dashboard: true }, { catalogApi: 'modern' });
  const { exports } = loadModule(readClient());
  exports.apply(ctx);
  const section = calls.register.find(entry => entry.options.name === 'settings.section');
  const result = await section.options.inject().loadCatalog();
  assert.equal(result.ok, true);
  assert.deepEqual(calls.catalog, ['modern']);
});

test('模型目录在旧版 DSH 上保留 session.modelCatalog 回退', async () => {
  const { ctx, calls } = fakeContext({ dashboard: true }, { catalogApi: 'legacy' });
  const { exports } = loadModule(readClient());
  exports.apply(ctx);
  const section = calls.register.find(entry => entry.options.name === 'settings.section');
  const result = await section.options.inject().loadCatalog();
  assert.equal(result.ok, true);
  assert.deepEqual(calls.catalog, ['legacy']);
});

test('模型目录接口完全缺失时返回可诊断错误', async () => {
  const { ctx, calls } = fakeContext({ dashboard: true }, { catalogApi: 'missing' });
  const { exports } = loadModule(readClient());
  exports.apply(ctx);
  const section = calls.register.find(entry => entry.options.name === 'settings.section');
  await assert.rejects(section.options.inject().loadCatalog(), /models\.catalog/);
});

test('apply registers both slots against the real service faces', () => {
  const { ctx, calls } = fakeContext({ dashboard: true, dashboardBasePath: '/livingmemory' });
  const { exports } = loadModule(readClient());
  exports.apply(ctx);

  // locale：双语基线，namespace 必须是 livingmemory。
  assert.equal(calls.localeRegister.length, 1);
  assert.equal(calls.localeRegister[0].ns, 'livingmemory');
  assert.ok(calls.localeRegister[0].dicts.zh, 'zh dictionary is required');
  assert.ok(calls.localeRegister[0].dicts.en, 'en dictionary is required');

  // 表单句柄按 namespace 取。
  assert.deepEqual(calls.configFormsGet, ['livingmemory']);

  // 设置、会话控件、命令状态行和看板都注入了。
  assert.deepEqual(calls.inject.sort(), [
    'conversation.chat.commandview', 'conversation.input.left', 'conversation.view', 'settings.section',
  ]);

  const section = calls.register.find(entry => entry.options.name === 'settings.section');
  assert.ok(section !== undefined, 'settings.section must be registered');
  assert.equal(section.options.id, 'livingmemory');
  assert.equal(section.options.order, 60);
  assert.equal(section.options.locale, 'livingmemory');
  assert.equal(typeof section.options.label, 'function', 'label must be a thunk so the nav re-reads locale');

  const view = calls.register.find(entry => entry.options.name === 'conversation.view');
  assert.ok(view !== undefined, 'conversation.view must be registered');
  assert.equal(view.options.id, 'livingmemory-board');
  assert.equal(view.options.order, 60);

  const control = calls.register.find(entry => entry.options.name === 'conversation.input.left');
  assert.ok(control !== undefined, 'the per-session memory control must be registered');
  assert.equal(control.options.id, 'livingmemory-session-mode');
  assert.equal(control.options.order, 21);
  assert.ok(calls.register.some(entry => entry.options.name === 'conversation.chat.commandview'
    && entry.options.key === 'livingmemory'));
});

test('apply skips the conversation view when dashboard=false', () => {
  const { ctx, calls } = fakeContext({ dashboard: false });
  const { exports } = loadModule(readClient());
  exports.apply(ctx);
  const view = calls.register.find(entry => entry.options.name === 'conversation.view');
  assert.equal(view, undefined, 'dashboard=false must not register the conversation view');
  // 设置页仍然在（关看板不影响配置入口）。
  assert.ok(calls.register.some(entry => entry.options.name === 'settings.section'));
  assert.ok(calls.register.some(entry => entry.options.name === 'conversation.input.left'),
    'dashboard=false must not remove the per-session memory control');
});

test('apply adds and removes the conversation view as dashboard toggles', () => {
  const { ctx, calls, push } = fakeContext({ dashboard: false });
  const { exports } = loadModule(readClient());
  exports.apply(ctx);
  assert.equal(calls.register.filter(entry => entry.options.name === 'conversation.view').length, 0);

  push({ dashboard: true });
  assert.equal(calls.register.filter(entry => entry.options.name === 'conversation.view').length, 1);

  // 关掉后 disposer 生效：注册表里不会累积第二份。
  push({ dashboard: false });
  push({ dashboard: true });
  assert.equal(calls.register.filter(entry => entry.options.name === 'conversation.view').length, 2,
    'each re-enable registers exactly once');
});
