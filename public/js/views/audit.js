/* Cloudflare Console — 视图：审计日志
 * 依赖方向：core（基础设施）← shell（布局/世代号）← 本文件 ← app.js（路由）
 */
'use strict';
import {
  api,
  auditLabel,
  auditSummary,
  downloadAuthedFile,
  emptyState,
  errorBox,
  esc,
  fmtTime,
  fromLocalInput,
  loadingState,
  logWindowText,
  state,
  toLocalInput,
  toast,
} from '../core.js';
import {
  epoch,
  layout,
  setView,
} from '../shell.js';


const AUDIT_PAGE_SIZE = 100; // 每页条数（服务端按 offset 取）

export async function viewAudit(ctx, filters = {}) {
  layout('#/audit', loadingState());
  const f = {
    q: '', action: '', accId: '', ok: '', from: '', to: '', offset: 0, ...filters,
  };
  const qs = new URLSearchParams();
  // 空值不下发，服务端据此判断「不过滤」；`ok` 的 0 是有效值，必须单独判空
  for (const k of ['q', 'action', 'accId', 'from', 'to']) if (f[k]) qs.set(k, f[k]);
  if (f.ok === '1' || f.ok === '0') qs.set('ok', f.ok);
  qs.set('limit', String(AUDIT_PAGE_SIZE));
  qs.set('offset', String(f.offset || 0));

  let data;
  try {
    data = await api(`/audit?${qs}`, { signal: ctx.signal });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e), ctx.e);
    return;
  }

  const rows = data.entries || [];
  const actions = (data.facets && data.facets.actions) || [];
  const accName = new Map(state.accounts.map((a) => [a.id, a.name]));
  const offset = f.offset || 0;

  setView(`
    <div class="card">
      <div class="toolbar">
        <h2 style="margin:0">操作审计</h2>
        <span class="dim" style="margin-left:auto">
          匹配 <b>${data.matched ?? 0}</b> 条${logWindowText(data)}
        </span>
        <button class="btn small" id="audit-export">导出 CSV</button>
        <span class="dim" style="font-size:11.5px">单次最多导出 5000 条；更多请缩小时间范围</span>
      </div>
      <div class="filter-bar">
        <div class="fld grow"><label>关键词</label>
          <input id="af-q" placeholder="域名 / 路径 / 用户 / 桶名 / IP…" value="${esc(f.q)}" /></div>
        <div class="fld"><label>动作</label>
          <select id="af-action">
            <option value="">全部动作</option>
            ${actions.map((a) => `<option value="${esc(a.name)}" ${f.action === a.name ? 'selected' : ''}>${esc(auditLabel(a.name))}（${a.count}）</option>`).join('')}
          </select></div>
        <div class="fld"><label>凭据</label>
          <select id="af-acc">
            <option value="">全部凭据</option>
            ${state.accounts.map((a) => `<option value="${esc(a.id)}" ${f.accId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select></div>
        <div class="fld"><label>结果</label>
          <select id="af-ok">
            <option value="">全部</option>
            <option value="1" ${f.ok === '1' ? 'selected' : ''}>成功</option>
            <option value="0" ${f.ok === '0' ? 'selected' : ''}>失败</option>
          </select></div>
        <div class="fld"><label>开始时间</label><input id="af-from" type="datetime-local" value="${esc(toLocalInput(f.from))}" /></div>
        <div class="fld"><label>结束时间</label><input id="af-to" type="datetime-local" value="${esc(toLocalInput(f.to))}" /></div>
        <div class="fld" style="flex-direction:row;gap:8px">
          <button class="btn primary" id="audit-apply">筛选</button>
          <button class="btn" id="audit-reset">重置</button>
        </div>
      </div>
      ${rows.length ? `<div class="table-wrap"><table>
        <thead><tr>
          <th style="width:180px" title="按浏览器本地时区显示，服务器按 UTC 存储">时间</th><th style="width:120px">动作</th><th style="width:100px">用户</th>
          <th style="width:110px">凭据</th><th>摘要</th><th style="width:70px">结果</th><th style="width:120px">来源 IP</th>
        </tr></thead>
        <tbody>${rows.map((e) => {
    const failed = e.ok === false || (typeof e.status === 'number' && e.status >= 400);
    return `<tr>
          <td class="mono dim col-time">${fmtTime(e.ts)}</td>
          <td>${esc(auditLabel(e.action))}</td>
          <td class="mono dim">${esc(e.user || '-')}</td>
          <td class="dim">${esc(e.accId ? (accName.get(e.accId) || e.accId) : '-')}</td>
          <td class="dim">${esc(auditSummary(e) || '-')}</td>
          <td>${failed ? '<span class="badge no">失败</span>' : '<span class="badge ok">成功</span>'}</td>
          <td class="mono dim">${esc(e.ip || '-')}</td>
        </tr>`;
  }).join('')}</tbody></table></div>`
      : emptyState('没有匹配的记录', '调整筛选条件，或先执行一些写操作（改配置、传对象、改用户）。')}
      ${data.matched > AUDIT_PAGE_SIZE ? `<div class="pager">
        <button class="btn small" id="audit-prev" ${offset <= 0 ? 'disabled' : ''}>上一页</button>
        <span class="pager-info">第 ${Math.floor(offset / AUDIT_PAGE_SIZE) + 1} / ${Math.ceil(data.matched / AUDIT_PAGE_SIZE)} 页</span>
        <button class="btn small" id="audit-next" ${offset + AUDIT_PAGE_SIZE >= data.matched ? 'disabled' : ''}>下一页</button>
      </div>` : ''}
    </div>`, ctx.e);

  const collect = () => ({
    q: document.getElementById('af-q').value.trim(),
    action: document.getElementById('af-action').value,
    accId: document.getElementById('af-acc').value,
    ok: document.getElementById('af-ok').value,
    from: fromLocalInput(document.getElementById('af-from').value),
    to: fromLocalInput(document.getElementById('af-to').value),
    offset: 0,
  });

  document.getElementById('audit-apply').onclick = () => viewAudit({ ...ctx, e: epoch }, collect());
  document.getElementById('af-q').onkeydown = (e) => {
    if (e.key === 'Enter') viewAudit({ ...ctx, e: epoch }, collect());
  };
  document.getElementById('audit-reset').onclick = () => viewAudit({ ...ctx, e: epoch }, {});
  const prev = document.getElementById('audit-prev');
  const next = document.getElementById('audit-next');
  if (prev) prev.onclick = () => viewAudit({ ...ctx, e: epoch }, { ...f, offset: Math.max(offset - AUDIT_PAGE_SIZE, 0) });
  if (next) next.onclick = () => viewAudit({ ...ctx, e: epoch }, { ...f, offset: offset + AUDIT_PAGE_SIZE });

  document.getElementById('audit-export').onclick = async () => {
    const btn = document.getElementById('audit-export');
    btn.disabled = true;
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      await downloadAuthedFile(`/api/audit/export?${qs}`, `audit-${stamp}.csv`, '已导出 CSV');
    } catch (e) {
      toast(e.message, true);
    }
    btn.disabled = false;
  };
}
