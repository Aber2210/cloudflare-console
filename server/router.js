// router.js — API 入口：公共端点 → 登录/角色/授权守卫 → 按域路由注册表分发
//
// 路由实现按域拆在 routes/*.js（每个模块导出 handle(ctx)；返回 true 或已写出响应即视为已处理）；
// 本文件只保留「与顺序相关」的安全中间件：首登强制改密、写操作限流、只读角色/写区域、
// 细粒度凭据授权，以及统一异常处理与慢请求日志。
'use strict';
const clock = require('./clock');
const { URL } = require('node:url');
const store = require('./store');
const { randomId } = require('./crypto');
const { writeAreaOf } = require('./path-policy');
const {
  json, requireAuth, clientIp, takeWriteTokens, WRITE_RATE_PER_MIN,
} = require('./routes/http');
const { publicRoutes, PROTECTED_ROUTES } = require('./routes');

async function handleApi(req, res, parsedUrl = null) {
  const startedAt = clock.now();
  const url = parsedUrl || new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/^\/api/, '') || '/';
  const method = req.method.toUpperCase();

  try {
    const ctx = { req, res, url, p, method, auth: null };

    // ===== 公开端点（健康/就绪、登录、R2 下载票据、匿名指标） =====
    const publicHandled = await publicRoutes.handle(ctx);
    if (publicHandled === true || res.headersSent || res.writableEnded || res.destroyed) return;

    // ===== 需登录 =====
    const auth = requireAuth(req, res);
    if (!auth) return;
    ctx.auth = auth;

    // 首登强制改密：首登强制改密是**服务端事实**，不只是界面上的一句提示。
    // 新建账号与随机初始管理员口令都是 mustChangePassword=true；只放行改密、
    // 读自身信息与登出，避免"共享初始口令"长期可用。
    if (auth.user.mustChangePassword && !['/me', '/password', '/logout'].includes(p)) {
      return json(res, 409, {
        error: '请先修改初始密码后再使用其他功能',
        code: 'MUST_CHANGE_PASSWORD',
      });
    }

    // 写操作节流（登录有独立的双维度限流；这里管的是登录之后的写）
    // XFF/双维限流：IP 与用户两个维度都取 token，任一耗尽即 429
    if (method !== 'GET' && method !== 'HEAD' && p !== '/logout') {
      if (!takeWriteTokens(clientIp(req), auth.user.id, clock.now())) {
        return json(res, 429, { error: '写操作过于频繁，请稍后重试' }, {
          'Retry-After': String(Math.ceil(60000 / WRITE_RATE_PER_MIN)),
        });
      }
    }

    // 只读角色：除查询与「改自己密码 / 登出 / 读自身信息」外，一律拒绝写操作。
    // 这是真正的安全边界；前端的置灰只是体验层。
    const READ_ONLY_ALLOWED = new Set(['/logout', '/password', '/me']);
    // 语义上是「读」的 POST 端点：只读账号也应该能用，否则连流量分析页和 R2 下载都打不开。
    // （D1 的 SQL 端点不在白名单里——它能改数据，属于写操作。）
    const READ_ONLY_POST = [/^\/analytics\/[\w-]+$/, /^\/r2\/[\w-]+\/ticket$/];
    if (auth.role !== 'admin' && method !== 'GET' && method !== 'HEAD'
      && !READ_ONLY_ALLOWED.has(p) && !READ_ONLY_POST.some((re) => re.test(p))) {
      if (auth.role !== 'editor') {
        return json(res, 403, {
          error: '当前账户为只读角色（viewer），不能执行写操作。请让管理员提升权限。',
        });
      }
      // editor：只能改「写区域」里被授权的部分。没有匹配到区域 = 拒绝（默认拒绝，
      // 新增端点不会因为忘了登记就自动对 editor 开放）。
      const area = writeAreaOf(p);
      const allowed = store.sanitizeWriteAreas(auth.user.scope && auth.user.scope.writeAreas);
      if (!area || !allowed.includes(area)) {
        const can = allowed.length ? allowed.join(' / ') : '无';
        return json(res, 403, {
          error: `当前账号（可写角色）只被允许修改 ${can}；该操作${area ? `属于「${area}」` : '不属于任何已授权区域'}，已被拒绝。`,
        });
      }
    }

    // 细粒度授权：账号级资源（代理 / 分析 / R2 / 批量操作 / 凭据详情）必须在该用户的授权范围内
    const scopedHit = /^\/(?:cf|r2|analytics|kv|accounts|batch)\/([\w-]+)/.exec(p);
    if (scopedHit && !store.userCanAccessAccount(auth.user, scopedHit[1])) {
      return json(res, 403, { error: '当前账户未被授权访问该凭据' });
    }

    // ===== 按域路由（注册表顺序与原 if 链一致） =====
    for (const route of PROTECTED_ROUTES) {
      const handled = await route.handle(ctx);
      if (handled === true || res.headersSent || res.writableEnded || res.destroyed) return;
    }

    return json(res, 404, { error: `未知 API 端点: ${method} /api${p}` });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) {
      const rid = randomId(6);
      console.error(`[api:${rid}] ${method} ${p} →`, e);
      return json(res, status, { error: '服务器内部错误', rid });
    }
    return json(res, status, { error: e.message || '请求失败' });
  } finally {
    const ms = clock.now() - startedAt;
    if (ms > 1500) console.log(`[slow] ${method} ${p} ${ms}ms`);
  }
}

module.exports = { handleApi };
