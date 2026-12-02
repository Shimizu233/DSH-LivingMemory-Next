'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('verify-boot 通过 DSH_INSTALL_DIR 定位 bin.js', () => {
  const original = process.env.DSH_INSTALL_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dsh-home-'));
  try {
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n');
    fs.writeFileSync(path.join(root, 'lib', 'bin.js'), '// test fixture\n');
    process.env.DSH_INSTALL_DIR = root;
    const { dshBin } = require('../tools/verify-boot.cjs');
    assert.equal(dshBin(), path.join(root, 'lib', 'bin.js'));
  } finally {
    if (original === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('activation 日志区分 dashboardConfig 与 dashboardMounted，并记录实际挂载', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
  assert.match(source, /let dashboardMounted(?:: any)? = null/);
  assert.match(source, /dashboardMounted = true/);
  assert.match(source, /dashboardConfig: cfg\.dashboard/);
  assert.match(source, /event: 'dashboard-mounted'/);
  assert.doesNotMatch(source, /dashboard: cfg\.dashboard/);
});

test('Cordis 与 schemastery 均为 DSH peer，发布包不重复携带', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['@deepseek-ai/schemastery'], undefined);
  assert.ok(pkg.peerDependencies['@deepseek-ai/schemastery']);
  assert.ok(pkg.peerDependencies['@deepseek-ai/cordis']);
  assert.ok(pkg.dependencies['@node-rs/jieba']);
  assert.ok(pkg.files.includes('tools/'), 'npm/file 安装也必须包含维护工具');
});

test('verify-boot 可从 PATH 中的 dsh shim 反推真实安装根', () => {
  const { dshHome } = require('../tools/dsh-home.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dsh-shim-'));
  const home = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  const binDir = path.join(root, 'bin');
  const original = process.env.DSH_INSTALL_DIR;
  try {
    delete process.env.DSH_INSTALL_DIR;
    fs.mkdirSync(path.join(home, 'lib'), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(home, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n');
    const bin = path.join(home, 'lib', 'bin.js');
    fs.writeFileSync(bin, '// fixture\n');
    fs.writeFileSync(path.join(binDir, 'dsh'), `"${bin}"\n`);
    assert.equal(dshHome({
      argv1: null, profileDir: null, pathValue: binDir,
      execPath: path.join(root, 'node', 'node'), cwd: path.join(root, 'empty'),
    }), home);
  } finally {
    if (original === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verify-boot 不再吞掉 DSH_HOME 的可操作错误', () => {
  const { dshBin } = require('../tools/verify-boot.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dsh-missing-'));
  const original = process.env.DSH_INSTALL_DIR;
  try {
    delete process.env.DSH_INSTALL_DIR;
    assert.throws(() => dshBin(undefined, {
      argv1: null, profileDir: null, pathValue: '',
      execPath: path.join(root, 'node', 'node'), cwd: root,
    }), /DSH_INSTALL_DIR/);
  } finally {
    if (original === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor 在宿主定位失败时明确报告跳过对照', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'tools', 'doctor.cjs'), 'utf8');
  assert.match(source, /DSH 未定位，已跳过宿主对照/);
  assert.match(source, /hostError/);
});

test('DSH_INSTALL_DIR 同时接受安装根与包目录', () => {
  const { packageDir } = require('../tools/dsh-home.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dsh-layout-'));
  const nested = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  try {
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture-root"}\n');
    fs.writeFileSync(path.join(nested, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n');
    assert.equal(packageDir(root), nested);
    assert.equal(packageDir(nested), nested);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('verify-boot 可从 DSH bin 的 argv 锚点定位非标准安装根', () => {
  const { dshHome } = require('../tools/dsh-home.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dsh-argv-'));
  const original = process.env.DSH_INSTALL_DIR;
  try {
    delete process.env.DSH_INSTALL_DIR;
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n');
    fs.writeFileSync(path.join(root, 'lib', 'bin.js'), '// test fixture\n');
    assert.equal(dshHome({ argv1: path.join(root, 'lib', 'bin.js') }), root);
  } finally {
    if (original === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verify-boot 可从指定 profile 推断宿主，不依赖 Node 安装前缀', () => {
  const { dshHome } = require('../tools/dsh-home.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-dsh-profile-'));
  const nested = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  const original = process.env.DSH_INSTALL_DIR;
  try {
    delete process.env.DSH_INSTALL_DIR;
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n');
    assert.equal(dshHome({ profileDir: root, argv1: null }), nested);
  } finally {
    if (original === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('宿主 peer 从 DSH bin 锚点解析，不要求 profile 自动安装 peer', () => {
  const { requireFromDsh, resolveFromDsh } = require('../dist/src/host-deps');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-host-deps-'));
  const original = process.argv[1];
  try {
    const packageRoot = path.join(root, 'node_modules', '@deepseek-ai', 'schemastery');
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(root, 'lib', 'bin.js'), '');
    fs.writeFileSync(path.join(packageRoot, 'package.json'), '{"name":"@deepseek-ai/schemastery","main":"index.js"}');
    fs.writeFileSync(path.join(packageRoot, 'index.js'), 'module.exports={hostSingleInstance:true};');
    process.argv[1] = path.join(root, 'lib', 'bin.js');
    assert.deepEqual(requireFromDsh('@deepseek-ai/schemastery'), { hostSingleInstance: true });
    assert.equal(resolveFromDsh('@deepseek-ai/schemastery'), path.join(packageRoot, 'index.js'));
  } finally {
    process.argv[1] = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verify-boot 将 401/403 视为受保护的已挂载路由', () => {
  const { routeMounted } = require('../tools/verify-boot.cjs');
  assert.equal(routeMounted(200), true);
  assert.equal(routeMounted(401), true);
  assert.equal(routeMounted(403), true);
  assert.equal(routeMounted(404), false);
  assert.equal(routeMounted(0), false);
  assert.equal(routeMounted(500), false);
});

test('quick_check 的 SQLITE_BUSY 单独标记为可重试，不误报库损坏', () => {
  const { quickCheckDatabase } = require('../dist/src/diag');
  let calls = 0;
  const db = {
    prepare() {
      calls += 1;
      if (calls < 3) throw new Error('SQLITE_BUSY: database is locked');
      return { all: () => [{ quick_check: 'ok' }] };
    },
  };
  const recovered = quickCheckDatabase(db);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.busy, false);
  assert.equal(calls, 3);
  const busy = quickCheckDatabase({ prepare() { throw new Error('database is locked'); } });
  assert.equal(busy.ok, true);
  assert.equal(busy.busy, true);
  assert.equal(busy.retryable, true);
  assert.deepEqual(busy.problems, []);
});
