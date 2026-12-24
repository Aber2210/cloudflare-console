/* Cloudflare Console — 视图：防火墙 · WAF 托管规则集卡片（http_request_firewall_managed）
 * 渲染由 firewall.js 提供，本模块只负责托管规则集目录读取与 execute 规则的部署/编辑/启停/移除。
 */
'use strict';
import {
  esc, toast, cf, pickAccount, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

export function mountManagedRulesets() {
    let mgCatalog = [];
    let mgRulesetId = null;
    let mgEditing = null;
    let mgById = new Map();

    const resetMgForm = () => {
      mgEditing = null;
      const hint = document.getElementById('mg-edit-hint');
      if (hint) hint.style.display = 'none';
      const add = document.getElementById('mg-deploy');
      if (add) add.textContent = '部署规则';
      const cancel = document.getElementById('mg-cancel');
      if (cancel) cancel.style.display = 'none';
      const sel = document.getElementById('mg-ruleset');
      if (sel) {
        sel.disabled = false;
        if (mgCatalog.length) sel.value = mgCatalog[0].id;
      }
      const expr = document.getElementById('mg-expr');
      if (expr) expr.value = 'true';
      const desc = document.getElementById('mg-desc');
      if (desc) desc.value = '';
    };

    const loadManaged = async () => {
      const zid = document.getElementById('f-zone').value;
      const out = document.getElementById('mg-out');
      const sel = document.getElementById('mg-ruleset');
      const catHint = document.getElementById('mg-cat-hint');
      if (!out || !sel) return;
      out.innerHTML = loadingState();
      try {
        const acc = pickAccount();
        const cfAcc = acc && acc.cfAccountId;
        const [catRes, epRes] = await Promise.all([
          cfAcc ? cf('GET', `/accounts/${cfAcc}/rulesets`).catch((e) => ({ __err: e }))
            : Promise.resolve({ __err: new Error('尚未绑定 Cloudflare 账户 ID') }),
          cf('GET', `/zones/${zid}/rulesets/phases/http_request_firewall_managed/entrypoint`).catch((e) => {
            if (e.status === 404) return null; // 尚未部署托管规则集
            throw e;
          }),
        ]);
        let catalogErr = null;
        if (catRes && catRes.__err) {
          catalogErr = catRes.__err;
          mgCatalog = [];
        } else {
          mgCatalog = ((catRes && catRes.result) || []).filter((rs) =>
            rs && (rs.kind === 'managed' || rs.phase === 'http_request_firewall_managed'));
        }
        const prior = sel.value;
        sel.innerHTML = mgCatalog.length
          ? mgCatalog.map((rs) => `<option value="${esc(rs.id)}">${esc(rs.name || rs.id)}</option>`).join('')
          : '<option value="">（未发现可用托管规则集）</option>';
        if (mgEditing) {
          const curId = (mgEditing.action_parameters && mgEditing.action_parameters.id) || '';
          if (curId && !mgCatalog.some((rs) => rs.id === curId)) {
            const o = document.createElement('option');
            o.value = curId;
            o.textContent = `${curId}（当前已部署）`;
            sel.appendChild(o);
          }
          if (curId) sel.value = curId;
          sel.disabled = true;
        } else {
          sel.disabled = false;
          if (prior && Array.from(sel.options).some((o) => o.value === prior)) sel.value = prior;
          else if (mgCatalog.length) sel.value = mgCatalog[0].id;
        }
        if (catHint) {
          catHint.textContent = catalogErr
            ? `无法读取账户托管规则集列表：${catalogErr.message}（仍可查看、启停或移除已部署规则）`
            : `已发现 ${mgCatalog.length} 个托管规则集${cfAcc ? `（账户 ${cfAcc}）` : ''}`;
        }

        const ruleset = epRes ? epRes.result : null;
        const rules = (ruleset && Array.isArray(ruleset.rules)) ? ruleset.rules : [];
        mgRulesetId = ruleset ? ruleset.id : null;
        mgById = new Map(rules.map((r) => [r.id, r]));
        const nameOf = (id) => {
          const hit = mgCatalog.find((rs) => rs.id === id);
          return hit ? (hit.name || id) : (id || '-');
        };

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>托管规则集</th><th>表达式</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => {
            const on = r.enabled !== false;
            const mid = (r.action_parameters && r.action_parameters.id) || '';
            return `<tr>
            <td>${esc(r.description || '-')}</td>
            <td><span title="${esc(mid)}">${esc(nameOf(mid))}</span></td>
            <td class="mono" style="max-width:360px">${esc(r.expression || '-')}</td>
            <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
            <td class="col-actions">
              <button class="btn small" data-mg-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-mg-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
              <button class="btn small danger" data-mg-del="${esc(r.id)}" data-mg-desc="${esc(r.description || r.id)}">移除</button>
            </td>
          </tr>`;
          }).join('')}</tbody></table>
          <p class="hint">execute 规则按顺序求值；同一托管规则集可以部署多条，移除规则立即停止生效。</p></div>`
          : emptyState('尚未部署托管规则集', '使用上方表单选择账户托管规则集并部署第一条 execute 规则。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-mg-edit]').forEach((b) => b.onclick = () => {
          const r = mgById.get(b.dataset.mgEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          const mid = (r.action_parameters && r.action_parameters.id) || '';
          mgEditing = r;
          if (mid) {
            if (!Array.from(sel.options).some((o) => o.value === mid)) {
              const o = document.createElement('option');
              o.value = mid;
              o.textContent = `${mid}（当前已部署）`;
              sel.appendChild(o);
            }
            sel.value = mid;
          }
          sel.disabled = true;
          document.getElementById('mg-expr').value = r.expression || 'true';
          document.getElementById('mg-desc').value = r.description || '';
          document.getElementById('mg-edit-name').textContent = r.description || r.id;
          document.getElementById('mg-edit-hint').style.display = '';
          document.getElementById('mg-deploy').textContent = '保存修改';
          document.getElementById('mg-cancel').style.display = '';
          document.getElementById('mg-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-mg-toggle]').forEach((b) => b.onclick = async () => {
          const r = mgById.get(b.dataset.mgToggle);
          if (!r || !mgRulesetId) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            const next = !(r.enabled !== false);
            await cf('PATCH', `/zones/${zid}/rulesets/${mgRulesetId}/rules/${encodeURIComponent(r.id)}`, {
              action: r.action || 'execute',
              action_parameters: r.action_parameters || {},
              expression: r.expression || '',
              description: r.description || '',
              enabled: next,
            });
            toast(next ? '已启用托管规则集规则' : '已停用托管规则集规则');
            loadManaged();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        out.querySelectorAll('[data-mg-del]').forEach((b) => b.onclick = async () => {
          if (!mgRulesetId) return;
          const ok = await confirmDanger({
            title: '移除托管规则集规则',
            message: `从当前域名移除 <b>${esc(b.dataset.mgDesc)}</b>？移除后该托管规则集不再对匹配流量生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${mgRulesetId}/rules/${encodeURIComponent(b.dataset.mgDel)}`);
            toast('托管规则集规则已移除');
            if (mgEditing && mgEditing.id === b.dataset.mgDel) resetMgForm();
            loadManaged();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    document.getElementById('mg-cancel').onclick = () => {
      resetMgForm();
      loadManaged();
    };
    document.getElementById('mg-deploy').onclick = async () => {
      const zid = document.getElementById('f-zone').value;
      const managedId = String(document.getElementById('mg-ruleset').value || '').trim();
      const expression = document.getElementById('mg-expr').value.trim();
      const description = document.getElementById('mg-desc').value.trim();
      if (!/^[a-f0-9]{32}$/i.test(managedId)) {
        return toast('请选择有效的托管规则集（规则集 ID 应为 32 位十六进制）', true);
      }
      if (!expression) return toast('请填写规则表达式（例如 true 或 (http.request.uri.path contains "/admin")）', true);
      const btn = document.getElementById('mg-deploy');
      btn.disabled = true;
      try {
        if (mgEditing) {
          const origAp = mgEditing.action_parameters || {};
          await cf('PATCH', `/zones/${zid}/rulesets/${mgRulesetId}/rules/${encodeURIComponent(mgEditing.id)}`, {
            action: mgEditing.action || 'execute',
            action_parameters: { ...origAp, id: managedId },
            expression,
            description,
            enabled: mgEditing.enabled !== false,
          });
          toast('托管规则集规则已更新');
          resetMgForm();
          loadManaged();
          return;
        }
        const rule = {
          action: 'execute',
          action_parameters: { id: managedId, version: 'latest' },
          expression,
          description,
          enabled: true,
        };
        if (mgRulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${mgRulesetId}/rules`, rule);
        } else {
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'WAF managed rules',
            kind: 'zone',
            phase: 'http_request_firewall_managed',
            rules: [rule],
          });
        }
        toast('托管规则集规则已部署');
        loadManaged();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };
  return { load: loadManaged, reset: resetMgForm };
}
