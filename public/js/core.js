/* Cloudflare Console v2 — 前端 SPA 组装层（原生 JS，零构建）
 * 拆分为 lib/core-base（状态/API/格式化/守卫）· lib/dialogs（弹窗组件）· lib/audit-format（审计展示）；
 * 本文件保留登录页/导航/账户选择/恢复横幅/时间输入与下载辅助，并统一对外导出（视图仍从 core.js 导入）。
 */
'use strict';
import {
  state, api, loadAccounts, toast, esc, pickAccount,
  versionShort, setNavigate, setRerender, rerender, go, isViewer, isAdmin, canWrite,
  writableAreasText, writeAreasList, applyWriteGuards, setWriteAreas, $app, fmtTime,
  fmtDay, fmtSize, ApiError, pickErrorMessage, accPath, cf, loadZonePicker,
  ZONE_PICKER_MISSING, zoneMissingBox, zonePickerHint, hardLogout,
} from './lib/core-base.js';
import {
  emptyState, loadingState, errorBox, confirmDanger, askText, openDialog,
  askNewZone, askScope, askChoice, askCfAccount, ZONE_PATTERN_RE, MAX_ZONE_PATTERNS, askZones,
} from './lib/dialogs.js';
import { AUDIT_LABELS, auditLabel, logWindowText, auditSummary, pagination } from './lib/audit-format.js';

// ==================== 登录 ====================
function renderLogin() {
  $app.innerHTML = `<div class="login-wrap"><form class="login-card" id="login-form">
    <div class="cf-logo">☁</div>
    <h1>Cloudflare Console</h1>
    <div class="sub">自托管 · 多账户 · 全功能管理面板</div>
    <div id="login-err"></div>
    <label>用户名</label>
    <input name="username" autocomplete="username" required />
    <label>密码</label>
    <input name="password" type="password" autocomplete="current-password" required />
    <button class="btn primary" style="width:100%;justify-content:center;margin-top:18px" type="submit">登 录</button>
    ${state.hints ? `<div class="login-hint">首次启动的初始密码会打印在容器日志中（<code>docker logs</code>）。
      当前环境：<code>${esc(state.appEnv)}</code></div>` : ''}
  </form></div>`;

  const form = document.getElementById('login-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('login-err');
    errBox.innerHTML = '';
    const btn = form.querySelector('button');
    btn.disabled = true; btn.textContent = '登录中…';
    try {
      const r = await api('/login', {
        method: 'POST',
        body: JSON.stringify({ username: form.username.value, password: form.password.value }),
        logoutOn401: false,
      });
      state.token = r.token;
      state.mustChangePassword = !!r.mustChangePassword;
      state.version = r.version || '';
      state.recoveries = Array.isArray(r.recoveries) ? r.recoveries : [];
      state.role = r.role || 'admin';
      setWriteAreas(r.writeAreas);
      state.username = r.user || form.username.value;
      // 上一次会话可能残留域名选择/恢复横幅关闭状态：换用户或重新登录后旧 zone id 不再属于当前上下文
      state.zoneId = '';
      state.recoveriesDismissed = false;
      localStorage.removeItem('cf_zone');
      localStorage.setItem('cf_token', r.token);
      localStorage.setItem('cf_role', state.role);
      localStorage.setItem('cf_user', state.username);
      // 首登未改密时 /accounts 必定 409：跳过它直接去设置页，别让用户先看到一屏错误
      if (!state.mustChangePassword) await loadAccounts();
      go(state.mustChangePassword ? '#/settings' : '#/dashboard');
      if (state.mustChangePassword) toast('当前为初始密码，请立即修改', true);
    } catch (err) {
      errBox.innerHTML = errorBox(err);
      btn.disabled = false; btn.textContent = '登 录';
    }
  };
}

