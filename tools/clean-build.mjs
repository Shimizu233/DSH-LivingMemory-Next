import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 构建目录必须可重建：旧版 JS 资产留在 dist 中会掩盖干净检出的测试失败，
// 并可能被随后制作的 Release 原样携带。
for (const relative of ['dist', '.client-build', '.web-build']) {
  fs.rmSync(path.join(root, relative), { recursive: true, force: true });
}

console.log('cleaned dist and frontend build caches');
