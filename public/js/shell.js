/* Cloudflare Console — 外壳层（布局 / 渲染世代号 / 重试绑定）
 *
 * 为什么单独一层：页面模块需要 layout() 与 setView()，而 app.js 的路由又要引用页面。
 * 把这三个"谁都要用"的东西放在 core 与 views 之间的 shell 层，模块图就是单向的：
 *   core ← shell ← views ← app
 * core 里不放 layout —— 那样 core 就会反向依赖导航与恢复横幅这些带视图语义的东西。
 */
'use strict';
import {
  $app, state, isViewer, isAdmin, esc, api, hardLogout,
  NAV_GROUPS, accountPicker, recoveryBanner, loadingState,
  applyWriteGuards, writeAreasList, versionShort, go,
} from './core.js';

// 渲染世代号：旧响应回来时比对它，避免覆盖新视图
export let epoch = 0;
export function bumpEpoch() {
  epoch += 1;
  return epoch;
}

export function setView(html, myEpoch = epoch) {
  if (myEpoch !== epoch) return; // 过期响应，丢弃
  const el = document.getElementById('view');
  if (!el) return;
  el.innerHTML = html;
  // 每次换内容都要重新置灰：新插入的按钮上没有上一轮的锁定标记
  applyWriteGuards(el);
}

// 导航回调由入口注入（shell 不反向 import app.js）
let navigate = () => {};
export function setShellNavigate(fn) { navigate = fn; }

/**
 * 重绘顶栏的凭据选择器。
 * 布局只在整壳渲染时生成 .account-picker，所以「添加第一个凭据 / 切换凭据」之后
 * 顶栏会停在旧状态（"暂无凭据"或旧选中项），直到下一次导航才恢复。
 */
export function refreshAccountPicker() {
  const cur = document.querySelector('.account-picker');
  if (!cur) return;
  const box = document.createElement('div');
  box.innerHTML = accountPicker();
  const next = box.firstElementChild;
  if (!next) return;
  cur.replaceWith(next);
  bindAccountPicker();
}

function bindAccountPicker() {
  const sel = document.getElementById('acc-select');
  if (sel) sel.onchange = () => {
    state.accountId = sel.value;
    localStorage.setItem('cf_account', sel.value);
    // 域名 id 是账号级资源：换凭据后旧的 zoneId 不再有意义。
    // 留着它会让「按域名操作」的页面去单取一个不属于本账户的域名，然后报"域名不存在"。
    state.zoneId = '';
    localStorage.removeItem('cf_zone');
    // 账户级资源不跨账户复用，回到模块列表
    if (/^#\/dns\//.test(location.hash)) location.hash = '#/zones';
    else navigate(true);
  };
}

/** 错误框里的「重试」按钮：重新导航到同一路由 */
export function bindRetry(hash) {
  document.querySelectorAll('[data-retry]').forEach((b) => b.onclick = () => {
    go(hash); // hash 变化交给 hashchange 渲染；已在目标 hash 时才直接重绘（避免双渲染）
  });
}

/**
 * editor 的写区域徽标。区域多时只显示数量，完整列表放进 title——
 * 六块区域全给的话整串会长到把顶栏（和 390px 下的布局）撑开。
 */
function editorChip() {
  if (state.role !== 'editor') return '';
  const list = writeAreasList();
  const full = list.join(' / ') || '无';
  const label = list.length > 3 ? `${list.length} 个区域` : full;
  return `<span class="badge info" title="可写角色：${esc(full)}；其余按钮已置灰，悬停可看到原因">可写：${esc(label)}</span>`;
}

/** 侧栏 + 顶栏 + 内容区 */
export function layout(active, content = loadingState()) {
  const groups = NAV_GROUPS.map((g) => {
    // 第 4 项标 'admin' 的导航只对管理员显示（服务端同样会拒绝只读账户）
    const items = g.items.filter((it) => it[3] !== 'admin' || isAdmin());
    if (!items.length) return '';
    return `
    <div class="nav-group">
      <div class="nav-label">${g.label}</div>
      ${items.map(([h, icon, label]) =>
    // ≤860px 时 .txt 被隐藏，只剩无标签字形图标：title/aria-label 是唯一的可辨认来源
    `<a href="${h}" class="${active === h ? 'active' : ''}" title="${esc(label)}" aria-label="${esc(label)}"><span class="nav-icon">${icon}</span><span class="txt">${label}</span></a>`
  ).join('')}
    </div>`;
  }).join('');

  $app.innerHTML = `
  <aside class="sidebar">
    <div class="logo"><span class="cf-dot">☁</span><span>CF Console</span></div>
    <nav class="nav">${groups}</nav>
    <div class="sidebar-footer">
      <div>${versionShort()} · 自托管</div>
      <div class="who">${esc(state.username || '')}
        <span class="role-chip ${esc(state.role)}">${state.role === 'admin' ? '管理员' : (state.role === 'editor' ? '可写' : '只读')}</span></div>
      <a href="#" id="logout-link">退出登录</a>
    </div>
  </aside>
  <main class="main">
    <div class="topbar">
      <h1 id="page-title">${NAV_GROUPS.flatMap((g) => g.items).find((n) => n[0] === active)?.[2] || ''}</h1>
      ${isViewer() ? '<span class="badge warn" title="只读账户：所有写操作都会被服务端拒绝">只读模式</span>' : ''}
      ${editorChip()}
      ${accountPicker()}
    </div>
    ${recoveryBanner()}
    <div id="view">${content}</div>
  </main>`;

  // 整壳渲染完先置灰一次：顶栏 / 侧栏里也可能有写控件（例如"退出所有会话"以外的全局操作）
  applyWriteGuards($app);

  document.body.classList.toggle('readonly', isViewer());

  const recDismiss = document.getElementById('recovery-dismiss');
  if (recDismiss) recDismiss.onclick = () => {
    state.recoveriesDismissed = true;
    const box = document.getElementById('recovery-banner');
    if (box) box.remove();
  };

  document.getElementById('logout-link').onclick = async (e) => {
    e.preventDefault();
    try { await api('/logout', { method: 'POST' }); } catch { /* 忽略 */ }
    hardLogout();
  };
  bindAccountPicker();
}
