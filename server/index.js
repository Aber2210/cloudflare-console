// index.js — HTTP 服务（安全响应头 / 静态资源 / 优雅退出）
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream');
const store = require('./store');
const { handleApi } = require('./router');
const metrics = require('./metrics');
const alerts = require('./alerts');
const autobackup = require('./autobackup');
const logForward = require('./logforward');

// 审计/告警历史的外发由入口注入（store 持久层不直接依赖出站模块；独立脚本 require store 不外发）
store.setAuditSink((kind, rec) => logForward.emit(kind, rec));

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const REQUIRE_TLS = process.env.REQUIRE_TLS === '1';
// Host 校验：Location 拼接必须先确认 Host 不是攻击者可控的任意串（含 / @ 之类）。
// 有 PUBLIC_ORIGIN 时优先用它——部署者显式声明的绝对来源，天然不受 Host 头影响。
const PUBLIC_ORIGIN = String(process.env.PUBLIC_ORIGIN || '').trim().replace(/\/+$/, '');
const HOST_RE = /^[A-Za-z0-9.\-]+(:\d{1,5})?$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

// 启动时的配置加载与审计锚点物化移入 start()（导入本模块不应有副作用，也不应 process.exit）

function sendFile(req, res, fullPath, fallbackPath = null) {
  let stat;
  try {
    stat = fs.statSync(fullPath);
    if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'NOTFILE' });
  } catch (e) {
    // SPA 回退：只有「目标不存在」才回 index.html；存在但不是文件（目录等）仍是 404
    if (fallbackPath && e.code === 'ENOENT') return sendFile(req, res, fallbackPath);
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end('Not Found');
  }

  const ext = path.extname(fullPath).toLowerCase();
  const etag = `"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, ...SECURITY_HEADERS });
    return res.end();
  }

  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    ETag: etag,
    // no-cache 已要求每次复用前向源站重验证（ETag → 304）；旧写法给非 HTML 再拼 must-revalidate 属等价冗余
    'Cache-Control': 'no-cache',
    ...SECURITY_HEADERS,
  });

  const stream = fs.createReadStream(fullPath);
  // pipeline 在客户端中断/出错时会销毁两端；pipe 只解绑，源流与 fd 会悬置到 GC
  pipeline(stream, res, (err) => { if (err && !res.destroyed) res.destroy(); });
}

async function handleRequest(req, res) {
  try {
    // 反向代理后强制 HTTPS（可选）
    if (REQUIRE_TLS && req.headers['x-forwarded-proto'] === 'http') {
      let origin = PUBLIC_ORIGIN;
      if (!origin) {
        const host = String(req.headers.host || '');
        // Host 校验：Host 不合法时回 421，而不是"相对跳转"——相对跳转会掩盖反向代理配置错误，
        // 让"HTTPS 没生效"看起来像正常工作。
        if (!HOST_RE.test(host)) {
          res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
          return res.end('Misdirected Request');
        }
        origin = `https://${host}`;
      }
      res.writeHead(308, { Location: `${origin}${req.url}`, ...SECURITY_HEADERS });
      return res.end();
    }

    const url = new URL(req.url, 'http://localhost');

    if (url.pathname.startsWith('/api/')) {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
        if (k !== 'Content-Security-Policy') res.setHeader(k, v); // API 不需要 CSP
      }
      // 耗时统计挂在 finish 上：无论路由怎么返回（含异常分支）都能记到
      const t0 = process.hrtime.bigint();
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        try { metrics.note(res.statusCode, ms); } catch { /* 指标不许影响请求 */ }
      });
      await handleApi(req, res, url);
      return;
    }

    // 静态资源：仅对「无扩展名且接受 HTML」的请求回退到 SPA
    let rel;
    try {
      rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
    } catch {
      // 坏编码返回 400：非法百分号编码（如 %c0%ae）会让 decodeURIComponent 抛 URIError。
      // 那是客户端请求有问题，不是服务器内部错误——回 400，别让日志里堆一片 [server] URIError。
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      return res.end('Bad Request');
    }
    let full = path.join(PUBLIC_DIR, rel || 'index.html');
    const relCheck = path.relative(PUBLIC_DIR, full);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      return res.end('Forbidden');
    }

    const hasExt = path.extname(full) !== '';
    if (hasExt) return sendFile(req, res, full);

    const acceptsHtml = String(req.headers.accept || '').includes('text/html');
    if (!acceptsHtml) return sendFile(req, res, full);

    // SPA 路由回退：直接交给 sendFile 按 stat 判定存在性（不再先 existsSync 再 statSync 同一路径）
    return sendFile(req, res, full, path.join(PUBLIC_DIR, 'index.html'));
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '服务器内部错误' }));
    }
  }
}

