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


// ==================== CORS 策略 ====================
const CORS_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'];
const CORS_HDR_RE = /^(?:\*|[A-Za-z0-9!#$%&'*+.^_`|~-]+)$/;

function corsOriginOk(o) {
  if (o === '*') return true;
  if (!/^https?:\/\//i.test(o)) return false;
  const rest = o.slice(o.indexOf('://') + 3);
  if (!rest || /[\s/?#@\\]/.test(rest)) return false;
  if ((rest.match(/\*/g) || []).length > 1) return false;
  if (rest.startsWith('[')) return /^\[[0-9a-f:.]+\](?::\d{1,5})?$/i.test(rest);
  const m = /^([a-z0-9*][a-z0-9*.-]*)(?::(\d{1,5}))?$/i.exec(rest);
  return !!m && !(m[2] && (Number(m[2]) < 1 || Number(m[2]) > 65535));
}

const corsSplitList = (v) => String(v || '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);

/**
 * 桶 CORS 策略面板。PUT 是**整表替换**：每次提交完整 rules 数组，保留已有规则的 id。
 * 写入前把普通界面改不了的风险点（origin 格式/方法白名单/maxAge 范围）挡住，服务端同样再校验一次。
 */
async function openR2Cors(accId, bucket) {
  const url = `/r2/${accId}/cors?bucket=${encodeURIComponent(bucket)}`;
  const dlg = openDialog({
    title: `CORS 策略 · ${bucket}`, body: loadingState('读取 CORS 策略…'), width: 880,
  });
  let rules = [];
  let editing = null;
  try {
    rules = (await api(url)).rules || [];
  } catch (e) {
    dlg.setBody(errorBox(e));
    return;
  }

  const resetForm = () => {
    editing = null;
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set('cors-origins', ''); set('cors-headers', ''); set('cors-expose', ''); set('cors-maxage', '');
    CORS_METHODS.forEach((m) => {
      const el = document.getElementById(`cors-m-${m}`);
      if (el) el.checked = m === 'GET';
    });
    const add = document.getElementById('cors-add');
    if (add) add.textContent = '添加规则';
    const cancel = document.getElementById('cors-cancel');
    if (cancel) cancel.style.display = 'none';
    const hint = document.getElementById('cors-edit-hint');
    if (hint) hint.style.display = 'none';
  };

  async function persist(next, msg) {
    try {
      const r = next.length
        ? await api(url, { method: 'PUT', body: JSON.stringify({ rules: next }) })
        : await api(url, { method: 'DELETE' });
      rules = r.rules || next;
      resetForm();
      paint();
      toast(msg);
    } catch (e) {
      toast(e.message, true);
    }
  }

  function paint() {
    const rows = rules.map((r, i) => {
      const a = r.allowed || {};
      return `<tr>
        <td class="mono" style="max-width:220px">${esc((a.origins || []).join(', ') || '-')}</td>
        <td class="mono">${esc((a.methods || []).join(', ') || '-')}</td>
        <td class="mono" style="max-width:160px">${esc((a.headers || []).join(', ') || '-')}</td>
        <td class="mono" style="max-width:160px">${esc((r.exposeHeaders || []).join(', ') || '-')}</td>
        <td class="mono">${r.maxAgeSeconds === undefined ? '-' : esc(String(r.maxAgeSeconds))}</td>
        <td class="col-actions">
          <button class="btn small" data-cors-edit="${i}">编辑</button>
          <button class="btn small danger" data-cors-del="${i}">删除</button>
        </td>
      </tr>`;
    }).join('');

    dlg.setBody(`
      <p class="hint" style="margin:0 0 12px">
        浏览器跨域访问桶内对象时返回的 CORS 头。<b>保存是整体替换</b>（Cloudflare 的 PUT 语义）：提交的数组就是最终状态，
        每次操作都带完整列表提交。origins 填 <code>*</code> 或 <code>scheme://host[:port]</code>（最多一个通配符，不带路径），多条用逗号分隔。
      </p>
      <div id="cors-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
        正在编辑第 <b id="cors-edit-name"></b> 条规则。保存是<b>原地更新</b>——不会改变规则顺序。
      </div>
      ${rules.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Origins</th><th>Methods</th><th>Headers</th><th>Expose</th><th>Max-Age</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
        <div style="margin:10px 0 0"><button class="btn danger small" id="cors-clear">清空全部 CORS 策略</button></div>`
        : emptyState('还没有 CORS 规则', '例如允许 https://app.example.com 跨域 GET 桶内对象。')}
      <div class="inline-form" style="margin-top:14px">
        <div style="flex:1.6"><label>Origins（逗号分隔）</label>
          <input id="cors-origins" class="mono" placeholder="https://app.example.com, https://*.example.org" autocomplete="off" /></div>
        <div style="flex:1.1"><label>Headers（可选，逗号分隔）</label>
          <input id="cors-headers" class="mono" placeholder="content-type, authorization" autocomplete="off" /></div>
        <div style="flex:1.1"><label>Expose-Headers（可选）</label>
          <input id="cors-expose" class="mono" placeholder="ETag, Content-Encoding" autocomplete="off" /></div>
        <div style="flex:0 0 110px"><label>Max-Age（秒）</label>
          <input id="cors-maxage" type="number" min="0" max="86400" placeholder="可选" /></div>
      </div>
      <div class="inline-form" style="margin-top:8px">
        <div style="flex:0 0 auto"><label>允许的方法</label>
          <span style="display:flex;gap:10px;flex-wrap:wrap">${CORS_METHODS.map((m) =>
            `<label style="display:inline-flex;gap:4px;align-items:center;margin:0"><input type="checkbox" id="cors-m-${m}" ${m === 'GET' ? 'checked' : ''} /> ${m}</label>`).join('')}</span></div>
        <div style="flex:0"><button class="btn primary" id="cors-add">添加规则</button></div>
        <div style="flex:0"><button class="btn" id="cors-cancel" style="display:none">取消编辑</button></div>
      </div>`);

    const clearBtn = document.getElementById('cors-clear');
    if (clearBtn) clearBtn.onclick = async () => {
      const ok = await confirmDanger({
        title: '清空 CORS 策略',
        message: `将删除桶 <b>${esc(bucket)}</b> 的全部 CORS 规则，浏览器跨域访问将不再返回 CORS 头。`,
        confirmLabel: '清空',
      });
      if (ok) await persist([], 'CORS 策略已清空');
    };

    const addBtn = document.getElementById('cors-add');
    if (addBtn) addBtn.onclick = async () => {
      const origins = corsSplitList(document.getElementById('cors-origins').value);
      const headers = corsSplitList(document.getElementById('cors-headers').value);
      const expose = corsSplitList(document.getElementById('cors-expose').value);
      const methods = CORS_METHODS.filter((m) => {
        const el = document.getElementById(`cors-m-${m}`);
        return el && el.checked;
      });
      const ageRaw = String(document.getElementById('cors-maxage').value || '').trim();
      if (!origins.length) return toast('请至少填写一个 Origin', true);
      const badOrigin = origins.find((o) => !corsOriginOk(o));
      if (badOrigin) return toast(`Origin 非法：${badOrigin}（需为 * 或 scheme://host[:port]，最多一个通配符，不带路径）`, true);
      if (!methods.length) return toast('请至少选择一种方法', true);
      const badHdr = headers.find((h) => !CORS_HDR_RE.test(h)) || expose.find((h) => !CORS_HDR_RE.test(h));
      if (badHdr) return toast(`Header 名非法：${badHdr}`, true);
      let maxAgeSeconds;
      if (ageRaw) {
        if (!/^\d+$/.test(ageRaw) || Number(ageRaw) > 86400) {
          return toast('Max-Age 需为 0–86400 的整数（留空表示不设置）', true);
        }
        maxAgeSeconds = Number(ageRaw);
      }
      const allowed = { origins, methods };
      if (headers.length) allowed.headers = headers;
      const rule = { allowed };
      if (editing !== null && rules[editing] && rules[editing].id) rule.id = rules[editing].id;
      if (expose.length) rule.exposeHeaders = expose;
      if (maxAgeSeconds !== undefined) rule.maxAgeSeconds = maxAgeSeconds;
      addBtn.disabled = true;
      const next = editing !== null
        ? rules.map((r, k) => (k === editing ? rule : r))
        : [...rules, rule];
      await persist(next, editing !== null ? 'CORS 规则已更新' : 'CORS 规则已添加');
      addBtn.disabled = false;
    };
    const cancelBtn = document.getElementById('cors-cancel');
    if (cancelBtn) cancelBtn.onclick = resetForm;

    dlg.body.querySelectorAll('[data-cors-edit]').forEach((b) => b.onclick = () => {
      const i = Number(b.dataset.corsEdit);
      const r = rules[i];
      if (!r) return;
      const a = r.allowed || {};
      editing = i;
      document.getElementById('cors-origins').value = (a.origins || []).join(', ');
      document.getElementById('cors-headers').value = (a.headers || []).join(', ');
      document.getElementById('cors-expose').value = (r.exposeHeaders || []).join(', ');
      document.getElementById('cors-maxage').value = r.maxAgeSeconds === undefined ? '' : String(r.maxAgeSeconds);
      CORS_METHODS.forEach((m) => {
        const el = document.getElementById(`cors-m-${m}`);
        if (el) el.checked = (a.methods || []).includes(m);
      });
      document.getElementById('cors-edit-name').textContent = String(i + 1);
      document.getElementById('cors-edit-hint').style.display = '';
      document.getElementById('cors-add').textContent = '保存修改';
      document.getElementById('cors-cancel').style.display = '';
    });

    dlg.body.querySelectorAll('[data-cors-del]').forEach((b) => b.onclick = async () => {
      const i = Number(b.dataset.corsDel);
      const r = rules[i];
      if (!r) return;
      const ok = await confirmDanger({
        title: '删除 CORS 规则',
        message: `将删除 origins 为 <b>${esc(((r.allowed && r.allowed.origins) || []).join(', '))}</b> 的规则；剩余规则会作为完整列表重新提交。`,
        confirmLabel: '删除',
      });
      if (!ok) return;
      await persist(rules.filter((_, k) => k !== i), 'CORS 规则已删除');
    });
  }

  paint();
}


export { openR2Lifecycle, openR2Domains, openR2Cors };
