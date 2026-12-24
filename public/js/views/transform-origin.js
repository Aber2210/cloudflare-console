/* Cloudflare Console — 视图：Transform · Origin Rules 源站覆盖卡片（http_request_origin）
 * 渲染由 transform.js 提供；本模块负责该规则族的 Host/Port/SNI 校验、回填与 CRUD。
 */
'use strict';
import {
  api, esc, toast, cf, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function buildOriginRule(editing) {
  const expression = document.getElementById('or-expr').value.trim();
  const description = document.getElementById('or-desc').value.trim();
  const host = document.getElementById('or-host').value.trim();
  const portRaw = String(document.getElementById('or-port').value || '').trim();
  const hostHeader = document.getElementById('or-host-header').value.trim();
  const sni = document.getElementById('or-sni').value.trim();
  if (!expression) throw new Error('请填写规则表达式（例如 true）');
  if (host && !HOST_RE.test(host)) throw new Error('源站主机格式非法（主机名或 IPv4，不含路径/空白）');
  const ap = {};
  if (host) ap.origin = { host };
  if (portRaw) {
    if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
      throw new Error('源站端口需为 1–65535 的整数');
    }
    if (!ap.origin) throw new Error('填写源站端口时必须同时填写源站主机');
    ap.origin.port = Number(portRaw);
  }
  if (hostHeader) {
    if (!HOST_RE.test(hostHeader)) throw new Error('回源 Host 头必须是合法主机名');
    ap.host_header = hostHeader;
  }
  if (sni) {
    if (!HOST_RE.test(sni)) throw new Error('SNI 必须是合法主机名');
    ap.sni = { value: sni };
  }
  if (!ap.origin && !ap.host_header && !ap.sni) {
    throw new Error('至少填写源站主机、回源 Host 头或 SNI 之一');
  }
  return {
    expression, description,
    enabled: editing ? editing.enabled !== false : true,
    action_parameters: ap,
  };
}

