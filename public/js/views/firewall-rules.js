/* Cloudflare Console — 视图：防火墙 · 自定义规则卡片（http_request_firewall_custom）
 * 渲染由 firewall.js 提供，本模块只负责该规则族的列表/新增/原地编辑/删除。
 */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

export const FIREWALL_ACTIONS = [
  ['block', '阻止 (block)'],
  ['managed_challenge', '托管质询'],
  ['js_challenge', 'JS 质询'],
  ['interactive_challenge', '交互式质询'],
  ['skip', '跳过 (skip)'],
];;

export function mountFirewallRules() {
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
        applyWriteGuards(out);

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
  return { load, reset: resetForm };
}
