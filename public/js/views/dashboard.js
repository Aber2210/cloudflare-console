/* Cloudflare Console — 视图：仪表盘 / 多账户总览 / 流量分析
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 * 三页都是"看数据"，共用数字格式化（fmtNum），放在一个模块里比拆三个更内聚。
 */
'use strict';
import {
  state, esc, fmtSize, toast, api, cf, pickAccount, rerender, loadAccounts, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';

// ==================== 视图：仪表盘 ====================
async function viewDashboard(ctx) {
  layout('#/dashboard', loadingState('正在读取账户信息…'));
  const acc = pickAccount();
  if (!acc) {
    setView(emptyState('还没有凭据', '添加一个 Cloudflare API Token 即可开始管理所有域名与服务。',
      '<a class="btn primary" href="#/accounts">去添加凭据</a>'), ctx.e);
    return;
  }
  try {
    const [user, zones] = await Promise.all([
      cf('GET', '/user', undefined, { signal: ctx.signal }).catch(() => null),
      cf('GET', '/zones?per_page=50', undefined, { signal: ctx.signal }),
    ]);
    const list = zones.result || [];
    const total = zones.result_info ? zones.result_info.total_count : list.length;
    // 这一页只拉了前 50 个域名：未激活数与套餐分布都是"这一页里"的口径，
    // 不标注就会让 60 个域名、后 10 个未激活的账户看到"全部已激活"。
    const partial = total > list.length;
    const scopeNote = partial ? `（前 ${list.length} 个域名中，共 ${total} 个）` : '';
    const plans = {};
    list.forEach((z) => { const k = z.plan?.name || 'Free'; plans[k] = (plans[k] || 0) + 1; });
    const inactive = list.filter((z) => z.status !== 'active').length;

    setView(`
      <div class="grid c3">
        <div class="stat">
          <div class="stat-label">当前凭据</div>
          <div class="stat-value sm">${esc(acc.name)}</div>
          <div class="stat-sub">${acc.verified ? '<span class="badge ok">Token 已验证</span>' : '<span class="badge no">未验证</span>'}
          ${acc.email ? esc(acc.email) : ''}</div>
        </div>
        <div class="stat">
          <div class="stat-label">域名总数</div>
          <div class="stat-value">${total}</div>
          <div class="stat-sub">${partial
            ? `已加载的 ${list.length} 个中 ${inactive} 个未激活`
            : (inactive ? `${inactive} 个未激活` : '全部已激活')}</div>
        </div>
        <div class="stat">
          <div class="stat-label">Cloudflare 账户</div>
          <div class="stat-value sm mono">${esc(acc.cfAccountId || '未绑定')}</div>
          <div class="stat-sub">${esc(acc.cfAccountName || '')}</div>
        </div>
      </div>

      <div class="section-title">域名概览</div>
      <div class="card">
        ${list.length ? `<div class="table-wrap"><table>
          <thead><tr><th>域名</th><th>状态</th><th>套餐</th><th>代理</th><th>名称服务器</th></tr></thead>
          <tbody>${list.map((z) => `<tr>
            <td><a href="#/dns/${z.id}" class="mono link">${esc(z.name)}</a></td>
            <td><span class="badge ${z.status === 'active' ? 'ok' : 'warn'}">${esc(z.status)}</span></td>
            <td>${esc(z.plan?.name || '-')}</td>
            <td>${z.paused ? '<span class="badge warn">已暂停</span>' : '正常'}</td>
            <td class="mono dim">${(z.name_servers || []).map(esc).join('<br>') || '-'}</td>
          </tr>`).join('')}</tbody></table></div>
          ${total > list.length ? `<p class="hint">仅显示前 ${list.length} 个域名，共 ${total} 个，请在「域名」页查看全部。</p>` : ''}`
          : emptyState('该账户下没有域名', '在 Cloudflare 后台添加域名后，这里会自动出现。')}
      </div>

      <div class="section-title">套餐分布${scopeNote ? ` <span class="dim" style="font-weight:400;font-size:12px">${esc(scopeNote)}</span>` : ''}</div>
      <div class="card">
        ${Object.keys(plans).length ? Object.entries(plans).map(([k, v]) => `
          <div class="plan-row"><span>${esc(k)}</span>
          <div class="plan-bar"><i style="width:${Math.round((v / list.length) * 100)}%"></i></div>
          <span class="dim">${v} 个</span></div>`).join('') : '<div class="dim">暂无数据</div>'}
      </div>
    `, ctx.e);
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, `data-retry="dashboard"`), ctx.e);
    bindRetry('#/dashboard');
  }
}
// ==================== 视图：多账户总览 ====================
async function viewOverview(ctx, days = 7) {
  layout('#/overview', loadingState('汇总所有凭据与流量…'));
  try {
    const r = await api(`/overview?traffic=1&days=${days}`);
    const list = r.accounts || [];
    if (!list.length) {
      setView(emptyState('还没有凭据', '添加 Cloudflare API Token 后，这里会汇总所有账户的域名、流量与缓存命中率。',
        '<a class="btn primary" href="#/accounts">去添加凭据</a>'), ctx.e);
      return;
    }

    const okList = list.filter((a) => !a.error);
    const total = okList.reduce((acc, a) => {
      const tr = a.traffic;
      if (!tr) return acc;
      acc.requests += tr.requests; acc.bytes += tr.bytes;
      acc.cached += tr.cachedRequests; acc.threats += tr.threats;
      acc.uniques += tr.uniques; acc.covered += tr.covered;
      return acc;
    }, { requests: 0, bytes: 0, cached: 0, threats: 0, uniques: 0, covered: 0 });
    const hitRate = total.requests ? (total.cached / total.requests * 100).toFixed(1) : '0.0';
    const zonesTotal = okList.reduce((s2, a) => s2 + (a.zonesCount || 0), 0);
    const failed = list.filter((a) => a.error).length;

    setView(`
      <div class="toolbar">
        <div class="seg" id="ov-range">
          <button class="${days === 7 ? 'active' : ''}" data-days="7">近 7 天</button>
          <button class="${days === 30 ? 'active' : ''}" data-days="30">近 30 天</button>
        </div>
        <span class="dim">结果缓存 ${Math.round(((r.limits && r.limits.ttlMs) || 300000) / 60000)} 分钟；单账户最多汇总 ${(r.limits && r.limits.zones) || 20} 个域名</span>
        <button class="btn small" id="ov-refresh" style="margin-left:auto">刷新</button>
      </div>

      <div class="grid c3">
        <div class="stat"><div class="stat-label">凭据 / 域名</div>
          <div class="stat-value">${list.length}<span class="stat-unit"> / ${zonesTotal}</span></div>
          <div class="stat-sub">${failed ? `${failed} 个凭据读取失败` : '全部凭据正常'}</div></div>
        <div class="stat"><div class="stat-label">请求总数（近 ${days} 天）</div>
          <div class="stat-value">${fmtNum(total.requests)}</div>
          <div class="stat-sub">独立访客 ${fmtNum(total.uniques)}</div></div>
        <div class="stat"><div class="stat-label">带宽</div>
          <div class="stat-value">${fmtSize(total.bytes)}</div>
          <div class="stat-sub">缓存命中率 ${hitRate}%</div></div>
        <div class="stat"><div class="stat-label">拦截威胁</div>
          <div class="stat-value">${fmtNum(total.threats)}</div>
          <div class="stat-sub">覆盖 ${total.covered} 个域名</div></div>
      </div>

      ${list.map((a) => `
        <div class="card">
          <div class="toolbar">
            <h2 style="margin:0">${esc(a.name)}</h2>
            ${a.verified ? '<span class="badge ok">已验证</span>' : '<span class="badge no">未验证</span>'}
            <span class="dim mono">${esc(a.email || '')}</span>
            <span class="dim" style="margin-left:auto">${a.error ? '' : `${a.zonesCount} 个域名 · ${a.activeCount} 个已激活`}</span>
            <button class="btn small" data-switch="${a.id}">切换到此凭据</button>
          </div>
          ${a.error
            ? `<div class="banner warn">读取失败：${esc(a.error)}。请到「凭据」页重新验证或更新 Token。</div>`
            : `${a.traffic
              ? `<div class="metric-row">
                  <span><b>${fmtNum(a.traffic.requests)}</b> 请求</span>
                  <span><b>${fmtSize(a.traffic.bytes)}</b> 带宽</span>
                  <span><b>${a.traffic.hitRate}%</b> 缓存命中</span>
                  <span><b>${fmtNum(a.traffic.threats)}</b> 威胁</span>
                  <span class="dim">统计 ${a.traffic.covered}/${a.traffic.total} 个域名</span>
                </div>`
              : '<div class="dim">未获取流量数据</div>'}
              ${a.traffic && a.traffic.top && a.traffic.top.length
                ? `<div class="tag-list" style="margin:10px 0">${a.traffic.top.map((z) =>
                    `<span class="tag mono" title="请求 ${z.requests}">${esc(z.name)} · ${fmtNum(z.requests)}</span>`).join('')}</div>`
                : ''}
              ${a.zones && a.zones.length
                ? `<div class="table-wrap"><table>
                    <thead><tr><th>域名</th><th>状态</th><th>套餐</th><th class="col-actions">操作</th></tr></thead>
                    <tbody>${a.zones.map((z) => `<tr>
                      <td class="mono">${esc(z.name)}</td>
                      <td><span class="badge ${z.status === 'active' ? 'ok' : 'warn'}">${esc(z.paused ? '已暂停' : z.status)}</span></td>
                      <td>${esc(z.plan)}</td>
                      <td class="col-actions"><button class="btn small" data-zone-open="${esc(z.id)}" data-acc="${a.id}">管理</button></td>
                    </tr>`).join('')}</tbody></table></div>`
                : '<div class="dim">该账户下暂无域名</div>'}`}
        </div>`).join('')}`, ctx.e);

    document.querySelectorAll('#ov-range button').forEach((b) => b.onclick = () => {
      viewOverview({ ...ctx, e: epoch }, Number(b.dataset.days));
    });
    document.getElementById('ov-refresh').onclick = () => viewOverview({ ...ctx, e: epoch }, days);
    document.querySelectorAll('[data-switch]').forEach((b) => b.onclick = async () => {
      state.accountId = b.dataset.switch;
      localStorage.setItem('cf_account', state.accountId);
      // 同上：换了账户就不该继续带着上一个账户的域名
      state.zoneId = '';
      localStorage.removeItem('cf_zone');
      toast('已切换凭据');
      // 总览的账户列表来自服务端，可能与本端 state.accounts 不同步（例如另一个标签页刚加了凭据）。
      // 顶栏下拉只认 state.accounts，缺了就会退回显示旧值——那正是"切了却没生效"的样子。
      if (!state.accounts.some((a) => a.id === state.accountId)) {
        try { await loadAccounts(); } catch { /* 刷新失败不影响已写入的选择 */ }
      }
      // 直接调入口模块的 render() 会抛 ReferenceError（模块作用域看不到），
      // 且 state 已被改掉、页面却没刷新——下一次导航会突然落到另一个账户。
      // rerender() 会重绘整个外壳，顶栏凭据选择器也随之同步。
      rerender();
    });
    document.querySelectorAll('[data-zone-open]').forEach((b) => b.onclick = () => {
      // R2-2：与「切换到此凭据」对齐——换账户时域名 id 不再属于该账户。
      // 旧实现只改 accountId，下一个打开的按域名页面会拿**上一个账户**的 zoneId 去单取
      // （受限账号直接 403），然后停在"无法加载该域名 + 重试"，刷新也没用（cf_zone 持久化）。
      if (state.accountId !== b.dataset.acc) {
        state.zoneId = '';
        localStorage.removeItem('cf_zone');
      }
      state.accountId = b.dataset.acc;
      localStorage.setItem('cf_account', state.accountId);
      location.hash = `#/dns/${b.dataset.zoneOpen}`;
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="overview"'), ctx.e);
    bindRetry('#/overview');
  }
}
// ==================== 视图：流量分析 ====================
function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(v);
}

async function viewAnalytics(ctx) {
  layout('#/analytics', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="analytics"'), ctx.e);
      bindRetry('#/analytics');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '流量分析需要至少一个已接入 Cloudflare 的域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">域名</label>
          <select id="a-zone" style="max-width:240px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
          <div class="seg" id="a-range">
            <button class="active" data-days="7">近 7 天</button>
            <button data-days="30">近 30 天</button>
          </div>
          <button class="btn small" id="a-refresh" style="margin-left:auto">刷新</button>
        </div>
        ${zonePickerHint(truncated)}
        <div id="a-body">${loadingState()}</div>
      </div>`, ctx.e);

    let days = 7;
    const body = document.getElementById('a-body');

    const load = async () => {
      const zid = document.getElementById('a-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      body.innerHTML = loadingState('读取分析数据…');
      const acc = pickAccount();
      try {
        const r = await api(`/analytics/${acc.id}`, {
          method: 'POST', body: JSON.stringify({ zoneTag: zid, days }),
        });
        const groups = r.groups || [];
        if (!groups.length) {
          body.innerHTML = emptyState('暂无分析数据', '该域名近期可能没有流量，或 Token 缺少 Analytics:Read 权限。');
          return;
        }
        const sum = { requests: 0, cachedRequests: 0, bytes: 0, cachedBytes: 0, threats: 0, uniques: 0 };
        groups.forEach((g) => {
          sum.requests += g.sum?.requests || 0;
          sum.cachedRequests += g.sum?.cachedRequests || 0;
          sum.bytes += g.sum?.bytes || 0;
          sum.cachedBytes += g.sum?.cachedBytes || 0;
          sum.threats += g.sum?.threats || 0;
          sum.uniques += g.uniq?.uniques || 0;
        });
        const hitRate = sum.requests ? (sum.cachedRequests / sum.requests * 100) : 0;
        const maxReq = Math.max(...groups.map((g) => g.sum?.requests || 0), 1);

        body.innerHTML = `
          <div class="grid c3" style="margin-bottom:16px">
            <div class="stat"><div class="stat-label">请求总数</div>
              <div class="stat-value">${fmtNum(sum.requests)}</div>
              <div class="stat-sub">独立访客 ${fmtNum(sum.uniques)}</div></div>
            <div class="stat"><div class="stat-label">缓存命中率</div>
              <div class="stat-value">${hitRate.toFixed(1)}%</div>
              <div class="stat-sub">命中 ${fmtNum(sum.cachedRequests)} 次</div></div>
            <div class="stat"><div class="stat-label">带宽用量</div>
              <div class="stat-value">${fmtSize(sum.bytes)}</div>
              <div class="stat-sub">其中缓存 ${fmtSize(sum.cachedBytes)}</div></div>
            <div class="stat"><div class="stat-label">拦截威胁</div>
              <div class="stat-value">${fmtNum(sum.threats)}</div>
              <div class="stat-sub">${r.period.since} ~ ${r.period.until}</div></div>
          </div>
          <div class="section-title">每日请求量</div>
          <div class="chart">
            ${groups.map((g) => {
              const req = g.sum?.requests || 0;
              const h = Math.max(2, Math.round((req / maxReq) * 100));
              return `<div class="chart-col" title="${esc(g.dimensions?.date)}: ${req} 次请求">
                <div class="chart-bar" style="height:${h}%"></div>
                <div class="chart-label">${esc(String(g.dimensions?.date || '').slice(5))}</div>
              </div>`;
            }).join('')}
          </div>
          <div class="table-wrap" style="margin-top:16px"><table>
            <thead><tr><th>日期</th><th>请求</th><th>页面浏览</th><th>缓存命中</th><th>带宽</th><th>威胁</th></tr></thead>
            <tbody>${groups.slice().reverse().map((g) => `<tr>
              <td class="mono">${esc(g.dimensions?.date || '-')}</td>
              <td>${fmtNum(g.sum?.requests)}</td>
              <td>${fmtNum(g.sum?.pageViews)}</td>
              <td>${fmtNum(g.sum?.cachedRequests)}</td>
              <td>${fmtSize(g.sum?.bytes)}</td>
              <td>${fmtNum(g.sum?.threats)}</td>
            </tr>`).join('')}</tbody></table></div>`;
      } catch (e) {
        body.innerHTML = errorBox(e);
      }
    };

    document.getElementById('a-zone').onchange = load;
    document.getElementById('a-refresh').onclick = load;
    document.querySelectorAll('#a-range button').forEach((b) => b.onclick = () => {
      days = Number(b.dataset.days);
      document.querySelectorAll('#a-range button').forEach((x) => x.classList.toggle('active', x === b));
      load();
    });

    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="analytics"'), ctx.e);
    bindRetry('#/analytics');
  }
}

export { viewDashboard, viewOverview, viewAnalytics };
