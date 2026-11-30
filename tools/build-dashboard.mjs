import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build, transform } from 'esbuild';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compiledRoot = path.join(root, '.web-build');
const webRoot = path.join(root, 'web');
const outputRoot = path.join(webRoot, 'assets');
const check = process.argv.includes('--check');
const firstLoadBudget = 160 * 1024;

function runTypeScript() {
  const result = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', path.join(root, 'tsconfig.web.json')], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Web TypeScript exited with ${result.status}`);
}

function source(name) {
  return fs.readFileSync(path.join(compiledRoot, name), 'utf8').replace(/\r\n/g, '\n');
}

function rawSource(name) {
  return fs.readFileSync(path.join(webRoot, name), 'utf8').replace(/\r\n/g, '\n');
}

function minifyCss(text) {
  return `${text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,>])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/;}/g, '}')
    .trim()}\n`;
}

function joinScripts(header, names) {
  const parts = [`/* ${header} (generated from TypeScript) */`];
  for (const name of names) parts.push(`\n/* ${name} */\n${source(name).trimEnd()}\n;`);
  return `${parts.join('\n')}\n`;
}

async function minifyScripts(header, names) {
  const result = await transform(joinScripts(header, names), {
    minify: true,
    charset: 'utf8',
    target: 'es2022',
    legalComments: 'none',
  });
  return `/* ${header} (generated from TypeScript) */\n${result.code.trimEnd()}\n`;
}

function gzipBytes(content) {
  return gzipSync(Buffer.from(content, 'utf8'), { level: 9 }).length;
}

runTypeScript();

const artifacts = new Map();
const cssSources = ['styles.css', 'art-direction.css', 'workflows.css', 'graph-3d.css', 'tokens.css', 'themes.css'];
artifacts.set('styles.min.css', minifyCss(cssSources.map(rawSource).join('\n')));
artifacts.set('appearance.min.css', minifyCss(rawSource('appearance.css')));
artifacts.set('base.min.js', await minifyScripts('LivingMemory dashboard base', ['appearance.js', 'i18n.js']));
artifacts.set('graph.min.js', await minifyScripts('LivingMemory dashboard graph', [
  'graph-shared.js', 'graph-topology.js', 'graph-layout-core.js', 'graph-renderer.js',
  'graph-interaction.js', 'graph-2d.js', 'graph-ui.js',
]));

const layoutWorkerSource = [
  source('graph-topology.js'),
  source('graph-layout-core.js'),
  source('graph-layout-worker.js').replace(/^\s*importScripts\([^)]*\);\s*$/m, ''),
].join('\n;\n');
const layoutWorker = await transform(layoutWorkerSource, {
  minify: true,
  charset: 'utf8',
  target: 'es2022',
  legalComments: 'none',
});
artifacts.set('graph-layout-worker.min.js', `${layoutWorker.code.trimEnd()}\n`);

const app = await build({
  entryPoints: [path.join(compiledRoot, 'app.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  write: false,
  legalComments: 'inline',
});
artifacts.set('app.min.js', app.outputFiles[0].text);

const worker = await build({
  entryPoints: [path.join(compiledRoot, 'graph-3d-worker.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  write: false,
  legalComments: 'inline',
});
const scene = await build({
  entryPoints: [path.join(compiledRoot, 'graph-3d.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  write: false,
  legalComments: 'inline',
  supported: { 'template-literal': false },
  define: { __GRAPH_3D_WORKER_SOURCE__: JSON.stringify(worker.outputFiles[0].text) },
});
artifacts.set('graph-3d.min.js', scene.outputFiles[0].text);

const licensedPackages = ['three', 'd3-force-3d', 'd3-binarytree', 'd3-octree', 'd3-quadtree', 'd3-dispatch', 'd3-timer'];
artifacts.set('graph-3d.LICENSE.txt', licensedPackages.map(name => {
  const license = fs.readFileSync(path.join(root, 'node_modules', name, 'LICENSE'), 'utf8').replace(/\r\n/g, '\n');
  return `${name}\n${license}`;
}).join('\n'));

let stale = false;
fs.mkdirSync(outputRoot, { recursive: true });
for (const [name, content] of artifacts) {
  const destination = path.join(outputRoot, name);
  const current = fs.existsSync(destination) ? fs.readFileSync(destination, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current === content) continue;
  stale = true;
  if (check) {
    console.error(`stale dashboard asset: assets/${name}`);
  } else {
    fs.writeFileSync(destination, content, 'utf8');
    console.log(`wrote assets/${name} (${Buffer.byteLength(content)} bytes)`);
  }
}

const firstLoadAssets = ['styles.min.css', 'base.min.js', 'graph.min.js', 'app.min.js'];
const firstLoadBytes = firstLoadAssets.reduce((sum, name) => sum + gzipBytes(artifacts.get(name)), 0)
  + gzipBytes(rawSource('vendor/lucide-subset.js'));
console.log(`first-load gzip: ${firstLoadBytes} / ${firstLoadBudget} bytes (${(100 * firstLoadBytes / firstLoadBudget).toFixed(1)}%)`);
if (firstLoadBytes > firstLoadBudget) {
  throw new Error(`First-load gzip budget exceeded: ${firstLoadBytes} > ${firstLoadBudget}`);
}
if (check && stale) process.exitCode = 1;
