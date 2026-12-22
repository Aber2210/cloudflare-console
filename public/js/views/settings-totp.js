/* Cloudflare Console — 设置页：两步验证（TOTP）自助卡片
 * 启用：服务端生成待确认密钥 → 界面展示 Base32 密钥与 otpauth URI → 输入 6 位码确认 →
 * 服务端一次性返回恢复码（明文只此一次）；禁用：当前密码 + 动态码/未用恢复码。
 * 所有角色都可以管理自己的 2FA（自助）；管理员重置他人 2FA 的入口在用户管理表里。
 */
'use strict';
import {
  api, errorBox, toast, confirmDanger,
} from '../core.js';

export function totpHtml() {
  return `<div class="card" id="totp-card" style="margin-top:16px">
    <div class="toolbar">
      <h2 style="margin:0">两步验证（TOTP）</h2>
      <span class="badge" id="totp-badge" style="margin-left:auto">读取中…</span>
    </div>
    <p class="hint">使用身份验证器（Google Authenticator、1Password、Microsoft Authenticator 等）生成 6 位动态码。
      启用后登录需要「密码 + 动态码或恢复码」；恢复码只显示一次，请离线保存。</p>
    <div id="totp-off-box" hidden>
      <button class="btn primary" id="totp-start-btn">启用两步验证</button>
    </div>
    <div id="totp-setup-box" hidden>
      <div class="kv-line"><span>密钥（Base32，可手动输入验证器）</span><code class="mono" id="totp-secret" style="word-break:break-all"></code></div>
      <div class="kv-line"><span>otpauth URI</span><code class="mono" id="totp-uri" style="word-break:break-all"></code></div>
      <label style="margin-top:10px">输入验证器当前显示的 6 位验证码以确认启用</label>
      <div class="inline-form" style="margin:8px 0 0">
        <div style="flex:0 0 200px"><input id="totp-confirm-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" /></div>
        <div style="flex:0"><button class="btn primary" id="totp-enable-btn">确认并启用</button></div>
        <div style="flex:0"><button class="btn" id="totp-cancel-btn">取消</button></div>
      </div>
      <div class="hint" style="margin-top:6px">验证码 30 秒刷新一次；同一时间步的验证码只能使用一次。</div>
    </div>
    <div id="totp-recovery-box" hidden>
      <div class="banner warn" style="margin:10px 0">恢复码只显示这一次，请立即离线保存（每个只能使用一次）。丢失验证器且没有恢复码时，需要管理员在用户管理中重置两步验证。</div>
      <pre class="code" id="totp-recovery-codes" style="white-space:pre-wrap"></pre>
      <button class="btn primary" id="totp-recovery-ok" style="margin-top:8px">我已保存恢复码</button>
    </div>
    <div id="totp-on-box" hidden>
      <p class="hint">两步验证已启用<span id="totp-remain"></span>。登录时需要输入验证器动态码或一个未使用的恢复码。</p>
      <label>当前密码</label><input id="totp-disable-pw" type="password" autocomplete="current-password" />
      <label>验证码（6 位动态码或恢复码）</label>
      <input id="totp-disable-code" autocomplete="one-time-code" placeholder="123456 或 XXXX-XXXX-XXXX" />
      <div class="hint" style="margin-top:6px">动态码不能与最近一次使用的时间步相同；如刚登录过，请等下一次 30 秒刷新或改用恢复码。</div>
      <button class="btn danger" id="totp-disable-btn" style="margin-top:10px">禁用两步验证</button>
      <button class="btn" id="totp-regen-btn" style="margin-top:10px;margin-left:8px">重新生成恢复码</button>
    </div>
    <div id="totp-msg" style="margin-top:10px"></div>
  </div>`;
}

