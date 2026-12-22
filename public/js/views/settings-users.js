/* Cloudflare Console — 设置视图：用户管理与操作审计（从 settings.js 拆出）
 * 独立模块导出 HTML 片段与行为绑定；由 settings.js 按原顺序调用。
 */
'use strict';
import {
  api, askScope, askText, askZones, auditLabel, auditSummary, confirmDanger, emptyState, errorBox, esc, fmtTime, loadingState, openDialog, state, toast,
} from '../core.js';
import { AREA_OPTIONS } from '../write-guard.js';

export function usersHtml(adminReady) {
  return `
    ${adminReady ? `<div class="card">
      <div class="toolbar">
        <h2 style="margin:0">用户与角色</h2>
        <span class="dim">管理员可读写，只读账户只能查询</span>
      </div>
      <div id="users-box">${loadingState()}</div>
      <div class="subsection">
        <h2>新增用户</h2>
        <div class="inline-form">
          <div><label>用户名</label><input id="nu-name" autocomplete="off" placeholder="3-32 位字母数字" /></div>
          <div><label>初始密码</label><input id="nu-pass" type="password" autocomplete="new-password" /></div>
          <div><label>角色</label>
            <select id="nu-role"><option value="viewer">只读（viewer）</option><option value="editor">可写（editor，按区域）</option><option value="admin">管理员（admin）</option></select></div>
          <div style="flex:0"><button class="btn primary" id="nu-add">创建</button></div>
        </div>
        <div id="nu-areas" style="display:none;margin-top:8px">
          <label style="display:block;margin-bottom:4px">可写区域（editor 只能在这些范围内写）</label>
          ${AREA_OPTIONS.map(([k, label]) => `<label class="scope-all-label"><input type="checkbox" data-nu-area="${k}" ${['dns', 'cache', 'workers'].includes(k) ? 'checked' : ''} /> ${esc(label)}</label>`).join('')}
        </div>
        <div class="hint" style="margin-top:6px">
          新用户首次登录会被要求修改密码；密码至少 10 位且同时包含字母与数字。
        </div>
      </div>
    </div>` : ''}
`;
}

export function auditHtml(adminReady) {
  return `
    ${adminReady ? `<div class="card">
      <div class="toolbar"><h2 style="margin:0">操作审计</h2>
        <a class="btn small" href="#/audit" style="margin-left:auto">检索 / 导出</a>
        <button class="btn small" id="audit-refresh">刷新</button></div>
      <div id="audit-box">${loadingState()}</div>
    </div>` : ''}
`;
}

export function bindAudit(adminReady, audit) {
  if (adminReady) {
    const auditBox = document.getElementById('audit-box');
    const loadAudit = async () => {
      auditBox.innerHTML = loadingState();
      try {
        const r = await api('/audit?limit=20');
        const list = r.entries || [];
        auditBox.innerHTML = list.length ? `<div class="table-wrap"><table>
        <thead><tr><th>时间</th><th>动作</th><th>摘要</th><th>结果</th><th>来源 IP</th></tr></thead>
        <tbody>${list.map((e) => `<tr>
          <td class="mono dim">${fmtTime(e.ts)}</td>
          <td><span class="badge info">${esc(auditLabel(e.action))}</span></td>
          <td class="dim">${esc(auditSummary(e) || e.accId || '-')}</td>
          <td>${e.ok === false || (e.status && e.status >= 400) ? '<span class="badge no">失败</span>' : '<span class="badge ok">成功</span>'}</td>
          <td class="mono dim">${esc(e.ip || '-')}</td>
        </tr>`).join('')}</tbody></table></div>
        <div class="hint" style="margin-top:8px">仅显示最近 20 条；完整检索与导出见 <a href="#/audit">审计日志</a>。</div>`
          : emptyState('暂无审计记录', '账户变更、缓存清除、Worker 部署等写操作会记录在此。');
      } catch (e) { auditBox.innerHTML = errorBox(e); }
    };
    loadAudit();
    document.getElementById('audit-refresh').onclick = loadAudit;
    audit.reload = loadAudit;
  }
}

