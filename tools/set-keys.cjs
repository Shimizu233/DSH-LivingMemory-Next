'use strict';
/**
 * 写入本机密钥（不进 git）：node tools/set-keys.cjs
 *
 * 用环境变量或命令行参数提供，避免把密钥写进 shell 历史：
 *   $env:LM_EMBED_KEY  = 'sk-...'
 *   $env:LM_RERANK_KEY = 'sk-...'
 *   node tools/set-keys.cjs
 *
 * 也支持：node tools/set-keys.cjs --embed sk-xxx --rerank sk-xxx [--llm sk-xxx]
 * 写入后立即被插件读取（无需重启 DSH；插件每次调用都会重新读文件）。
 */

const { resolveConfig } = require('../dist/src/config');
const { writeSecrets, secretsPath } = require('../dist/src/secrets');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--embed') out.LM_EMBED_KEY = argv[++i];
    else if (a === '--rerank') out.LM_RERANK_KEY = argv[++i];
    else if (a === '--llm') out.LM_LLM_API_KEY = argv[++i];
  }
  return out;
}

const fromArgs = parseArgs(process.argv.slice(2));
const patch = {
  ...(process.env.LM_EMBED_KEY ? { LM_EMBED_KEY: process.env.LM_EMBED_KEY } : {}),
  ...(process.env.LM_RERANK_KEY ? { LM_RERANK_KEY: process.env.LM_RERANK_KEY } : {}),
  ...(process.env.LM_LLM_API_KEY ? { LM_LLM_API_KEY: process.env.LM_LLM_API_KEY } : {}),
  ...fromArgs,
};

const cfg = resolveConfig({});
if (!Object.keys(patch).length) {
  console.log('没有提供任何密钥。用法：');
  console.log('  $env:LM_EMBED_KEY = "sk-..."; $env:LM_RERANK_KEY = "sk-..."; node tools/set-keys.cjs');
  console.log('  node tools/set-keys.cjs --embed sk-... --rerank sk-... [--llm sk-...]');
  console.log(`当前文件：${secretsPath(cfg.dataDir)}`);
  process.exit(1);
}

const keys = writeSecrets(cfg.dataDir, patch);
const masked = Object.fromEntries(keys.map((k) => [k, '****' + String(patch[k] || '').slice(-4)]));
console.log(`已写入 ${secretsPath(cfg.dataDir)}`);
console.log(`现有键：${keys.join(', ')}`);
for (const [k, v] of Object.entries(masked)) console.log(`  ${k} = ${v}`);
