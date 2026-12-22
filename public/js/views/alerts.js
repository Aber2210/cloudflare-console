/* Cloudflare Console — 视图：告警
 * 依赖方向：core（基础设施）← shell（布局/世代号）← 本文件 ← app.js（路由）
 */
'use strict';
import {
  api,
  askText,
  cf,
  confirmDanger,
  downloadAuthedFile,
  emptyState,
  errorBox,
  esc,
  fmtElapsed,
  fmtInterval,
  fmtTime,
  loadingState,
  logWindowText,
  state,
  toast,
} from '../core.js';
import {
  epoch,
  layout,
  setView,
} from '../shell.js';


const ALERT_STATUS = {
  ok: ['ok', '正常'],
  'no-items': ['', '未命中'],
  cooldown: ['warn', '冷却中'],
  error: ['no', '评估失败'],
  'delivery-failed': ['no', '投递失败'],
  'no-account': ['warn', '无可用凭据'],
};

const HIST_PAGE_SIZE = 20;
// 只有这几种状态会进历史（见 store.recordAlertRun），"未命中/冷却" 不记录
const HIST_STATUS_OPTIONS = ['ok', 'delivery-failed', 'error', 'no-account'];
// 历史里的 ok 是「命中且投递成功」，直接叫「正常」会让人以为只是评估没出错
const HIST_STATUS = {
  ok: ['ok', '已推送'],
  'delivery-failed': ['no', '投递失败'],
  error: ['no', '评估失败'],
  'no-account': ['warn', '无可用凭据'],
};