export function bindUsers(adminReady, audit) {
  if (adminReady) {
    const usersBox = document.getElementById('users-box');

    const loadUsers = async () => {
      usersBox.innerHTML = loadingState();
      try {
        const r = await api('/users');
        const list = r.users || [];
        usersBox.innerHTML = `<div class="table-wrap"><table>
          <thead><tr><th>用户名</th><th style="width:84px">角色</th><th style="width:84px">状态</th>
            <th style="width:126px">凭据范围</th><th style="width:126px">域名范围</th>
            <th style="width:160px">最近登录</th><th class="col-actions wrap">操作</th></tr></thead>
          <tbody>${list.map((u) => {
            const self = u.username === state.username;
            const dis = self ? 'disabled' : '';
            const scopeText = u.role === 'admin'
              ? '<span class="dim">全部（管理员）</span>'
              : (u.scope.all ? '全部凭据' : `<b>${u.scope.accountIds.length}</b> 个凭据`);
            const zoneText = u.role === 'admin'
              ? '<span class="dim">全部（管理员）</span>'
              : (u.scope.zoneMode === 'list'
                ? (() => {
                  const nIds = u.scope.zoneIds.length;
                  const nPat = (u.scope.zonePatterns || []).length;
                  const bits = [];
                  if (nIds) bits.push(`<b>${nIds}</b> 个域名`);
                  if (nPat) bits.push(`<b>${nPat}</b> 条通配`);
                  // 两者都为空就是「零可见」，必须说清楚，不能只显示一个 0
                  return bits.length
                    ? bits.join(' + ')
                    : '<span class="badge no">零可见</span>';
                })()
                : '全部域名');
            return `<tr>
              <td class="mono">${esc(u.username)}${self ? ' <span class="dim">(我)</span>' : ''}</td>
              <td><span class="role-chip ${esc(u.role)}">${u.role === 'admin' ? '管理员' : (u.role === 'editor' ? '可写' : '只读')}</span>
                  ${u.role === 'editor' ? `<div class="dim" style="font-size:11px">${esc((u.scope.writeAreas || []).join(' / ') || '未授权任何区域')}</div>` : ''}</td>
              <td>${u.disabled ? '<span class="badge no">已禁用</span>' : '<span class="badge ok">正常</span>'}</td>
              <td>${scopeText}</td>
              <td>${zoneText}</td>
              <td class="mono dim">${fmtTime(u.lastLoginAt)}</td>
              <td class="col-actions wrap">
                <button class="btn small" data-u-pw="${esc(u.id)}" data-u-name="${esc(u.username)}">重置密码</button>
                <button class="btn small" data-u-scope="${esc(u.id)}" ${u.role === 'admin' ? 'disabled title="管理员始终拥有全部凭据"' : ''}>凭据范围</button>
                <button class="btn small" data-u-zone="${esc(u.id)}" ${u.role === 'admin' ? 'disabled title="管理员始终拥有全部域名"' : ''}>域名范围</button>
                <select class="role-select" data-u-role="${esc(u.id)}" data-u-cur="${esc(u.role)}"
                  data-u-name="${esc(u.username)}" ${dis} style="max-width:112px"
                  title="${self ? '不能修改自己的角色' : '选择新角色，变更立即生效'}">
                  <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理员</option>
                  <option value="editor" ${u.role === 'editor' ? 'selected' : ''}>可写</option>
                  <option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>只读</option>
                </select>
                ${u.role === 'editor' ? `<button class="btn small" data-u-areas="${esc(u.id)}">写区域</button>` : ''}
                <button class="btn small" data-u-dis="${esc(u.id)}" data-u-on="${u.disabled ? '0' : '1'}" ${dis}>${u.disabled ? '启用' : '禁用'}</button>
                <button class="btn small danger" data-u-del="${esc(u.id)}" data-u-name="${esc(u.username)}" ${dis}>删除</button>
              </td>
            </tr>`;
          }).join('')}</tbody></table></div>
          <div class="hint" style="margin-top:8px">禁用或改密会立即使该用户的会话失效。系统始终要求至少保留一个启用的管理员。</div>`;

        usersBox.querySelectorAll('[data-u-pw]').forEach((b) => b.onclick = async () => {
          const pw = await askText({
            title: `重置 ${b.dataset.uName} 的密码`,
            label: '新密码（至少 10 位，含字母与数字）',
            type: 'password', confirmLabel: '重置',
          });
          if (!pw) return;
          try {
            await api(`/users/${b.dataset.uPw}`, { method: 'PUT', body: JSON.stringify({ password: pw }) });
            toast('密码已重置，该用户需重新登录'); loadUsers(); audit.reload();
          } catch (e) { toast(e.message, true); }
        });

        usersBox.querySelectorAll('[data-u-scope]').forEach((b) => b.onclick = async () => {
          const u = list.find((x) => x.id === b.dataset.uScope);
          if (!u) return;
          const pick = await askScope({
            title: `凭据范围 · ${u.username}`,
            accounts: state.accounts,
            scope: u.scope,
          });
          if (!pick) return;
          try {
            await api(`/users/${u.id}`, { method: 'PUT', body: JSON.stringify(pick) });
            toast('凭据范围已更新'); loadUsers(); audit.reload();
          } catch (e) { toast(e.message, true); }
        });

        // 域名范围：只发 zoneMode/zoneIds/zonePatterns，服务端在当前 scope 上增量合并
        usersBox.querySelectorAll('[data-u-zone]').forEach((b) => b.onclick = async () => {
          const u = list.find((x) => x.id === b.dataset.uZone);
          if (!u) return;
          const accs = u.scope.all
            ? state.accounts
            : state.accounts.filter((a) => u.scope.accountIds.includes(a.id));
          if (!accs.length) return toast('该用户没有可用的凭据，请先设置凭据范围', true);
          const pick = await askZones({
            title: `域名范围 · ${u.username}`,
            accounts: accs,
            zoneMode: u.scope.zoneMode,
            zoneIds: u.scope.zoneIds,
            zonePatterns: u.scope.zonePatterns,
          });
          if (!pick) return;
          try {
            await api(`/users/${u.id}`, { method: 'PUT', body: JSON.stringify(pick) });
            if (pick.zoneMode !== 'list') toast('域名范围已放开为全部域名');
            else {
              const bits = [];
              if (pick.zoneIds.length) bits.push(`${pick.zoneIds.length} 个域名`);
              if (pick.zonePatterns.length) bits.push(`${pick.zonePatterns.length} 条通配`);
              toast(bits.length ? `域名范围已限制为 ${bits.join(' + ')}` : '域名范围已清空（该用户将看不到任何域名）');
            }
            loadUsers(); audit.reload();
          } catch (e) { toast(e.message, true); }
        });

        // 三选一：管理员 / 可写 / 只读。
        // 旧实现是"轮换按钮"：文案写"降为只读"却发 editor，文案与结果不一致，且点一下直接生效。
        // 现在按目标角色提交，变更前必须先确认，取消则把下拉恢复成原值。
        const ROLE_LABEL = { admin: '管理员', editor: '可写', viewer: '只读' };
        usersBox.querySelectorAll('select[data-u-role]').forEach((sel) => {
          sel.onchange = async () => {
            const cur = sel.dataset.uCur;
            const next = sel.value;
            if (next === cur) return;
            const ok = await confirmDanger({
              title: '变更用户角色',
              message: `用户 <b>${esc(sel.dataset.uName)}</b> 的角色将从 <b>${ROLE_LABEL[cur] || cur}</b> `
                + `改为 <b>${ROLE_LABEL[next] || next}</b>，立即生效。`,
              confirmLabel: '确认变更',
            });
            if (!ok) { sel.value = cur; return; }
            sel.disabled = true;
            try {
              await api(`/users/${sel.dataset.uRole}`, { method: 'PUT', body: JSON.stringify({ role: next }) });
              toast(`角色已改为 ${ROLE_LABEL[next] || next}`); loadUsers(); audit.reload();
            } catch (e) { toast(e.message, true); sel.value = cur; sel.disabled = false; }
          };
        });

        // 「写区域」：只对 editor 有意义，用弹窗勾选（服务端认 dns/cache/workers/kv/r2/d1/pages）
        usersBox.querySelectorAll('[data-u-areas]').forEach((b) => b.onclick = () => {
          const u = list.find((x) => x.id === b.dataset.uAreas);
          const cur = (u && u.scope && u.scope.writeAreas) || [];
          const areas = AREA_OPTIONS;
          openDialog({
            title: `写区域 · ${u ? u.username : ''}`,
            body: `<p class="hint">只勾选需要的范围。未列出的操作（凭据、用户、告警、备份、R2 密钥…）对 editor 一律拒绝。</p>
              ${areas.map(([k, label]) => `<label class="scope-all-label" style="display:block;margin:6px 0">
                <input type="checkbox" data-area="${k}" ${cur.includes(k) ? 'checked' : ''} /> ${label}</label>`).join('')}
              <div id="area-msg" style="margin-top:10px"></div>`,
            onMount: ({ body, close }) => {
              const btn = document.createElement('button');
              btn.className = 'btn primary';
              btn.textContent = '保存';
              btn.style.marginTop = '12px';
              btn.onclick = async () => {
                const picked = [...body.querySelectorAll('[data-area]')]
                  .filter((x) => x.checked).map((x) => x.dataset.area);
                try {
                  await api(`/users/${u.id}`, { method: 'PUT', body: JSON.stringify({ writeAreas: picked }) });
                  toast('写区域已更新');
                  close();
                  loadUsers();
                } catch (e) {
                  document.getElementById('area-msg').innerHTML = errorBox(e);
                }
              };
              body.appendChild(btn);
            },
          });
        });

        usersBox.querySelectorAll('[data-u-dis]').forEach((b) => b.onclick = async () => {
          const disable = b.dataset.uOn === '1';
          try {
            await api(`/users/${b.dataset.uDis}`, {
              method: 'PUT', body: JSON.stringify({ disabled: disable }),
            });
            toast(disable ? '用户已禁用并踢下线' : '用户已启用'); loadUsers(); audit.reload();
          } catch (e) { toast(e.message, true); }
        });

        usersBox.querySelectorAll('[data-u-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '删除用户',
            message: `删除用户 <b>${esc(b.dataset.uName)}</b>？其会话会立即失效，操作不可恢复。`,
            requireText: b.dataset.uName,
          });
          if (!ok) return;
          try {
            await api(`/users/${b.dataset.uDel}`, { method: 'DELETE' });
            toast('用户已删除'); loadUsers(); audit.reload();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        usersBox.innerHTML = errorBox(e);
      }
    };

    const nuRole = document.getElementById('nu-role');
    nuRole.onchange = () => {
      document.getElementById('nu-areas').style.display = nuRole.value === 'editor' ? '' : 'none';
    };

    document.getElementById('nu-add').onclick = async () => {
      const username = document.getElementById('nu-name').value.trim();
      const password = document.getElementById('nu-pass').value;
      const role = document.getElementById('nu-role').value;
      if (!username || !password) return toast('用户名与初始密码均不能为空', true);
      try {
        await api('/users', {
          method: 'POST', body: JSON.stringify({
            username, password, role,
            ...(role === 'editor'
              ? { scope: { writeAreas: [...document.querySelectorAll('[data-nu-area]')].filter((x) => x.checked).map((x) => x.dataset.nuArea) } }
              : {}),
          }),
        });
        toast(`用户 ${username} 已创建`);
        document.getElementById('nu-name').value = '';
        document.getElementById('nu-pass').value = '';
        loadUsers(); audit.reload();
      } catch (e) { toast(e.message, true); }
    };

    loadUsers();
  }
}
