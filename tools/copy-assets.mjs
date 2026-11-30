import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, 'dist');
const outWeb = join(out, 'web');
mkdirSync(outWeb, { recursive: true });
// 只复制明确的运行资产，避免把历史构建留下的 modules/*.js 等文件带进发布包。
for (const relative of ['index.html', 'assets', 'vendor']) {
  cpSync(join(root, 'web', relative), join(outWeb, relative), { recursive: true });
}
if (existsSync(join(root, 'locale'))) cpSync(join(root, 'locale'), join(out, 'locale'), { recursive: true });
console.log('copied web assets to dist/');
