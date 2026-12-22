/* Cloudflare Console — 视图：Transform 请求/响应头修改
 * Rulesets 两 phase：http_request_late_transform（发往源站的请求头）与 http_response_headers_transform（返回访客的响应头）。
 * 通过面板 API /api/transform/:acc/headers/:kind 读写（服务端做 header 名/禁用头/值形状校验并落审计）。
 */
'use strict';
import {
  state, esc, toast, api, pickAccount, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
  applyWriteGuards,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

const OPS = [
  ['set', 'set（覆盖同名头）'],
  ['add', 'add（追加同名头）'],
  ['remove', 'remove（移除）'],
];
const REQ_NO_MODIFY = new Set(['cookie', 'x-forwarded-for', 'true-client-ip', 'x-real-ip', 'x-forwarded-proto']);
const RESP_BLOCKED = new Set(['server', 'eh-cache-tag', 'eh-cdn-cache-control']);
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const CARDS = [
  {
    pfx: 'rq', kind: 'request',
    title: '请求头修改（Request Header Modification）',
    dim: 'Rulesets phase http_request_late_transform · action rewrite',
    hint: '在请求发往源站前设置/添加/移除 HTTP 请求头。表达式命中的请求按顺序应用规则。',
    descPlaceholder: '给 API 请求加请求头',
  },
  {
    pfx: 'rs', kind: 'response',
    title: '响应头修改（Response Header Modification）',
    dim: 'Rulesets phase http_response_headers_transform · action rewrite',
    hint: '在响应返回访客前设置/添加/移除 HTTP 响应头（安全头、CORS 响应头等）。set 会覆盖同名头，set-cookie 需用 add。',
    descPlaceholder: '响应加 nosniff',
  },
];

function headerRowProblem(kind, name, op, mode, value) {
  if (!HEADER_NAME_RE.test(name) || name.length > 64) return `Header 名非法：${name}`;
  const low = name.toLowerCase();
  if (!['set', 'add', 'remove'].includes(op)) return `${name} 的操作只能是 set/add/remove`;
  if (low.startsWith('cf-') || low.startsWith('x-cf-')) {
    if (!(kind === 'request' && low === 'cf-connecting-ip' && op === 'remove')) {
      return `禁止修改 ${name}（cf-/x-cf- 前缀保留）`;
    }
  }
  if (kind === 'response') {
    if (RESP_BLOCKED.has(low)) return `响应头 ${name} 不允许修改`;
    if (low === 'set-cookie' && op === 'set') return 'set-cookie 不能使用 set（会清掉其他 cookie），请使用 add';
  } else if (op !== 'remove' && REQ_NO_MODIFY.has(low)) {
    return `请求头 ${name} 不允许 set/add`;
  }
  if (op !== 'remove' && !String(value || '').trim()) {
    return `${name} 的${mode === 'expression' ? '表达式' : '值'}不能为空`;
  }
  return '';
}

const rowHtml = (def, row = {}) => `<div class="inline-form" style="margin:6px 0" data-${def.pfx}-row>
  <div><label>Header 名</label><input class="mono ${def.pfx}-hname" placeholder="X-Header-Name" value="${esc(row.name || '')}" autocomplete="off" /></div>
  <div style="flex:0 0 180px"><label>操作</label><select class="${def.pfx}-hop">${OPS.map(([v, l]) =>
    `<option value="${v}" ${row.operation === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
  <div style="flex:0 0 130px"><label>值类型</label><select class="${def.pfx}-hmode">
    <option value="static" ${row.mode !== 'expression' ? 'selected' : ''}>静态值</option>
    <option value="expression" ${row.mode === 'expression' ? 'selected' : ''}>表达式</option>
  </select></div>
  <div style="flex:2"><label>值 / 表达式</label><input class="mono ${def.pfx}-hval" placeholder="static value 或 ip.src.country" value="${esc(row.value || '')}" autocomplete="off" /></div>
  <div style="flex:0"><label>&nbsp;</label><button class="btn small danger" type="button" data-${def.pfx}-hdel>移除</button></div>
</div>`;

function mountCard(def, accId, zid) {
  const { pfx, kind } = def;
  const base = `/transform/${accId}/headers/${kind}?zone=${encodeURIComponent(zid)}`;
  const rowsEl = document.getElementById(`${pfx}-rows`);
  const outEl = document.getElementById(`${pfx}-out`);
  let rulesetId = null;
  let rules = [];
  let editing = null;

  function syncRow(rowEl) {
    const op = rowEl.querySelector(`.${pfx}-hop`).value;
    const valInput = rowEl.querySelector(`.${pfx}-hval`);
    const modeSel = rowEl.querySelector(`.${pfx}-hmode`);
    if (valInput) valInput.disabled = op === 'remove';
    if (modeSel) modeSel.disabled = op === 'remove';
  }

  function addRow(row = {}) {
    rowsEl.insertAdjacentHTML('beforeend', rowHtml(def, row));
    const rowEl = rowsEl.lastElementChild;
    rowEl.querySelector(`.${pfx}-hop`).onchange = () => syncRow(rowEl);
    rowEl.querySelector(`[data-${pfx}-hdel]`).onclick = () => rowEl.remove();
    syncRow(rowEl);
    applyWriteGuards(rowsEl);
  }

  function collectRows() {
    return [...rowsEl.querySelectorAll(`[data-${pfx}-row]`)].map((rowEl) => ({
      name: rowEl.querySelector(`.${pfx}-hname`).value.trim(),
      operation: rowEl.querySelector(`.${pfx}-hop`).value,
      mode: rowEl.querySelector(`.${pfx}-hmode`).value,
      value: rowEl.querySelector(`.${pfx}-hval`).value,
    }));
  }

  function resetForm() {
    editing = null;
    document.getElementById(`${pfx}-desc`).value = '';
    document.getElementById(`${pfx}-expr`).value = 'true';
    rowsEl.innerHTML = '';
    addRow();
    document.getElementById(`${pfx}-edit-hint`).style.display = 'none';
    document.getElementById(`${pfx}-save`).textContent = '添加规则';
    document.getElementById(`${pfx}-cancel`).style.display = 'none';
  }

  function fillForm(r) {
    editing = r;
    const headers = (r.action_parameters && r.action_parameters.headers) || {};
    document.getElementById(`${pfx}-desc`).value = r.description || '';
    document.getElementById(`${pfx}-expr`).value = r.expression || 'true';
    rowsEl.innerHTML = '';
    const entries = Object.entries(headers);
    if (entries.length) {
      for (const [name, cfg] of entries) {
        const c = cfg || {};
        addRow({
          name,
          operation: c.operation || 'set',
          mode: c.expression !== undefined ? 'expression' : 'static',
          value: c.expression !== undefined ? c.expression : (c.value || ''),
        });
      }
    } else {
      addRow();
    }
    document.getElementById(`${pfx}-edit-name`).textContent = r.description || r.id;
    document.getElementById(`${pfx}-edit-hint`).style.display = '';
    document.getElementById(`${pfx}-save`).textContent = '保存修改';
    document.getElementById(`${pfx}-cancel`).style.display = '';
    document.getElementById(`${pfx}-expr`).scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function paint() {
    outEl.innerHTML = rules.length ? `<div class="table-wrap"><table>
      <thead><tr><th>描述</th><th>表达式</th><th>Header 修改</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
      <tbody>${rules.map((r) => {
        const on = r.enabled !== false;
        const headers = (r.action_parameters && r.action_parameters.headers) || {};
        const hdrs = Object.entries(headers).map(([name, c]) => {
          const cfg = c || {};
          const tail = cfg.operation === 'remove' ? ''
            : `: ${cfg.expression !== undefined ? `expr(${cfg.expression})` : (cfg.value || '')}`;
          return `<div class="mono">${esc(name)} <span class="dim">${esc(cfg.operation || '')}${esc(tail)}</span></div>`;
        }).join('') || '-';
        return `<tr>
          <td>${esc(r.description || '-')}</td>
          <td class="mono" style="max-width:280px">${esc(r.expression || '-')}</td>
          <td style="max-width:340px">${hdrs}</td>
          <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
          <td class="col-actions">
            <button class="btn small" data-${pfx}-edit="${esc(r.id)}">编辑</button>
            <button class="btn small" data-${pfx}-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
            <button class="btn small danger" data-${pfx}-del="${esc(r.id)}" data-${pfx}-desc="${esc(r.description || r.id)}">删除</button>
          </td>
        </tr>`;
      }).join('')}</tbody></table>
      <p class="hint">规则按顺序求值；header 修改支持 set / add / remove，值可为静态字符串或 Cloudflare Rules 表达式。</p></div>`
      : emptyState(kind === 'request' ? '暂无请求头修改规则' : '暂无响应头修改规则',
        '使用上方表单添加第一条规则（可添加多条 Header 修改行）。');
    applyWriteGuards(outEl);

    outEl.querySelectorAll(`[data-${pfx}-edit]`).forEach((b) => b.onclick = () => {
      const r = rules.find((x) => x.id === b.dataset[`${pfx}Edit`]);
      if (!r) return toast('规则已变化，请刷新后重试', true);
      fillForm(r);
    });
    outEl.querySelectorAll(`[data-${pfx}-toggle]`).forEach((b) => b.onclick = async () => {
      const id = b.dataset[`${pfx}Toggle`];
      const r = rules.find((x) => x.id === id);
      if (!r) return toast('规则已变化，请刷新后重试', true);
      b.disabled = true;
      try {
        const next = !(r.enabled !== false);
        await api(base, {
          method: 'PUT',
          body: JSON.stringify({ rulesetId, ruleId: r.id, rule: {
            expression: r.expression || '', description: r.description || '', enabled: next,
            action_parameters: { headers: (r.action_parameters && r.action_parameters.headers) || {} },
          } }),
        });
        toast(next ? '规则已启用' : '规则已停用');
        load();
      } catch (e) { toast(e.message, true); b.disabled = false; }
    });
    outEl.querySelectorAll(`[data-${pfx}-del]`).forEach((b) => b.onclick = async () => {
      const id = b.dataset[`${pfx}Del`];
      const ok = await confirmDanger({
        title: '删除 Header 修改规则',
        message: `删除规则 <b>${esc(b.dataset[`${pfx}Desc`] || id)}</b>？删除后该 header 修改立即停止生效。`,
        confirmLabel: '删除',
      });
      if (!ok) return;
      try {
        await api(`${base}&rulesetId=${encodeURIComponent(rulesetId || '')}&ruleId=${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('规则已删除');
        if (editing && editing.id === id) resetForm();
        load();
      } catch (e) { toast(e.message, true); }
    });
  }

  async function load() {
    outEl.innerHTML = loadingState();
    try {
      const r = await api(base);
      rulesetId = r.ruleset ? r.ruleset.id : null;
      rules = (r.ruleset && Array.isArray(r.ruleset.rules)) ? r.ruleset.rules : [];
      paint();
    } catch (e) {
      outEl.innerHTML = errorBox(e);
    }
  }

  document.getElementById(`${pfx}-row-add`).onclick = () => addRow();
  document.getElementById(`${pfx}-cancel`).onclick = resetForm;
  document.getElementById(`${pfx}-save`).onclick = async () => {
    const rows = collectRows();
    if (!rows.length) return toast('至少需要一条 Header 修改', true);
    const headers = {};
    for (const row of rows) {
      if (!row.name) return toast('请填写 Header 名', true);
      if (headers[row.name] !== undefined) return toast(`Header 重复：${row.name}`, true);
      const problem = headerRowProblem(kind, row.name, row.operation, row.mode, row.value);
      if (problem) return toast(problem, true);
      if (row.operation === 'remove') headers[row.name] = { operation: 'remove' };
      else if (row.mode === 'expression') headers[row.name] = { operation: row.operation, expression: row.value.trim() };
      else headers[row.name] = { operation: row.operation, value: row.value.trim() };
    }
    const expression = document.getElementById(`${pfx}-expr`).value.trim();
    if (!expression) return toast('请填写规则表达式（例如 true）', true);
    const description = document.getElementById(`${pfx}-desc`).value.trim();
    const rule = {
      expression, description,
      enabled: editing ? editing.enabled !== false : true,
      action_parameters: { headers },
    };
    const btn = document.getElementById(`${pfx}-save`);
    btn.disabled = true;
    try {
      const body = editing
        ? { rulesetId, ruleId: editing.id, rule }
        : { rulesetId, rule };
      await api(base, { method: 'PUT', body: JSON.stringify(body) });
      toast(editing ? 'Header 修改规则已更新' : 'Header 修改规则已添加');
      resetForm();
      load();
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; }
  };

  resetForm();
  return { load, reset: resetForm };
}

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

