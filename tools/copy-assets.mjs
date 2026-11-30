import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, 'dist');
mkdirSync(out, { recursive: true });
cpSync(join(root, 'web'), join(out, 'web'), {
  recursive: true,
  filter: (source) => !/\.(?:ts|map)$/i.test(source),
});
if (existsSync(join(root, 'locale'))) cpSync(join(root, 'locale'), join(out, 'locale'), { recursive: true });
console.log('copied web assets to dist/');
