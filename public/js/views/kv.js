/* Cloudflare Console — 视图：KV（命名空间 / 键值浏览）
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state,
  esc,
  toast,
  api,
  cf,
  accPath,
  emptyState,
  loadingState,
  errorBox,
  confirmDanger,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';
import { bindSelection } from '../batch.js';

// ==================== 视图：KV ====================
async function viewKv(ctx) {
  layout('#/kv', loadingState());
  try {
    const acc = accPath();
    const r = await cf('GET', `${acc}/storage/kv/namespaces`, undefined, { signal: ctx.signal });
    const nsList = r.result || [];

    setView(`
      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">KV 命名空间</h2><span class="dim">${nsList.length} 个</span>
        </div>
        <div class="inline-form" style="margin:12px 0">
          <div><label>标题</label><input id="kv-title" placeholder="my-kv" /></div>
          <div style="flex:0"><button class="btn primary" id="kv-create">创建</button></div>
        </div>
        ${nsList.length ? `<div class="table-wrap"><table>
          <thead><tr><th>标题</th><th>ID</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${nsList.map((ns) => `<tr>
            <td>${esc(ns.title)}</td><td class="mono dim">${esc(ns.id)}</td>
            <td class="col-actions">
              <button class="btn small" data-kv-browse="${esc(ns.id)}" data-kv-title="${esc(ns.title)}">浏览键值</button>
              <button class="btn small" data-kv-export="${esc(ns.id)}" data-kv-title="${esc(ns.title)}">导出</button>
              <button class="btn small" data-kv-import="${esc(ns.id)}" data-kv-title="${esc(ns.title)}">导入</button>
              <button class="btn small danger" data-kv-del="${esc(ns.id)}" data-kv-title="${esc(ns.title)}">删除</button>
            </td></tr>`).join('')}</tbody></table></div>`
          : emptyState('暂无 KV 命名空间', 'KV 适合存储配置、会话、边缘缓存等键值数据。')}
      </div>
      <div id="kv-keys"></div>`, ctx.e);

    document.getElementById('kv-create').onclick = async () => {
      const title = document.getElementById('kv-title').value.trim();
      if (!title) return toast('请输入标题', true);
      try {
        await cf('POST', `${acc}/storage/kv/namespaces`, { title });
        toast('命名空间已创建'); viewKv({ ...ctx, e: epoch });
      } catch (e) { toast(e.message, true); }
    };

    document.querySelectorAll('[data-kv-export]').forEach((b) => b.onclick = () => {
      // 走服务端一次性流式导出：上千个 key 时浏览器不必自己攒字符串，也不占用写限流
      const nsId = b.dataset.kvExport;
      const a = document.createElement('a');
      // 下载要带 Authorization，所以不能让浏览器直接点链接：用 fetch + blob
      b.disabled = true;
      b.textContent = '导出中…';
      api(`/kv/${state.accountId}/${nsId}/export?max=2000`, { logoutOn401: false })
        .then((text) => {
          const lines = String(text).split('\n').filter(Boolean);
          const blob = new Blob([text], { type: 'application/x-ndjson' });
          const href = URL.createObjectURL(blob);
          a.href = href;
          a.download = `kv-${b.dataset.kvTitle || nsId}.ndjson`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(href), 2000);
          toast(`已导出 ${lines.length} 条${lines.length >= 2000 ? '（达到 2000 条上限，可用 ?max= 调整）' : ''}`);
        })
        .catch((e) => toast(e.message, true))
        .finally(() => { b.disabled = false; b.textContent = '导出'; });
    });

    document.querySelectorAll('[data-kv-import]').forEach((b) => b.onclick = () => {
      const nsId = b.dataset.kvImport;
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = '.ndjson,.jsonl,.json,application/x-ndjson,application/json,text/plain';
      picker.onchange = async () => {
        const file = picker.files && picker.files[0];
        if (!file) return;
        const text = await file.text();
        let preview;
        try {
          preview = await api(`/kv/${state.accountId}/${nsId}/import?dryRun=1`, { method: 'POST', body: text });
        } catch (e) { return toast(e.message, true); }
        const ok = await confirmDanger({
          title: '导入 KV',
          message: `将向 <b>${esc(b.dataset.kvTitle)}</b> 写入 <b>${preview.total}</b> 条数据`
            + (preview.failed.length ? `（另有 ${preview.failed.length} 行无法解析，会被跳过）` : '')
            + '。同名 key 会被覆盖。',
          confirmLabel: '开始导入',
        });
        if (!ok) return;
        b.disabled = true; b.textContent = '导入中…';
        try {
          const r = await api(`/kv/${state.accountId}/${nsId}/import`, { method: 'POST', body: text });
          toast(`导入完成：成功 ${r.imported} / ${r.total}` + (r.failed.length ? `，失败 ${r.failed.length}` : ''));
          if (r.failed.length) {
            const box = document.getElementById('kv-keys');
            if (box) {
              box.innerHTML = `<div class="card"><h2>导入失败明细</h2><div class="table-wrap"><table>
                <thead><tr><th>key</th><th>原因</th></tr></thead><tbody>
                ${r.failed.map((f) => `<tr><td class="mono">${esc(f.key || `第 ${f.line} 行`)}</td><td>${esc(f.error)}</td></tr>`).join('')}
                </tbody></table></div></div>` + box.innerHTML;
            }
          }
        } catch (e) { toast(e.message, true); }
        finally { b.disabled = false; b.textContent = '导入'; }
      };
      picker.click();
    });

    document.querySelectorAll('[data-kv-del]').forEach((b) => b.onclick = async () => {
      const ok = await confirmDanger({
        title: '删除 KV 命名空间',
        message: `将删除 <b>${esc(b.dataset.kvTitle)}</b> 及其全部键值数据，不可恢复。引用它的 Worker 会运行失败。`,
        requireText: b.dataset.kvTitle,
      });
      if (!ok) return;
      try {
        await cf('DELETE', `${acc}/storage/kv/namespaces/${b.dataset.kvDel}`);
        toast('已删除'); viewKv({ ...ctx, e: epoch });
      } catch (e) { toast(e.message, true); }
    });

    document.querySelectorAll('[data-kv-browse]').forEach((b) => b.onclick = () => {
      kvBrowse(b.dataset.kvBrowse, b.dataset.kvTitle, ctx);
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="kv"'), ctx.e);
    bindRetry('#/kv');
  }
}

async function kvBrowse(nsId, title, ctx) {
  const acc = accPath();
  const box = document.getElementById('kv-keys');
  box.innerHTML = `<div class="card">
    <div class="toolbar"><h2 style="margin:0">${esc(title)} · 键值</h2></div>
    <div class="inline-form" style="margin:12px 0">
      <div><label>Key</label><input id="kv-key" class="mono" /></div>
      <div style="flex:2"><label>Value</label><input id="kv-val" /></div>
      <div style="flex:0"><button class="btn primary" id="kv-put">写入</button></div>
      <div style="flex:0"><button class="btn" id="kv-get">读取</button></div>
    </div>
    <div id="kv-batch" class="batch-bar" hidden>
      <span>已选 <b id="kv-count">0</b> 个键</span>
      <button class="btn small danger" id="kv-del-sel">删除选中</button>
      <button class="btn small" id="kv-sel-clear" style="margin-left:auto">取消选择</button>
    </div>
    <div class="toolbar" style="margin:10px 0">
      <input id="kv-prefix" class="mono" placeholder="按前缀筛选，例如 config/" style="max-width:280px" />
      <button class="btn small" id="kv-search">筛选</button>
      <button class="btn small" id="kv-search-clear">清除</button>
      <span class="dim" id="kv-filter-hint"></span>
    </div>
    <div id="kv-batch-out"></div>
    <div id="kv-list">${loadingState()}</div>
    <div style="margin-top:10px"><button class="btn" id="kv-more" style="display:none">加载更多</button></div>
  </div>`;
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });

  let cursor = null;
  let allKeys = [];
  // 前缀筛选走服务端（CF 的 keys 端点支持 prefix），不是在前端"过滤已加载的 100 条"——
  // 那样用户会以为"只有 3 个键"，实际后面还有几千个没加载
  let prefix = '';
  const listEl = () => document.getElementById('kv-list');
  const moreBtn = document.getElementById('kv-more');
  const batchOut = document.getElementById('kv-batch-out');

  // 多选：键列表会整体重渲染（翻页/删除后），所以每次渲染后要重新 wire 一次
  const sel = bindSelection({
    itemSel: '.kv-pick', allId: 'kv-all', barId: 'kv-batch', countId: 'kv-count', clearId: 'kv-sel-clear',
  });

  const renderKeys = () => {
    listEl().innerHTML = allKeys.length ? `<div class="table-wrap"><table>
      <thead><tr>
        <th class="col-check"><input type="checkbox" id="kv-all" title="全选已加载的键" /></th>
        <th>Key</th><th class="col-actions">操作</th>
      </tr></thead>
      <tbody>${allKeys.map((k) => `<tr>
        <td class="col-check"><input type="checkbox" class="kv-pick" value="${esc(k.name)}" /></td>
        <td class="mono">${esc(k.name)}</td>
        <td class="col-actions">
          <button class="btn small" data-k-get="${esc(k.name)}">读取</button>
          <button class="btn small danger" data-k-del="${esc(k.name)}">删除</button>
        </td></tr>`).join('')}</tbody></table></div>`
      : emptyState(prefix ? '该前缀下没有键' : '暂无键',
        prefix ? `当前前缀：${prefix}。清除筛选可看全部键。` : '使用上方表单写入第一个键值。');

    listEl().querySelectorAll('[data-k-get]').forEach((b) => b.onclick = async () => {
      try {
        const v = await cf('GET', `${acc}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(b.dataset.kGet)}`);
        document.getElementById('kv-key').value = b.dataset.kGet;
        document.getElementById('kv-val').value = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
        toast('已读取（服务端按原文返回，不做 JSON 改写）');
      } catch (e) { toast(e.message, true); }
    });
    listEl().querySelectorAll('[data-k-del]').forEach((b) => b.onclick = async () => {
      const ok = await confirmDanger({
        title: '删除 KV 键', message: `删除键 <b class="mono">${esc(b.dataset.kDel)}</b>？`, confirmLabel: '删除',
      });
      if (!ok) return;
      try {
        await cf('DELETE', `${acc}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(b.dataset.kDel)}`);
        allKeys = allKeys.filter((k) => k.name !== b.dataset.kDel);
        renderKeys();
        toast('已删除');
      } catch (e) { toast(e.message, true); }
    });
    sel.wire();
    moreBtn.style.display = cursor ? '' : 'none';
  };

  const delSel = document.getElementById('kv-del-sel');
  delSel.onclick = async () => {
    const keys = sel.picks();
    if (!keys.length) return;
    const ok = await confirmDanger({
      title: '批量删除 KV 键',
      message: `将删除命名空间 <b>${esc(title)}</b> 下的 <b>${keys.length}</b> 个键，删除后不可恢复。`,
      confirmLabel: `删除 ${keys.length} 个`,
    });
    if (!ok) return;
    delSel.disabled = true;
    batchOut.innerHTML = loadingState('正在删除…');
    try {
      // 走服务端批量（CF 只提供单条删除，并发与审计放在服务端做）
      const r = await api(`/kv/${state.accountId}/${nsId}/delete-batch`, {
        method: 'POST', body: JSON.stringify({ keys }),
      });
      if (!r.failed.length) {
        toast(`已删除 ${r.deleted} 个键`);
        batchOut.innerHTML = '';
        allKeys = allKeys.filter((k) => !keys.includes(k.name));
        renderKeys();
        return;
      }
      // 部分失败：列出失败的键，并提示刷新（已删掉的仍显示在列表里）
      batchOut.innerHTML = `<div class="banner warn" style="margin-bottom:10px">
        已删除 <b>${r.deleted}</b> 个，<b>${r.failed.length}</b> 个失败。列表尚未刷新，已删除的键仍显示在下面。
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Key</th><th>失败原因</th></tr></thead>
        <tbody>${r.failed.map((f) => `<tr>
          <td class="mono">${esc(f.key)}</td><td class="dim">${esc(f.error || '未知错误')}</td>
        </tr>`).join('')}</tbody></table></div>
      <button class="btn small" id="kv-refresh" style="margin-top:10px">刷新列表</button>`;
      document.getElementById('kv-refresh').onclick = () => loadKeys(true);
      delSel.disabled = false;
    } catch (e) {
      batchOut.innerHTML = errorBox(e);
      delSel.disabled = false;
    }
  };

  const loadKeys = async (reset = false) => {
    if (reset) { allKeys = []; cursor = null; }
    try {
      const q = `?limit=100${prefix ? `&prefix=${encodeURIComponent(prefix)}` : ''}`
        + `${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const r = await cf('GET', `${acc}/storage/kv/namespaces/${nsId}/keys${q}`);
      allKeys = allKeys.concat(r.result || []);
      cursor = r.result_info && r.result_info.cursor;
      renderKeys();
    } catch (e) {
      listEl().innerHTML = errorBox(e);
    }
  };

  const prefixInput = document.getElementById('kv-prefix');
  const filterHint = document.getElementById('kv-filter-hint');
  const syncFilterHint = () => {
    filterHint.textContent = prefix ? `仅显示前缀 ${prefix} 下的键` : '';
  };
  document.getElementById('kv-search').onclick = () => {
    prefix = prefixInput.value.trim();
    syncFilterHint();
    loadKeys(true);
  };
  prefixInput.onkeydown = (e) => {
    if (e.key === 'Enter') document.getElementById('kv-search').click();
  };
  document.getElementById('kv-search-clear').onclick = () => {
    prefix = '';
    prefixInput.value = '';
    syncFilterHint();
    loadKeys(true);
  };

  moreBtn.onclick = () => loadKeys(false);
  loadKeys(true);

  document.getElementById('kv-put').onclick = async () => {
    const key = document.getElementById('kv-key').value.trim();
    if (!key) return toast('请输入 Key', true);
    try {
      await cf('PUT', `${acc}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(key)}`,
        document.getElementById('kv-val').value, { headers: { 'Content-Type': 'text/plain' } });
      toast('已写入');
      loadKeys(true);
    } catch (e) { toast(e.message, true); }
  };

  document.getElementById('kv-get').onclick = async () => {
    const key = document.getElementById('kv-key').value.trim();
    if (!key) return toast('请输入 Key', true);
    try {
      const v = await cf('GET', `${acc}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(key)}`);
      document.getElementById('kv-val').value = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    } catch (e) { toast(e.message, true); }
  };
}

export { viewKv };