// F-05：socket 级兜底。真正解决"半开连接挂死导出"的是 router 里的 waitDrain 超时，
// 这里只是保证任何走到死路的连接最终都会被回收。取 300s 是因为 R2 分片上传在慢速链路上
// 可能持续数分钟，而 setTimeout 只对**无活动**的 socket 生效，正常传输不受影响。
// 注意：不碰 server.requestTimeout——Node 默认 300s 的整请求超时是慢速攻击的兜底，不要关掉。

/**
 * 启动 HTTP 服务（可导入 / 可测试）：
 *  - 直接运行 `node server/index.js` 时按 PORT/HOST 启动并接管进程信号（require.main 守卫）；
 *  - 导入方可用 `start({ port: 0, host: '127.0.0.1' })` 随机端口启动，返回值给实际端口与 close()；
 *  - 配置加载与审计锚点物化在 start 内完成，导入本模块不会自动监听或退出进程。
 */
function start(options = {}) {
  const port = options.port === undefined ? PORT : Number(options.port);
  const host = options.host === undefined ? HOST : String(options.host);
  try {
    store.loadConfig();
    // b05 演练发现：锚点原本只在"第一次写审计/第一次 verify"时才回填，于是刚升级完成的实例
    // 在数据目录里看不到 audit-anchor.json，运维无法确认升级是否已按预期接上。
    // 这里在启动时主动物化一次（幂等；已有锚点则只读一个文件）。
    store.initAuditAnchor();
  } catch (e) {
    return Promise.reject(e);
  }
  const server = http.createServer(handleRequest);
  server.setTimeout(300000);

  let shuttingDown = false;
  // 优雅退出：等待在途请求，最多 10s
  function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[cf-console] 收到 ${sig}，正在关闭…`);
    try { autobackup.stop(); } catch { /* 已在退出流程中 */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  }
  const onSigTerm = () => shutdown('SIGTERM');
  const onSigInt = () => shutdown('SIGINT');
  const onUncaught = (e) => {
    console.error('[uncaughtException]', e);
    shutdown('uncaughtException');
  };
  // 未处理的 Promise 拒绝只记录、不退出。
  // 理由：Node 15+ 默认把 unhandledRejection 升级成 uncaughtException，于是上面那个 handler
  // 会对**任何**漏 catch 的异步错误执行优雅退出——包括一个定时任务里的单次网络抖动。
  // 结果是"本来只影响一个请求的错误"变成整站下线，而且若该错误可稳定复现，容器会陷入重启循环。
  // HTTP 层已由 createServer 的 try/catch 兜底（能回 500），存活性只需保证进程继续服务其余请求。
  const onReject = (reason) => {
    console.error('[unhandledRejection]', reason);
  };
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigInt);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onReject);
  const detach = () => {
    process.off('SIGTERM', onSigTerm);
    process.off('SIGINT', onSigInt);
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onReject);
  };

  return new Promise((resolve, reject) => {
    const onListenError = (e) => {
      detach();
      reject(e);
    };
    server.once('error', onListenError);
    server.listen(port, host, () => {
      server.off('error', onListenError);
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      console.log(`[cf-console] 已启动: http://${host}:${boundPort}`);
      console.log(`[cf-console] 数据目录: ${store.DATA_DIR}`);
      if (!process.env.ENCRYPTION_KEY) {
        console.log('[cf-console] 提示: 未设置 ENCRYPTION_KEY，密钥由数据卷内 config.json 保存（卷泄露=Token 泄露）。');
      }
      // 告警评估：没有规则时只是空转，开销可忽略
      try { alerts.start(); } catch (e) { console.error('[cf-console] 告警引擎启动失败:', e.message); }
      // 定时备份：未启用/未配置完整时只是什么都不做
      try { autobackup.start(); } catch (e) { console.error('[cf-console] 自动备份启动失败:', e.message); }

      resolve({
        server,
        host,
        port: boundPort,
        /** 导入方清理：停后台任务、关监听、移除本次注册的进程处理器（不退出进程） */
        close() {
          try { alerts.stop(); } catch { /* ignore */ }
          try { autobackup.stop(); } catch { /* ignore */ }
          detach();
          return new Promise((res) => {
            if (!server.listening) return res();
            server.close(() => res());
          });
        },
      });
    });
  });
}

if (require.main === module) {
  start().catch((e) => {
    // 致命错误（配置/数据目录/端口占用等）沿用原来的提示与退出码
    console.error('\n[致命] 启动失败：' + (e && e.message ? e.message : e) + '\n');
    process.exit(1);
  });
}

module.exports = { start };
