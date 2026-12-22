/* Cloudflare Console — 视图：通用 API 控制台
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state,
  esc,
  toast,
  cf,
  pickAccount,
  loadingState,
  errorBox,
  isAdmin,
  writableAreasText,
} from '../core.js';
import { layout } from '../shell.js';

// ==================== 视图：API 控制台 ====================
async function viewConsole(ctx) {
  // 控制台历史含 path 与原始请求体：按用户分键，不能跨用户读取（登出清理 cf_* 会一并清除）
  const histKey = `cf_console_hist:${state.username || ''}`;
  let history = [];
  try {
    const parsed = JSON.parse(localStorage.getItem(histKey) || '[]');
    history = Array.isArray(parsed) ? parsed : [];
    localStorage.removeItem('cf_console_hist'); // 清掉旧版未分键的历史，避免跨用户残留
  } catch { history = []; }

  layout('#/console', `
    <div class="card">
      <h2>通用 API 控制台</h2>
      <p class="hint">直接调用 <code>https://api.cloudflare.com/client/v4/...</code> 的任意端点，
        覆盖本项目未提供专用界面的能力（Email Routing、Load Balancing、Turnstile、Cache Rules 等）。</p>
      ${isAdmin() ? '' : `<div class="banner warn" style="margin:0 0 12px">
        当前账号不是管理员：<b>写请求</b>会按写区域逐条判定（可写：${esc(writableAreasText())}），
        区域外的路径点「发送」也会被服务端拒绝；读请求不受影响，所以这里没有置灰。
      </div>`}
      <div class="inline-form">
        <div style="flex:0 0 110px"><label>方法</label>
          <select id="k-method">${['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => `<option>${m}</option>`).join('')}</select></div>
        <div style="flex:3"><label>路径</label>
          <input id="k-path" class="mono" value="/zones?per_page=5" /></div>
        <div style="flex:0"><button class="btn primary" id="k-send">发送</button></div>
      </div>
      <div class="toolbar" style="margin-top:8px">
        <button class="btn small" id="k-acc">插入 Account ID</button>
        <button class="btn small" id="k-zone">插入选中 Zone ID</button>
        <span class="dim">请求体仅在 POST/PUT/PATCH 时发送</span>
      </div>
      <label>请求体（JSON）</label>
      <textarea id="k-body" class="mono" style="min-height:110px" placeholder='{"name":"example"}'></textarea>
      <div id="k-out" style="margin-top:14px"></div>
      ${history.length ? `<div class="section-title">最近请求</div>
        <div class="hist">${history.map((h, i) => `<button class="btn small" data-hist="${i}"><b>${esc(h.method)}</b> ${esc(h.path)}</button>`).join('')}</div>` : ''}
    </div>`, ctx.e);

  const out = document.getElementById('k-out');
  document.getElementById('k-acc').onclick = () => {
    const acc = pickAccount();
    if (!acc || !acc.cfAccountId) return toast('尚未绑定 Cloudflare Account ID', true);
    document.getElementById('k-path').value = `/accounts/${acc.cfAccountId}/`;
  };
  document.getElementById('k-zone').onclick = () => {
    if (!state.zoneId) return toast('请先在域名相关页面选择一个域名', true);
    document.getElementById('k-path').value = `/zones/${state.zoneId}/`;
  };
  document.querySelectorAll('[data-hist]').forEach((b) => b.onclick = () => {
    const h = history[Number(b.dataset.hist)];
    document.getElementById('k-method').value = h.method;
    document.getElementById('k-path').value = h.path;
    document.getElementById('k-body').value = h.body || '';
  });

  document.getElementById('k-send').onclick = async () => {
    const method = document.getElementById('k-method').value;
    let path = document.getElementById('k-path').value.trim();
    const raw = document.getElementById('k-body').value.trim();
    if (!path.startsWith('/')) path = '/' + path;

    let body;
    if (['POST', 'PUT', 'PATCH'].includes(method) && raw) {
      try { body = JSON.parse(raw); } catch { return toast('请求体不是合法 JSON', true); }
    }

    out.innerHTML = loadingState('请求中…');
    const btn = document.getElementById('k-send');
    btn.disabled = true;
    const t0 = performance.now();
    try {
      const r = await cf(method, path, body);
      const ms = Math.round(performance.now() - t0);
      const total = r && r.result_info && r.result_info.total_count;
      out.innerHTML = `<div class="toolbar">
          <span class="badge ok">成功</span>
          <span class="dim">${ms} ms${total !== undefined ? ` · 共 ${total} 条` : ''}</span>
          <button class="btn small" id="k-copy" style="margin-left:auto">复制响应</button>
        </div>
        <div class="json-view" id="k-json">${esc(JSON.stringify(r, null, 2))}</div>`;
      document.getElementById('k-copy').onclick = () => {
        navigator.clipboard.writeText(JSON.stringify(r, null, 2)).then(
          () => toast('已复制'), () => toast('复制失败', true)
        );
      };
      const hist = [{ method, path, body: raw }, ...history].slice(0, 12);
      localStorage.setItem(histKey, JSON.stringify(hist));
    } catch (e) {
      out.innerHTML = `<div class="toolbar"><span class="badge no">失败 · HTTP ${e.status || '?'}</span></div>` + errorBox(e);
    }
    btn.disabled = false;
  };
}

export { viewConsole };
