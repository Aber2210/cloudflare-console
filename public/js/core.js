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
    <div id="login-totp-wrap" style="display:none">
      <label>两步验证码</label>
      <input id="login-totp" name="totpCode" inputmode="numeric" autocomplete="one-time-code" placeholder="6 位动态码或恢复码" />
    </div>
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
    const totpWrap = document.getElementById('login-totp-wrap');
    const totpInput = document.getElementById('login-totp');
    const totpCode = totpWrap && totpWrap.style.display !== 'none' && totpInput
      ? String(totpInput.value || '').trim() : '';
    btn.disabled = true; btn.textContent = '登录中…';
    try {
      const r = await api('/login', {
        method: 'POST',
        body: JSON.stringify({
          username: form.username.value,
          password: form.password.value,
          totpCode,
        }),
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
      // 口令正确但账号启用了两步验证：显示验证码输入并聚焦；口令错误时不显示
      const needTotp = !!(err && err.payload && err.payload.totpRequired);
      if (totpWrap) totpWrap.style.display = needTotp ? '' : 'none';
      if (needTotp && totpInput) totpInput.focus();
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
      ['#/rules', '⇄', '重定向 / 重写'],
      ['#/transform', '⇆', '转换 / 源站'],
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

/**
 * 流式下载带鉴权文件（KV 导出等大文件）：
 *  - 支持 File System Access API（Chromium/Edge 且安全上下文）时边读响应流边写盘，内存不随文件增长；
 *  - 不支持时（如无头浏览器/旧浏览器）按流分块读取后组装 Blob，仍然不再把整个响应读成一个字符串；
 * 可选 countLines 统计 NDJSON 行数（导出提示用）。返回 { bytes, lines, mode }；用户取消保存返回 null。
 */
async function downloadStreamFile(url, filename, { countLines = false, logoutOn401 = true } = {}) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let resp;
  try {
    resp = await fetch(url, { headers });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, '网络请求失败，请检查服务是否在线');
  }
  if (resp.status === 401 && logoutOn401) {
    hardLogout('会话已失效，请重新登录');
    throw new ApiError(401, '会话已失效');
  }
  if (!resp.ok) {
    let data = null;
    const ct = resp.headers.get('content-type') || '';
    try { data = ct.includes('json') ? await resp.json() : await resp.text(); } catch { data = null; }
    if (resp.status === 409 && data && data.code === 'MUST_CHANGE_PASSWORD') {
      state.mustChangePassword = true;
      if (location.hash !== '#/settings') location.hash = '#/settings';
      toast(data.error || '请先修改初始密码后再使用其他功能', true);
      throw new ApiError(409, data.error || '请先修改初始密码后再使用其他功能', data);
    }
    throw new ApiError(resp.status, pickErrorMessage(data, resp.status), data);
  }

  let bytes = 0;
  let lines = 0;
  const note = (chunk) => {
    bytes += chunk.byteLength;
    if (countLines) {
      for (let i = 0; i < chunk.byteLength; i++) if (chunk[i] === 10) lines += 1;
    }
  };
  const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;

  if (reader && typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
    let handle = null;
    try {
      handle = await window.showSaveFilePicker({ suggestedName: filename });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        try { await reader.cancel(); } catch { /* ignore */ }
        return null; // 用户取消保存
      }
      handle = null; // 策略/环境不允许时退回流式 Blob 下载
    }
    if (handle) {
      const writable = await handle.createWritable();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) note(value);
          await writable.write(value);
        }
        await writable.close();
      } catch (e) {
        try { await writable.abort(); } catch { /* ignore */ }
        throw e;
      }
      return { bytes, lines, mode: 'fs' };
    }
  }

  const parts = [];
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) { note(value); parts.push(value); }
    }
  } else {
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength) { note(buf); parts.push(buf); }
  }
  const blob = new Blob(parts, { type: resp.headers.get('content-type') || 'application/octet-stream' });
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
  return { bytes, lines, mode: 'blob' };
}

export {
  versionShort, setNavigate, setRerender, rerender, go, state, isViewer, isAdmin, canWrite,
  writableAreasText, writeAreasList, applyWriteGuards, setWriteAreas, $app, esc, fmtTime,
  fmtDay, fmtSize, toast, ApiError, pickErrorMessage, api, pickAccount, accPath, cf,
  loadAccounts, loadZonePicker, ZONE_PICKER_MISSING, zoneMissingBox, zonePickerHint, hardLogout,
  emptyState, loadingState, errorBox, confirmDanger, askText, openDialog,
  askNewZone, askScope, askChoice, askCfAccount, ZONE_PATTERN_RE, MAX_ZONE_PATTERNS, askZones,
  AUDIT_LABELS, auditLabel, logWindowText, auditSummary, pagination,
  toLocalInput, fromLocalInput, fmtInterval, fmtElapsed, downloadAuthedFile, downloadStreamFile,
  renderLogin, NAV_GROUPS, accountPicker, recoveryBanner,
};
