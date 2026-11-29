'use strict';
/**
 * 独立预览服务器：不重启 DSH 也能先看看看板长什么样。
 *
 *   node tools/preview-board.cjs [--port 18099] [--db <path>]
 *
 * 它把 src/api.js 的 registerRoutes 挂到一个原生 http.Server 上（和 DSH 的
 * webServer 服务同形），所以看到的页面/接口就是插件在 DSH 里挂出来的那一套。
 */

const http = require('node:http');
const { resolveConfig } = require('../dist/src/config');
const dbmod = require('../dist/src/db');

function parseArgs(argv) {
  const out = { port: 18099, db: null, basePath: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--base') out.basePath = argv[++i];
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = resolveConfig({});
  if (args.basePath) cfg.dashboardBasePath = args.basePath;
  if (args.db) cfg.dbPath = args.db;

  const handle = dbmod.openDb(cfg.dbPath);
  const logger = {
    info: (...a) => console.log(...a),
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
    debug: () => {},
  };

  const routes = [];
  const fakeWebServer = {
    register(route) {
      routes.push(route);
      return () => {
        const i = routes.indexOf(route);
        if (i >= 0) routes.splice(i, 1);
      };
    },
  };

  const api = require('../dist/src/api');
  api.registerRoutes(fakeWebServer, { logger }, { db: handle.db, cfg, logger });

  const server = http.createServer((req, res) => {
    // 找出匹配的路由：exact 精确；prefix 前缀
    const url = String(req.url || '/');
    const pathname = url.split('?')[0];
    let chosen = null;
    for (const r of routes) {
      if (r.kind === 'exact' && pathname === r.path) { chosen = r; break; }
      if (r.kind === 'prefix' && (pathname === r.path || pathname.startsWith(r.path.endsWith('/') ? r.path : r.path + '/'))) chosen = r;
    }
    if (!chosen) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found（预览服务器只挂了看板路由）');
      return;
    }
    try {
      chosen.handler(req, res);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('500 ' + (e && e.message));
    }
  });

  server.listen(args.port, '127.0.0.1', () => {
    const base = cfg.dashboardBasePath;
    console.log(`LivingMemory 看板预览:  http://127.0.0.1:${args.port}${base}/`);
    console.log(`数据: ${cfg.dbPath}`);
    console.log('Ctrl+C 结束。');
  });
  process.on('SIGINT', () => { server.close(); handle.close(); process.exit(0); });
}

main();