export async function viewAlerts(ctx, hist = {}) {
  layout('#/alerts', loadingState());
  const h = { ruleId: '', status: '', offset: 0, ...hist };
  const hq = new URLSearchParams();
  if (h.ruleId) hq.set('ruleId', h.ruleId);
  if (h.status) hq.set('status', h.status);
  hq.set('limit', String(HIST_PAGE_SIZE));
  hq.set('offset', String(h.offset || 0));

  let data;
  let histData;
  try {
    data = await api('/alerts', { signal: ctx.signal });
    // 历史读失败不应该整页报错（规则本身还是可用的）
    histData = await api(`/alerts/history?${hq}`, { signal: ctx.signal })
      .catch((e) => {
        if (e.name === 'AbortError') throw e;
        return { entries: [], matched: 0, facets: { rules: [], statuses: [] }, error: e.message };
      });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e), ctx.e);
    return;
  }

  const rules = data.rules || [];
  const engine = data.engine || {};
  const types = engine.types || [];
  const typeById = new Map(types.map((t) => [t.name, t]));
  const hrows = histData.entries || [];

  setView(`
    <div class="card">
      <div class="toolbar">
        <h2 style="margin:0">告警规则</h2>
        <button class="btn small" id="al-run" style="margin-left:auto">立即评估全部</button>
      </div>
      <div class="alert-engine">
        <span>评估间隔 <b>${fmtInterval(engine.intervalMs || 0)}</b></span>
        <span>上次评估 <b>${fmtTime(engine.lastRunAt)}</b></span>
        <span>调度 <b>${engine.active ? '运行中' : '未启动'}</b></span>
        <span>启用规则 <b>${rules.filter((r) => r.enabled).length}</b> / ${rules.length}</span>
        <span>单账户最多检查 <b>${engine.maxZones || '-'}</b> 个域名</span>
        ${engine.pendingRetries ? `<span class="badge warn">待重试 ${engine.pendingRetries} 条</span>` : ''}
        <span class="dim" title="投递失败会自动重试；重试队列只在内存里，重启即清空">重试 ${engine.retryMax ?? 0} 次</span>
      </div>
      ${rules.length ? `<div class="table-wrap"><table>
        <thead><tr>
          <th>名称</th><th style="width:120px">类型</th><th style="width:90px">阈值</th>
          <th style="width:110px">范围</th><th style="width:80px">状态</th>
          <th style="width:170px">上次触发</th><th style="width:110px">上次结果</th>
          <th class="col-actions">操作</th>
        </tr></thead>
        <tbody>${rules.map((r) => {
    const meta = typeById.get(r.type) || { label: r.type, unit: '' };
    const st = r.lastResult && (ALERT_STATUS[r.lastResult.status] || ['', r.lastResult.status]);
    const scope = r.accountIds === null
      ? '<span class="dim">全部凭据</span>'
      : (r.accountIds.length ? `${r.accountIds.length} 个凭据` : '<span class="badge no">无凭据</span>');
    return `<tr>
            <td>${esc(r.name)}<div class="dim" style="font-size:11.5px">${esc(r.webhookUrl)}</div></td>
            <td>${esc(meta.label)}</td>
            <td class="mono">${esc(r.threshold)} ${esc(meta.unit)}</td>
            <td>${scope}</td>
            <td>${r.enabled ? '<span class="badge ok">启用</span>' : '<span class="badge warn">停用</span>'}</td>
            <td class="mono dim">${fmtTime(r.lastFiredAt)}${r.fireCount ? ` <span class="dim">×${r.fireCount}</span>` : ''}</td>
            <td>${r.lastResult ? `<span class="badge ${st[0]}">${esc(st[1])}</span>
              ${r.lastResult.count ? `<div class="dim" style="font-size:11.5px">命中 ${r.lastResult.count} 项</div>` : ''}` : '<span class="dim">尚未评估</span>'}</td>
            <td class="col-actions">
              <button class="btn small" data-al-test="${esc(r.id)}">测试</button>
              <button class="btn small" data-al-th="${esc(r.id)}" data-al-cur="${esc(r.threshold)}" data-al-type="${esc(r.type)}">改阈值</button>
              <button class="btn small" data-al-toggle="${esc(r.id)}" data-al-on="${r.enabled ? '1' : '0'}">${r.enabled ? '停用' : '启用'}</button>
              <button class="btn small danger" data-al-del="${esc(r.id)}" data-al-name="${esc(r.name)}">删除</button>
            </td>
          </tr>`;
  }).join('')}</tbody></table></div>
        <div class="hint" style="margin-top:8px">
          「测试」会立即评估并投递一次（忽略冷却窗口），用于验证 Webhook 是否可达。
          Webhook 请求带 <code>X-CFConsole-Signature: sha256=&lt;HMAC&gt;</code>${state.hints
    ? '，密钥与 <code>JWT_SECRET</code> 相同' : ''}。
        </div>`
      : emptyState('还没有告警规则', '在下方新建规则后，服务端会按间隔自动评估并推送。')}
    </div>

    <div class="card">
      <h2>新建规则</h2>
      <div class="inline-form">
        <div><label>名称</label><input id="al-name" placeholder="例如：证书到期提醒" /></div>
        <div><label>类型</label>
          <select id="al-type">${types.map((t) => `<option value="${esc(t.name)}">${esc(t.label)}</option>`).join('')}</select></div>
        <div><label>阈值</label>
          <div style="display:flex;align-items:center;gap:6px">
            <input id="al-threshold" type="number" step="any" style="width:90px" />
            <span class="dim" id="al-unit"></span>
          </div></div>
        <div><label>冷却（分钟）</label><input id="al-cool" type="number" value="30" min="1" style="width:100px" /></div>
      </div>
      <div class="inline-form" style="margin-top:12px">
        <div style="flex:2"><label>Webhook URL</label>
          <input id="al-url" placeholder="https://hooks.example.com/cf-alert" /></div>
        <div><label>监听范围</label>
          <select id="al-scope">
            <option value="">全部凭据</option>
            ${state.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}
          </select></div>
        <div style="flex:0"><button class="btn primary" id="al-add">创建</button></div>
      </div>
      <div class="alert-hint" id="al-hint"></div>
    </div>

    <div class="card" id="alert-history">
      <div class="toolbar">
        <h2 style="margin:0">告警历史</h2>
        <span class="dim" style="margin-left:auto">
          匹配 <b>${histData.matched ?? 0}</b> 条${logWindowText(histData)}
        </span>
        <button class="btn small" id="ah-export">导出 CSV</button>
        <span class="dim" style="font-size:11.5px">单次最多导出 5000 条；更多请缩小时间范围</span>
      </div>
      <div class="filter-bar">
        <div class="fld"><label>规则</label>
          <select id="ah-rule">
            <option value="">全部规则</option>
            ${((histData.facets && histData.facets.rules) || []).map((r) => `<option value="${esc(r.id)}" ${h.ruleId === r.id ? 'selected' : ''}>${esc(r.name)}（${r.count}）</option>`).join('')}
          </select></div>
        <div class="fld"><label>结果</label>
          <select id="ah-status">
            <option value="">全部结果</option>
            ${HIST_STATUS_OPTIONS.map((s) => {
    const st = HIST_STATUS[s] || ['', s];
    return `<option value="${esc(s)}" ${h.status === s ? 'selected' : ''}>${esc(st[1])}</option>`;
  }).join('')}
          </select></div>
        <div class="fld" style="flex-direction:row;gap:8px">
          <button class="btn primary" id="ah-apply">筛选</button>
          <button class="btn" id="ah-reset">重置</button>
        </div>
      </div>
      ${hrows.length ? `<div class="table-wrap"><table>
        <thead><tr>
          <th style="width:180px" title="按浏览器本地时区显示，服务器按 UTC 存储">时间</th><th>规则</th><th style="width:110px">类型</th>
          <th style="width:100px">结果</th><th style="width:60px">命中</th>
          <th title="命中的对象：域名告警是域名，Worker 告警是脚本名">对象</th><th style="width:80px">投递</th><th style="width:70px">耗时</th>
        </tr></thead>
        <tbody>${hrows.map((e) => {
    const st = HIST_STATUS[e.status] || ['', e.status];
    const zones = Array.isArray(e.zones) ? e.zones : [];
    return `<tr>
          <td class="mono dim col-time">${fmtTime(e.ts)}${e.retry ? ` <span class="dim" style="font-size:11px">第 ${e.attempt} 次重试</span>` : ''}</td>
          <td>${esc(e.ruleName || '(已删除的规则)')}${e.target ? `<div class="dim" style="font-size:11.5px">${esc(e.target)}</div>` : ''}</td>
          <td class="dim">${esc((typeById.get(e.type) || {}).label || e.type)}</td>
          <td><span class="badge ${st[0]}">${esc(st[1])}</span></td>
          <td class="mono">${e.count || 0}</td>
          <td class="dim">${esc(zones.length ? zones.join(', ') + (e.zoneMore ? ' …' : '') : '-')}</td>
          <td>${e.deliveryOk === null || e.deliveryOk === undefined
    ? '<span class="dim">未投递</span>'
    : (e.deliveryOk ? '<span class="badge ok">成功</span>' : '<span class="badge no">失败</span>')}</td>
          <td class="mono dim">${fmtElapsed(e.elapsedMs)}</td>
        </tr>`;
  }).join('')}</tbody></table></div>
        ${histData.matched > HIST_PAGE_SIZE ? `<div class="pager">
          <button class="btn small" id="ah-prev" ${h.offset <= 0 ? 'disabled' : ''}>上一页</button>
          <span class="pager-info">第 ${Math.floor(h.offset / HIST_PAGE_SIZE) + 1} / ${Math.ceil(histData.matched / HIST_PAGE_SIZE)} 页</span>
          <button class="btn small" id="ah-next" ${h.offset + HIST_PAGE_SIZE >= histData.matched ? 'disabled' : ''}>下一页</button>
        </div>` : ''}`
    : (histData.error
      ? `<div class="hint">历史读取失败：${esc(histData.error)}</div>`
      : emptyState('还没有告警历史', '只有「命中并投递成功 / 投递失败 / 评估失败 / 无可用凭据」才会留痕；每轮都未命中的正常状态不写入，避免把时间线冲成噪声。'))}
    </div>`, ctx.e);

  const typeSel = document.getElementById('al-type');
  const thInput = document.getElementById('al-threshold');
  const syncType = () => {
    const t = typeById.get(typeSel.value);
    if (!t) return;
    document.getElementById('al-unit').textContent = t.unit;
    thInput.value = String(t.defaultThreshold);
    thInput.min = String(t.min);
    thInput.max = String(t.max);
    document.getElementById('al-hint').textContent = `${t.hint}（取值 ${t.min} - ${t.max} ${t.unit}）`;
  };
  typeSel.onchange = syncType;
  syncType();

  document.getElementById('al-add').onclick = async () => {
    const btn = document.getElementById('al-add');
    const body = {
      name: document.getElementById('al-name').value.trim(),
      type: typeSel.value,
      threshold: Number(thInput.value),
      cooldownMs: Number(document.getElementById('al-cool').value || 30) * 60000,
      webhookUrl: document.getElementById('al-url').value.trim(),
      accountIds: document.getElementById('al-scope').value ? [document.getElementById('al-scope').value] : null,
      enabled: true,
    };
    if (!body.name) return toast('请填写规则名称', true);
    if (!body.webhookUrl) return toast('请填写 Webhook URL', true);
    btn.disabled = true;
    try {
      const r = await api('/alerts', { method: 'POST', body: JSON.stringify(body) });
      toast(`规则「${r.rule.name}」已创建`);
      viewAlerts({ ...ctx, e: epoch }, h);
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false;
    }
  };

  document.querySelectorAll('[data-al-test]').forEach((b) => b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await api(`/alerts/${b.dataset.alTest}/test`, { method: 'POST' });
      const res = (r.evaluated || [])[0] || {};
      const st = ALERT_STATUS[res.status] || ['', res.status || '未知'];
      toast(`评估完成：${st[1]}，命中 ${res.count || 0} 项` +
        `${res.delivery ? `，投递 ${res.delivery.ok ? '成功' : `失败（${res.delivery.error || res.delivery.status}）`}` : ''}`,
      res.status === 'error' || res.status === 'delivery-failed');
      viewAlerts({ ...ctx, e: epoch }, h);
    } catch (e) {
      toast(e.message, true);
      b.disabled = false;
    }
  });

  document.querySelectorAll('[data-al-th]').forEach((b) => b.onclick = async () => {
    const meta = typeById.get(b.dataset.alType) || { unit: '', min: 0, max: 99999 };
    const v = await askText({
      title: '修改阈值',
      label: `新阈值（${meta.min} - ${meta.max} ${meta.unit}）`,
      type: 'number',
      value: b.dataset.alCur,
      confirmLabel: '保存',
    });
    if (!v) return;
    try {
      await api(`/alerts/${b.dataset.alTh}`, { method: 'PUT', body: JSON.stringify({ threshold: Number(v) }) });
      toast('阈值已更新');
      viewAlerts({ ...ctx, e: epoch }, h);
    } catch (e) { toast(e.message, true); }
  });

  document.querySelectorAll('[data-al-toggle]').forEach((b) => b.onclick = async () => {
    try {
      await api(`/alerts/${b.dataset.alToggle}`, {
        method: 'PUT', body: JSON.stringify({ enabled: b.dataset.alOn !== '1' }),
      });
      toast(b.dataset.alOn === '1' ? '规则已停用' : '规则已启用');
      viewAlerts({ ...ctx, e: epoch }, h);
    } catch (e) { toast(e.message, true); }
  });

  document.querySelectorAll('[data-al-del]').forEach((b) => b.onclick = async () => {
    const ok = await confirmDanger({
      title: '删除告警规则',
      message: `删除规则「<b>${esc(b.dataset.alName)}</b>」？该操作不可恢复。`,
      requireText: b.dataset.alName,
    });
    if (!ok) return;
    try {
      await api(`/alerts/${b.dataset.alDel}`, { method: 'DELETE' });
      toast('规则已删除');
      viewAlerts({ ...ctx, e: epoch }, h);
    } catch (e) { toast(e.message, true); }
  });

  document.getElementById('al-run').onclick = async () => {
    const btn = document.getElementById('al-run');
    btn.disabled = true;
    try {
      const r = await api('/alerts/run', { method: 'POST' });
      const fired = (r.evaluated || []).filter((x) => x.count > 0).length;
      toast(`评估完成：${(r.evaluated || []).length} 条规则，${fired} 条命中`);
      viewAlerts({ ...ctx, e: epoch }, h);
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false;
    }
  };

  // ---- 历史筛选 / 翻页 / 导出 ----
  const histQuery = (extra) => {
    const q = new URLSearchParams();
    const ruleId = document.getElementById('ah-rule').value;
    const status = document.getElementById('ah-status').value;
    if (ruleId) q.set('ruleId', ruleId);
    if (status) q.set('status', status);
    if (extra && extra.limit) q.set('limit', String(extra.limit));
    return q;
  };
  const collectHist = () => ({
    ruleId: document.getElementById('ah-rule').value,
    status: document.getElementById('ah-status').value,
    offset: 0,
  });

  document.getElementById('ah-apply').onclick = () => viewAlerts({ ...ctx, e: epoch }, collectHist());
  document.getElementById('ah-reset').onclick = () => viewAlerts({ ...ctx, e: epoch }, {});
  const ahPrev = document.getElementById('ah-prev');
  const ahNext = document.getElementById('ah-next');
  if (ahPrev) {
    ahPrev.onclick = () => viewAlerts({ ...ctx, e: epoch },
      { ...h, offset: Math.max(h.offset - HIST_PAGE_SIZE, 0) });
  }
  if (ahNext) {
    ahNext.onclick = () => viewAlerts({ ...ctx, e: epoch },
      { ...h, offset: h.offset + HIST_PAGE_SIZE });
  }

  document.getElementById('ah-export').onclick = async () => {
    const btn = document.getElementById('ah-export');
    btn.disabled = true;
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      await downloadAuthedFile(
        `/api/alerts/history/export?${histQuery()}`,
        `alert-history-${stamp}.csv`, '已导出告警历史');
    } catch (e) {
      toast(e.message, true);
    }
    btn.disabled = false;
  };
}
