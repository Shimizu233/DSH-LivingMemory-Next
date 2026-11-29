#!/usr/bin/env node
/**
 * dsh-livingmemory-next · 把 tsc 产物包成宿主模块加载器吃的单文件。
 *
 * 输入：`.client-build/index.js`（tsconfig.client.json，CommonJS，react-jsx）
 * 输出：`dist/client.js`
 *
 * 目标形态（与官方 client 包逐个字符对齐，见 dsh 安装目录里
 * `@deepseek-ai/dsh-client-ui-settings-subagent/lib/client.js`）：
 *
 *   window.__ModuleLoader__.load({
 *     id: <包名>,
 *     factory: (require) => {
 *       var module = { exports: {} };
 *       var exports = module.exports;
 *       Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
 *       <编译产物>
 *       return module.exports;
 *     },
 *   });
 *
 * 关键约束：
 *   · `id` 必须等于包名（loader 用它做模块表键与诊断名）。
 *   · factory 内**不能留相对 require**：宿主模块表只认包名/子路径，`./x` 会直接抛。
 *     本插件刻意保持单文件，唯一的 require 是 `react/jsx-runtime`（宿主提供）。
 *   · 编译产物的 `"use strict"` 指令必须留在函数体最前面，否则会变成普通语句。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const INPUT = join(root, '.client-build', 'index.js');
const OUTPUT = join(root, 'dist', 'client.js');
const PACKAGE_JSON = join(root, 'package.json');

/** 允许在产物里保留的 require：只有宿主模块表提供的共享运行时。 */
const ALLOWED_REQUIRES = new Set(['react', 'react/jsx-runtime']);

/** 相对 require 的检测（`require('./x')` / `require("../x")`）。 */
const RELATIVE_REQUIRE = /require\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g;

/** 任意 require 的字面量目标。 */
const ANY_REQUIRE = /require\(\s*['"]([^'"]+)['"]\s*\)/g;

/** 读包名（loader id 必须等于它）。 */
async function readPackageName() {
  const manifest = JSON.parse(await readFile(PACKAGE_JSON, 'utf8'));
  if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
    throw new Error('package.json has no "name"; the loader needs the package name as the module id');
  }
  return manifest.name.trim();
}

/**
 * 把编译产物整理成可以塞进函数体的片段。
 * @param {string} source
 * @returns {string}
 */
function stripForFactory(source) {
  let code = source.replace(/^\uFEFF/, '');
  // tsc 的 CommonJS 头会额外导出 `__esModule`：宿主已经在做 Symbol.toStringTag，
  // 这里保留也无害，但要确保它只影响 exports 对象本身。
  const relative = [...code.matchAll(RELATIVE_REQUIRE)].map(match => match[1]);
  if (relative.length > 0) {
    throw new Error(
      `compiled client keeps relative require() calls: ${relative.join(', ')}. `
      + 'Keep client/index.tsx single-file (only the shared react/jsx-runtime is allowed).',
    );
  }
  const disallowed = [...code.matchAll(ANY_REQUIRE)]
    .map(match => match[1])
    .filter(specifier => !ALLOWED_REQUIRES.has(specifier));
  if (disallowed.length > 0) {
    throw new Error(
      `compiled client requires modules the host module table does not serve: ${[...new Set(disallowed)].join(', ')}`,
    );
  }
  // 末行的 sourceMappingURL 指向 .client-build，打进去就是死链接。
  code = code.replace(/\/\/# sourceMappingURL=.*$/gm, '').trimEnd();
  return code;
}

/**
 * 把 tsc 的 `"use strict";` 指令提到函数体最前面。
 *
 * 编译产物里它是第一条语句；但 factory 在它前面已经放了 `var module = ...`，
 * 指令就不再处于「指令序言」位置，会退化成一条无意义的字符串表达式。
 * 这里把它剥出来交给 {@link wrapModule} 放到函数体开头，语义才真的生效。
 * @param {string} body 编译产物正文
 * @returns {{ prologue: boolean, body: string }}
 */
function splitUseStrict(body) {
  const match = body.match(/^\s*(['"])use strict\1;?\s*\n?/);
  if (match === null) return { prologue: false, body };
  return { prologue: true, body: body.slice(match[0].length) };
}

/**
 * 生成完整产物文本。
 * @param {string} id 模块 id（包名）
 * @param {string} body 编译产物正文
 * @param {boolean} useStrict 是否在 factory 序言位置写 `"use strict";`
 * @returns {string}
 */
function wrapModule(id, body, useStrict) {
  const header = [
    '/**',
    ' * dsh-livingmemory-next · 浏览器侧模块（构建产物，勿手改）。',
    ' *',
    ' * 由 tools/build-client.mjs 从 .client-build/index.js 生成：',
    ' *   1. 编译产物整体放进 factory 函数体；',
    ' *   2. 先把 exports 换成 module.exports，并打上 Symbol.toStringTag = "Module"；',
    ' *   3. factory 只认宿主模块表提供的 require（本插件只用 react/jsx-runtime）。',
    ' *',
    ' * 手改 dist/client.js 会在下次构建时被覆盖。',
    ' */',
    'window.__ModuleLoader__.load({',
    `  id: ${JSON.stringify(id)},`,
    '  factory: (require) => {',
    ...useStrict ? ["    'use strict';", ''] : [],
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    "    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });",
    '',
  ].join('\n');
  const footer = [
    '',
    '    return module.exports;',
    '  },',
    '});',
    '',
  ].join('\n');
  return header + body + footer;
}

const id = await readPackageName();
const compiled = await readFile(INPUT, 'utf8').catch((error) => {
  throw new Error(`missing ${INPUT}; run "npx tsc -p tsconfig.client.json" first (${error.message})`);
});
const stripped = stripForFactory(compiled);
const { prologue, body } = splitUseStrict(stripped);
const output = wrapModule(id, body, prologue);

await mkdir(dirname(OUTPUT), { recursive: true });
await writeFile(OUTPUT, output, 'utf8');

const bytes = Buffer.byteLength(output, 'utf8');
const hash = createHash('sha256').update(output).digest('hex').slice(0, 12);
process.stdout.write(`built ${OUTPUT} (${bytes} bytes, id=${id}, sha256=${hash})\n`);
