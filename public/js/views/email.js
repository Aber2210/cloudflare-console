/* Cloudflare Console — 视图：Email 路由
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state, esc, toast, cf, pickAccount, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

// ==================== 视图：Email 路由 ====================
async function viewEmail(ctx) {
  layout('#/email', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="email"'), ctx.e);
      bindRetry('#/email');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', 'Email Routing 作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">域名</label>
          <select id="e-zone" style="max-width:240px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
          <span id="e-status"></span>
        </div>
        ${zonePickerHint(truncated)}
        <div id="e-body">${loadingState()}</div>
      </div>`, ctx.e);

    const body = document.getElementById('e-body');

    let editingRule = null;   // 正在编辑的转发规则；null = 新建

    const load = async () => {
      const zid = document.getElementById('e-zone').value;
      const zoneName = (zones.find((z) => z.id === zid) || {}).name || zid;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      body.innerHTML = loadingState();
      const statusEl = document.getElementById('e-status');
      try {
        let routing = null, routingError = null;
        try {
          routing = (await cf('GET', `/zones/${zid}/email/routing`)).result;
        } catch (e) { routingError = e.message; }

        // 「读不到」不等于「没启用」：把两者混在一起会让缺权限的用户去点一个必然再失败的按钮，
        // 还会以为是自己没开功能。读失败时只给错误横幅 + 重试 + 权限指引，不渲染启用按钮。
        if (routingError) {
          statusEl.innerHTML = '<span class="badge no">读取失败</span>';
          body.innerHTML = `<div class="error-box">
              <strong>无法读取 Email Routing 状态</strong>
              <div>${esc(routingError)}</div>
              <div class="hint" style="margin-top:8px">
                请检查该凭据的 Token 是否具备 <b>Email Routing</b> 权限（Zone → Email Routing → Read/Edit）。
                权限不足时启用操作也一定会失败。
              </div>
              <button class="btn small" id="e-retry" style="margin-top:10px">重试</button>
            </div>`;
          document.getElementById('e-retry').onclick = () => load();
          return;
        }

        const enabled = routing && (routing.enabled === true || routing.status === 'ready' || routing.status === 'enabled');
        statusEl.innerHTML = (enabled ? '<span class="badge ok">已启用</span>' : '')
          + (enabled ? ' <button class="btn small" id="e-disable">停用</button>' : '')
          + (enabled ? ''
            : (routing ? `<span class="badge warn">${esc(routing.status || '未启用')}</span>`
              : '<span class="badge no">不可用</span>'));
        const disBtn = document.getElementById('e-disable');
        if (disBtn) disBtn.onclick = async () => {
          const ok = await confirmDanger({
            title: '停用 Email Routing',
            message: `停用后发往 <b>${esc(zoneName)}</b> 的邮件将不再按规则转发（Cloudflare 会移除相关 MX 记录）。`,
            confirmLabel: '停用',
          });
          if (!ok) return;
          try {
            await cf('POST', `/zones/${zid}/email/routing/disable`, {});
            toast('Email Routing 已停用');
            load();
          } catch (e) { toast(e.message, true); }
        };

        if (!enabled) {
          body.innerHTML = `<div class="banner warn" style="margin-bottom:14px">
              该域名尚未启用 Email Routing。启用后 Cloudflare 会自动写入所需的 MX / SPF 记录。
            </div>
            <button class="btn primary" id="e-enable">启用 Email Routing</button>`;
          const btn = document.getElementById('e-enable');
          if (btn) btn.onclick = async () => {
            btn.disabled = true; btn.textContent = '启用中…';
            try {
              await cf('POST', `/zones/${zid}/email/routing/enable`, {});
              toast('Email Routing 已启用');
              load();
            } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = '启用 Email Routing'; }
          };
          return;
        }

        const [rulesRes, addrRes, catchAllRes] = await Promise.all([
          cf('GET', `/zones/${zid}/email/routing/rules`).catch(() => ({ result: [] })),
          cf('GET', `/accounts/${pickAccount().cfAccountId}/email/routing/addresses`).catch(() => ({ result: [] })),
          cf('GET', `/zones/${zid}/email/routing/rules/catch_all`).catch(() => ({ result: null })),
        ]);
        const rules = Array.isArray(rulesRes.result) ? rulesRes.result : [];
        const addrs = Array.isArray(addrRes.result) ? addrRes.result : [];
        const catchAll = catchAllRes.result;
        const rulesById = new Map(rules.map((r) => [r.id, r]));

        // 启用兜底规则时必须沿用规则里已有的转发目标：旧实现每次都改写成"账户里第一个已验证地址"，
        // 于是 ops@ 在「停用 → 启用」一次之后就变成了 admin@，全程没有任何提示。
        const catchAllForward = ((catchAll && catchAll.actions) || []).find((a) => a.type === 'forward');
        const catchAllTargets = [].concat((catchAllForward && catchAllForward.value) || [])
          .filter((v) => typeof v === 'string' && v.includes('@'));
        const catchAllTarget = catchAllTargets[0] || (addrs.find((a) => a.verified) || {}).email || '';
        const catchAllLabel = catchAll && catchAll.enabled
          ? '停用'
          : `启用并转发${catchAllTarget ? `到 ${catchAllTarget}` : ''}`;

        body.innerHTML = `
          <div class="section-title">目标收件地址（需先在 Cloudflare 验证邮箱）</div>
          <div class="inline-form" style="margin-bottom:12px">
            <div><label>新增目标地址</label><input id="e-addr" placeholder="you@example.com" /></div>
            <div style="flex:0"><button class="btn" id="e-addr-add">添加</button></div>
          </div>
          ${addrs.length ? `<div class="table-wrap"><table>
            <thead><tr><th>邮箱</th><th>验证状态</th><th class="col-actions">操作</th></tr></thead>
            <tbody>${addrs.map((a) => `<tr>
              <td class="mono">${esc(a.email)}</td>
              <td>${a.verified ? '<span class="badge ok">已验证</span>' : '<span class="badge warn">待验证</span>'}</td>
              <td class="col-actions">
                <button class="btn small danger" data-e-addr-del="${esc(a.email)}">删除</button>
              </td>
            </tr>`).join('')}</tbody></table></div>`
            : '<div class="dim">尚无目标地址，请先添加并完成邮箱验证。</div>'}

          <div class="section-title">路由规则</div>
          <div id="e-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
            正在编辑 <b id="e-edit-name"></b>（优先级 <b id="e-edit-prio"></b>）。保存是<b>原地更新</b>，不会改变匹配顺序。
          </div>
          <div class="inline-form" style="margin-bottom:12px">
            <div><label>收件地址（域名内）</label><input id="e-from" placeholder="hello" /></div>
            <div><label>转发到</label><input id="e-to" list="e-addr-list" placeholder="you@example.com" />
              <datalist id="e-addr-list">${addrs.map((a) => `<option value="${esc(a.email)}">`).join('')}</datalist></div>
            <div style="flex:0"><button class="btn primary" id="e-rule-add">添加规则</button></div>
            <div style="flex:0"><button class="btn" id="e-rule-cancel" style="display:none">取消编辑</button></div>
          </div>
          ${rules.length ? `<div class="table-wrap"><table>
            <thead><tr><th>匹配</th><th>动作</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
            <tbody>${rules.map((r) => `<tr>
              <td class="mono">${esc((r.matchers || []).map((m) => m.value || m.type).join(', '))}</td>
              <td class="mono">${esc((r.actions || []).map((a) => `${a.type}:${[].concat(a.value || []).join(',')}`).join('; '))}</td>
              <td>${r.enabled ? '<span class="badge ok">启用</span>' : '<span class="badge">停用</span>'}</td>
              <td class="col-actions">
                <button class="btn small" data-e-toggle="${esc(r.id)}" data-e-on="${r.enabled ? '1' : '0'}">${r.enabled ? '停用' : '启用'}</button>
                <button class="btn small" data-e-edit="${esc(r.id)}">编辑</button>
                <button class="btn small danger" data-e-del="${esc(r.id)}" data-e-name="${esc((r.matchers || [])[0]?.value || r.id)}">删除</button>
              </td>
            </tr>`).join('')}</tbody></table></div>`
            : '<div class="dim">暂无路由规则</div>'}

          <div class="section-title">兜底规则（Catch-all）</div>
          <div class="setting-row">
            <div><div class="setting-name">${catchAll && catchAll.enabled ? '已启用' : '未启用'}</div>
              <div class="hint">未匹配上述规则的邮件按此处理${catchAll?.actions?.[0]?.value?.length
                ? `：转发到 ${esc([].concat(catchAll.actions[0].value).join(', '))}` : '（当前丢弃或未设置）'}</div></div>
            <button class="btn" id="e-catch-all" title="${esc(catchAllLabel)}">${esc(catchAllLabel)}</button>
          </div>`;

        document.getElementById('e-addr-add').onclick = async () => {
          const email = document.getElementById('e-addr').value.trim();
          if (!email) return toast('请输入邮箱', true);
          try {
            await cf('POST', `/accounts/${pickAccount().cfAccountId}/email/routing/addresses`, { email });
            toast('已提交，请到邮箱完成验证'); load();
          } catch (e) { toast(e.message, true); }
        };

        document.querySelectorAll('[data-e-addr-del]').forEach((b) => b.onclick = async () => {
          const email = b.dataset.eAddrDel;
          const ok = await confirmDanger({
            title: '删除目标地址',
            message: `删除目标地址 <b class="mono">${esc(email)}</b>？`
              + '仍转发到它的规则会失效（Cloudflare 侧会拒绝投递），请先确认没有规则在用。',
            confirmLabel: '删除',
          });
          if (!ok) return;
          b.disabled = true;
          try {
            await cf('DELETE',
              `/accounts/${pickAccount().cfAccountId}/email/routing/addresses/${encodeURIComponent(email)}`);
            toast('目标地址已删除');
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        document.querySelectorAll('[data-e-toggle]').forEach((b) => b.onclick = async () => {
          const r = rulesById.get(b.dataset.eToggle);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            await cf('PUT', `/zones/${zid}/email/routing/rules/${encodeURIComponent(r.id)}`, {
              ...r,
              enabled: b.dataset.eOn !== '1',
            });
            toast(b.dataset.eOn === '1' ? '规则已停用' : '规则已启用');
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        document.querySelectorAll('[data-e-edit]').forEach((b) => b.onclick = () => {
          const r = rulesById.get(b.dataset.eEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          editingRule = r;
          const matcher = (r.matchers || [])[0] || {};
          const target = [].concat((r.actions || [])[0]?.value || [])[0] || '';
          const local = String(matcher.value || '').replace(new RegExp(`@${zoneName.replace(/\./g, '\\.')}$`), '');
          document.getElementById('e-from').value = local;
          document.getElementById('e-to').value = target;
          document.getElementById('e-edit-name').textContent = matcher.value || r.id;
          document.getElementById('e-edit-prio').textContent = String(r.priority ?? '-');
          document.getElementById('e-edit-hint').style.display = '';
          document.getElementById('e-rule-add').textContent = '保存修改';
          document.getElementById('e-rule-cancel').style.display = '';
          document.getElementById('e-from').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        const resetForm = () => {
          editingRule = null;
          document.getElementById('e-edit-hint').style.display = 'none';
          document.getElementById('e-rule-add').textContent = '添加规则';
          document.getElementById('e-rule-cancel').style.display = 'none';
          document.getElementById('e-from').value = '';
          document.getElementById('e-to').value = '';
        };
        document.getElementById('e-rule-cancel').onclick = resetForm;

        document.getElementById('e-rule-add').onclick = async () => {
          const from = document.getElementById('e-from').value.trim();
          const to = document.getElementById('e-to').value.trim();
          if (!from || !to) return toast('请填写收件地址与转发目标', true);
          const zone = zones.find((z) => z.id === zid);
          const payload = {
            enabled: editingRule ? editingRule.enabled !== false : true,
            name: editingRule ? editingRule.name : from,
            matchers: [{ type: 'literal', field: 'to', value: `${from}@${zone.name}` }],
            actions: [{ type: 'forward', value: [to] }],
          };
          try {
            if (editingRule) {
              // 原地更新：priority 由服务端保留，编辑不会让规则插队
              await cf('PUT', `/zones/${zid}/email/routing/rules/${encodeURIComponent(editingRule.id)}`,
                { ...payload, priority: editingRule.priority });
              toast('规则已更新（匹配顺序不变）');
              resetForm();
              load();
              return;
            }
            await cf('POST', `/zones/${zid}/email/routing/rules`, payload);
            toast('规则已添加'); load();
          } catch (e) { toast(e.message, true); }
        };

        document.querySelectorAll('[data-e-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '删除邮件路由规则',
            message: `删除发往 <b class="mono">${esc(b.dataset.eName)}</b> 的转发规则？`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/email/routing/rules/${b.dataset.eDel}`);
            toast('规则已删除'); load();
          } catch (e) { toast(e.message, true); }
        });

        document.getElementById('e-catch-all').onclick = async () => {
          if (!catchAll || !catchAll.enabled) {
            if (!catchAllTarget) return toast('请先添加并验证一个目标地址', true);
          }
          try {
            await cf('PUT', `/zones/${zid}/email/routing/rules/catch_all`, {
              enabled: !(catchAll && catchAll.enabled),
              name: 'Catch-all',
              matchers: [{ type: 'all' }],
              actions: catchAllTarget
                ? [{ type: 'forward', value: [catchAllTarget] }]
                : [{ type: 'drop', value: [] }],
            });
            toast('兜底规则已更新'); load();
          } catch (e) { toast(e.message, true); }
        };
      } catch (e) {
        body.innerHTML = errorBox(e);
      }
    };

    document.getElementById('e-zone').onchange = load;
    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="email"'), ctx.e);
    bindRetry('#/email');
  }
}

export { viewEmail };
