/* Cloudflare Console — 核心基础设施：状态/写守卫/API 层/格式化/Toast（从 core.js 拆出） */
'use strict';
import { applyWriteGuards as guardApply, canWriteArea, AREA_SHORT } from '../write-guard.js';

// 路由（render）在 app.js 里。core 不反向 import 它，改成注册回调——
// 这样 core 能独立成模块，也不会和 app.js 形成循环依赖。
let navigate = () => {};
function setNavigate(fn) { navigate = fn; }

// 「重新渲染当前路由」的回调同样由入口注入。
// 视图里不能直接写 render(true)：那是 app.js 的模块作用域函数，视图模块看不见它，
// 运行时会抛 ReferenceError（而静态检查与"路由能渲染"都发现不了）。
let rerenderRoute = () => {};
function setRerender(fn) { rerenderRoute = fn; }
function rerender() { rerenderRoute(); }

/**
 * U18：跳到指定 hash。hash 变化时只改 hash，由 app.js 的 hashchange 统一触发一次 render；
 * 只有 hash 已经在目标值时才直接重绘。旧写法 `location.hash = X; navigate()` 会在 hash
 * 真正变化时再触发一次 hashchange → 双渲染，首个请求被 routeAbort.abort() 后重发。
 */
function go(hash) {
  if (location.hash === hash) { rerenderRoute(); return; }
  location.hash = hash;
}

