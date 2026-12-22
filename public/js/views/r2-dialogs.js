/* Cloudflare Console — R2 存储桶弹窗：生命周期规则 / 自定义域（从 r2.js 拆出） */
'use strict';
import {
  esc, toast, api, cf, emptyState, loadingState, errorBox, confirmDanger, openDialog,
} from '../core.js';


// ==================== 视图：R2 存储桶 ====================
const R2_DAY = 86400;
const R2_MAX_RULE_DAYS = 3650;

/** CF 规则里的过渡 → 天数（只有 Age 类型算得出；Date 类型返回 null） */
function r2TransitionDays(t) {
  const c = t && t.condition;
  if (!c || c.type !== 'Age') return null;
  const n = Number(c.maxAge);
  return Number.isFinite(n) ? Math.round(n / R2_DAY) : null;
}

function r2NewRuleId(rules) {
  const used = new Set(rules.map((r) => r && r.id).filter(Boolean));
  for (;;) {
    const id = `r2lc-${Math.random().toString(36).slice(2, 10)}`;
    if (!used.has(id)) return id;
  }
}

/**
 * 生命周期规则面板。
 * 每次操作都提交**完整数组**：CF 的 PUT 是整体替换，只发增量会静默删掉其余规则。
 */
async function openR2Lifecycle(accId, bucket) {
  const qs = `?bucket=${encodeURIComponent(bucket)}`;
  const dlg = openDialog({
    title: `生命周期规则 · ${bucket}`, body: loadingState('读取规则…'), width: 760,
  });
  let rules = [];
  try {
    rules = (await api(`/r2/${accId}/lifecycle${qs}`)).rules || [];
  } catch (e) {
    dlg.setBody(errorBox(e));
    return;
  }

  async function save(next, msg) {
    try {
      const r = await api(`/r2/${accId}/lifecycle${qs}`, {
        method: 'PUT', body: JSON.stringify({ rules: next }),
      });
      rules = r.rules || next;
      paint();
      toast(msg);
    } catch (e) {
      toast(e.message, true);
    }
  }

  function paint() {
    const rows = rules.map((r, i) => {
      const prefix = (r.conditions && r.conditions.prefix) || '';
      const del = r2TransitionDays(r.deleteObjectsTransition);
      const abort = r2TransitionDays(r.abortMultipartUploadsTransition);
      const sc = (r.storageClassTransitions || []).length;
      return `<tr>
        <td class="mono">${prefix ? esc(prefix) : '<span class="dim">（整桶）</span>'}</td>
        <td>${del === null ? '<span class="dim">-</span>' : `${del} 天后删除`}${sc
          ? `<div class="dim" style="font-size:11.5px">另有 ${sc} 条存储类过渡（界面不展开，保存时原样保留）</div>` : ''}</td>
        <td>${abort === null ? '<span class="dim">-</span>' : `${abort} 天后中止分片`}</td>
        <td>${r.enabled === false ? '<span class="badge warn">已停用</span>' : '<span class="badge ok">启用</span>'}</td>
        <td class="col-actions">
          <button class="btn small" data-lc-toggle="${i}">${r.enabled === false ? '启用' : '停用'}</button>
          <button class="btn small danger" data-lc-del="${i}">删除</button>
        </td>
      </tr>`;
    }).join('');

    dlg.setBody(`
      <p class="hint" style="margin:0 0 12px">
        按对象前缀匹配，命中即执行。<b>保存是整体替换</b>（Cloudflare 的 PUT 语义）：提交的数组就是最终状态，
        少一条等于删掉一条——所以这里每次操作都带着完整列表提交。
      </p>
      ${rules.length ? `<div class="table-wrap"><table>
        <thead><tr><th>前缀</th><th>删除</th><th>中止分片</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`
        : emptyState('还没有生命周期规则', '例如「logs/ 前缀下 30 天后自动删除」可以压住存储成本。')}
      <div class="inline-form" style="margin-top:14px">
        <div><label>前缀（留空 = 整桶）</label><input id="lc-prefix" placeholder="logs/" autocomplete="off" /></div>
        <div style="flex:0;min-width:120px"><label>多少天后删除</label>
          <input id="lc-days" type="number" min="1" max="${R2_MAX_RULE_DAYS}" value="30" /></div>
        <div style="flex:0;min-width:150px"><label>中止分片（天，可选）</label>
          <input id="lc-abort" type="number" min="1" max="${R2_MAX_RULE_DAYS}" placeholder="可选" /></div>
        <div style="flex:0"><button class="btn primary" id="lc-add">添加规则</button></div>
      </div>`);

    // 能否点由写守卫按 r2 区域判定（不再硬编码 admin 判定：区域权限已覆盖"谁能改桶配置"）
    const addBtn = document.getElementById('lc-add');
    if (addBtn) addBtn.onclick = () => {
      const prefix = document.getElementById('lc-prefix').value.trim();
      const days = Number(document.getElementById('lc-days').value);
      const abortRaw = document.getElementById('lc-abort').value.trim();
      const abortDays = abortRaw ? Number(abortRaw) : null;
      if (!Number.isInteger(days) || days < 1 || days > R2_MAX_RULE_DAYS) {
        return toast(`“多少天后删除”需为 1-${R2_MAX_RULE_DAYS} 的整数`, true);
      }
      if (abortDays !== null
        && (!Number.isInteger(abortDays) || abortDays < 1 || abortDays > R2_MAX_RULE_DAYS)) {
        return toast(`“中止分片”需为 1-${R2_MAX_RULE_DAYS} 的整数（留空表示不设）`, true);
      }
      const rule = {
        id: r2NewRuleId(rules),
        enabled: true,
        conditions: { prefix },
        deleteObjectsTransition: { condition: { type: 'Age', maxAge: days * R2_DAY } },
      };
      if (abortDays !== null) {
        rule.abortMultipartUploadsTransition = {
          condition: { type: 'Age', maxAge: abortDays * R2_DAY },
        };
      }
      save([...rules, rule], '已添加规则');
    };

    dlg.body.querySelectorAll('[data-lc-toggle]').forEach((b) => b.onclick = () => {
      const i = Number(b.dataset.lcToggle);
      save(rules.map((r, k) => (k === i ? { ...r, enabled: r.enabled === false } : r)),
        rules[i].enabled === false ? '规则已启用' : '规则已停用');
    });

    dlg.body.querySelectorAll('[data-lc-del]').forEach((b) => b.onclick = async () => {
      const i = Number(b.dataset.lcDel);
      const prefix = (rules[i].conditions && rules[i].conditions.prefix) || '（整桶）';
      const ok = await confirmDanger({
        title: '删除生命周期规则',
        message: `将删除前缀 <b>${esc(prefix)}</b> 的规则；剩余规则会作为完整列表重新提交。`,
        confirmLabel: '删除',
      });
      if (ok) save(rules.filter((_, k) => k !== i), '规则已删除');
    });
  }

  paint();
}

