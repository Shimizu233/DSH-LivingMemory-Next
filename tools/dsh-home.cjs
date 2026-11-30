'use strict';

const fs = require('node:fs');
const os = require('node:os');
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
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(nested, 'package.json'), 'utf8'));
    if (manifest.name === '@deepseek-ai/dsh') return nested;
  } catch { /* 不是有效的 DSH 包目录 */ }
  return null;
}

function ancestorDirs(anchor) {
  const dirs = [];
  let current = path.resolve(anchor);
  // argv[1] 通常是尚待创建的 bin.js 或当前脚本，目录则从自身开始。
  if (path.extname(current)) current = path.dirname(current);
  while (true) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

/**
 * 返回 @deepseek-ai/dsh 的包目录；DSH_INSTALL_DIR 接受安装根或包目录。
 * options.profile / profileDir 用于独立运行 verify-boot 时从所选 profile 推断宿主。
 */
function dshHome(options = {}) {
  const profileDir = options.profileDir || process.env.DSH_PROFILE_DIR
    || (options.profile ? path.join(os.homedir(), '.dsh', 'profiles', options.profile) : null);
  if (process.env.DSH_INSTALL_DIR) {
    const resolved = packageDir(process.env.DSH_INSTALL_DIR);
    if (resolved) return resolved;
  }

  // 在宿主进程内 argv[1] 通常是 <dsh>/lib/bin.js；独立执行工具时则可能只是
  // 当前脚本，因此这里只是候选，不能保证取代显式 DSH_INSTALL_DIR。
  const argv1 = options.argv1 === undefined ? process.argv[1] : options.argv1;
  if (argv1) {
    for (const candidate of ancestorDirs(argv1)) {
      const resolved = packageDir(candidate);
      if (resolved) return resolved;
    }
  }

  // 真实 argv 宿主优先于 profile 推断，避免 profile 中残留的副本盖过当前进程。
  if (profileDir) {
    const resolved = packageDir(profileDir);
    if (resolved) return resolved;
  }

  for (const candidate of [
    path.join(path.dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh'),
  ]) {
    const resolved = packageDir(candidate);
    if (resolved) return resolved;
  }

  if (profileDir) {
    try {
      const resolved = createRequire(path.join(profileDir, 'package.json')).resolve('@deepseek-ai/dsh/package.json');
      const home = packageDir(path.dirname(resolved));
      if (home) return home;
    } catch { /* profile 未声明宿主依赖时继续给出可操作错误 */ }
  }
  throw new Error('找不到 DSH 安装目录。请把 DSH_INSTALL_DIR 设为安装根或 @deepseek-ai/dsh 包目录，例如：DSH_INSTALL_DIR=/opt/dsh node tools/verify-boot.cjs --port 3099 --profile web');
}

function dshRequire(specifier) {
  return createRequire(path.join(dshHome(), 'package.json'))(specifier);
}

async function dshImport(specifier) {
  const requireFromDsh = createRequire(path.join(dshHome(), 'package.json'));
  return import(pathToFileURL(requireFromDsh.resolve(specifier)).href);
}

module.exports = { dshHome, dshRequire, dshImport, packageDir, ancestorDirs };
