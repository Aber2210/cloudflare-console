/* Cloudflare Console — 视图：凭据（Token / Cloudflare 账户绑定）
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state,
  esc,
  fmtTime,
  toast,
  api,
  askText,
  askCfAccount,
  loadAccounts,
  emptyState,
  loadingState,
  errorBox,
  confirmDanger,
} from '../core.js';
import { layout, refreshAccountPicker } from '../shell.js';

// ==================== 视图：凭据 ====================
async function viewAccounts(ctx) {
  layout('#/accounts', `
    <div class="card">
      <h2>添加凭据</h2>
      <p class="hint">在 Cloudflare 后台「My Profile → API Tokens」创建 Token，建议按最小权限授予（见下方清单）。</p>
      <div class="inline-form">
        <div><label>备注名称</label><input id="acc-name" placeholder="例如：主账户" maxlength="64" /></div>
        <div style="flex:2"><label>API Token</label><input id="acc-token" type="password" placeholder="粘贴 Token" autocomplete="off" /></div>
        <div style="flex:0"><button class="btn primary" id="acc-add">添加并验证</button></div>
      </div>
      <div id="acc-msg" style="margin-top:12px"></div>
    </div>
    <div class="card"><h2>已保存凭据</h2><div id="acc-list">${loadingState()}</div></div>
    <div class="card">
      <h2>推荐 Token 权限</h2>
      <pre class="code">Zone    · Zone: Read / Edit
Zone    · DNS: Edit
Zone    · Cache Purge: Purge
Zone    · SSL and Certificates: Edit
Zone    · Zone Settings: Read / Edit
Zone    · Zone WAF: Edit
Account · Workers Scripts: Edit
Account · Workers KV Storage: Edit
Account · Workers R2 Storage: Edit
Account · D1: Edit
Account · Cloudflare Pages: Edit
Account · Account Settings: Read（用于自动识别 Account ID）</pre>
    </div>`);

  const listEl = document.getElementById('acc-list');

  const renderList = () => {
    if (!state.accounts.length) {
      listEl.innerHTML = emptyState('暂无凭据', '添加第一个 API Token 后即可管理域名与服务。');
      return;
    }
    listEl.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>名称</th><th>Cloudflare 账户</th><th>状态</th><th>添加时间</th><th class="col-actions">操作</th></tr></thead>
      <tbody>${state.accounts.map((a) => `<tr>
        <td>${esc(a.name)}<div class="dim mono" style="font-size:11.5px">${esc(a.email || '')}</div></td>
        <td class="mono">${a.cfAccountId ? esc(a.cfAccountId) : '<span class="badge warn">未绑定</span>'}
          ${a.cfAccountName ? `<div class="dim">${esc(a.cfAccountName)}</div>` : ''}</td>
        <td>${a.verified ? '<span class="badge ok">已验证</span>' : '<span class="badge no">未验证</span>'}</td>
        <td class="mono dim">${fmtTime(a.createdAt)}</td>
        <td class="col-actions">
          <button class="btn small" data-act="verify" data-id="${a.id}">验证/同步</button>
          <button class="btn small" data-act="cfacc" data-id="${a.id}">切换账户</button>
          <button class="btn small" data-act="token" data-id="${a.id}">换 Token</button>
          <button class="btn small" data-act="rename" data-id="${a.id}">改名</button>
          <button class="btn small danger" data-act="del" data-id="${a.id}">删除</button>
        </td>
      </tr>`).join('')}</tbody></table></div>`;
    bindActions();
  };

  const bindActions = () => {
    listEl.querySelectorAll('[data-act]').forEach((btn) => {
      const id = btn.dataset.id;
      const acc = state.accounts.find((a) => a.id === id);
      btn.onclick = async () => {
        try {
          if (btn.dataset.act === 'verify') {
            btn.disabled = true;
            const r = await api(`/accounts/${id}/verify`, { method: 'POST' });
            await loadAccounts(); renderList(); refreshAccountPicker();
            toast(r.verified ? `验证通过（Token 状态: ${r.status}）` : `Token 状态异常: ${r.status}`, !r.verified);
          } else if (btn.dataset.act === 'cfacc') {
            const r = await api(`/accounts/${id}/cfaccounts`);
            const list = r.cfAccounts || [];
            if (!list.length) return toast('该 Token 无法读取账户列表（缺少 Account Settings:Read 权限）', true);
            if (list.length === 1) return toast(`该 Token 仅关联 1 个账户：${list[0].name}`);
            const chosen = await askCfAccount(list, acc.cfAccountId);
            if (!chosen) return;
            await api(`/accounts/${id}`, {
              method: 'PUT',
              body: JSON.stringify({ cfAccountId: chosen.id, cfAccountName: chosen.name }),
            });
            await loadAccounts(); renderList(); refreshAccountPicker();
            toast(`已切换到 ${chosen.name}`);
          } else if (btn.dataset.act === 'token') {
            // 掩码输入：prompt 明文回显 Token，旁观/录屏可直接看到
            const token = await askText({
              title: '更新 API Token',
              label: '新的 API Token（保存后仅以密文落盘）',
              type: 'password',
              confirmLabel: '更新并验证',
            });
            if (!token) return;
            const r = await api(`/accounts/${id}/token`, { method: 'PUT', body: JSON.stringify({ token }) });
            await loadAccounts(); renderList(); refreshAccountPicker();
            toast(r.verified ? 'Token 已更新并验证通过' : `Token 已更新，但验证失败: ${r.verifyError || ''}`, !r.verified);
          } else if (btn.dataset.act === 'rename') {
            const name = await askText({
              title: `重命名凭据 · ${acc.name}`, label: '新名称', value: acc.name, confirmLabel: '保存',
            });
            if (!name || !name.trim()) return;
            await api(`/accounts/${id}`, { method: 'PUT', body: JSON.stringify({ name: name.trim() }) });
            await loadAccounts(); renderList(); refreshAccountPicker();
            toast('已更新');
          } else if (btn.dataset.act === 'del') {
            const ok = await confirmDanger({
              title: '删除凭据',
              message: `将删除 <b>${esc(acc.name)}</b> 及其保存的 Token。该操作不会影响 Cloudflare 账户本身。`,
              requireText: acc.name,
            });
            if (!ok) return;
            await api(`/accounts/${id}`, { method: 'DELETE' });
            await loadAccounts(); renderList(); refreshAccountPicker();
            toast('已删除');
          }
        } catch (e) {
          if (e.name !== 'AbortError') toast(e.message, true);
          btn.disabled = false;
        }
      };
    });
  };

  renderList();

  document.getElementById('acc-add').onclick = async () => {
    const name = document.getElementById('acc-name').value.trim();
    const token = document.getElementById('acc-token').value.trim();
    const msg = document.getElementById('acc-msg');
    if (!token) return toast('请输入 API Token', true);
    const btn = document.getElementById('acc-add');
    btn.disabled = true; btn.textContent = '验证中…';
    msg.innerHTML = '';
    try {
      const r = await api('/accounts', { method: 'POST', body: JSON.stringify({ name, token }) });
      await loadAccounts();
      // 顶栏的凭据选择器不会随本页重绘：不刷新就会一直显示"暂无凭据"
      refreshAccountPicker();
      document.getElementById('acc-name').value = '';
      document.getElementById('acc-token').value = '';
      renderList();
      if (r.verifyError) {
        msg.innerHTML = `<div class="banner warn">凭据已保存，但验证未通过：${esc(r.verifyError)}。请检查 Token 是否有效。</div>`;
      } else if (r.needCfAccountChoice && r.cfAccounts?.length > 1) {
        const chosen = await askCfAccount(r.cfAccounts, null);
        if (chosen) {
          await api(`/accounts/${r.account.id}`, {
            method: 'PUT', body: JSON.stringify({ cfAccountId: chosen.id, cfAccountName: chosen.name }),
          });
          await loadAccounts(); renderList(); refreshAccountPicker();
        }
      } else {
        msg.innerHTML = `<div class="banner ok">凭据已添加并验证通过${r.account.cfAccountId ? `，已绑定账户 ${esc(r.account.cfAccountName || r.account.cfAccountId)}` : ''}。</div>`;
      }
    } catch (e) {
      msg.innerHTML = errorBox(e);
    }
    btn.disabled = false; btn.textContent = '添加并验证';
  };
}

export { viewAccounts };
