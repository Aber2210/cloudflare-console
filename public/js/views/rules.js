/* Cloudflare Console — 视图：Redirect / URL Rewrite 规则
 * Rulesets 两个 phase：http_request_dynamic_redirect（动态重定向）与 http_request_transform（URL 重写）。
 * 按域名读取 entrypoint 规则集；404 视为尚未创建，创建走 POST /rulesets 并带上首条规则。
 */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
  applyWriteGuards,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

const REDIRECT_STATUSES = [
  [301, '301 永久重定向'],
  [302, '302 临时重定向'],
  [307, '307 临时重定向（保留请求方法）'],
  [308, '308 永久重定向（保留请求方法）'],
];

const rdFieldsOf = (r) => {
  const fv = (r.action_parameters && r.action_parameters.from_value) || {};
  const target = (fv.target_url && fv.target_url.value) || '';
  const code = Number(fv.status_code);
  return {
    expression: r.expression || '',
    description: r.description || '',
    status_code: REDIRECT_STATUSES.some(([v]) => v === code) ? code : 301,
    target_url: target,
    preserve_query_string: !!fv.preserve_query_string,
  };
};

const rdPayload = (f, enabled) => ({
  action: 'redirect',
  expression: f.expression,
  description: f.description || '',
  enabled,
  action_parameters: {
    from_value: {
      status_code: f.status_code,
      target_url: { value: f.target_url },
      preserve_query_string: !!f.preserve_query_string,
    },
  },
});

const tfFieldsOf = (r) => {
  const uri = (r.action_parameters && r.action_parameters.uri) || {};
  const path = uri.path || {};
  return {
    expression: r.expression || '',
    description: r.description || '',
    path: path.value || '',
  };
};

const tfPayload = (f, enabled) => ({
  action: 'rewrite',
  expression: f.expression,
  description: f.description || '',
  enabled,
  action_parameters: {
    uri: { path: { value: f.path } },
  },
});