async function viewTransform(ctx) {
  layout('#/transform', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="transform"'), ctx.e);
      bindRetry('#/transform');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '请求头 / 响应头修改规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;
    const accId = pickAccount().id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="tr-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
      </div>
      ${CARDS.map((def) => `<div class="card">
        <div class="toolbar">
          <h2 style="margin:0">${esc(def.title)}</h2>
          <span class="dim" style="margin-left:auto">${esc(def.dim)}</span>
        </div>
        <p class="hint">${esc(def.hint)}</p>
        <div id="${def.pfx}-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="${def.pfx}-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序。
        </div>
        <div class="inline-form" style="margin:14px 0 6px">
          <div><label>规则描述</label><input id="${def.pfx}-desc" placeholder="${esc(def.descPlaceholder)}" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="${def.pfx}-expr" class="mono" placeholder="true" value="true" /></div>
        </div>
        <div id="${def.pfx}-rows"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0 14px">
          <button class="btn small" id="${def.pfx}-row-add" type="button">+ 添加 Header 行</button>
          <button class="btn primary" id="${def.pfx}-save" type="button">添加规则</button>
          <button class="btn" id="${def.pfx}-cancel" type="button" style="display:none">取消编辑</button>
        </div>
        <div id="${def.pfx}-out">${loadingState()}</div>
      </div>`).join('')}
      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">源站覆盖（Origin Rules）</h2>
          <span class="dim" style="margin-left:auto">Rulesets phase http_request_origin · action route</span>
        </div>
        <p class="hint">按表达式覆盖回源目标：可改解析源站主机与端口、回源 Host 头、SNI。<b>保存后对匹配流量立即生效</b>，配置错误会导致回源失败；至少填写一项。</p>
        <div id="or-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="or-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序，未填写的覆盖项会被移除。
        </div>
        <div class="inline-form" style="margin:14px 0 6px">
          <div><label>规则描述</label><input id="or-desc" placeholder="API 走独立源站" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="or-expr" class="mono" placeholder='(starts_with(http.request.uri.path, "/api/"))' value="true" /></div>
        </div>
        <div class="inline-form" style="margin:6px 0">
          <div><label>源站主机（可选）</label><input id="or-host" class="mono" placeholder="origin.example.net" /></div>
          <div style="flex:0 0 140px"><label>源站端口（可选）</label><input id="or-port" type="number" min="1" max="65535" placeholder="443" /></div>
          <div><label>回源 Host 头（可选）</label><input id="or-host-header" class="mono" placeholder="origin.example.net" /></div>
          <div><label>SNI（可选）</label><input id="or-sni" class="mono" placeholder="origin.example.net" /></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0 14px">
          <button class="btn primary" id="or-save" type="button">添加规则</button>
          <button class="btn" id="or-cancel" type="button" style="display:none">取消编辑</button>
        </div>
        <div id="or-out">${loadingState()}</div>
      </div>`, ctx.e);

    let cards = [];
    let originCard = null;
    const mountAll = (zid) => {
      cards = CARDS.map((def) => mountCard(def, accId, zid));
      originCard = mountOrigin(accId, zid);
      applyWriteGuards(document.getElementById('view'));
    };
    mountAll(document.getElementById('tr-zone').value);

    document.getElementById('tr-zone').onchange = () => {
      const zid = document.getElementById('tr-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      mountAll(zid);
      cards.forEach((c) => c.load());
      originCard.load();
    };

    await Promise.all([...cards.map((c) => c.load()), originCard.load()]);
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="transform"'), ctx.e);
    bindRetry('#/transform');
  }
}

export { viewTransform };
