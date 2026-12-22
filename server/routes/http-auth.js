// routes/http-auth.js — 客户端 IP（TRUST_PROXY/HOPS）、会话鉴权与常量时间比较
'use strict';
const nodeCrypto = require('node:crypto');
const store = require('../store');
const { verifySession } = require('../crypto');
const { json } = require('./http-io');

const SESSION_TTL = 12 * 60 * 60 * 1000;

/** 常量时间比较：避免用 === 比较令牌时泄露前缀匹配长度 */
function safeEqual(a, b) {
  const A = Buffer.from(String(a || ''));
  const B = Buffer.from(String(b || ''));
  return A.length === B.length && nodeCrypto.timingSafeEqual(A, B);
}

const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// XFF/双维限流：XFF 的"最左"不可信——反向代理的常见写法 $proxy_add_x_forwarded_for 会把客户端
// 自带的值原样保留在最左，取首段等于取攻击者填的字符串。改为从右往左数第 HOPS 跳
// （右侧才是代理链真正追加出来的末端），默认 1 = 直连一层代理。
const TRUST_PROXY_HOPS = (() => {
  const n = Number(process.env.TRUST_PROXY_HOPS);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(Math.max(Math.round(n), 1), 8);
})();

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const hops = String(xff).split(',').map((s) => s.trim()).filter(Boolean);
      // XFF/双维限流：从右侧取——左侧可以完全由客户端决定
      const picked = hops[hops.length - TRUST_PROXY_HOPS];
      if (picked) return picked;
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function getAuth(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  const cfg = store.getConfig();
  // 分两步：先只验签与过期，再按用户名取出用户，用该用户自己的 sessionVersion 校验
  // （这样单个用户改密/登出只影响自己，而不是把全员踢下线）
  const payload = verifySession(m[1], cfg.jwtSecret);
  if (!payload || !payload.u) return null;
  const user = store.findUserByName(payload.u);
  if (!user || user.disabled) return null;
  if (payload.sv !== user.sessionVersion) return null;
  return { ...payload, user, role: user.role, username: user.username };
}

function requireAuth(req, res) {
  const auth = getAuth(req);
  if (!auth) {
    json(res, 401, { error: '未登录或会话已失效，请重新登录' });
    return null;
  }
  return auth;
}

module.exports = { SESSION_TTL, safeEqual, clientIp, getAuth, requireAuth };
