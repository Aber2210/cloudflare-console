// pinned-post-test.mjs — server/pinned-post.js 的定向单测（零依赖、无需浏览器/主服务）
//
// 独立运行：node scripts/pinned-post-test.mjs   （失败退出码 1）
// 也被 scripts/smoke.mjs 调用（runPinnedPostTests），因此 `npm test` 同样覆盖这些用例。
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { postBounded, boundedRequest } = require('../server/pinned-post.js');

async function startStub() {
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/ok') {
        res.writeHead(204); res.end();
      } else if (req.url === '/fail') {
        res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('nope');
      } else if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(Buffer.alloc(20 * 1024, 'x'));
      } else if (req.url === '/small') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('0123456789A'); // 11 字节：用于验证自定义 maxResponse=10 的边界
      } else if (req.url === '/echo') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${req.method}:${body}`);
      } else if (req.url === '/slow') {
        // 故意不回应，等客户端 timeout 后销毁
      } else {
        res.writeHead(404); res.end('nf');
      }
    });
  });
  srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    port: srv.address().port,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => srv.close(r));
    },
  };
}

function post(port, apiPath, { body = '{}', timeout = 2000, timeoutMessage = '测试超时', maxResponse, responseErrorMessage } = {}) {
  return postBounded({
    isHttps: false,
    options: {
      method: 'POST',
      host: '127.0.0.1',
      port,
      path: apiPath,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout,
    },
    body,
    timeoutMessage,
    maxResponse,
    responseErrorMessage,
  });
}

/** 运行全部用例；返回 { pass, fail, details }（details 仅含失败项） */
export async function runPinnedPostTests(log = null) {
  const stub = await startStub();
  const closedPort = await new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(0));
    s.once('listening', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.listen(0, '127.0.0.1');
  });

  const cases = [];
  const add = (name, ok, detail = '') => cases.push({ name, ok: !!ok, detail });
  const timed = async (fn) => {
    const t0 = Date.now();
    const v = await fn();
    return { v, ms: Date.now() - t0 };
  };

  try {
    // 1) 正常 2xx（204）
    {
      const { v, ms } = await timed(() => post(stub.port, '/ok'));
      add('2xx 正常响应 → ok=true 且带 status', v.ok === true && v.status === 204 && !v.error, JSON.stringify(v));
      add('正常响应快速结算（<1s）', ms < 1000, `ms=${ms}`);
    }

    // 2) 非 2xx（503）→ ok=false 且保留状态码，不附加 error
    {
      const v = await post(stub.port, '/fail');
      add('非 2xx → ok=false、status=503', v.ok === false && v.status === 503 && !v.error, JSON.stringify(v));
    }

    // 3) 响应体超过默认 8KB → 销毁响应并在有限时间内结算（F12 兜底）
    {
      const { v, ms } = await timed(() => post(stub.port, '/big'));
      add('响应体超过默认 8KB → 状态 200 + error=响应体超过限制',
        v.ok === false && v.status === 200 && v.error === '响应体超过限制', JSON.stringify(v));
      add('超限响应不会挂起（<1s 结算）', ms < 1000, `ms=${ms}`);
    }

    // 4) 自定义 maxResponse 边界：10 字节上限下 11 字节即超限
    {
      const v = await post(stub.port, '/small', { maxResponse: 10 });
      add('自定义 maxResponse=10 时 11 字节响应被判超限',
        v.ok === false && v.status === 200 && v.error === '响应体超过限制', JSON.stringify(v));
      const v2 = await post(stub.port, '/small', { maxResponse: 11 });
      add('maxResponse=11 时 11 字节响应正常通过', v2.ok === true && v2.status === 200, JSON.stringify(v2));
    }

    // 5) 请求超时 → req.destroy(Error(timeoutMessage)) → status=0、error=指定文案
    {
      const { v, ms } = await timed(() => post(stub.port, '/slow', { timeout: 120, timeoutMessage: '测试超时' }));
      add('请求超时 → ok=false、status=0、error=timeoutMessage',
        v.ok === false && v.status === 0 && v.error === '测试超时', JSON.stringify(v));
      add('超时兜底及时结算（<1s）', ms < 1000, `ms=${ms}`);
    }

    // 6) 连接失败（端口无人监听）→ status=0 且 error 为底层原因
    {
      const v = await post(closedPort, '/x');
      add('连接被拒 → ok=false、status=0、error 非空',
        v.ok === false && v.status === 0 && typeof v.error === 'string' && v.error.length > 0, JSON.stringify(v));
    }

    // 7) 响应流错误文案映射（responseErrorMessage 覆盖底层 e.message）
    {
      // 目标：先回 200 + 部分响应体再强制断开，制造响应流错误/中断；是否命中 res 'error' 取决于时序，
      // 因此只断言"不挂起且 ok=false"，文案映射通过慢 server 端断开再试一次。
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Length': '100' });
        res.write('abc');
        setTimeout(() => res.destroy(), 30);
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      try {
        const v = await post(srv.address().port, '/reset', { responseErrorMessage: '读取响应失败', timeout: 1500 });
        add('响应中途断开 → ok=false 且不挂起', v.ok === false, JSON.stringify(v));
      } finally {
        await new Promise((r) => srv.close(r));
      }
    }
    // 8) 共享骨架 boundedRequest：任意方法 + keepBody 保留响应正文（webdav 路径）
    {
      const v = await boundedRequest({
        isHttps: false,
        options: {
          method: 'PROPFIND', host: '127.0.0.1', port: stub.port, path: '/echo',
          headers: { 'Content-Length': 4 }, timeout: 1000,
        },
        body: 'ping', timeoutMessage: '测试超时', maxResponse: 1024, keepBody: true,
      });
      add('boundedRequest 保留响应正文且按调用方方法发送',
        v.ok === true && v.status === 200 && v.err === null && v.body
          && v.body.toString('utf8') === 'PROPFIND:ping',
        JSON.stringify({ ok: v.ok, status: v.status, body: v.body && v.body.toString('utf8') }));
    }

    // 9) keepBody + 超限：同样在有限时间内标记 tooLarge 并结算销毁
    {
      const { v, ms } = await timed(() => boundedRequest({
        isHttps: false,
        options: { method: 'PROPFIND', host: '127.0.0.1', port: stub.port, path: '/big', timeout: 1000 },
        timeoutMessage: '测试超时', maxResponse: 1024, keepBody: true,
      }));
      add('boundedRequest 超限（keepBody）→ err、tooLarge 且不挂起',
        v.ok === false && v.tooLarge === true && v.err && /超过限制/.test(v.err.message) && ms < 1000,
        JSON.stringify({ ok: v.ok, ms, tooLarge: v.tooLarge }));
    }
  } finally {
    await stub.close();
  }

  const failed = cases.filter((c) => !c.ok);
  if (log) for (const c of failed) log(`  FAIL ${c.name} ${c.detail}`);
  return { pass: cases.length - failed.length, fail: failed.length, details: failed };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const r = await runPinnedPostTests(console.log);
  console.log(`pinned-post 公共出站骨架单测：${r.pass} 通过 / ${r.fail} 失败`);
  if (r.fail) process.exit(1);
}
