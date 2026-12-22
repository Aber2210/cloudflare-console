/* Cloudflare Console — 视图：设置（壳：改密/会话 + 组合各管理卡片片段）
 * 管理卡片拆到 settings-users.js / settings-backup.js，保持原渲染与绑定顺序。
 */
'use strict';
import {
  api, errorBox, esc, hardLogout, isAdmin, pickAccount, rerender, state, toast, versionShort,
} from '../core.js';
import { layout } from '../shell.js';
import { usersHtml, auditHtml, bindAudit, bindUsers } from './settings-users.js';
import { logforwardHtml, backupHtml, autobackupHtml, bindBackup } from './settings-backup.js';
import { totpHtml, bindTotp } from './settings-totp.js';


// ==================== 视图：设置 ====================
export async function viewSettings(ctx) {
  // 用户管理里的每个写操作都会顺带刷新审计列表，用一个小对象跨块传递
  const audit = { reload: () => {} };
  // R2-1：首登未改密时，服务端只放行 /me、/password、/logout，其余一律 409。
  // 管理员区块（用户/审计/日志外发/备份/自动备份）如果照常渲染，每个区块都会拿到
  // 一个 409，于是首屏是"4 个红框 + 8 条重复 toast"，而用户唯一要做的事只是改密码。
  // 所以这时**不渲染**它们（自然也不会发请求），只留「修改管理密码」与「会话」。
  const adminReady = isAdmin() && !state.mustChangePassword;

  // 备份口令规则（手动导出与自动备份共用，服务端同一套）
  const checkBackupPass = (p, p2, needConfirm) => {
    if (!p) return '请填写备份口令';
    if (p.length < 10) return '备份口令至少 10 位';
    if (/^\d+$/.test(p)) return '备份口令不能是纯数字';
    if (needConfirm && p !== p2) return '两次输入的口令不一致';
    return null;
  };
  layout('#/settings', `
    ${state.mustChangePassword ? '<div class="banner warn" id="must-change-banner" style="margin-bottom:16px">当前使用的是初始密码，请立即修改后再使用其他功能。</div>' : ''}
    <div class="grid c2">
      <div class="card">
        <h2>修改管理密码</h2>
        <label>当前密码</label><input id="pw-old" type="password" autocomplete="current-password" />
        <label>新密码</label><input id="pw-new" type="password" autocomplete="new-password" />
        <label>确认新密码</label><input id="pw-new2" type="password" autocomplete="new-password" />
        <div class="hint" style="margin-top:8px">至少 10 位，需含字母与数字，不得包含用户名或为常见弱口令。修改后所有已登录会话立即失效。</div>
        <button class="btn primary rw-ok" id="pw-save" style="margin-top:14px">保存</button>
        <div id="pw-msg" style="margin-top:10px"></div>
      </div>
      <div class="card">
        <h2>会话</h2>
        <p class="hint">会话有效期 12 小时。退出登录会使所有已签发的令牌立即失效。</p>
        <button class="btn" id="logout-all">退出所有会话</button>
        <div class="section-title" style="margin-top:22px">系统信息</div>
        <div class="kv-line"><span>版本</span><b>${esc(versionShort())}</b></div>
        <div class="kv-line"><span>当前用户</span><b>${esc(state.username || '-')} · ${state.role === 'admin' ? '管理员' : (state.role === 'editor' ? '可写（限定区域）' : '只读')}</b></div>
        <div class="kv-line"><span>凭据数量</span><b>${state.accounts.length}</b></div>
        <div class="kv-line"><span>当前账户</span><b class="mono">${esc(pickAccount()?.cfAccountId || '未绑定')}</b></div>
      </div>
    </div>
    ${isAdmin() && !adminReady ? `<div class="card" style="margin-top:16px" id="admin-locked-note">
      <h2>改密完成后可管理用户 / 审计 / 备份</h2>
      <p class="hint" style="margin:8px 0 0">
        当前使用的是初始密码，服务端在改密之前会拒绝其余功能（用户与角色、操作审计、日志外发、
        备份与恢复、自动备份）。这些区块暂时不加载，也就不会出现一屏"操作失败"。
        改密成功后本页会自动刷新并一次性载入它们，不需要手动刷新。
      </p>
    </div>` : ''}
    ${totpHtml()}
    ${logforwardHtml(adminReady)}
    ${usersHtml(adminReady)}
    ${auditHtml(adminReady)}
    ${backupHtml(adminReady)}
    ${autobackupHtml(adminReady)}`, ctx.e);

  bindAudit(adminReady, audit);
  bindBackup(adminReady, checkBackupPass);
  bindUsers(adminReady, audit);
  bindTotp();

  document.getElementById('logout-all').onclick = async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* ignore */ }
    hardLogout('已退出所有会话');
  };

  document.getElementById('pw-save').onclick = async () => {
    const oldP = document.getElementById('pw-old').value;
    const n1 = document.getElementById('pw-new').value;
    const n2 = document.getElementById('pw-new2').value;
    const msg = document.getElementById('pw-msg');
    if (n1 !== n2) { msg.innerHTML = '<div class="error-box">两次输入的新密码不一致</div>'; return; }
    const btn = document.getElementById('pw-save');
    btn.disabled = true;
    try {
      const r = await api('/password', {
        method: 'POST',
        body: JSON.stringify({ oldPassword: oldP, newPassword: n1 }),
      });
      state.token = r.token;
      state.mustChangePassword = false;
      localStorage.setItem('cf_token', r.token);
      // 服务端已轮换会话版本并清掉标记：横幅必须同步消失，否则"改完还在催你改"
      const banner = document.getElementById('must-change-banner');
      if (banner) banner.remove();
      document.getElementById('pw-old').value = '';
      document.getElementById('pw-new').value = '';
      document.getElementById('pw-new2').value = '';
      // R2-1：改密后必须**重跑整个视图**，而不是只刷审计列表。
      // 旧实现只做 audit.reload()，于是 #users-box 里还挂着"请先修改初始密码"——
      // 而这句话在改密后已经是假的，用户会以为"改密没成功 / 系统坏了"，
      // 顶栏的凭据选择器也停在"暂无凭据"（loadAccounts 在 mustChangePassword 时早退）。
      // 用 rerender() 而不是 location.reload()：不丢 toast，UI 测试也能直接断言 DOM。
      toast('密码已修改，其他会话已全部失效。');
      rerender();
      return;
    } catch (e) {
      msg.innerHTML = errorBox(e);
    }
    btn.disabled = false;
  };
}

