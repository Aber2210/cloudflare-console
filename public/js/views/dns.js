/* Cloudflare Console — 视图：DNS 记录（增删改 / 批量导入导出）
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  esc,
  toast,
  cf,
  confirmDanger,
  emptyState,
  loadingState,
  errorBox,
  askText,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';
import { bindSelection } from '../batch.js';

// DNSTools 来自 js/dns-tools.js（普通 <script>，UMD 挂到 globalThis）。上一个版本它在 app.js 里被
// 当成隐式全局用；拆成模块后这里显式取一次，并在拿不到时立刻报出来——
// 否则表现是"点导出/导入时 ReferenceError"，与加载顺序问题毫无关联，很难查。
const DNSTools = globalThis.DNSTools;
if (!DNSTools) {
  console.error('[dns] DNSTools 未加载：index.html 必须在 app.js 之前引入 js/dns-tools.js');
}

// ==================== 视图：DNS ====================
const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'HTTPS', 'SVCB'];
const PROXYABLE = new Set(['A', 'AAAA', 'CNAME']);
// DNSSEC 状态（CF 返回 active / pending / disabled / pending-disabled / error）
const DNSSEC_STATUS = {
  active: ['已启用', 'ok'],
  pending: ['待生效（DS 尚未在注册商发布）', 'warn'],
  disabled: ['未启用', 'no'],
  'pending-disabled': ['正在禁用', 'warn'],
  error: ['状态异常', 'no'],
};

async function viewDns(zoneId, ctx, filter = {}, page = 1) {
  layout('#/zones', loadingState());
  // 筛选走服务端（CF 的 dns_records 支持 type / name）：在前端"过滤已加载的 100 条"
  // 会让人以为"只有 1 条 A 记录"，而后面可能还有几千条没拉到。
  // 同理，只拉第一页却在标题写"共 N 条"是**错的**——第 101 条之后在界面上根本不存在。
  const fType = String(filter.type || '');
  const fName = String(filter.name || '').trim();
  const curPage = Math.max(Number(page) || 1, 1);
  const PER_PAGE = 100;
  try {
    const qs = `?page=${curPage}&per_page=${PER_PAGE}`
      + `${fType ? `&type=${encodeURIComponent(fType)}` : ''}`
      + `${fName ? `&name=${encodeURIComponent(fName)}` : ''}`;
    const [zr, rr, dr] = await Promise.all([
      cf('GET', `/zones/${zoneId}`, undefined, { signal: ctx.signal }),
      cf('GET', `/zones/${zoneId}/dns_records${qs}`, undefined, { signal: ctx.signal }),
      // DNSSEC 读失败（域名不合格/套餐限制/未开通）不应连带整个 DNS 页报错
      cf('GET', `/zones/${zoneId}/dnssec`, undefined, { signal: ctx.signal }).catch((e) => ({ __err: e })),
    ]);
    const zone = zr.result;
    const records = rr.result || [];
    const info = rr.result_info || {};
    const dnssec = dr && !dr.__err ? (dr.result || null) : null;
    const dnssecErr = dr && dr.__err ? dr.__err.message : '';
    const dnssecStatus = dnssec ? String(dnssec.status || '') : '';
    const dnssecSt = DNSSEC_STATUS[dnssecStatus] || [dnssecStatus || '未知', 'info'];
    const dnssecOn = ['active', 'pending', 'pending-disabled'].includes(dnssecStatus);

    setView(`
      <div class="card">
        <div class="toolbar">
          <a class="btn small" href="#/zones">← 返回</a>
          <h2 style="margin:0">${esc(zone.name)} · DNS 记录</h2>
          <span class="dim" style="margin-left:auto">
            共 ${info.total_count ?? records.length} 条${(info.total_pages || 1) > 1
              ? `（第 ${curPage} / ${info.total_pages} 页）` : ''}
          </span>
          ${(info.total_pages || 1) > 1 ? `
            <button class="btn small" id="d-prev" ${curPage <= 1 ? 'disabled' : ''}>← 上一页</button>
            <button class="btn small" id="d-next" ${curPage >= (info.total_pages || 1) ? 'disabled' : ''}>下一页 →</button>` : ''}
        </div>
        <div class="inline-form" style="margin:14px 0 6px">
          <div style="flex:0 0 120px"><label>类型</label>
            <select id="d-type">${DNS_TYPES.map((t) => `<option>${t}</option>`).join('')}</select></div>
          <div><label>名称</label><input id="d-name" placeholder="@ 或 www" /></div>
          <div style="flex:2"><label>内容</label><input id="d-content" placeholder="1.2.3.4 / example.com / v=spf1 …" /></div>
          <div style="flex:0 0 90px"><label>TTL</label>
            <select id="d-ttl"><option value="1">自动</option><option value="60">1 分钟</option><option value="300">5 分钟</option><option value="3600">1 小时</option><option value="86400">1 天</option></select></div>
        </div>
        <div class="inline-form" id="d-extra">
          <div style="flex:0 0 90px"><label>优先级</label><input id="d-prio" type="number" placeholder="10" /></div>
          <div style="flex:0 0 auto;display:flex;align-items:center;gap:6px;padding-bottom:8px">
            <label style="margin:0">橙云代理</label><input id="d-proxied" type="checkbox" style="width:auto" />
          </div>
          <div style="flex:0"><button class="btn primary" id="d-add">添加记录</button></div>
        </div>
        <div id="d-msg" style="margin-top:10px"></div>

        <div class="toolbar" style="margin:10px 0">
          <select id="d-filter-type" style="max-width:140px">
            <option value="">全部类型</option>
            ${DNS_TYPES.map((t) => `<option value="${t}" ${t === fType ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <input id="d-filter-name" class="mono" style="max-width:280px"
            placeholder="名称精确匹配（如 www.example.com）" value="${esc(fName)}" />
          <button class="btn small" id="d-filter-apply">筛选</button>
          <button class="btn small" id="d-filter-clear">清除</button>
          ${fType || fName ? `<span class="badge info">已筛选：${esc([fType, fName].filter(Boolean).join(' / '))}</span>` : ''}
        </div>

        ${records.length ? `<div id="d-batch" class="batch-bar" hidden>
          <span>已选 <b id="d-count">0</b> 条</span>
          <select id="d-bulk-ttl" title="批量修改 TTL" style="width:auto">
            <option value="1">自动 TTL</option>
            <option value="60">1 分钟</option>
            <option value="300">5 分钟</option>
            <option value="3600">1 小时</option>
            <option value="86400">1 天</option>
          </select>
          <button class="btn small" id="d-ttl-sel">改 TTL</button>
          <button class="btn small danger" id="d-del-sel">删除选中</button>
          <button class="btn small" id="d-sel-clear" style="margin-left:auto">取消选择</button>
        </div>
        <div id="d-batch-out"></div>` : ''}

        ${records.length ? `<div class="table-wrap"><table>
          <thead><tr>
            <th class="col-check"><input type="checkbox" id="d-all" title="全选本页记录" /></th>
            <th>类型</th><th>名称</th><th>内容</th><th>TTL</th><th>代理</th><th class="col-actions">操作</th>
          </tr></thead>
          <tbody>${records.map((rec) => `<tr>
            <td class="col-check"><input type="checkbox" class="dns-pick" value="${esc(rec.id)}"
              data-name="${esc(rec.name)}" data-type="${esc(rec.type)}" /></td>
            <td><span class="badge info">${esc(rec.type)}</span></td>
            <td class="mono">${esc(rec.name)}</td>
            <td class="mono" title="${esc(rec.content)}">${esc(String(rec.content).slice(0, 90))}</td>
            <td class="dim">${rec.ttl === 1 ? '自动' : rec.ttl + 's'}</td>
            <td>${rec.proxied ? '<span class="badge warn">已代理</span>' : '<span class="dim">仅 DNS</span>'}</td>
            <td class="col-actions">
              <button class="btn small" data-dns-edit="${rec.id}">编辑</button>
              <button class="btn small danger" data-dns-del="${rec.id}" data-dns-name="${esc(rec.name)}" data-dns-type="${esc(rec.type)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
          : emptyState(fType || fName ? '没有匹配的记录' : (curPage > 1 ? '这一页没有记录' : '暂无 DNS 记录'),
            fType || fName ? '换个类型或名称再试，或点「清除」看全部记录。'
              : (curPage > 1 ? '记录可能已被删除，回到第一页看看。' : '使用上方表单添加第一条记录。'))}
      </div>

      <div class="card" id="d-dnssec">
        <div class="toolbar">
          <h2 style="margin:0">DNSSEC</h2>
          ${dnssec ? `<span class="badge ${dnssecSt[1]}">${esc(dnssecSt[0])}</span>` : ''}
          ${dnssec ? (dnssecOn
            ? '<button class="btn small danger" id="d-dnssec-disable">禁用 DNSSEC</button>'
            : '<button class="btn small" id="d-dnssec-enable">启用 DNSSEC</button>') : ''}
        </div>
        ${!dnssec
          ? `<div class="banner warn">无法读取 DNSSEC 状态${dnssecErr ? `：${esc(dnssecErr)}` : ''}（不影响上方 DNS 记录管理）。</div>`
          : `${dnssecOn
            ? '<p class="hint">已开启 DNSSEC。请确认下方 DS 记录已在域名注册商处发布，否则校验链可能中断导致域名无法解析。</p>'
            : '<p class="hint">未启用 DNSSEC：解析器无法验证本域名应答的真实性。启用后需把 DS 记录提交给域名注册商。</p>'}
            ${dnssec.ds ? `<div class="kv-line"><span>DS 记录</span><code class="mono" id="d-dnssec-ds" style="word-break:break-all">${esc(dnssec.ds)}</code></div>` : ''}
            ${dnssec.algorithm ? `<div class="kv-line"><span>算法</span><span class="mono">${esc(String(dnssec.algorithm))}</span></div>` : ''}
            ${dnssec.digest_algorithm ? `<div class="kv-line"><span>摘要算法</span><span class="mono">${esc(String(dnssec.digest_algorithm))}</span></div>` : ''}
            ${dnssec.digest ? `<div class="kv-line"><span>摘要</span><code class="mono" style="word-break:break-all">${esc(dnssec.digest)}</code></div>` : ''}
            ${dnssec.key_tag != null ? `<div class="kv-line"><span>Key Tag</span><span class="mono">${esc(String(dnssec.key_tag))}</span></div>` : ''}
            ${dnssec.modified_on ? `<div class="kv-line"><span>更新时间</span><span class="mono">${esc(String(dnssec.modified_on))}</span></div>` : ''}`}
        <div id="d-dnssec-msg" style="margin-top:10px"></div>
      </div>

      <div class="card">
        <h2>批量导入 / 导出</h2>
        <div class="toolbar">
          <button class="btn small" id="d-exp-csv">导出 CSV</button>
          <button class="btn small" id="d-exp-bind">导出 BIND</button>
          <span class="dim">导出当前页 ${records.length} 条记录</span>
        </div>
        <label>导入内容（自动识别 CSV / BIND 区域文件格式）</label>
        <textarea id="d-import" class="mono" style="min-height:132px" placeholder="www 300 IN A 1.2.3.4&#10;@ 300 IN MX 10 mail.example.com."></textarea>
        <div class="toolbar" style="margin-top:10px">
          <button class="btn" id="d-preview">解析预览</button>
          <button class="btn primary" id="d-import-run">导入到 Cloudflare</button>
          <span class="dim">名称留空或 @ 会自动补全为当前域名；TXT 引号会保留</span>
        </div>
        <div id="d-import-out" style="margin-top:10px"></div>
      </div>`, ctx.e);

    bindDnsFormActions({ zoneId, ctx, records, fType, fName, curPage });
    bindDnsFilterActions({ zoneId, ctx, fType, fName, curPage });
    bindDnsBatchActions({ zoneId, ctx, fType, fName, curPage });
    bindDnsExportActions({ zone, records });
    bindDnsImportActions({ zoneId, ctx, zone });
    bindDnsDnssecActions({ zoneId, ctx, zone, fType, fName, curPage });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="zones"'), ctx.e);
    bindRetry('#/zones');
  }
}

// --- 记录表单与行操作：类型联动、添加、删除、编辑内容 ---
function bindDnsFormActions({ zoneId, ctx, records, fType, fName, curPage }) {
  // 类型联动：仅 A/AAAA/CNAME 可代理；MX/SRV 需要优先级
  const typeSel = document.getElementById('d-type');
  const syncForm = () => {
    const t = typeSel.value;
    document.getElementById('d-proxied').disabled = !PROXYABLE.has(t);
    if (!PROXYABLE.has(t)) document.getElementById('d-proxied').checked = false;
    document.getElementById('d-prio').style.opacity = t === 'MX' || t === 'SRV' ? '1' : '0.4';
  };
  typeSel.onchange = syncForm;
  syncForm();

  document.getElementById('d-add').onclick = async () => {
    const type = typeSel.value;
    const name = document.getElementById('d-name').value.trim();
    const content = document.getElementById('d-content').value.trim();
    const msg = document.getElementById('d-msg');
    if (!name || !content) return toast('请填写名称与内容', true);
    const body = { type, name, content, ttl: Number(document.getElementById('d-ttl').value) || 1 };
    if (PROXYABLE.has(type)) body.proxied = document.getElementById('d-proxied').checked;
    const prio = document.getElementById('d-prio').value;
    if (prio && (type === 'MX' || type === 'SRV')) body.priority = Number(prio);

    const btn = document.getElementById('d-add');
    btn.disabled = true; btn.textContent = '提交中…';
    msg.innerHTML = '';
    try {
      await cf('POST', `/zones/${zoneId}/dns_records`, body);
      toast('DNS 记录已创建');
      viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, curPage);
    } catch (e) {
      msg.innerHTML = errorBox(e);
      btn.disabled = false; btn.textContent = '添加记录';
    }
  };

  document.querySelectorAll('[data-dns-del]').forEach((b) => b.onclick = async () => {
    const ok = await confirmDanger({
      title: '删除 DNS 记录',
      message: `将删除 <b>${esc(b.dataset.dnsType)} ${esc(b.dataset.dnsName)}</b>。若该记录承载业务流量，删除后立即失效。`,
    });
    if (!ok) return;
    try {
      await cf('DELETE', `/zones/${zoneId}/dns_records/${b.dataset.dnsDel}`);
      toast('已删除');
      viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, curPage);
    } catch (e) { toast(e.message, true); }
  });

  document.querySelectorAll('[data-dns-edit]').forEach((b) => b.onclick = async () => {
    const rec = records.find((x) => x.id === b.dataset.dnsEdit);
    const content = await askText({
      title: `修改 ${rec.type} ${rec.name}`, label: '内容', value: rec.content, confirmLabel: '更新',
    });
    if (content === null || content === rec.content) return;
    try {
      await cf('PATCH', `/zones/${zoneId}/dns_records/${rec.id}`, { content });
      toast('已更新');
      viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, curPage);
    } catch (e) { toast(e.message, true); }
  });
}

// --- 筛选与翻页：服务端筛选，翻页保留条件 ---
function bindDnsFilterActions({ zoneId, ctx, fType, fName, curPage }) {
  // ===== 筛选 =====
  const applyFilter = (next) => viewDns(zoneId, { ...ctx, e: epoch }, next);
  document.getElementById('d-filter-apply').onclick = () => applyFilter({
    type: document.getElementById('d-filter-type').value,
    name: document.getElementById('d-filter-name').value.trim(),
  });
  const filterName = document.getElementById('d-filter-name');
  filterName.onkeydown = (e) => { if (e.key === 'Enter') document.getElementById('d-filter-apply').click(); };
  document.getElementById('d-filter-clear').onclick = () => applyFilter({});

  // 翻页保留筛选条件（否则翻到第 2 页会突然出现"全部记录"）
  const gotoPage = (p) => viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, p);
  const prevBtn = document.getElementById('d-prev');
  const nextBtn = document.getElementById('d-next');
  if (prevBtn) prevBtn.onclick = () => gotoPage(curPage - 1);
  if (nextBtn) nextBtn.onclick = () => gotoPage(curPage + 1);
}

// --- 批量操作：改 TTL 与删除均走 dns_records/batch ---
function bindDnsBatchActions({ zoneId, ctx, fType, fName, curPage }) {
  // ===== 批量删除（走 Cloudflare 的 dns_records/batch）=====
  // 为什么用 batch 而不是 N 次单条 DELETE：一次导入几十条之后清理是常态，
  // 逐条请求就是几十次往返 + 几十条审计噪音；batch 一次往返、一条审计。
  const batchOut = document.getElementById('d-batch-out');
  const sel = bindSelection({
    itemSel: '.dns-pick', allId: 'd-all', barId: 'd-batch', countId: 'd-count', clearId: 'd-sel-clear',
  });

  // 批量改 TTL：走同一个 batch 端点的 patches（N 次 PATCH 合成一次往返）
  const ttlSel = document.getElementById('d-ttl-sel');
  if (ttlSel) ttlSel.onclick = async () => {
    const picked = sel.items().filter((c) => c.checked);
    if (!picked.length) return;
    const ttl = Number(document.getElementById('d-bulk-ttl').value) || 1;
    ttlSel.disabled = true;
    batchOut.innerHTML = loadingState('正在更新…');
    try {
      const r = await cf('POST', `/zones/${zoneId}/dns_records/batch`, {
        patches: picked.map((c) => ({ id: c.value, ttl })),
      });
      const done = r && r.result && Array.isArray(r.result.patches)
        ? r.result.patches.length : picked.length;
      toast(`已更新 ${done} 条记录的 TTL` + (done < picked.length ? `（${picked.length - done} 条未生效）` : ''));
      viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, curPage);
    } catch (e) {
      batchOut.innerHTML = errorBox(e);
      ttlSel.disabled = false;
    }
  };

  const delSel = document.getElementById('d-del-sel');
  if (delSel) delSel.onclick = async () => {
    const picked = sel.items().filter((c) => c.checked);
    if (!picked.length) return;
    const head = picked.slice(0, 5)
      .map((c) => `${c.dataset.type} ${c.dataset.name}`).join('、');
    const names = picked.length > 5 ? `${head} 等 ${picked.length} 条` : head;
    const ok = await confirmDanger({
      title: '批量删除 DNS 记录',
      message: `将删除 <b>${picked.length}</b> 条记录：<span class="mono">${esc(names)}</span>。`
        + '删除后立即失效，且不可撤销。',
      confirmLabel: `删除 ${picked.length} 条`,
    });
    if (!ok) return;
    delSel.disabled = true;
    batchOut.innerHTML = loadingState('正在删除…');
    try {
      const r = await cf('POST', `/zones/${zoneId}/dns_records/batch`, {
        deletes: picked.map((c) => ({ id: c.value })),
      });
      const done = r && r.result && Array.isArray(r.result.deletes)
        ? r.result.deletes.length : picked.length;
      toast(`已删除 ${done} 条 DNS 记录`);
      viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, curPage);
    } catch (e) {
      batchOut.innerHTML = errorBox(e);
      delSel.disabled = false;
    }
  };
}

// --- 批量导出：当前页导出 CSV / BIND 区域文件 ---
function bindDnsExportActions({ zone, records }) {
  // ---- 批量导出 ----
  const download = (filename, text) => {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  };
  document.getElementById('d-exp-csv').onclick = () => {
    if (!records.length) return toast('没有可导出的记录', true);
    download(`${zone.name}-dns.csv`, DNSTools.toCsv(records));
  };
  document.getElementById('d-exp-bind').onclick = () => {
    if (!records.length) return toast('没有可导出的记录', true);
    download(`${zone.name}.zone`, DNSTools.toBind(records, zone.name));
  };
}

// --- 批量导入：解析预览（前 50 条）与按 50 条分批提交 ---
function bindDnsImportActions({ zoneId, ctx, zone }) {
  // ---- 批量导入 ----
  let parsed = [];
  const impOut = document.getElementById('d-import-out');

  document.getElementById('d-preview').onclick = () => {
    const text = document.getElementById('d-import').value;
    if (!text.trim()) return toast('请粘贴要导入的内容', true);
    const r = DNSTools.parseAuto(text, zone.name);
    parsed = r.records;
    impOut.innerHTML = `
      <div class="banner ${r.errors.length ? 'warn' : 'ok'}" style="margin-bottom:10px">
        解析出 <b>${parsed.length}</b> 条记录${r.errors.length ? `，${r.errors.length} 行有问题` : ''}。
      </div>
      ${r.errors.length ? `<pre class="code">${esc(r.errors.join('\n'))}</pre>` : ''}
      ${parsed.length ? `<div class="table-wrap"><table>
        <thead><tr><th>类型</th><th>名称</th><th>内容</th><th>TTL</th><th>代理</th></tr></thead>
        <tbody>${parsed.slice(0, 50).map((p) => `<tr>
          <td><span class="badge info">${esc(p.type)}</span></td>
          <td class="mono">${esc(p.name)}</td>
          <td class="mono">${esc(String(p.content).slice(0, 70))}</td>
          <td>${p.ttl === 1 ? '自动' : p.ttl}</td>
          <td>${p.proxied ? '是' : '-'}</td>
        </tr>`).join('')}</tbody></table></div>
        ${parsed.length > 50 ? '<p class="hint">仅预览前 50 条，导入时会全部处理。</p>' : ''}` : ''}`;
  };

  document.getElementById('d-import-run').onclick = async () => {
    if (!parsed.length) {
      const text = document.getElementById('d-import').value;
      if (!text.trim()) return toast('请先粘贴内容并解析预览', true);
      parsed = DNSTools.parseAuto(text, zone.name).records;
      if (!parsed.length) return toast('未解析出有效记录', true);
    }
    const ok = await confirmDanger({
      title: '批量导入 DNS 记录',
      message: `将向 <b>${esc(zone.name)}</b> 导入 <b>${parsed.length}</b> 条记录。
        已存在的同名记录不会被自动覆盖，可能产生重复解析。`,
      confirmLabel: '开始导入',
    });
    if (!ok) return;

    const btn = document.getElementById('d-import-run');
    btn.disabled = true;
    let success = 0;
    const failures = [];
    // 走 Cloudflare 的 dns_records/batch（posts）：一次往返最多 50 条。
    // 逐条 POST 既慢（N 条 = N × RTT）又会消耗写令牌桶（默认 120 次/分），
    // 导入上百条时必然 429 并留下"成功一部分"的中间状态。
    const IMPORT_BATCH = 50;
    for (let i = 0; i < parsed.length; i += IMPORT_BATCH) {
      const chunk = parsed.slice(i, i + IMPORT_BATCH);
      btn.textContent = `导入中 ${Math.min(i + chunk.length, parsed.length)}/${parsed.length}`;
      try {
        const r = await cf('POST', `/zones/${zoneId}/dns_records/batch`, { posts: chunk });
        const created = r && r.result && Array.isArray(r.result.posts) ? r.result.posts : [];
        success += Math.min(created.length, chunk.length);
        // 上游少回的那几条视为未确认创建（不虚报成功）
        for (const rec of chunk.slice(created.length)) {
          failures.push(`${rec.type} ${rec.name}: 上游未返回该记录`);
        }
      } catch (e) {
        for (const rec of chunk) failures.push(`${rec.type} ${rec.name}: ${e.message}`);
      }
    }
    impOut.innerHTML = `<div class="banner ${failures.length ? 'warn' : 'ok'}">
      导入完成：成功 <b>${success}</b> 条${failures.length ? `，失败 ${failures.length} 条` : ''}。
    </div>${failures.length ? `<pre class="code" style="margin-top:10px">${esc(failures.slice(0, 20).join('\n'))}</pre>` : ''}`;
    btn.disabled = false; btn.textContent = '导入到 Cloudflare';
    parsed = [];
    if (success) {
      toast(`已导入 ${success} 条记录`);
      setTimeout(() => viewDns(zoneId, { ...ctx, e: epoch }), 1200);
    }
  };
}

// --- DNSSEC：启用 / 禁用（写区域 dns；DS/摘要由卡片展示）---
function bindDnsDnssecActions({ zoneId, ctx, zone, fType, fName, curPage }) {
  const msg = document.getElementById('d-dnssec-msg');
  const submit = async (btn, status, label) => {
    const enabling = status === 'active';
    const ok = await confirmDanger({
      title: enabling ? '启用 DNSSEC' : '禁用 DNSSEC',
      message: enabling
        ? `将为 <b>${esc(zone.name)}</b> 启用 DNSSEC。启用后请尽快把 DS 记录提交给域名注册商；在此之前部分校验解析器可能无法解析该域名。`
        : `将禁用 <b>${esc(zone.name)}</b> 的 DNSSEC。若注册商处仍保留 DS 记录，校验失败的解析器将无法解析该域名，请同步删除 DS。`,
      confirmLabel: enabling ? '启用' : '禁用',
    });
    if (!ok) return;
    btn.disabled = true;
    btn.textContent = '提交中…';
    if (msg) msg.innerHTML = '';
    try {
      await cf('PATCH', `/zones/${zoneId}/dnssec`, { status });
      toast(enabling ? 'DNSSEC 已启用' : 'DNSSEC 已禁用');
      viewDns(zoneId, { ...ctx, e: epoch }, { type: fType, name: fName }, curPage);
    } catch (e) {
      if (msg) msg.innerHTML = errorBox(e);
      btn.disabled = false;
      btn.textContent = label;
    }
  };
  const enable = document.getElementById('d-dnssec-enable');
  if (enable) enable.onclick = () => submit(enable, 'active', '启用 DNSSEC');
  const disable = document.getElementById('d-dnssec-disable');
  if (disable) disable.onclick = () => submit(disable, 'disabled', '禁用 DNSSEC');
}

export { viewDns };
