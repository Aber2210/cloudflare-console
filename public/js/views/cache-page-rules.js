/* Cloudflare Console — 页面规则视图（Page Rules 兼容层，从 cache.js 拆出） */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

// ==================== 视图：页面规则（Page Rules 兼容层） ====================
const PR_TTL = {
  30: '30 秒', 60: '1 分钟', 300: '5 分钟', 1200: '20 分钟', 1800: '30 分钟',
  3600: '1 小时', 7200: '2 小时', 10800: '3 小时', 14400: '4 小时', 18000: '5 小时',
  28800: '8 小时', 43200: '12 小时', 57600: '16 小时', 72000: '20 小时',
  86400: '1 天', 172800: '2 天', 259200: '3 天', 345600: '4 天', 432000: '5 天',
  518400: '6 天', 604800: '1 周', 1209600: '2 周', 2592000: '1 个月', 5184000: '2 个月',
  7776000: '3 个月', 15552000: '6 个月', 31536000: '1 年',
};
const PR_ACTIONS = {
  always_use_https: { label: '强制 HTTPS', values: [['on', '开启']] },
  ssl: { label: 'SSL 模式', values: [['off', 'Off'], ['flexible', 'Flexible'], ['full', 'Full'], ['strict', 'Full (strict)']] },
  cache_level: {
    label: '缓存级别',
    values: [['bypass', '绕过缓存'], ['basic', 'Basic'], ['simplified', 'Simplified'],
      ['aggressive', 'Aggressive'], ['cache_everything', '全部缓存']],
  },
  edge_cache_ttl: { label: '边缘缓存 TTL', values: Object.entries(PR_TTL).map(([k, v]) => [k, v]) },
  browser_cache_ttl: { label: '浏览器缓存 TTL', values: [['0', '遵循源站'], ...Object.entries(PR_TTL).map(([k, v]) => [k, v])] },
  forwarding_url: { label: '转发 URL', forward: true },
  security_level: {
    label: '安全级别',
    values: [['off', '关闭'], ['essentially_off', '基本关闭'], ['low', '低'], ['medium', '中'],
      ['high', '高'], ['under_attack', "I'm Under Attack"]],
  },
  disable_security: { label: '关闭安全检查', values: [['on', '开启']] },
};

function prDescribe(a) {
  const meta = PR_ACTIONS[a.id];
  const label = meta ? meta.label : a.id;
  if (a.id === 'forwarding_url') {
    const v = a.value || {};
    return `转发 → ${v.url || '-'}（${v.status_code || 302}）`;
  }
  let val = a.value;
  if (a.id === 'edge_cache_ttl' || a.id === 'browser_cache_ttl') {
    val = a.id === 'browser_cache_ttl' && Number(a.value) === 0
      ? '遵循源站' : (PR_TTL[a.value] || `${a.value} 秒`);
  } else if (meta && meta.values) {
    const hit = meta.values.find((x) => x[0] === String(a.value));
    if (hit) val = hit[1];
  }
  return `${label}: ${val}`;
}