/** 自定义域面板：托管域（*.r2.dev，只读）+ 自定义域（增删改） */
async function openR2Domains(accId, bucket) {
  const qs = `?bucket=${encodeURIComponent(bucket)}`;
  const dlg = openDialog({
    title: `自定义域 · ${bucket}`, body: loadingState('读取域名…'), width: 780,
  });
  let data = { custom: [], managed: null };
  let zones = [];
  try {
    const [d, z] = await Promise.all([
      api(`/r2/${accId}/domains${qs}`),
      cf('GET', '/zones?per_page=50').catch(() => ({ result: [] })),
    ]);
    data = d;
    zones = z.result || [];
  } catch (e) {
    dlg.setBody(errorBox(e));
    return;
  }

  const zoneName = (id) => (zones.find((z) => z.id === id) || {}).name || '';

  async function reload(msg) {
    try {
      data = await api(`/r2/${accId}/domains${qs}`);
      paint();
      if (msg) toast(msg);
    } catch (e) {
      toast(e.message, true);
    }
  }

  function paint() {
    const custom = data.custom || [];
    const managed = data.managed;
    dlg.setBody(`
      <p class="hint" style="margin:0 0 12px">
        自定义域让桶可以走自己的域名访问。添加后需在 DNS 里为它建一条指向
        <code>${esc(bucket)}.r2.cloudflarestorage.com</code> 以外的 CNAME——
        Cloudflare 会在域名状态里给出目标地址与证书进度。
      </p>
      ${managed && managed.domain ? `<div class="table-wrap" style="margin-bottom:14px"><table>
        <thead><tr><th>托管域（只读）</th><th>状态</th><th>说明</th></tr></thead>
        <tbody><tr>
          <td class="mono">${esc(managed.domain)}</td>
          <td>${managed.enabled ? '<span class="badge ok">已开启</span>' : '<span class="badge warn">已关闭</span>'}</td>
          <td class="dim">Cloudflare 自动分配的 <code>r2.dev</code> 域名，仅用于测试，不适合生产流量</td>
        </tr></tbody></table></div>` : ''}
      ${custom.length ? `<div class="table-wrap"><table>
        <thead><tr><th>域名</th><th>所属站点</th><th>最低 TLS</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${custom.map((d, i) => `<tr>
          <td class="mono">${esc(d.domain)}</td>
          <td class="dim">${esc(zoneName(d.zoneId) || d.zoneId || '-')}</td>
          <td class="mono dim">${esc(d.minTLS || '-')}</td>
          <td>${d.enabled === false ? '<span class="badge warn">已停用</span>' : '<span class="badge ok">启用</span>'}</td>
          <td class="col-actions">
            <button class="btn small" data-dm-toggle="${i}">${d.enabled === false ? '启用' : '停用'}</button>
            <button class="btn small danger" data-dm-del="${i}">解绑</button>
          </td></tr>`).join('')}</tbody></table></div>`
        : emptyState('还没有自定义域', '绑定后可以用自己的域名直接访问桶内对象。')}
      <div class="inline-form" style="margin-top:14px">
        <div><label>域名</label><input id="dm-domain" placeholder="cdn.example.com" autocomplete="off" /></div>
        <div><label>所属站点</label><select id="dm-zone">
          <option value="">自动识别（按后缀匹配）</option>
          ${zones.map((z) => `<option value="${esc(z.id)}">${esc(z.name)}</option>`).join('')}
        </select></div>
        <div style="flex:0;min-width:120px"><label>最低 TLS</label><select id="dm-tls">
          <option value="">默认</option><option>1.0</option><option>1.1</option>
          <option>1.2</option><option>1.3</option>
        </select></div>
        <div style="flex:0"><button class="btn primary" id="dm-add">绑定域名</button></div>
      </div>`);

    const addBtn = document.getElementById('dm-add');
    if (addBtn) addBtn.onclick = async () => {
      const domain = document.getElementById('dm-domain').value.trim().toLowerCase();
      if (!domain) return toast('请输入域名', true);
      const zoneId = document.getElementById('dm-zone').value;
      const minTLS = document.getElementById('dm-tls').value;
      addBtn.disabled = true;
      try {
        await api(`/r2/${accId}/domains${qs}`, {
          method: 'POST',
          body: JSON.stringify({ domain, zoneId: zoneId || undefined, minTLS: minTLS || undefined }),
        });
        await reload('已绑定域名');
      } catch (e) {
        toast(e.message, true);
        addBtn.disabled = false;
      }
    };

    dlg.body.querySelectorAll('[data-dm-toggle]').forEach((b) => b.onclick = async () => {
      const d = custom[Number(b.dataset.dmToggle)];
      b.disabled = true;
      try {
        await api(`/r2/${accId}/domains${qs}`, {
          method: 'PATCH', body: JSON.stringify({ domain: d.domain, enabled: d.enabled === false }),
        });
        await reload(d.enabled === false ? '域名已启用' : '域名已停用');
      } catch (e) {
        toast(e.message, true);
        b.disabled = false;
      }
    });

    dlg.body.querySelectorAll('[data-dm-del]').forEach((b) => b.onclick = async () => {
      const d = custom[Number(b.dataset.dmDel)];
      const ok = await confirmDanger({
        title: '解绑自定义域',
        message: `将把 <b>${esc(d.domain)}</b> 从桶 <b>${esc(bucket)}</b> 解绑。`
          + '之后该域名不再解析到这个桶；DNS 记录需要你自己清理。',
        confirmLabel: '解绑',
      });
      if (!ok) return;
      try {
        await api(`/r2/${accId}/domains${qs}&domain=${encodeURIComponent(d.domain)}`, { method: 'DELETE' });
        await reload('已解绑');
      } catch (e) { toast(e.message, true); }
    });
  }

  paint();
}


export { openR2Lifecycle, openR2Domains };
