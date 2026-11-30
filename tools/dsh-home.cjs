'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

/** 候选既可以是安装根，也可以是 @deepseek-ai/dsh 包目录。 */
function packageDir(candidate) {
  const root = path.resolve(candidate);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (manifest.name === '@deepseek-ai/dsh') return root;
  } catch { /* 尝试嵌套包目录 */ }
  const nested = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  if (fs.existsSync(path.join(nested, 'package.json'))) return nested;
  return null;
}

/** 返回 @deepseek-ai/dsh 的包目录；DSH_INSTALL_DIR 接受安装根或包目录。 */
function dshHome() {
  const candidates = [
    process.env.DSH_INSTALL_DIR,
    process.env.DSH_PROFILE_DIR && path.join(process.env.DSH_PROFILE_DIR, 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(process.execPath, '..', 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const resolved = packageDir(candidate);
    if (resolved) return resolved;
  }
  throw new Error('找不到 DSH 安装目录，请设置 DSH_INSTALL_DIR');
}

function dshRequire(specifier) {
  return createRequire(path.join(dshHome(), 'package.json'))(specifier);
}

async function dshImport(specifier) {
  const requireFromDsh = createRequire(path.join(dshHome(), 'package.json'));
  return import(pathToFileURL(requireFromDsh.resolve(specifier)).href);
}

module.exports = { dshHome, dshRequire, dshImport, packageDir };