async function viewRules(ctx) {
  layout('#/rules', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="rules"'), ctx.e);
      bindRetry('#/rules');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '重定向与 URL 重写规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="ru-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">动态重定向（Dynamic Redirect）</h2>
          <span class="dim" style="margin-left:auto">Rulesets phase http_request_dynamic_redirect</span>
        </div>
        <p class="hint">满足表达式时把请求跳转到目标 URL（301/302/307/308）。规则按顺序求值，命中第一条即执行；目标地址必须以 <code>http://</code> 或 <code>https://</code> 开头。</p>
        <div id="rd-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="rd-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="rd-desc" placeholder="旧域名跳转" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="rd-expr" class="mono" placeholder='(http.host eq "old.example.com")' /></div>
          <div style="flex:0 0 200px"><label>状态码</label>
            <select id="rd-status">${REDIRECT_STATUSES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div style="flex:1.4"><label>目标 URL</label>
            <input id="rd-target" class="mono" placeholder="https://example.com/new" /></div>
          <div style="flex:0 0 auto"><label>保留查询串</label>
            <input id="rd-preserve" type="checkbox" checked /></div>
          <div style="flex:0"><button class="btn primary" id="rd-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="rd-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="rd-out">${loadingState()}</div>
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">URL 重写（URL Rewrite）</h2>
          <span class="dim" style="margin-left:auto">Rulesets phase http_request_transform</span>
        </div>
        <p class="hint">满足表达式时把请求的 URI 路径改写为指定路径后再回源（浏览器地址栏不变）。路径必须是静态路径，以 <code>/</code> 开头且不含空白。</p>
        <div id="tf-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="tf-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="tf-desc" placeholder="博客路径重写" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="tf-expr" class="mono" placeholder='(starts_with(http.request.uri.path, "/blog/"))' /></div>
          <div style="flex:1"><label>重写后的路径</label>
            <input id="tf-path" class="mono" placeholder="/marketing/" /></div>
          <div style="flex:0"><button class="btn primary" id="tf-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="tf-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="tf-out">${loadingState()}</div>
      </div>`, ctx.e);

    // ---- 动态重定向（http_request_dynamic_redirect）----
    let rdRulesetId = null;
    let rdEditing = null;
    let rdById = new Map();

    const resetRdForm = () => {
      rdEditing = null;
      document.getElementById('rd-edit-hint').style.display = 'none';
      document.getElementById('rd-add').textContent = '添加规则';
      document.getElementById('rd-cancel').style.display = 'none';
      document.getElementById('rd-desc').value = '';
      document.getElementById('rd-expr').value = '';
      document.getElementById('rd-status').value = '301';
      document.getElementById('rd-target').value = '';
      document.getElementById('rd-preserve').checked = true;
    };

    const loadRd = async () => {
      const zid = document.getElementById('ru-zone').value;
      const out = document.getElementById('rd-out');
      if (!out) return;
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          const r = await cf('GET', `/zones/${zid}/rulesets/phases/http_request_dynamic_redirect/entrypoint`);
          ruleset = r.result;
        } catch (e) {
          if (e.status !== 404) throw e; // 尚未创建动态重定向规则集属正常情况
        }
        const rules = (ruleset && ruleset.rules) || [];
        rdRulesetId = ruleset ? ruleset.id : null;
        rdById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>目标 URL</th><th>状态码</th><th>查询串</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => {
            const f = rdFieldsOf(r);
            const on = r.enabled !== false;
            return `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:300px">${esc(f.expression || '-')}</td>
            <td class="mono" style="max-width:280px">${esc(f.target_url || '-')}</td>
            <td><span class="badge info">${esc(String(f.status_code))}</span></td>
            <td>${f.preserve_query_string ? '保留' : '不保留'}</td>
            <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
            <td class="col-actions">
              <button class="btn small" data-rd-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-rd-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
              <button class="btn small danger" data-rd-del="${esc(r.id)}" data-rd-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`;
          }).join('')}</tbody></table>
          <p class="hint">规则按顺序求值；目标 URL 可使用 <code>http://</code> 或 <code>https://</code>。</p></div>`
          : emptyState('暂无动态重定向规则', '使用上方表单添加第一条规则，例如把旧域名跳转到新域名。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-rd-edit]').forEach((b) => b.onclick = () => {
          const r = rdById.get(b.dataset.rdEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          const f = rdFieldsOf(r);
          rdEditing = r;
          document.getElementById('rd-desc').value = f.description;
          document.getElementById('rd-expr').value = f.expression;
          document.getElementById('rd-status').value = String(f.status_code);
          document.getElementById('rd-target').value = f.target_url;
          document.getElementById('rd-preserve').checked = f.preserve_query_string;
          document.getElementById('rd-edit-name').textContent = r.description || r.id;
          document.getElementById('rd-edit-hint').style.display = '';
          document.getElementById('rd-add').textContent = '保存修改';
          document.getElementById('rd-cancel').style.display = '';
          document.getElementById('rd-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-rd-toggle]').forEach((b) => b.onclick = async () => {
          const r = rdById.get(b.dataset.rdToggle);
          if (!r || !rdRulesetId) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            const next = !(r.enabled !== false);
            await cf('PATCH', `/zones/${zid}/rulesets/${rdRulesetId}/rules/${encodeURIComponent(r.id)}`,
              rdPayload(rdFieldsOf(r), next));
            toast(next ? '已启用重定向规则' : '已停用重定向规则');
            loadRd();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        out.querySelectorAll('[data-rd-del]').forEach((b) => b.onclick = async () => {
          if (!rdRulesetId) return;
          const ok = await confirmDanger({
            title: '删除重定向规则',
            message: `删除规则 <b>${esc(b.dataset.rdDesc)}</b>？删除后该跳转立即停止生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${rdRulesetId}/rules/${encodeURIComponent(b.dataset.rdDel)}`);
            toast('重定向规则已删除');
            if (rdEditing && rdEditing.id === b.dataset.rdDel) resetRdForm();
            loadRd();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    document.getElementById('rd-cancel').onclick = resetRdForm;
    document.getElementById('rd-add').onclick = async () => {
      const zid = document.getElementById('ru-zone').value;
      const expression = document.getElementById('rd-expr').value.trim();
      const description = document.getElementById('rd-desc').value.trim();
      const statusRaw = document.getElementById('rd-status').value;
      const statusCode = Number(statusRaw);
      const targetUrl = document.getElementById('rd-target').value.trim();
      const preserve = !!document.getElementById('rd-preserve').checked;
      if (!expression) return toast('请填写规则表达式（例如 true 或 (http.host eq "old.example.com")）', true);
      if (!REDIRECT_STATUSES.some(([v]) => v === statusCode)) return toast('状态码不在支持列表', true);
      if (!/^https?:\/\/[^\s]+$/i.test(targetUrl)) {
        return toast('目标 URL 必须以 http:// 或 https:// 开头，且不含空白字符', true);
      }
      const fields = {
        expression, description, status_code: statusCode, target_url: targetUrl, preserve_query_string: preserve,
      };
      const btn = document.getElementById('rd-add');
      btn.disabled = true;
      try {
        if (rdEditing) {
          await cf('PATCH', `/zones/${zid}/rulesets/${rdRulesetId}/rules/${encodeURIComponent(rdEditing.id)}`,
            rdPayload(fields, rdEditing.enabled !== false));
          toast('重定向规则已更新');
          resetRdForm();
          loadRd();
          return;
        }
        const payload = rdPayload(fields, true);
        if (rdRulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${rdRulesetId}/rules`, payload);
        } else {
          // 该 zone 尚无动态重定向规则集：创建入口规则集并带上首条规则
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'Dynamic redirect rules',
            kind: 'zone',
            phase: 'http_request_dynamic_redirect',
            rules: [payload],
          });
        }
        toast('重定向规则已添加');
        loadRd();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };

    // ---- URL 重写（http_request_transform）----
    let tfRulesetId = null;
    let tfEditing = null;
    let tfById = new Map();

    const resetTfForm = () => {
      tfEditing = null;
      document.getElementById('tf-edit-hint').style.display = 'none';
      document.getElementById('tf-add').textContent = '添加规则';
      document.getElementById('tf-cancel').style.display = 'none';
      document.getElementById('tf-desc').value = '';
      document.getElementById('tf-expr').value = '';
      document.getElementById('tf-path').value = '';
    };

    const loadTf = async () => {
      const zid = document.getElementById('ru-zone').value;
      const out = document.getElementById('tf-out');
      if (!out) return;
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          const r = await cf('GET', `/zones/${zid}/rulesets/phases/http_request_transform/entrypoint`);
          ruleset = r.result;
        } catch (e) {
          if (e.status !== 404) throw e; // 尚未创建 URL 重写规则集属正常情况
        }
        const rules = (ruleset && ruleset.rules) || [];
        tfRulesetId = ruleset ? ruleset.id : null;
        tfById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>重写路径</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => {
            const f = tfFieldsOf(r);
            const on = r.enabled !== false;
            return `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:360px">${esc(f.expression || '-')}</td>
            <td class="mono">${esc(f.path || '-')}</td>
            <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
            <td class="col-actions">
              <button class="btn small" data-tf-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-tf-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
              <button class="btn small danger" data-tf-del="${esc(r.id)}" data-tf-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`;
          }).join('')}</tbody></table>
          <p class="hint">规则按顺序求值；仅改写上游请求 URI，不改变浏览器地址栏。</p></div>`
          : emptyState('暂无 URL 重写规则', '使用上方表单添加第一条规则，例如把 /blog/ 开头的请求改写到 /marketing/。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-tf-edit]').forEach((b) => b.onclick = () => {
          const r = tfById.get(b.dataset.tfEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          const f = tfFieldsOf(r);
          tfEditing = r;
          document.getElementById('tf-desc').value = f.description;
          document.getElementById('tf-expr').value = f.expression;
          document.getElementById('tf-path').value = f.path;
          document.getElementById('tf-edit-name').textContent = r.description || r.id;
          document.getElementById('tf-edit-hint').style.display = '';
          document.getElementById('tf-add').textContent = '保存修改';
          document.getElementById('tf-cancel').style.display = '';
          document.getElementById('tf-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-tf-toggle]').forEach((b) => b.onclick = async () => {
          const r = tfById.get(b.dataset.tfToggle);
          if (!r || !tfRulesetId) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            const next = !(r.enabled !== false);
            await cf('PATCH', `/zones/${zid}/rulesets/${tfRulesetId}/rules/${encodeURIComponent(r.id)}`,
              tfPayload(tfFieldsOf(r), next));
            toast(next ? '已启用重写规则' : '已停用重写规则');
            loadTf();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        out.querySelectorAll('[data-tf-del]').forEach((b) => b.onclick = async () => {
          if (!tfRulesetId) return;
          const ok = await confirmDanger({
            title: '删除 URL 重写规则',
            message: `删除规则 <b>${esc(b.dataset.tfDesc)}</b>？删除后该重写立即停止生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${tfRulesetId}/rules/${encodeURIComponent(b.dataset.tfDel)}`);
            toast('URL 重写规则已删除');
            if (tfEditing && tfEditing.id === b.dataset.tfDel) resetTfForm();
            loadTf();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    document.getElementById('tf-cancel').onclick = resetTfForm;
    document.getElementById('tf-add').onclick = async () => {
      const zid = document.getElementById('ru-zone').value;
      const expression = document.getElementById('tf-expr').value.trim();
      const description = document.getElementById('tf-desc').value.trim();
      const path = document.getElementById('tf-path').value.trim();
      if (!expression) return toast('请填写规则表达式（例如 (starts_with(http.request.uri.path, "/blog/"))）', true);
      if (!/^\/[^\s]*$/.test(path)) return toast('重写路径必须以 / 开头，且不含空白字符', true);
      const fields = { expression, description, path };
      const btn = document.getElementById('tf-add');
      btn.disabled = true;
      try {
        if (tfEditing) {
          await cf('PATCH', `/zones/${zid}/rulesets/${tfRulesetId}/rules/${encodeURIComponent(tfEditing.id)}`,
            tfPayload(fields, tfEditing.enabled !== false));
          toast('URL 重写规则已更新');
          resetTfForm();
          loadTf();
          return;
        }
        const payload = tfPayload(fields, true);
        if (tfRulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${tfRulesetId}/rules`, payload);
        } else {
          // 该 zone 尚无 URL 重写规则集：创建入口规则集并带上首条规则
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'URL rewrite rules',
            kind: 'zone',
            phase: 'http_request_transform',
            rules: [payload],
          });
        }
        toast('URL 重写规则已添加');
        loadTf();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };

    document.getElementById('ru-zone').onchange = () => {
      const zid = document.getElementById('ru-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      resetRdForm();
      resetTfForm();
      loadRd();
      loadTf();
    };

    await Promise.all([loadRd(), loadTf()]);
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="rules"'), ctx.e);
    bindRetry('#/rules');
  }
}

export { viewRules };
