/* Cloudflare Console — 视图：域名（zones / 批量操作）
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state,
  esc,
  toast,
  api,
  cf,
  pickAccount,
  emptyState,
  loadingState,
  errorBox,
  confirmDanger,
  askNewZone,
  askChoice,
  pagination,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';
import { bindSelection } from '../batch.js';

// ==================== 视图：域名 ====================
// 批量动作的取值集合必须与服务端 BATCH_ACTIONS 一致（服务端才是真正的白名单）
const BATCH_SPECS = {
  purge_cache: {
    label: '清除缓存', values: null,
    warn: '所有选中域名的缓存将立即失效，回源压力会短暂升高。',
  },
  ssl: {
    label: 'SSL 模式',
    values: [['off', 'Off（不加密）'], ['flexible', 'Flexible'], ['full', 'Full'], ['strict', 'Full (strict)']],
    warn: '改错模式可能导致站点无法访问；Flexible 与源站明文回源。',
  },
  development_mode: {
    label: '开发模式', values: [['on', '开启'], ['off', '关闭']],
    warn: '开发模式下 Cloudflare 不缓存静态资源、不压缩，仅用于临时排查。',
  },
  always_use_https: { label: '强制 HTTPS', values: [['on', '开启'], ['off', '关闭']] },
  security_level: {
    label: '安全级别',
    values: [['off', 'Off'], ['essentially_off', 'Essentially Off'], ['low', 'Low'],
      ['medium', 'Medium'], ['high', 'High'], ['under_attack', "I'm Under Attack"]],
    warn: '「Under Attack」会为所有访客加验证页，可能影响正常用户。',
  },
};

async function viewZones(ctx, page = 1, search = '') {
  layout('#/zones', loadingState());
  try {
    const r = await cf('GET', `/zones?page=${page}&per_page=50${search ? `&name=${encodeURIComponent(search)}` : ''}`, undefined, { signal: ctx.signal });
    const zones = r.result || [];
    const info = r.result_info || {};
    // R2-10：受限账号的列表由服务端聚合（最多扫 250 个域名）后过滤。
    // 扫描被截断时必须说出来：否则"授权域名不在前 250 个里"会显示成"该账户下没有域名"，
    // 用户会以为域名丢了（实际用搜索框能直接命中）。
    const capped = info.scan_capped === true;
    const accId = state.accountId;
    const nameById = new Map(zones.map((z) => [z.id, z.name]));

    setView(`
      <div class="card">
        <div class="toolbar">
          <input id="zone-search" placeholder="按域名搜索…" value="${esc(search)}" style="max-width:280px" />
          <button class="btn" id="zone-search-btn">搜索</button>
          <button class="btn primary" id="zone-add">添加域名</button>
          <span class="dim" style="margin-left:auto">共 ${info.total_count ?? zones.length} 个域名</span>
        </div>
        <div id="zone-batch" class="batch-bar" hidden>
          <span>已选 <b id="zone-count">0</b> 个</span>
          ${Object.entries(BATCH_SPECS).map(([k, s]) =>
      `<button class="btn small" data-batch="${k}">${esc(s.label)}</button>`).join('')}
          <button class="btn small" id="zone-clear" style="margin-left:auto">取消选择</button>
        </div>
        <div id="zone-batch-result"></div>
        ${capped ? `<div class="banner warn" style="margin:0 0 12px" id="zone-scan-capped">
          仅扫描前 ${Number(info.scan_zones) || 250} 个域名（该凭据下域名更多）；请用搜索框精确查找
        </div>` : ''}
        ${zones.length ? `<div class="table-wrap"><table>
          <thead><tr>
            <th class="col-check"><input type="checkbox" id="zone-all" title="全选本页" /></th>
            <th>域名</th><th>状态</th><th>套餐</th><th>类型</th><th class="col-actions">操作</th>
          </tr></thead>
          <tbody>${zones.map((z) => `<tr>
            <td class="col-check"><input type="checkbox" class="zone-pick" value="${esc(z.id)}" /></td>
            <td class="mono">${esc(z.name)}</td>
            <td><span class="badge ${z.status === 'active' ? 'ok' : 'warn'}">${esc(z.status)}</span></td>
            <td>${esc(z.plan?.name || '-')}</td>
            <td>${esc(z.type || '-')}</td>
            <td class="col-actions">
              <a class="btn small" href="#/dns/${z.id}">DNS</a>
              <button class="btn small" data-zone-cache="${z.id}" data-zone-name="${esc(z.name)}">清缓存</button>
              <button class="btn small" data-zone-ssl="${z.id}">SSL</button>
              <button class="btn small danger" data-zone-del="${z.id}" data-zone-name="${esc(z.name)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
        : emptyState(
          search ? '没有匹配的域名'
            : (capped ? '未在已扫描范围内找到域名' : '该账户下没有域名'),
          search ? '尝试更换关键词。'
            : (capped
              ? '列表只扫描了前 250 个域名，你的域名可能在扫描范围之外——用上面的搜索框按名字精确查找。'
              : '点右上角「添加域名」把域名接进来，之后到注册商处改 NS 即可激活。'))}
        ${pagination(info, page)}
      </div>`, ctx.e);

    const doSearch = () => {
      const v = document.getElementById('zone-search').value.trim();
      viewZones({ ...ctx, e: epoch }, 1, v);
    };
    document.getElementById('zone-search-btn').onclick = doSearch;
    document.getElementById('zone-search').onkeydown = (e) => { if (e.key === 'Enter') doSearch(); };

    document.querySelectorAll('[data-page]').forEach((b) => b.onclick = () => {
      viewZones({ ...ctx, e: epoch }, Number(b.dataset.page), search);
    });

    document.getElementById('zone-add').onclick = async () => {
      const acc = pickAccount();
      if (!acc) return toast('请先在「凭据」页添加账户', true);
      if (!acc.cfAccountId) return toast('该凭据没有解析到 Cloudflare 账户 ID，无法创建域名', true);
      const form = await askNewZone();
      if (!form) return;
      try {
        await cf('POST', '/zones', {
          name: form.name,
          account: { id: acc.cfAccountId },
          jump_start: form.jumpStart,
        });
        toast(`${form.name} 已创建，请到注册商处把 NS 改为 Cloudflare 分配的两条地址`);
        viewZones({ ...ctx, e: epoch }, 1, search);
      } catch (e) { toast(e.message, true); }
    };

    document.querySelectorAll('[data-zone-del]').forEach((b) => b.onclick = async () => {
      const zid = b.dataset.zoneDel, zname = b.dataset.zoneName;
      const ok = await confirmDanger({
        title: '删除域名',
        message: `将从 Cloudflare 账户中删除 <b>${esc(zname)}</b>：DNS 记录、缓存与全部配置随之消失，且无法撤销。`
          + '只是暂时不用的话，把 NS 改回原注册商即可，不必删除。',
        confirmLabel: '删除域名',
        requireText: zname,
      });
      if (!ok) return;
      try {
        await cf('DELETE', `/zones/${zid}`);
        toast(`${zname} 已删除`);
        viewZones({ ...ctx, e: epoch }, 1, search);
      } catch (e) { toast(e.message, true); }
    });

    document.querySelectorAll('[data-zone-cache]').forEach((b) => b.onclick = async () => {
      const zid = b.dataset.zoneCache, zname = b.dataset.zoneName;
      const ok = await confirmDanger({
        title: '清除全部缓存',
        message: `将对域名 <b>${esc(zname)}</b> 执行 <b>Purge Everything</b>，所有缓存内容立即失效，回源压力会短暂升高。`,
        confirmLabel: '清除全部缓存',
        requireText: zname,
      });
      if (!ok) return;
      try {
        await cf('POST', `/zones/${zid}/purge_cache`, { purge_everything: true });
        toast(`${zname} 缓存已清除`);
      } catch (e) { toast(e.message, true); }
    });

    document.querySelectorAll('[data-zone-ssl]').forEach((b) => b.onclick = () => {
      state.zoneId = b.dataset.zoneSsl;
      localStorage.setItem('cf_zone', state.zoneId);
      location.hash = '#/tls';
    });

    // ===== 批量选择：与 R2 / DNS / KV 列表共用 bindSelection（计数/全选/半选/取消/批量条显隐）=====
    const resultBox = document.getElementById('zone-batch-result');
    const sel = bindSelection({
      itemSel: '.zone-pick', allId: 'zone-all', barId: 'zone-batch', countId: 'zone-count', clearId: 'zone-clear',
    });

    document.querySelectorAll('[data-batch]').forEach((b) => b.onclick = async () => {
      const action = b.dataset.batch;
      const spec = BATCH_SPECS[action];
      const ids = sel.picks();
      if (!ids.length) return;

      let value = null;
      if (spec.values) {
        value = await askChoice({
          title: `${spec.label} · ${ids.length} 个域名`,
          label: `选择${spec.label}`,
          options: spec.values.map(([v, l]) => ({ value: v, label: l })),
          confirmLabel: '下一步',
        });
        if (value === null) return;
      }

      const ok = await confirmDanger({
        title: spec.label,
        message: `将对 <b>${ids.length}</b> 个域名执行「${esc(spec.label)}」` +
          `${value ? `，取值 <code>${esc(value)}</code>` : ''}。` +
          `<div class="dim" style="margin-top:8px">${esc(spec.warn || '该操作会立即生效。')}</div>`,
        confirmLabel: '确认执行',
      });
      if (!ok) return;

      b.disabled = true;
      resultBox.innerHTML = loadingState('正在逐个执行…');
      try {
        const res = await api(`/batch/${accId}/zones`, {
          method: 'POST', body: JSON.stringify({ action, value, zoneIds: ids }),
        });
        const failed = (res.results || []).filter((x) => !x.ok);
        resultBox.innerHTML = `<div class="banner ${failed.length ? 'warn' : 'ok'}" style="margin-bottom:12px">
          ${esc(res.label)}：共 ${res.total} 个，成功 <b>${res.okCount}</b>${failed.length ? `，失败 <b>${failed.length}</b>` : ''}。
        </div>${failed.length ? `<div class="table-wrap"><table>
          <thead><tr><th>域名</th><th>失败原因</th></tr></thead>
          <tbody>${failed.map((f) => `<tr>
            <td class="mono">${esc(nameById.get(f.id) || f.id)}</td>
            <td class="dim">${esc(f.error || '未知错误')}</td>
          </tr>`).join('')}</tbody></table></div>` : ''}`;
        toast(failed.length ? `${failed.length} 个域名执行失败` : `${res.total} 个域名已处理`, failed.length > 0);
        sel.items().forEach((c) => { c.checked = false; });
        sel.sync();
      } catch (e) {
        resultBox.innerHTML = errorBox(e);
      }
      b.disabled = false;
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="zones"'), ctx.e);
    bindRetry('#/zones');
  }
}

export { viewZones };