// ==================== 状态 ====================
// editor 的写区域由服务端下发（/me 与登录响应）。缓存一份到 localStorage：
// 否则每次刷新都会先"全部按钮可点"、几毫秒后才置灰，看起来像闪了一下。
function storedWriteAreas() {
  try {
    const v = JSON.parse(localStorage.getItem('cf_write_areas') || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

const state = {
  token: localStorage.getItem('cf_token') || null,
  accounts: [],
  accountId: localStorage.getItem('cf_account') || null,
  mustChangePassword: false,
  zoneId: localStorage.getItem('cf_zone') || '',
  role: localStorage.getItem('cf_role') || 'admin',
  username: localStorage.getItem('cf_user') || '',
  // 仅 editor 有意义：{dns, cache, workers} 的子集；管理员忽略
  writeAreas: storedWriteAreas(),
  // 是否真的从服务端拿到过写区域。false 时不置灰（宁可让服务端 403，也不要把按钮全锁死）
  writeAreasKnown: localStorage.getItem('cf_write_areas') !== null,
  // 启动时从 .bak 恢复过的文件（登录响应带回；只影响提示，不影响鉴权）
  recoveries: [],
  recoveriesDismissed: false,
  // 由 /api/public-config 决定（APP_ENV / DEV_HINTS）：是否显示"实现细节"类提示。
  // 默认 false —— 取不到配置时按生产处理，宁可少显示，也不要把容器命令、内部路径漏到界面上。
  hints: false,
  appEnv: 'production',
  // 服务端 /login 与 /me 下发的应用版本（单一来源：package.json），页脚与设置页据此渲染
  version: '',
};

/** 版本简写（v主.次）：页面展示用；未拿到（例如旧服务端）时显示 v? 而不是写死某个版本号 */
function versionShort() {
  const m = /^(\d+)\.(\d+)/.exec(String(state.version || '').replace(/^v/i, ''));
  return m ? `v${m[1]}.${m[2]}` : 'v?';
}

/** 只读角色判定（真正的拦截在服务端，此处仅用于界面提示与控件置灰） */
function isViewer() {
  return state.role === 'viewer' || !state.role;
}

/** 管理员判定：只有管理员能碰用户、凭据、备份、告警、审计这些全局资源 */
function isAdmin() {
  return state.role === 'admin';
}

// ==================== 写权限（界面层） ====================
// 服务端才是安全边界；这里只回答"这个按钮该不该点"以及"为什么"。语义与服务端对齐：
// 管理员全放行；editor 只放行被授予的区域，未登记区域一律拒绝（fail-closed）。
function writePerm() {
  return { role: state.role, writeAreas: state.writeAreas || [], known: state.writeAreasKnown };
}

/** 某写区域当前角色能否写（area 为 null 表示"不属于任何可授权区域"） */
function canWrite(area) {
  return canWriteArea(writePerm(), area);
}

/** editor 被授权的写区域（短名数组，顶栏徽标按需截断） */
function writeAreasList() {
  return (state.writeAreas || []).map((a) => AREA_SHORT[a] || a);
}

/** 顶栏徽标 / 说明文案：editor 被授权的写区域（管理员显示"全部"） */
function writableAreasText() {
  if (isAdmin()) return '全部';
  const list = writeAreasList();
  return list.length ? list.join(' / ') : '无';
}

/** 渲染后按规则表置灰「改不了」的写控件；root 省略时扫整页 */
function applyWriteGuards(root = document) {
  return guardApply(root, writePerm());
}

/** 服务端下发写区域时写回（登录 / /me）。没下发数组就"不知道"，保持不置灰 */
function setWriteAreas(list) {
  if (!Array.isArray(list)) {
    state.writeAreasKnown = false;
    return;
  }
  state.writeAreas = list.filter((x) => typeof x === 'string');
  state.writeAreasKnown = true;
  localStorage.setItem('cf_write_areas', JSON.stringify(state.writeAreas));
}


const $app = document.getElementById('app');

// ==================== 工具 ====================
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
/**
 * 时间显示统一走这里。
 * 服务器一律以 **UTC ISO** 落盘（换机器、换容器时区都不会错），但**给人看的时间必须是本地时间**：
 * 容器默认时区就是 UTC，所以任何「服务端格式化好再下发」的方案，一进容器就会退化成直接显示 UTC
 * ——用户看到的时间比自己表慢 8 小时，还和「本地时间」的筛选框对不上（筛 11-01 却看到 10-31 的行）。
 */
function fmtTime(iso) {
  if (!iso) return '-';
  const s = String(iso);
  // 只有日期的（2026-10-20）是「日历日」而不是「时刻」：按 Date 解析会被当成 UTC 零点再平移，
  // 在 UTC+8 下就变成前一天 08:00。这类值原样返回。
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 只取日期部分，同样按本地时区（用于日志窗口的起止日） */
function fmtDay(iso) {
  if (!iso) return '';
  const s = String(iso);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fmtSize(n) {
  if (!n && n !== 0) return '-';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// 同一文案的 toast 去重窗口：并发请求（例如首登未改密时一屏四个管理员区块）会各自
// 失败一次，8 条一模一样的红条会把唯一有用的那条"请先修改初始密码"淹掉。
const TOAST_DEDUPE_MS = 1500;
const recentToasts = new Map(); // 文案 → { el, timer, at }

function toast(msg, isErr = false) {
  const box = document.getElementById('toast-box');
  const now = Date.now();
  const hit = recentToasts.get(msg);
  if (hit && hit.el.isConnected && now - hit.at < TOAST_DEDUPE_MS) {
    // 只保留一条：重置它的存活计时器（用户刚看到的是这一条，不该半秒后消失）
    hit.at = now;
    clearTimeout(hit.timer);
    const ttl = isErr ? 6500 : 3200;
    hit.timer = setTimeout(() => {
      hit.el.remove();
      if (recentToasts.get(msg) === hit) recentToasts.delete(msg);
    }, ttl);
    return;
  }
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' err' : '');
  el.textContent = msg;
  // 容器默认 aria-live="polite"：读屏用户能听到「已保存」这类结果。
  // 错误要抢在别的话前面说，因此临时把容器切成 assertive，播完再切回——
  // 直接给 toast 元素加 aria-live 没用：区域和内容同时出现时多数读屏器不播报。
  if (isErr) {
    box.setAttribute('aria-live', 'assertive');
    box.setAttribute('role', 'alert');
    setTimeout(() => {
      box.setAttribute('aria-live', 'polite');
      box.setAttribute('role', 'status');
    }, 1600);
  }
  box.appendChild(el);
  const ttl = isErr ? 6500 : 3200;
  const entry = { el, at: now, timer: null };
  entry.timer = setTimeout(() => {
    el.remove();
    if (recentToasts.get(msg) === entry) recentToasts.delete(msg);
  }, ttl);
  recentToasts.set(msg, entry);
}

class ApiError extends Error {
  constructor(status, message, payload) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

function pickErrorMessage(data, status) {
  if (data && typeof data === 'object') {
    if (typeof data.error === 'string' && data.error) return data.error;
    if (Array.isArray(data.errors) && data.errors[0]) {
      const e = data.errors[0];
      return `${e.code ? `[${e.code}] ` : ''}${e.message || 'Cloudflare API 错误'}`;
    }
  }
  if (typeof data === 'string' && data && data.length < 300) return data;
  if (status === 401) return '未授权（Token 无效或权限不足）';
  if (status === 403) return '无权限执行该操作（请检查 Token 的 Scope 配置）';
  if (status === 404) return '资源不存在';
  if (status === 429) return '请求过于频繁，请稍后重试';
  return `请求失败（HTTP ${status}）`;
}

// ==================== API 层 ====================
async function api(path, opts = {}) {
  const { method = 'GET', body, headers = {}, signal, logoutOn401 = true } = opts;
  const h = { ...headers };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  if (typeof body === 'string' && body && !h['Content-Type']) h['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch('/api' + path, { method, body, headers: h, signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError(0, '网络请求失败，请检查服务是否在线');
  }

  const isCfUpstream = res.headers.get('x-upstream') === 'cloudflare';
  if (res.status === 401 && !isCfUpstream && logoutOn401) {
    hardLogout('会话已失效，请重新登录');
    throw new ApiError(401, '会话已失效');
  }

  const ct = res.headers.get('content-type') || '';
  let data;
  if (ct.includes('json')) {
    try { data = await res.json(); } catch { data = null; }
  } else {
    data = await res.text();
  }

  if (!res.ok) {
    // 首登未改密时服务端只放行 /me、/password、/logout，其余一律 409。
    // 这里必须把它当成「导航指令」而不是普通错误：否则用户会看到一屏"操作失败"，
    // 却不知道唯一要做的事是改密码。
    if (res.status === 409 && data && data.code === 'MUST_CHANGE_PASSWORD') {
      state.mustChangePassword = true;
      if (location.hash !== '#/settings') location.hash = '#/settings';
      toast(data.error || '请先修改初始密码后再使用其他功能', true);
      throw new ApiError(409, data.error || '请先修改初始密码后再使用其他功能', data);
    }
    throw new ApiError(res.status, pickErrorMessage(data, res.status), data);
  }
  return data;
}

function pickAccount() {
  return state.accounts.find((a) => a.id === state.accountId) || null;
}

/** Cloudflare 账户级路径前缀（必须使用真实 account_id，而非本地记录 id） */
function accPath() {
  const acc = pickAccount();
  if (!acc) throw new ApiError(400, '请先在「凭据」页添加账户');
  if (!acc.cfAccountId) {
    throw new ApiError(400, '该凭据缺少 Cloudflare Account ID，请到「凭据」页点击「同步账户」');
  }
  return `/accounts/${acc.cfAccountId}`;
}

async function cf(method, path, body, opts = {}) {
  const acc = pickAccount();
  if (!acc) throw new ApiError(400, '请先在「凭据」页添加账户');

  const headers = { ...(opts.headers || {}) };
  if (opts.accept) headers.Accept = opts.accept;
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined && body !== null) {
    if (headers['Content-Type']) {
      payload = body; // 调用方已指定原始类型（如 KV 的 text/plain）
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  const r = await api(`/cf/${acc.id}${path}`, {
    method, body: payload, headers, signal: opts.signal,
  });
  if (r && typeof r === 'object' && r.success === false) {
    throw new ApiError(400, pickErrorMessage(r, 400), r);
  }
  return r;
}

async function loadAccounts() {
  // 首登未改密：/accounts 必然 409。在这里直接返回，避免"登录成功 → 立刻弹一个错误框"，
  // 也避免 409 处理器把页面反复顶回设置页。
  if (state.mustChangePassword) return;
  const r = await api('/accounts');
  state.accounts = r.accounts || [];
  if (!state.accounts.some((a) => a.id === state.accountId)) {
    state.accountId = state.accounts[0] ? state.accounts[0].id : null;
    localStorage.setItem('cf_account', state.accountId || '');
  }
}

/**
 * 按域名操作的页面共用的「域名下拉」数据源。
 *
 * CF 的 /zones 单页上限就是 50，所以只取首页会漏掉第 51 个之后的域名；
 * 旧实现的做法是"目标不在列表里就退回第一个"，于是写操作会静默落到错误的域名上。
 * 这里改为：取首页 → 目标不在其中就按 id 单取一条并置顶 → 单取失败明确标记 missing（由调用方报错）。
 *
 * @param {string} accId   本地凭据 id（不是 cfAccountId）
 * @param {string} [wantId] 希望选中的域名 id（通常是 state.zoneId）
 * @returns {Promise<{zones:Array, truncated:boolean, missing:boolean}>}
 */
async function loadZonePicker(accId, wantId, signal) {
  const id = accId || state.accountId;
  if (!id) throw new ApiError(400, '请先在「凭据」页添加账户');
  const r = await api(`/cf/${id}/zones?per_page=50`, { signal });
  if (r && typeof r === 'object' && r.success === false) {
    throw new ApiError(400, pickErrorMessage(r, 400), r);
  }
  const zones = Array.isArray(r && r.result) ? r.result.slice() : [];
  // R2-3：截断要用上游给的 total_count 判定。旧实现是 `zones.length >= 50`，
  // 于是"正好 50 个域名"的账户被提示"仅列出前 50 个；更多请到域名页搜索"——
  // 去搜又搜不到，自相矛盾。total_count 缺失时才退回 50 这个经验值。
  const total = Number(r && r.result_info && r.result_info.total_count);
  const truncated = Number.isFinite(total) && total > 0
    ? total > zones.length
    : zones.length >= 50;
  let missing = false;
  if (wantId && !zones.some((z) => z.id === wantId)) {
    try {
      const one = await api(`/cf/${id}/zones/${encodeURIComponent(wantId)}`, { signal });
      const z = one && one.result;
      if (z && z.id) zones.unshift(z);
      else missing = true;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      missing = true;
    }
  }
  return { zones, truncated, missing };
}

// 目标域名取不回来时的统一文案：这是"你看的不是你以为的域名"的止损点，必须说清而不是换个域名继续。
const ZONE_PICKER_MISSING = '无法加载该域名（可能已删除或超出授权范围）';

/**
 * R2-2：域名取不回来时的错误框。
 * 旧版只有一个「重试」按钮——而重试用的是同一个 zoneId（还持久化在 localStorage.cf_zone 里），
 * 必然再次失败，用户被卡在一个没有任何出口的页面。这里补一句**可点击**的指引：
 * 到「域名」页重新选择（那里会把 state.zoneId 换成新选的域名）。
 */
function zoneMissingBox(retryAttr = '') {
  const retry = retryAttr ? `<button class="btn small" ${retryAttr} style="margin-top:10px">重试</button>` : '';
  return `<div class="error-box"><strong>操作失败</strong><div>${esc(ZONE_PICKER_MISSING)}
    <div class="hint" style="margin-top:6px">该域名可能已被删除，或不在当前凭据的授权范围内。
      请 <a href="#/zones">去「域名」页重新选择</a>；若是刚切换过凭据，域名选择会随账户一起重置。</div>
    </div>${retry}</div>`;
}

/** 域名下拉下方的截断提示（不截断时返回空串） */
function zonePickerHint(truncated) {
  return truncated
    ? '<p class="hint" style="margin:8px 0 0">仅列出前 50 个域名；更多请到「域名」页搜索后进入</p>'
    : '';
}

/**
 * 清掉本应用的浏览器侧会话状态：cf_token / cf_account / cf_role / cf_user / cf_zone /
 * cf_write_areas / cf_console_hist[:用户名] 全部以 cf_ 前缀命名。
 * 共享浏览器换用户时，上一用户的 API 控制台历史（含原始请求体）与域名选择不能留给下一个人。
 */
function clearSessionStorage() {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('cf_')) localStorage.removeItem(k);
    }
  } catch { /* localStorage 不可用（隐私模式等）时忽略 */ }
}

function hardLogout(msg) {
  state.token = null;
  state.accounts = [];
  state.accountId = null;
  state.mustChangePassword = false;
  state.role = 'admin';
  state.username = '';
  state.writeAreas = [];
  state.writeAreasKnown = false;
  state.zoneId = '';
  state.recoveries = [];
  state.recoveriesDismissed = false;
  state.version = '';
  clearSessionStorage();
  document.body.classList.remove('readonly');
  navigate();
  if (msg) toast(msg, true);
}
export {
  setNavigate, setRerender, rerender, go, state, versionShort, isViewer, isAdmin, canWrite,
  writeAreasList, writableAreasText, applyWriteGuards, setWriteAreas, $app, esc, fmtTime,
  fmtDay, fmtSize, toast, ApiError, pickErrorMessage, api, pickAccount, accPath, cf,
  loadAccounts, loadZonePicker, ZONE_PICKER_MISSING, zoneMissingBox, zonePickerHint, hardLogout,
};
