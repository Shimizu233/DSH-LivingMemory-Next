'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

/** 定位当前 DSH 安装根；可用 DSH_INSTALL_DIR 显式覆盖。 */
function dshHome() {
  const candidates = [
    process.env.DSH_INSTALL_DIR,
    path.join(process.execPath, '..', 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (fs.existsSync(path.join(resolved, 'package.json'))) return resolved;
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

module.exports = { dshHome, dshRequire, dshImport };
