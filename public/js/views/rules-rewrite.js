/* Cloudflare Console — 视图：Rules · URL 重写卡片（http_request_transform）
 * 渲染由 rules.js 提供；本模块负责该规则族的读取/新增/原地编辑/删除与载荷构造。
 */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';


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

export function mountRewriteRules() {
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

  return { load: loadTf, reset: resetTfForm };
}
