// routes/twofactor.js — 当前用户自助两步验证（TOTP）：生成待确认密钥、确认启用（一次性恢复码）、禁用
'use strict';
const {
  clientIp, json, readJsonBody,
} = require('./http');
const { verifyPasswordAsync } = require('../crypto');
const store = require('../store');
const totp = require('../totp');

async function handle(ctx) {
  const { req, res, p, method, auth } = ctx;
  if (!['/2fa/setup', '/2fa/enable', '/2fa/disable', '/2fa/recovery-codes'].includes(p)) return false;
  if (method !== 'POST') return json(res, 405, { error: '不支持的方法' }, { Allow: 'POST' });
  const me = auth.user;

  if (p === '/2fa/setup') {
    if (me.totpSecretEnc) return json(res, 400, { error: '两步验证已启用，请先禁用后再重新绑定' });
    const secret = totp.generateSecret();
    store.setTotpPending(me.id, secret);
    store.audit({ action: '2fa-setup', ip: clientIp(req), user: me.username });
    return json(res, 200, {
      secret,
      otpauth: totp.otpauthUri({ username: me.username, secret }),
      digits: 6,
      period: 30,
    });
  }

  const body = await readJsonBody(req, 16 * 1024);

  if (p === '/2fa/enable') {
    if (me.totpSecretEnc) return json(res, 400, { error: '两步验证已启用' });
    const pending = store.getTotpPendingSecret(me.id);
    if (!pending) return json(res, 400, { error: '请先生成两步验证密钥' });
    const v = totp.verify(pending, body.code);
    if (!v.ok || v.step <= store.getTotpLastStep(me.id)) {
      return json(res, 400, { error: '验证码不正确或已过期' });
    }
    const recoveryCodes = totp.generateRecoveryCodes();
    store.enableTotp(me.id, recoveryCodes.map((c) => totp.hashRecoveryCode(c)), v.step);
    store.audit({ action: '2fa-enable', ip: clientIp(req), user: me.username });
    return json(res, 200, { ok: true, recoveryCodes });
  }

  // /2fa/recovery-codes：重置恢复码（当前密码 + 动态码或未用恢复码；旧恢复码立即作废）
  if (p === '/2fa/recovery-codes') {
    if (!me.totpSecretEnc) return json(res, 400, { error: '两步验证未启用' });
    const pwOk = await verifyPasswordAsync(String(body.password || ''), me.passSalt, me.passHash, me.passN);
    if (!pwOk) return json(res, 400, { error: '密码或验证码不正确' });
    const code = String(body.code || '').trim();
    let ok = false;
    const secret = store.getTotpSecret(me.id);
    if (secret && code) {
      const v = totp.verify(secret, code);
      if (v.ok && v.step > store.getTotpLastStep(me.id)) {
        store.setTotpLastStep(me.id, v.step);
        ok = true;
      }
    }
    if (!ok && code) ok = store.consumeRecoveryCode(me.id, code);
    if (!ok) return json(res, 400, { error: '密码或验证码不正确' });
    const recoveryCodes = totp.generateRecoveryCodes();
    store.replaceTotpRecovery(me.id, recoveryCodes.map((c) => totp.hashRecoveryCode(c)));
    store.audit({ action: '2fa-recovery-regenerate', ip: clientIp(req), user: me.username });
    return json(res, 200, { ok: true, recoveryCodes });
  }

  // /2fa/disable：当前密码 + 动态码（不可重放）或未使用的恢复码
  if (!me.totpSecretEnc) return json(res, 400, { error: '两步验证未启用' });
  const oldOk = await verifyPasswordAsync(String(body.password || ''), me.passSalt, me.passHash, me.passN);
  if (!oldOk) return json(res, 400, { error: '密码或验证码不正确' });
  const code = String(body.code || '').trim();
  let ok = false;
  const secret = store.getTotpSecret(me.id);
  if (secret && code) {
    const v = totp.verify(secret, code);
    if (v.ok && v.step > store.getTotpLastStep(me.id)) {
      store.setTotpLastStep(me.id, v.step);
      ok = true;
    }
  }
  if (!ok && code) ok = store.consumeRecoveryCode(me.id, code);
  if (!ok) return json(res, 400, { error: '密码或验证码不正确' });
  store.disableTotp(me.id);
  store.audit({ action: '2fa-disable', ip: clientIp(req), user: me.username });
  return json(res, 200, { ok: true });
}

module.exports = { handle };