async function viewPageRules(ctx) {
  layout('#/page-rules', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="page-rules"'), ctx.e);
      bindRetry('#/page-rules');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '页面规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;
    const actionOpts = Object.entries(PR_ACTIONS)
      .map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">域名</label>
          <select id="pr-zone" style="max-width:240px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
          <span class="dim">按优先级从上到下匹配，命中即停止</span>
        </div>
        ${zonePickerHint(truncated)}

        <div class="banner warn" style="margin:12px 0">
          页面规则（Page Rules）是旧机制，Cloudflare 已建议迁移到 Rules（缓存规则 / 配置规则 / 重定向规则）。
          存量规则仍然生效，且<b>优先级高于 Cache Rules</b>；新建请优先使用「缓存规则」。
        </div>

        <div class="subsection">
          <h2 id="pr-form-title">新建页面规则</h2>
          <div id="pr-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
            正在编辑 <b id="pr-edit-name"></b>（优先级 <b id="pr-edit-prio"></b>）。保存是原地更新，
            <b>不会改变它的优先级</b>——这也是加编辑入口的原因：删除再新建会把规则顶到最前面。
          </div>
          <div id="pr-keep-hint" class="hint" style="display:none;margin:0 0 10px"></div>
          <div class="inline-form">
            <div style="flex:2"><label>URL 匹配（支持 <code>*</code> 通配）</label>
              <input id="pr-url" class="mono" placeholder="*example.com/blog/*" /></div>
            <div><label>动作</label><select id="pr-action">${actionOpts}</select></div>
            <div><label>值</label><select id="pr-value"></select></div>
          </div>
          <div class="inline-form" id="pr-forward-row" style="margin-top:8px;display:none">
            <div style="flex:2"><label>转发目标 URL</label>
              <input id="pr-fwd-url" class="mono" placeholder="https://example.com/new/$1" /></div>
            <div><label>状态码</label>
              <select id="pr-fwd-code"><option value="301">301 永久</option><option value="302" selected>302 临时</option></select></div>
          </div>
          <div class="inline-form" style="margin-top:8px">
            <div style="flex:0"><button class="btn primary" id="pr-add">添加规则</button></div>
            <div style="flex:0"><button class="btn" id="pr-cancel" style="display:none">取消编辑</button></div>
          </div>
          <div class="hint" style="margin-top:6px">
            匹配示例：<code>example.com/*</code> 全站；<code>*example.com/admin*</code> 管理路径；<code>*example.com/*.jpg</code> 图片。
            新规则默认置于最高优先级（priority 1）。
          </div>
        </div>

        <div id="pr-out" style="margin-top:14px">${loadingState()}</div>
      </div>`, ctx.e);

    const actionSel = document.getElementById('pr-action');
    const valueSel = document.getElementById('pr-value');
    const fwdRow = document.getElementById('pr-forward-row');
    let editing = null;        // 正在编辑的规则对象；null = 新建
    let rulesById = new Map();

    const syncValueOptions = (preferred) => {
      const meta = PR_ACTIONS[actionSel.value];
      const isFwd = !!(meta && meta.forward);
      fwdRow.style.display = isFwd ? '' : 'none';
      valueSel.disabled = isFwd;
      valueSel.innerHTML = isFwd
        ? '<option value="">见下方转发目标</option>'
        : (meta && meta.values ? meta.values.map(([k, v]) =>
          `<option value="${esc(k)}" ${preferred === k ? 'selected' : ''}>${esc(v)}</option>`).join('') : '');
    };
    actionSel.onchange = () => syncValueOptions();
    syncValueOptions();

    const load = async () => {
      const zid = document.getElementById('pr-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      const out = document.getElementById('pr-out');
      out.innerHTML = loadingState();
      try {
        const r = await cf('GET', `/zones/${zid}/pagerules?order=priority&direction=asc`);
        const rules = r.result || [];
        rulesById = new Map(rules.map((rule) => [rule.id, rule]));
        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th style="width:64px">优先级</th><th>URL 匹配</th><th>动作</th><th style="width:90px">状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((rule) => {
            const target = (rule.targets || [])[0];
            const url = target && target.constraint ? target.constraint.value : '-';
            const acts = (rule.actions || []).map((a) =>
              `<div class="dim">${esc(prDescribe(a))}</div>`).join('') || '<span class="dim">-</span>';
            const on = rule.status === 'active';
            return `<tr>
              <td class="mono">${rule.priority ?? '-'}</td>
              <td class="mono" style="max-width:320px">${esc(url)}</td>
              <td>${acts}</td>
              <td>${on ? '<span class="badge ok">启用</span>' : '<span class="badge">停用</span>'}</td>
              <td class="col-actions">
                <button class="btn small" data-pr-edit="${esc(rule.id)}">编辑</button>
                <button class="btn small" data-pr-toggle="${esc(rule.id)}" data-pr-on="${on ? '1' : '0'}">${on ? '停用' : '启用'}</button>
                <button class="btn small danger" data-pr-del="${esc(rule.id)}" data-pr-url="${esc(url)}">删除</button>
              </td>
            </tr>`;
          }).join('')}</tbody></table></div>`
          : emptyState('暂无页面规则', '用上方表单添加第一条；新账户通常没有存量规则。');

        out.querySelectorAll('[data-pr-edit]').forEach((b) => b.onclick = () => {
          const rule = rulesById.get(b.dataset.prEdit);
          if (!rule) return toast('规则已变化，请刷新后重试', true);
          const target = (rule.targets || [])[0];
          const act = (rule.actions || [])[0] || {};
          editing = rule;
          document.getElementById('pr-url').value = (target && target.constraint && target.constraint.value) || '';
          actionSel.value = act.id || 'always_use_https';
          syncValueOptions(typeof act.value === 'string' ? act.value : undefined);
          if (act.id === 'forwarding_url') {
            const v = act.value || {};
            document.getElementById('pr-fwd-url').value = v.url || '';
            document.getElementById('pr-fwd-code').value = String(v.status_code || 302);
          }
          document.getElementById('pr-form-title').textContent = '编辑页面规则';
          document.getElementById('pr-edit-name').textContent =
            (target && target.constraint && target.constraint.value) || rule.id;
          document.getElementById('pr-edit-prio').textContent = String(rule.priority ?? '-');
          document.getElementById('pr-edit-hint').style.display = '';
          // 一条页面规则可以有多个动作，表单只能编辑其中一个：把"其余动作会原样保留"
          // 明说出来，否则用户以为保存后只剩表单里这一个。
          const keep = (rule.actions || []).filter((a) => a.id !== act.id);
          const keepEl = document.getElementById('pr-keep-hint');
          keepEl.textContent = keep.length
            ? `本条规则还有 ${keep.length} 个动作（${keep.map((a) => prDescribe(a)).join('、')}），保存时原样保留`
            : '';
          keepEl.style.display = keep.length ? '' : 'none';
          document.getElementById('pr-add').textContent = '保存修改';
          document.getElementById('pr-cancel').style.display = '';
          document.getElementById('pr-url').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-pr-toggle]').forEach((b) => b.onclick = async () => {
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/pagerules/${b.dataset.prToggle}`,
              { status: b.dataset.prOn === '1' ? 'disabled' : 'active' });
            toast('规则状态已更新'); load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
        out.querySelectorAll('[data-pr-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '删除页面规则',
            message: `删除匹配 <b class="mono">${esc(b.dataset.prUrl)}</b> 的规则？删除后该路径回落到下一条规则或默认行为。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/pagerules/${b.dataset.prDel}`);
            toast('规则已删除'); load();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    const resetForm = () => {
      editing = null;
      document.getElementById('pr-form-title').textContent = '新建页面规则';
      document.getElementById('pr-edit-hint').style.display = 'none';
      document.getElementById('pr-keep-hint').style.display = 'none';
      document.getElementById('pr-add').textContent = '添加规则';
      document.getElementById('pr-cancel').style.display = 'none';
      document.getElementById('pr-url').value = '';
      document.getElementById('pr-fwd-url').value = '';
    };
    document.getElementById('pr-cancel').onclick = resetForm;

    document.getElementById('pr-zone').onchange = load;

    document.getElementById('pr-add').onclick = async () => {
      const zid = document.getElementById('pr-zone').value;
      const url = document.getElementById('pr-url').value.trim();
      if (!url) return toast('请填写 URL 匹配模式', true);
      if (!url.includes('*')) return toast('URL 匹配模式必须包含 * 通配符', true);

      const actionId = actionSel.value;
      let action;
      if (actionId === 'forwarding_url') {
        const target = document.getElementById('pr-fwd-url').value.trim();
        if (!target) return toast('请填写转发目标 URL', true);
        action = {
          id: 'forwarding_url',
          value: { url: target, status_code: Number(document.getElementById('pr-fwd-code').value) || 302 },
        };
      } else {
        action = { id: actionId, value: valueSel.value };
      }

      try {
        if (editing) {
          // 原地更新：priority / status 沿用原规则——编辑不该让规则插队，也不该顺手把它启用。
          // PUT 是整条替换语义，只提交表单里那一个动作会把同规则的其余动作静默删掉：
          // 保留其余动作，只替换 id 相同的那个（换动作类型时等于"替换"）。
          await cf('PUT', `/zones/${zid}/pagerules/${encodeURIComponent(editing.id)}`, {
            targets: [{ target: 'url', constraint: { operator: 'matches', value: url } }],
            actions: [action, ...(editing.actions || []).filter((a) => a.id !== action.id)],
            status: editing.status === 'disabled' ? 'disabled' : 'active',
            priority: editing.priority,
          });
          toast('页面规则已更新（优先级不变）');
          resetForm();
          load();
          return;
        }
        await cf('POST', `/zones/${zid}/pagerules`, {
          targets: [{ target: 'url', constraint: { operator: 'matches', value: url } }],
          actions: [action],
          status: 'active',
          priority: 1,
        });
        toast('页面规则已添加');
        document.getElementById('pr-url').value = '';
        load();
      } catch (e) { toast(e.message, true); }
    };

    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="page-rules"'), ctx.e);
    bindRetry('#/page-rules');
  }
}


export { viewPageRules };
