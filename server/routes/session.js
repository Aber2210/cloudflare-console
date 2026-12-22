// routes/session.js — 会话与自身设置：指标（管理员）、/me、登出、改密
'use strict';
const {
  SESSION_TTL, clientIp, json, metricsBody, readJsonBody,
} = require('./http');
const {
  validatePassword,
} = require('./helpers');
const store = require('../store');
const { randomId, signSession, verifyPasswordAsync } = require('../crypto');
const { APP_VERSION } = require('../util');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;

    if (p === '/metrics' && method === 'GET') {
      if (auth.role !== 'admin') return json(res, 403, { error: '指标仅管理员可读' });
      return res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      }).end(metricsBody());
    }

    if (p === '/me' && method === 'GET') {
      return json(res, 200, {
        user: auth.user.username,
        role: auth.role,
        // 写区域下发是给界面用的：editor 据此把「自己改不了」的按钮置灰。
        // 这只是体验层，真正的判定在下面的写路径守卫里（每次请求现读）。
        writeAreas: store.sanitizeWriteAreas(auth.user.scope && auth.user.scope.writeAreas),
        mustChangePassword: !!auth.user.mustChangePassword,
        totpEnabled: !!auth.user.totpSecretEnc,
        totpRecoveryRemaining: store.totpRecoveryRemaining(auth.user),
        version: APP_VERSION,
      });
    }

    // 登出：轮换该用户的会话版本 → 其已签发令牌立即失效（不影响其他用户）
    if (p === '/logout' && method === 'POST') {
      store.bumpUserSession(auth.user.id);
      store.audit({ action: 'logout', ip: clientIp(req), user: auth.user.username });
      return json(res, 200, { ok: true });
    }

    if (p === '/password' && method === 'POST') {
      const body = await readJsonBody(req, 64 * 1024);
      const me = auth.user;
      const oldOk = await verifyPasswordAsync(String(body.oldPassword || ''), me.passSalt, me.passHash, me.passN);
      if (!oldOk) return json(res, 400, { error: '旧密码错误' });

      const next = String(body.newPassword || '');
      const weak = validatePassword(next, me.username, String(body.oldPassword || ''));
      if (weak) return json(res, 400, { error: weak });

      const updated = await store.setUserPassword(me.id, next);
      store.audit({ action: 'password-change', ip: clientIp(req), user: me.username });
      const token = signSession(
        { u: updated.username, sv: updated.sessionVersion, jti: randomId() },
        store.getConfig().jwtSecret, SESSION_TTL
      );
      return json(res, 200, { ok: true, token });
    }

  return false;
}

module.exports = { handle };
