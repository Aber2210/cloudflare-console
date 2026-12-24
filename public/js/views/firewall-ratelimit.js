/* Cloudflare Console — 视图：防火墙 · 速率限制规则卡片（http_ratelimit）
 * 渲染由 firewall.js 提供，本模块只负责该规则族的列表/新增/原地编辑/启停/删除。
 */
'use strict';
import {
  esc, toast, cf, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

export const RATE_LIMIT_ACTIONS = [
  ['block', '阻止 (block)'],
  ['managed_challenge', '托管质询'],
  ['js_challenge', 'JS 质询'],
];;
export const RATE_LIMIT_PERIODS = [
  [10, '10 秒'],
  [60, '1 分钟'],
  [120, '2 分钟'],
  [600, '10 分钟'],
  [3600, '1 小时'],
];;

export function mountRateLimitRules() {
    let rlRulesetId = null;
    let rlEditing = null;
    let rlById = new Map();

    const rlPayload = (r) => {
      const lim = r.ratelimit || {};
      return {
        action: r.action,
        expression: r.expression,
        description: r.description || '',
        enabled: r.enabled !== false,
        ratelimit: {
          characteristics: Array.isArray(lim.characteristics) && lim.characteristics.length
            ? [...lim.characteristics] : ['ip.src'],
          period: lim.period,
          requests_per_period: lim.requests_per_period,
          mitigation_timeout: lim.mitigation_timeout,
        },
      };
    };

    const resetRlForm = () => {
      rlEditing = null;
      document.getElementById('rl-edit-hint').style.display = 'none';
      document.getElementById('rl-add').textContent = '添加规则';
      document.getElementById('rl-cancel').style.display = 'none';
      document.getElementById('rl-desc').value = '';
      document.getElementById('rl-expr').value = '';
      document.getElementById('rl-action').value = 'block';
      document.getElementById('rl-req').value = '100';
      document.getElementById('rl-period').value = '10';
      document.getElementById('rl-mit').value = '60';
    };

    const loadRl = async () => {
      const zid = document.getElementById('f-zone').value;
      const out = document.getElementById('rl-out');
      if (!out) return;
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          const r = await cf('GET', `/zones/${zid}/rulesets/phases/http_ratelimit/entrypoint`);
          ruleset = r.result;
        } catch (e) {
          if (e.status !== 404) throw e; // 尚未创建限流规则集属正常情况
        }
        const rules = (ruleset && ruleset.rules) || [];
        rlRulesetId = ruleset ? ruleset.id : null;
        rlById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>动作</th><th>阈值</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => {
            const lim = r.ratelimit || {};
            const on = r.enabled !== false;
            return `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:340px">${esc(r.expression || '-')}</td>
            <td><span class="badge ${r.action === 'block' ? 'no' : 'info'}">${esc(r.action)}</span></td>
            <td class="mono">${esc(String(lim.requests_per_period ?? '-'))} 次 / ${esc(String(lim.period ?? '-'))} 秒<br><span class="dim">缓解 ${esc(String(lim.mitigation_timeout ?? '-'))} 秒</span></td>
            <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
            <td class="col-actions">
              <button class="btn small" data-rl-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-rl-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
              <button class="btn small danger" data-rl-del="${esc(r.id)}" data-rl-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`;
          }).join('')}</tbody></table>
          <p class="hint">计数特征：ip.src；规则按顺序求值。免费版最多 1 条、周期 10 秒。</p></div>`
          : emptyState('暂无速率限制规则', '使用上方表单添加第一条规则，例如限制单个 IP 对 /login 的请求频率。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-rl-edit]').forEach((b) => b.onclick = () => {
          const r = rlById.get(b.dataset.rlEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          const lim = r.ratelimit || {};
          rlEditing = r;
          document.getElementById('rl-desc').value = r.description || '';
          document.getElementById('rl-expr').value = r.expression || '';
          document.getElementById('rl-action').value = r.action || 'block';
          document.getElementById('rl-req').value = String(lim.requests_per_period ?? 100);
          document.getElementById('rl-period').value = String(lim.period ?? 10);
          document.getElementById('rl-mit').value = String(lim.mitigation_timeout ?? 60);
          document.getElementById('rl-edit-name').textContent = r.description || r.id;
          document.getElementById('rl-edit-hint').style.display = '';
          document.getElementById('rl-add').textContent = '保存修改';
          document.getElementById('rl-cancel').style.display = '';
        });

        out.querySelectorAll('[data-rl-toggle]').forEach((b) => b.onclick = async () => {
          const r = rlById.get(b.dataset.rlToggle);
          if (!r || !rlRulesetId) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            const next = !(r.enabled !== false);
            await cf('PATCH', `/zones/${zid}/rulesets/${rlRulesetId}/rules/${encodeURIComponent(r.id)}`, {
              ...rlPayload(r), enabled: next,
            });
            toast(next ? '已启用速率限制规则' : '已停用速率限制规则');
            loadRl();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        out.querySelectorAll('[data-rl-del]').forEach((b) => b.onclick = async () => {
          if (!rlRulesetId) return;
          const ok = await confirmDanger({
            title: '删除速率限制规则',
            message: `删除规则 <b>${esc(b.dataset.rlDesc)}</b>？删除后该限流立即停止生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${rlRulesetId}/rules/${encodeURIComponent(b.dataset.rlDel)}`);
            toast('速率限制规则已删除');
            if (rlEditing && rlEditing.id === b.dataset.rlDel) resetRlForm();
            loadRl();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    document.getElementById('rl-cancel').onclick = resetRlForm;
    document.getElementById('rl-add').onclick = async () => {
      const zid = document.getElementById('f-zone').value;
      const expression = document.getElementById('rl-expr').value.trim();
      const action = document.getElementById('rl-action').value;
      const description = document.getElementById('rl-desc').value.trim();
      const reqText = String(document.getElementById('rl-req').value || '').trim();
      const period = Number(document.getElementById('rl-period').value);
      const mitText = String(document.getElementById('rl-mit').value || '').trim();
      if (!expression) return toast('请填写规则表达式（例如 true 或 (http.request.uri.path eq "/login")）', true);
      if (!/^\d+$/.test(reqText) || Number(reqText) < 1 || Number(reqText) > 1000000) {
        return toast('阈值（requests_per_period）必须是 1–1000000 的整数', true);
      }
      if (!RATE_LIMIT_PERIODS.some(([v]) => v === period)) return toast('周期不在支持列表', true);
      if (!/^\d+$/.test(mitText) || Number(mitText) < 10 || Number(mitText) > 86400) {
        return toast('缓解时间（mitigation_timeout）必须是 10–86400 秒的整数', true);
      }
      const payload = {
        action, expression, description, enabled: true,
        ratelimit: {
          characteristics: ['ip.src'],
          period,
          requests_per_period: Number(reqText),
          mitigation_timeout: Number(mitText),
        },
      };
      const btn = document.getElementById('rl-add');
      btn.disabled = true;
      try {
        if (rlEditing) {
          await cf('PATCH', `/zones/${zid}/rulesets/${rlRulesetId}/rules/${encodeURIComponent(rlEditing.id)}`, {
            ...payload, enabled: rlEditing.enabled !== false,
          });
          toast('速率限制规则已更新');
          resetRlForm();
          loadRl();
          return;
        }
        if (rlRulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${rlRulesetId}/rules`, payload);
        } else {
          // 该 zone 尚无速率限制规则集：创建入口规则集并带上首条规则
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'Rate limiting rules',
            kind: 'zone',
            phase: 'http_ratelimit',
            rules: [payload],
          });
        }
        toast('速率限制规则已添加');
        loadRl();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };
  return { load: loadRl, reset: resetRlForm };
}
