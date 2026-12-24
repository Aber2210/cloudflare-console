/* Cloudflare Console — 视图：Rules · 动态重定向卡片（http_request_dynamic_redirect）
 * 渲染由 rules.js 提供；本模块负责该规则族的读取/新增/原地编辑/删除与载荷构造。
 */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';


export const REDIRECT_STATUSES = [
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

export function mountRedirectRules() {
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

  return { load: loadRd, reset: resetRdForm };
}
