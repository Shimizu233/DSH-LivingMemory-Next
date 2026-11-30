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
  assert.match(source, /let dashboardMounted = null/);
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
});
