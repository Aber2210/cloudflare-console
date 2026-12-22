/* Cloudflare Console — 视图：SSL / Zone 设置 / 防火墙
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 * 两者都是"按域名改配置"的同一类页面（同一个域名下拉、同样的 load 结构）。
 */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

// ==================== 视图：SSL / Zone 设置 ====================
const SSL_MODES = { off: 'Off（不加密）', flexible: 'Flexible（仅回源 HTTP）', full: 'Full', strict: 'Full (strict)' };
const TOGGLE_SETTINGS = [
  ['always_use_https', '始终使用 HTTPS', '将所有 HTTP 请求重定向到 HTTPS'],
  ['automatic_https_rewrites', '自动 HTTPS 重写', '把页面内的 http:// 资源改写为 https://'],
  ['development_mode', '开发模式', '临时绕过缓存，便于调试（3 小时后自动关闭）'],
];
const SECURITY_LEVELS = { off: '关闭', essentially_off: '基本关闭', low: '低', medium: '中', high: '高', under_attack: "I'm Under Attack" };

async function viewTls(ctx) {
  layout('#/tls', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="tls"'), ctx.e);
      bindRetry('#/tls');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', 'SSL 与安全设置作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="s-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
        <div id="s-body">${loadingState()}</div>
      </div>`, ctx.e);

    const load = async () => {
      const zid = document.getElementById('s-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      const body = document.getElementById('s-body');
      body.innerHTML = loadingState();
      try {
        const r = await cf('GET', `/zones/${zid}/settings`);
        const map = {};
        (r.result || []).forEach((s) => { map[s.id] = s.value; });

        body.innerHTML = `
          <div class="setting-row">
            <div><div class="setting-name">SSL/TLS 加密模式</div>
              <div class="hint">当前：<b>${esc(map.ssl || '-')}</b></div></div>
            <select id="set-ssl" style="max-width:240px">${Object.entries(SSL_MODES).map(([k, v]) =>
              `<option value="${k}" ${k === map.ssl ? 'selected' : ''}>${v}</option>`).join('')}</select>
            <button class="btn" data-set="ssl" data-val-el="set-ssl">应用</button>
          </div>
          <div class="setting-row">
            <div><div class="setting-name">安全级别</div>
              <div class="hint">越高越严格，可能误伤正常流量</div></div>
            <select id="set-seclv" style="max-width:240px">${Object.entries(SECURITY_LEVELS).map(([k, v]) =>
              `<option value="${k}" ${k === map.security_level ? 'selected' : ''}>${v}</option>`).join('')}</select>
            <button class="btn" data-set="security_level" data-val-el="set-seclv">应用</button>
          </div>
          ${TOGGLE_SETTINGS.map(([id, name, desc]) => {
            const on = map[id] === 'on';
            return `<div class="setting-row">
              <div><div class="setting-name">${esc(name)}</div><div class="hint">${esc(desc)}</div></div>
              <span class="badge ${on ? 'ok' : ''}">${on ? '已开启' : '已关闭'}</span>
              <button class="btn" data-toggle="${id}" data-on="${on}">${on ? '关闭' : '开启'}</button>
            </div>`;
          }).join('')}`;

        body.querySelectorAll('[data-set]').forEach((b) => b.onclick = async () => {
          const key = b.dataset.set;
          const val = document.getElementById(b.dataset.valEl).value;
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/settings/${key}`, { value: val });
            toast(`${key} 已更新为 ${val}`);
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
        body.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
          const key = b.dataset.toggle;
          const next = b.dataset.on === 'true' ? 'off' : 'on';
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/settings/${key}`, { value: next });
            toast(`${key} → ${next}`);
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
      } catch (e) {
        body.innerHTML = errorBox(e);
      }
    };
    document.getElementById('s-zone').onchange = load;
    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="tls"'), ctx.e);
    bindRetry('#/tls');
  }
}
// ==================== 视图：防火墙（Rulesets） ====================
const FIREWALL_ACTIONS = [
  ['block', '阻止 (block)'],
  ['managed_challenge', '托管质询'],
  ['js_challenge', 'JS 质询'],
  ['interactive_challenge', '交互式质询'],
  ['skip', '跳过 (skip)'],
];

async function viewFirewall(ctx) {
  layout('#/firewall', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="firewall"'), ctx.e);
      bindRetry('#/firewall');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '防火墙规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="f-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
        <div id="f-edit-hint" class="banner warn" style="display:none;margin:12px 0 0">
          正在编辑 <b id="f-edit-name"></b>。保存是<b>原地更新</b>——规则按顺序求值，删除再新建会把它挪到最后。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="f-desc" placeholder="block bad bots" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="f-expr" class="mono" placeholder='(cf.client.bot) or (ip.geoip.country eq "CN")' /></div>
          <div style="flex:0 0 170px"><label>动作</label>
            <select id="f-action">${FIREWALL_ACTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div style="flex:0"><button class="btn primary" id="f-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="f-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="f-out">${loadingState()}</div>
      </div>`, ctx.e);

    let rulesetId = null;
    let editing = null;          // 正在编辑的规则；null = 新建
    let rulesById = new Map();

    const load = async () => {
      const zid = document.getElementById('f-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      const out = document.getElementById('f-out');
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          const r = await cf('GET', `/zones/${zid}/rulesets/phases/http_request_firewall_custom/entrypoint`);
          ruleset = r.result;
        } catch (e) {
          if (e.status !== 404) throw e; // 没有自定义规则集属正常情况
        }
        const rules = (ruleset && ruleset.rules) || [];
        rulesetId = ruleset ? ruleset.id : null;
        rulesById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>动作</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:420px">${esc(r.expression || '-')}</td>
            <td><span class="badge ${r.action === 'block' ? 'no' : 'info'}">${esc(r.action)}</span></td>
            <td class="col-actions">
              <button class="btn small" data-fw-edit="${esc(r.id)}">编辑</button>
              <button class="btn small danger" data-fw-del="${esc(r.id)}" data-fw-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table>
          <p class="hint">规则按顺序求值，命中即停止。免费版最多 5 条自定义规则。</p></div>`
          : emptyState('暂无自定义防火墙规则', '使用上方表单添加第一条规则，例如拦截已知恶意爬虫。');

        out.querySelectorAll('[data-fw-edit]').forEach((b) => b.onclick = () => {
          const r = rulesById.get(b.dataset.fwEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          editing = r;
          document.getElementById('f-desc').value = r.description || '';
          document.getElementById('f-expr').value = r.expression || '';
          document.getElementById('f-action').value = r.action || 'block';
          document.getElementById('f-edit-name').textContent = r.description || r.id;
          document.getElementById('f-edit-hint').style.display = '';
          document.getElementById('f-add').textContent = '保存修改';
          document.getElementById('f-cancel').style.display = '';
          document.getElementById('f-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-fw-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '删除防火墙规则',
            message: `删除规则 <b>${esc(b.dataset.fwDesc)}</b>？该规则立即停止生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${rulesetId}/rules/${b.dataset.fwDel}`);
            toast('规则已删除'); load();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    const resetForm = () => {
      editing = null;
      document.getElementById('f-edit-hint').style.display = 'none';
      document.getElementById('f-add').textContent = '添加规则';
      document.getElementById('f-cancel').style.display = 'none';
      document.getElementById('f-desc').value = '';
      document.getElementById('f-expr').value = '';
    };
    document.getElementById('f-cancel').onclick = resetForm;

    document.getElementById('f-zone').onchange = load;

    document.getElementById('f-add').onclick = async () => {
      const zid = document.getElementById('f-zone').value;
      const expression = document.getElementById('f-expr').value.trim();
      const action = document.getElementById('f-action').value;
      const description = document.getElementById('f-desc').value.trim();
      if (!expression) return toast('请填写规则表达式', true);
      try {
        if (editing) {
          // 原地更新：提交完整规则，enabled 沿用现状（编辑描述不该顺手启用一条停用规则）
          await cf('PATCH', `/zones/${zid}/rulesets/${rulesetId}/rules/${encodeURIComponent(editing.id)}`, {
            action, expression, description, enabled: editing.enabled !== false,
          });
          toast('规则已更新');
          resetForm();
          load();
          return;
        }
        if (rulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${rulesetId}/rules`, {
            action, expression, description, enabled: true,
          });
        } else {
          // 该 zone 尚无自定义规则集：创建入口规则集并带上首条规则
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'Custom firewall rules',
            kind: 'zone',
            phase: 'http_request_firewall_custom',
            rules: [{ action, expression, description, enabled: true }],
          });
        }
        toast('规则已添加'); load();
      } catch (e) { toast(e.message, true); }
    };

    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="firewall"'), ctx.e);
    bindRetry('#/firewall');
  }
}

export { viewTls, viewFirewall };