export function bindTotp() {
  const $ = (id) => document.getElementById(id);
  const msg = $('totp-msg');
  const show = (id, on) => { const el = $(id); if (el) el.hidden = !on; };
  const say = (html) => { if (msg) msg.innerHTML = html; };
  const state = { enabled: false, remaining: 0 };

  const paint = () => {
    const b = $('totp-badge');
    if (b) {
      b.textContent = state.enabled ? '已启用' : '未启用';
      b.className = `badge ${state.enabled ? 'ok' : ''}`;
    }
    show('totp-off-box', !state.enabled);
    show('totp-on-box', state.enabled);
    show('totp-setup-box', false);
    show('totp-recovery-box', false);
    const rem = $('totp-remain');
    if (rem) rem.textContent = state.enabled ? `（剩余恢复码 ${state.remaining} 个）` : '';
  };

  const refresh = async () => {
    try {
      const me = await api('/me');
      state.enabled = !!me.totpEnabled;
      state.remaining = Number(me.totpRecoveryRemaining) || 0;
    } catch (e) {
      say(errorBox(e));
      state.enabled = false;
      state.remaining = 0;
    }
    paint();
  };

  const startBtn = $('totp-start-btn');
  if (startBtn) startBtn.onclick = async () => {
    say('');
    startBtn.disabled = true;
    try {
      const r = await api('/2fa/setup', { method: 'POST' });
      $('totp-secret').textContent = r.secret || '';
      $('totp-uri').textContent = r.otpauth || '';
      $('totp-confirm-code').value = '';
      const b = $('totp-badge');
      if (b) { b.textContent = '待确认'; b.className = 'badge warn'; }
      show('totp-off-box', false);
      show('totp-setup-box', true);
      const code = $('totp-confirm-code');
      if (code) code.focus();
    } catch (e) {
      say(errorBox(e));
      paint();
    } finally {
      startBtn.disabled = false;
    }
  };

  const cancelBtn = $('totp-cancel-btn');
  if (cancelBtn) cancelBtn.onclick = () => {
    say('');
    paint();
  };

  const enableBtn = $('totp-enable-btn');
  if (enableBtn) enableBtn.onclick = async () => {
    const code = String(($('totp-confirm-code') || {}).value || '').trim();
    if (!/^\d{6}$/.test(code)) {
      say('<div class="banner warn">请输入身份验证器显示的 6 位数字验证码</div>');
      return;
    }
    say('');
    enableBtn.disabled = true;
    enableBtn.textContent = '验证中…';
    try {
      const r = await api('/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) });
      const codes = Array.isArray(r.recoveryCodes) ? r.recoveryCodes : [];
      $('totp-recovery-codes').textContent = codes.join('\n');
      show('totp-setup-box', false);
      show('totp-recovery-box', true);
      state.enabled = true;
      state.remaining = codes.length;
      const b = $('totp-badge');
      if (b) { b.textContent = '已启用'; b.className = 'badge ok'; }
      toast('两步验证已启用，请保存恢复码');
    } catch (e) {
      say(errorBox(e));
    } finally {
      enableBtn.disabled = false;
      enableBtn.textContent = '确认并启用';
    }
  };

  const recoveryOk = $('totp-recovery-ok');
  if (recoveryOk) recoveryOk.onclick = () => {
    say('');
    paint();
  };

  const disableBtn = $('totp-disable-btn');
  if (disableBtn) disableBtn.onclick = async () => {
    const pw = String(($('totp-disable-pw') || {}).value || '');
    const code = String(($('totp-disable-code') || {}).value || '').trim();
    say('');
    if (!pw) { say('<div class="banner warn">请填写当前密码</div>'); return; }
    if (!code) { say('<div class="banner warn">请填写动态码或恢复码</div>'); return; }
    const ok = await confirmDanger({
      title: '禁用两步验证',
      message: '禁用后登录只需要密码，恢复码同时全部失效。请确认你仍能妥善保管账号密码。',
      confirmLabel: '禁用两步验证',
    });
    if (!ok) return;
    disableBtn.disabled = true;
    try {
      await api('/2fa/disable', { method: 'POST', body: JSON.stringify({ password: pw, code }) });
      $('totp-disable-pw').value = '';
      $('totp-disable-code').value = '';
      state.enabled = false;
      state.remaining = 0;
      paint();
      toast('两步验证已禁用');
    } catch (e) {
      say(errorBox(e));
      disableBtn.disabled = false;
    }
  };

  const regenBtn = $('totp-regen-btn');
  if (regenBtn) regenBtn.onclick = async () => {
    const pw = String(($('totp-disable-pw') || {}).value || '');
    const code = String(($('totp-disable-code') || {}).value || '').trim();
    say('');
    if (!pw) { say('<div class="banner warn">请填写当前密码</div>'); return; }
    if (!code) { say('<div class="banner warn">请填写动态码或恢复码</div>'); return; }
    const ok = await confirmDanger({
      title: '重新生成恢复码',
      message: '将立即作废当前所有未使用的恢复码，并一次性显示 8 个新恢复码；旧恢复码不能再用。',
      confirmLabel: '重新生成',
    });
    if (!ok) return;
    regenBtn.disabled = true;
    try {
      const r = await api('/2fa/recovery-codes', { method: 'POST', body: JSON.stringify({ password: pw, code }) });
      const codes = Array.isArray(r.recoveryCodes) ? r.recoveryCodes : [];
      $('totp-recovery-codes').textContent = codes.join('\n');
      $('totp-disable-pw').value = '';
      $('totp-disable-code').value = '';
      state.remaining = codes.length;
      $('totp-remain').textContent = `（剩余恢复码 ${codes.length} 个）`;
      show('totp-on-box', false);
      show('totp-recovery-box', true);
      toast('恢复码已重新生成，请保存新恢复码');
    } catch (e) {
      say(errorBox(e));
    } finally {
      regenBtn.disabled = false;
    }
  };

  refresh();
}
