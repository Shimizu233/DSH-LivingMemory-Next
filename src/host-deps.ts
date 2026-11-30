'use strict';

const { createRequire } = require('node:module');
const path = require('node:path');

/**
 * 优先从 DSH 自身安装位置解析宿主依赖。
 * `process.argv[1]` 在 dsh web/headless 中是 <dsh>/lib/bin.js，
 * createRequire 会沿该目录向上找到 <dsh>/node_modules，天然复用宿主单实例。
 */
function requireFromDsh(specifier: any) {
  const anchors: any = [];
  if (process.argv[1]) anchors.push(process.argv[1]);
  if (process.env.DSH_INSTALL_DIR) {
    anchors.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
    anchors.push(path.join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  }
  for (const anchor of anchors) {
    try { return createRequire(anchor)(specifier); } catch { /* 尝试下一锚点 */ }
  }
  return require(specifier);
}

module.exports = { requireFromDsh };