function mountOrigin(accId, zid) {
  const baseUrl = `/transform/${accId}/origin?zone=${encodeURIComponent(zid)}`;
  const outEl = document.getElementById('or-out');
  let rulesetId = null;
  let rules = [];
  let editing = null;

  function resetForm() {
    editing = null;
    ['or-desc', 'or-host', 'or-port', 'or-host-header', 'or-sni'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    document.getElementById('or-expr').value = 'true';
    document.getElementById('or-edit-hint').style.display = 'none';
    document.getElementById('or-save').textContent = '添加规则';
    document.getElementById('or-cancel').style.display = 'none';
  }

  function fillForm(r) {
    const ap = r.action_parameters || {};
    editing = r;
    document.getElementById('or-desc').value = r.description || '';
    document.getElementById('or-expr').value = r.expression || 'true';
    document.getElementById('or-host').value = (ap.origin && ap.origin.host) || '';
    document.getElementById('or-port').value = ap.origin && ap.origin.port !== undefined ? String(ap.origin.port) : '';
    document.getElementById('or-host-header').value = ap.host_header || '';
    document.getElementById('or-sni').value = (ap.sni && ap.sni.value) || '';
    document.getElementById('or-edit-name').textContent = r.description || r.id;
    document.getElementById('or-edit-hint').style.display = '';
    document.getElementById('or-save').textContent = '保存修改';
    document.getElementById('or-cancel').style.display = '';
  }

  function summary(r) {
    const ap = r.action_parameters || {};
    const parts = [];
    if (ap.origin && ap.origin.host) {
      parts.push(`origin: ${ap.origin.host}${ap.origin.port !== undefined ? `:${ap.origin.port}` : ''}`);
    }
    if (ap.host_header) parts.push(`Host: ${ap.host_header}`);
    if (ap.sni && ap.sni.value) parts.push(`SNI: ${ap.sni.value}`);
    return parts.length ? parts.map((x) => `<div class="mono">${esc(x)}</div>`).join('') : '-';
  }

  function paint() {
    outEl.innerHTML = rules.length ? `<div class="table-wrap"><table>
      <thead><tr><th>描述</th><th>表达式</th><th>源站覆盖</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
      <tbody>${rules.map((r) => {
        const on = r.enabled !== false;
        return `<tr>
          <td>${esc(r.description || '-')}</td>
          <td class="mono" style="max-width:280px">${esc(r.expression || '-')}</td>
          <td style="max-width:300px">${summary(r)}</td>
          <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
          <td class="col-actions">
            <button class="btn small" data-or-edit="${esc(r.id)}">编辑</button>
            <button class="btn small" data-or-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
            <button class="btn small danger" data-or-del="${esc(r.id)}" data-or-desc="${esc(r.description || r.id)}">删除</button>
          </td>
        </tr>`;
      }).join('')}</tbody></table>
      <p class="hint">规则按顺序求值；可只覆盖其中一项或同时覆盖多项（源站主机/端口、Host 头、SNI）。</p></div>`
      : emptyState('暂无源站覆盖规则', '使用上方表单添加第一条规则，例如把 /api/ 回源到独立源站。');
    applyWriteGuards(outEl);

    outEl.querySelectorAll('[data-or-edit]').forEach((b) => b.onclick = () => {
      const r = rules.find((x) => x.id === b.dataset.orEdit);
      if (!r) return toast('规则已变化，请刷新后重试', true);
      fillForm(r);
    });
    outEl.querySelectorAll('[data-or-toggle]').forEach((b) => b.onclick = async () => {
      const r = rules.find((x) => x.id === b.dataset.orToggle);
      if (!r) return toast('规则已变化，请刷新后重试', true);
      b.disabled = true;
      try {
        const next = !(r.enabled !== false);
        await api(baseUrl, {
          method: 'PUT',
          body: JSON.stringify({ rulesetId, ruleId: r.id, rule: {
            expression: r.expression || '', description: r.description || '', enabled: next,
            action_parameters: r.action_parameters || {},
          } }),
        });
        toast(next ? '规则已启用' : '规则已停用');
        load();
      } catch (e) { toast(e.message, true); b.disabled = false; }
    });
    outEl.querySelectorAll('[data-or-del]').forEach((b) => b.onclick = async () => {
      const id = b.dataset.orDel;
      const ok = await confirmDanger({
        title: '删除源站覆盖规则',
        message: `删除规则 <b>${esc(b.dataset.orDesc || id)}</b>？删除后该路径立即恢复默认回源。`,
        confirmLabel: '删除',
      });
      if (!ok) return;
      try {
        await api(`${baseUrl}&rulesetId=${encodeURIComponent(rulesetId || '')}&ruleId=${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('规则已删除');
        if (editing && editing.id === id) resetForm();
        load();
      } catch (e) { toast(e.message, true); }
    });
  }

  async function load() {
    outEl.innerHTML = loadingState();
    try {
      const r = await api(baseUrl);
      rulesetId = r.ruleset ? r.ruleset.id : null;
      rules = (r.ruleset && Array.isArray(r.ruleset.rules)) ? r.ruleset.rules : [];
      paint();
    } catch (e) {
      outEl.innerHTML = errorBox(e);
    }
  }

  document.getElementById('or-cancel').onclick = resetForm;
  document.getElementById('or-save').onclick = async () => {
    let rule;
    try { rule = buildOriginRule(editing); }
    catch (e) { return toast(e.message, true); }
    const btn = document.getElementById('or-save');
    btn.disabled = true;
    try {
      const body = editing
        ? { rulesetId, ruleId: editing.id, rule }
        : { rulesetId, rule };
      await api(baseUrl, { method: 'PUT', body: JSON.stringify(body) });
      toast(editing ? '源站规则已更新' : '源站规则已添加');
      resetForm();
      load();
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; }
  };

  resetForm();
  return { load, reset: resetForm };
}

export { mountOrigin };