// ==================== 布局 ====================
const NAV_GROUPS = [
  { label: '概览', items: [['#/dashboard', '◈', '仪表盘'], ['#/overview', '◫', '多账户总览']] },
  {
    label: '域名',
    items: [
      ['#/zones', '◎', '域名 / DNS'],
      ['#/analytics', '◔', '流量分析'],
      ['#/cache', '✦', '缓存'],
      ['#/cache-rules', '❖', '缓存规则'],
      ['#/page-rules', '⟐', '页面规则'],
      ['#/tls', '◍', 'SSL / 设置'],
      ['#/firewall', '⛨', '防火墙'],
      ['#/email', '✉', 'Email 路由'],
    ],
  },
  {
    label: '开发者',
    items: [
      ['#/workers', '⚡', 'Workers'],
      ['#/kv', '▤', 'KV 存储'],
      ['#/r2', '▢', 'R2 存储'],
      ['#/d1', '▦', 'D1 数据库'],
      ['#/pages', '▧', 'Pages'],
    ],
  },
  {
    label: '系统',
    items: [
      ['#/accounts', '⌘', '凭据'],
      ['#/audit', '☰', '审计日志', 'admin'],
      ['#/alerts', '☊', '告警', 'admin'],
      ['#/console', '⌨', 'API 控制台'],
      ['#/settings', '⚙', '设置'],
    ],
  },
];

function accountPicker() {
  const acc = pickAccount();
  const opts = state.accounts.map((a) =>
    `<option value="${a.id}" ${a.id === state.accountId ? 'selected' : ''}>${esc(a.name)}${a.cfAccountName ? ` · ${esc(a.cfAccountName)}` : ''}${a.verified ? '' : ' (未验证)'}</option>`
  ).join('');
  return `<div class="account-picker">
    <span class="picker-label">凭据</span>
    <select id="acc-select">${opts || '<option value="">暂无凭据</option>'}</select>
    ${acc && !acc.verified ? '<span class="badge warn" title="Token 尚未验证通过">未验证</span>' : ''}
  </div>`;
}

/**
 * 「启动时从备份恢复了数据」的横幅。
 * 这种恢复会丢掉最后一次写入，所以必须在界面上说出来：只写进容器日志等于没说
 * （日志多半没人翻），而用户随后会发现"我明明改过却没了"。
 */
function recoveryBanner() {
  const list = state.recoveries || [];
  if (!list.length || state.recoveriesDismissed) return '';
  const names = list.map((r) => `${esc(r.file)}（损坏副本 ${esc(r.corrupt)}）`).join('、');
  return `<div class="banner warn" id="recovery-banner" style="margin:0 0 14px">
    <b>启动时数据文件损坏，已从上一个版本恢复</b>：${names}。
    这些文件最后一次写入可能已丢失，请复核最近的改动。详情见「操作审计」。
    <button class="btn small" id="recovery-dismiss" style="margin-left:8px">知道了</button></div>`;
}

// ==================== 时间 / 时长格式化 ====================
/** ISO → <input type="datetime-local"> 需要的本地时间串（空值/非法值返回空串） */
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fromLocalInput(v) {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/** 毫秒 → 「12 分钟 / 1.5 小时」 */
function fmtInterval(ms) {
  const min = Math.round(ms / 60000);
  return min >= 60 ? `${(min / 60).toFixed(min % 60 ? 1 : 0)} 小时` : `${min} 分钟`;
}

/** 毫秒 → 「820 ms / 1.4s」 */
function fmtElapsed(ms) {
  if (!ms) return '-';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms} ms`;
}

/**
 * 带鉴权下载导出文件：导出接口要会话令牌放在 Authorization 头里，
 * 普通 <a href> 会变成匿名请求。审计导出与告警历史导出共用这一段。
 */
async function downloadAuthedFile(url, filename, okMessage) {
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${state.token}` } });
  if (!resp.ok) {
    const j = await resp.json().catch(() => ({}));
    throw new Error(j.error || `导出失败（HTTP ${resp.status}）`);
  }
  const blob = await resp.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
  toast(okMessage);
}

export {
  versionShort, setNavigate, setRerender, rerender, go, state, isViewer, isAdmin, canWrite,
  writableAreasText, writeAreasList, applyWriteGuards, setWriteAreas, $app, esc, fmtTime,
  fmtDay, fmtSize, toast, ApiError, pickErrorMessage, api, pickAccount, accPath, cf,
  loadAccounts, loadZonePicker, ZONE_PICKER_MISSING, zoneMissingBox, zonePickerHint, hardLogout,
  emptyState, loadingState, errorBox, confirmDanger, askText, openDialog,
  askNewZone, askScope, askChoice, askCfAccount, ZONE_PATTERN_RE, MAX_ZONE_PATTERNS, askZones,
  AUDIT_LABELS, auditLabel, logWindowText, auditSummary, pagination,
  toLocalInput, fromLocalInput, fmtInterval, fmtElapsed, downloadAuthedFile,
  renderLogin, NAV_GROUPS, accountPicker, recoveryBanner,
};
