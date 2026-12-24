/* Cloudflare Console — 前端 SPA 入口（路由 + 视图）
 * 基础设施（状态 / API / 通用 UI / 弹窗）在 js/core.js。
 * 零构建：原生 ES Module，浏览器直接加载，不需要打包器。
 */
'use strict';
import {
  setNavigate,
  setRerender,
  state,
  isAdmin,
  $app,
  api,
  loadAccounts,
  emptyState,
  errorBox,
  renderLogin,
  setWriteAreas,
} from './js/core.js';
// 外壳层：布局、渲染世代号、重试绑定（core ← shell ← views ← app，单向）
import {
  layout, epoch, bumpEpoch, setShellNavigate,
} from './js/shell.js';
// 页面模块（按域拆分；app.js 只保留路由与其余视图）
import { viewSettings } from './js/views/settings.js';
import { viewAudit } from './js/views/audit.js';
import { viewAlerts } from './js/views/alerts.js';
import { viewZones } from './js/views/zones.js';
import { viewWorkers } from './js/views/workers.js';
import { viewKv } from './js/views/kv.js';
import { viewR2, viewR2Objects } from './js/views/r2.js';
import { viewDashboard, viewOverview, viewAnalytics } from './js/views/dashboard.js';
import { viewAccounts } from './js/views/accounts.js';
import { viewDns } from './js/views/dns.js';
import { viewCache, viewCacheRules, viewPageRules } from './js/views/cache.js';
import { viewTls } from './js/views/tls.js';
import { viewFirewall } from './js/views/firewall.js';
import { viewRules } from './js/views/rules.js';
import { viewTransform } from './js/views/transform.js';
import { viewD1 } from './js/views/d1.js';
import { viewPages } from './js/views/pages.js';
import { viewConsole } from './js/views/console.js';
import { viewEmail } from './js/views/email.js';

let routeAbort = null;    // 路由级 AbortController

// ==================== 路由 ====================
async function render() {
  if (!state.token) { renderLogin(); return; }

  // 首登未改密：服务端只放行 /me、/password、/logout，其他端点都会 409。
  // 与其让用户点一屏"操作失败"，不如把他钉在设置页——强制改密才是服务端事实。
  if (state.mustChangePassword && location.hash !== '#/settings') {
    location.hash = '#/settings';
    return;
  }

  // 路由切换：中止在途请求并递增世代号
  if (routeAbort) routeAbort.abort();
  routeAbort = new AbortController();
  const myEpoch = bumpEpoch();
  const ctx = { e: myEpoch, signal: routeAbort.signal };

  try {
    if (!state.accounts.length) await loadAccounts();
  } catch (e) {
    if (e.status === 401) return;
    $app.innerHTML = `<div class="login-wrap"><div class="login-card">${errorBox(e)}</div></div>`;
    return;
  }
  if (myEpoch !== epoch) return;

  const hash = location.hash || '#/dashboard';

  // 账户级路由在无凭据时给出可操作空态，而不是「操作失败」
  const ACCOUNT_ROUTES = new Set(['#/zones', '#/analytics', '#/cache', '#/cache-rules',
    '#/page-rules', '#/rules', '#/transform', '#/tls', '#/firewall', '#/email', '#/workers', '#/kv', '#/r2', '#/d1', '#/pages']);
  const needsAccount = ACCOUNT_ROUTES.has(hash) || /^#\/dns\//.test(hash) || /^#\/r2\//.test(hash);
  if (needsAccount && !state.accounts.length) {
    layout(/^#\/dns\//.test(hash) ? '#/zones'
      : (/^#\/r2\//.test(hash) ? '#/r2' : hash), emptyState(
      '还没有凭据',
      '添加一个 Cloudflare API Token 后即可使用此功能。Token 只在你的服务器上加密保存。',
      '<a class="btn primary" href="#/accounts">去添加凭据</a>'
    ));
    return;
  }

  let m;
  if ((m = /^#\/dns\/([\w-]+)$/.exec(hash))) return viewDns(m[1], ctx);
  if ((m = /^#\/r2\/([^?]+)(\?.*)?$/.exec(hash))) {
    const q = new URLSearchParams((m[2] || '').slice(1));
    return viewR2Objects(ctx, decodeURIComponent(m[1]), q.get('prefix') || '', q.get('cursor') || '');
  }
  // 管理员专属页面：只读账户直接访问时给明确提示，而不是抛一个 403
  if (!isAdmin() && (hash === '#/audit' || hash === '#/alerts')) {
    layout('#/settings', emptyState('仅管理员可用',
      '审计日志与告警规则包含其他凭据的操作记录，只读账户无法查看。'));
    return;
  }
  switch (hash) {
    case '#/dashboard': return viewDashboard(ctx);
    case '#/overview': return viewOverview(ctx);
    case '#/accounts': return viewAccounts(ctx);
    case '#/zones': return viewZones(ctx);
    case '#/analytics': return viewAnalytics(ctx);
    case '#/email': return viewEmail(ctx);
    case '#/workers': return viewWorkers(ctx);
    case '#/kv': return viewKv(ctx);
    case '#/r2': return viewR2(ctx);
    case '#/d1': return viewD1(ctx);
    case '#/pages': return viewPages(ctx);
    case '#/cache': return viewCache(ctx);
    case '#/cache-rules': return viewCacheRules(ctx);
    case '#/page-rules': return viewPageRules(ctx);
    case '#/tls': return viewTls(ctx);
    case '#/firewall': return viewFirewall(ctx);
    case '#/rules': return viewRules(ctx);
    case '#/transform': return viewTransform(ctx);
    case '#/console': return viewConsole(ctx);
    case '#/audit': return viewAudit(ctx);
    case '#/alerts': return viewAlerts(ctx);
    case '#/settings': return viewSettings(ctx);
    default: location.hash = '#/dashboard';
  }
}

setNavigate(render);
setShellNavigate(render);
// 视图重绘入口：views/* 只调 rerender()，不得直接引用本模块（否则模块图成环）
setRerender(() => render(true));
window.addEventListener('hashchange', () => render(true));

(async function boot() {
  try {
    const pc = await api('/public-config', { logoutOn401: false });
    state.hints = !!pc.hints;
    state.appEnv = pc.appEnv || 'production';
  } catch { /* 取不到就按生产环境处理 */ }

  if (state.token) {
    try {
      const me = await api('/me');
      state.mustChangePassword = !!me.mustChangePassword;
      state.version = me.version || state.version;
      state.role = me.role || 'admin';
      setWriteAreas(me.writeAreas);
      state.username = me.user || state.username;
      localStorage.setItem('cf_role', state.role);
      localStorage.setItem('cf_user', state.username);
    } catch {
      state.token = null;
      localStorage.removeItem('cf_token');
    }
  }
  // 刷新页面时也要落在设置页：/me 已经告诉我们还欠一次改密。
  // 改 hash 会触发 hashchange（由它去 render），只有已经在设置页时才直接渲染。
  if (state.token && state.mustChangePassword && location.hash !== '#/settings') {
    location.hash = '#/settings';
    return;
  }
  render();
})();
