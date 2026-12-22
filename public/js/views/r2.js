/* Cloudflare Console — 视图：R2（存储桶 / 生命周期 / 自定义域 / 对象）
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  esc, fmtTime, fmtSize, toast, api, cf, accPath, pickAccount, emptyState, loadingState, errorBox, confirmDanger, askText,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';
import { bindSelection } from '../batch.js';

// ==================== 视图：R2 ====================
import { openR2Lifecycle, openR2Domains, openR2Cors } from './r2-dialogs.js';
async function viewR2(ctx) {
  layout('#/r2', loadingState());
  try {
    const acc = accPath();
    const local = pickAccount();
    const credsR = await api(`/r2/${local.id}/creds`, { signal: ctx.signal });
    const r2cfg = credsR.r2;

    const r = await cf('GET', `${acc}/r2/buckets`, undefined, { signal: ctx.signal });
    const buckets = (r.result && r.result.buckets) || [];
    const defaultHost = local.cfAccountId
      ? `https://${local.cfAccountId}.r2.cloudflarestorage.com` : '';

    setView(`
      <div class="card" style="margin-bottom:16px">
        <div class="toolbar">
          <h2 style="margin:0">R2 S3 凭据</h2>
          ${r2cfg && r2cfg.configured
            ? `<span class="badge ok">已配置 · ${esc(r2cfg.accessKeyIdMasked)}</span>`
            : '<span class="badge warn">未配置</span>'}
        </div>
        <p class="hint" style="margin:8px 0 14px">
          浏览与上传对象走 R2 的 S3 兼容接口，需要单独创建 <b>Access Key ID</b> 与 <b>Secret Access Key</b>
          （Cloudflare 控制台 → R2 → <i>Manage R2 API Tokens</i>），它与 Cloudflare API Token 不是同一套凭据。
          密钥在本机加密保存，接口不会回显。
        </p>
        <div class="inline-form">
          <div><label>Access Key ID</label>
            <input id="r2-ak" class="mono" autocomplete="off" placeholder="16-64 位字母数字" /></div>
          <div><label>Secret Access Key</label>
            <input id="r2-sk" class="mono" type="password" autocomplete="new-password"
              placeholder="${r2cfg && r2cfg.configured ? '重新填写以更新' : '创建 Access Key 时仅显示一次'}" /></div>
        </div>
        <div class="inline-form" style="margin-top:8px">
          <div style="flex:2"><label>端点（可选，留空则用默认端点）</label>
            <input id="r2-ep" class="mono" placeholder="${esc(defaultHost || 'https://<account_id>.r2.cloudflarestorage.com')}" /></div>
          <div style="flex:0"><button class="btn primary" id="r2-save">保存凭据</button></div>
          ${r2cfg && r2cfg.configured ? '<div style="flex:0"><button class="btn danger" id="r2-clear">清除</button></div>' : ''}
        </div>
        <div id="r2-msg" style="margin-top:10px"></div>
      </div>

      <div class="card">
        <div class="toolbar"><h2 style="margin:0">R2 存储桶</h2><span class="dim">${buckets.length} 个</span></div>
        <div class="inline-form" style="margin:12px 0">
          <div><label>桶名</label><input id="r2-name" placeholder="my-bucket" /></div>
          <div style="flex:0"><button class="btn primary" id="r2-create">创建</button></div>
        </div>
        ${buckets.length ? `<div class="table-wrap"><table>
          <thead><tr><th>名称</th><th>创建时间</th><th>位置</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${buckets.map((b) => `<tr>
            <td class="mono">${esc(b.name)}</td>
            <td class="mono dim">${esc((b.creation_date || '').slice(0, 10))}</td>
            <td>${esc(b.location || '-')}</td>
            <td class="col-actions">
              ${r2cfg && r2cfg.configured
                ? `<a class="btn small" href="#/r2/${encodeURIComponent(b.name)}">浏览对象</a>`
                : `<button class="btn small" disabled title="请先配置 S3 凭据">浏览对象</button>`}
              <button class="btn small" data-r2-lc="${esc(b.name)}">生命周期</button>
              <button class="btn small" data-r2-cors="${esc(b.name)}">CORS</button>
              <button class="btn small" data-r2-dom="${esc(b.name)}">自定义域</button>
              <button class="btn small danger" data-r2-del="${esc(b.name)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
          : emptyState('暂无 R2 存储桶', 'R2 为 S3 兼容的对象存储，零出口流量费。')}
      </div>`, ctx.e);

    bindR2Creds({ ctx, local });
    bindR2BucketActions({ ctx, acc, local });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="r2"'), ctx.e);
    bindRetry('#/r2');
  }
}

// --- S3 凭据卡片：保存（加密落盘）/ 清除（仅本机） ---
function bindR2Creds({ ctx, local }) {
  const msg = document.getElementById('r2-msg');
  document.getElementById('r2-save').onclick = async () => {
    const accessKeyId = document.getElementById('r2-ak').value.trim();
    const secretAccessKey = document.getElementById('r2-sk').value.trim();
    const endpoint = document.getElementById('r2-ep').value.trim();
    if (!accessKeyId || !secretAccessKey) {
      msg.innerHTML = '<div class="error-box">Access Key ID 与 Secret Access Key 都需要填写</div>';
      return;
    }
    const btn = document.getElementById('r2-save');
    btn.disabled = true;
    try {
      await api(`/r2/${local.id}/creds`, {
        method: 'PUT',
        body: JSON.stringify({ accessKeyId, secretAccessKey, endpoint: endpoint || null }),
      });
      toast('R2 凭据已保存并加密');
      viewR2({ ...ctx, e: epoch });
    } catch (e) {
      msg.innerHTML = errorBox(e);
      btn.disabled = false;
    }
  };

  const clearBtn = document.getElementById('r2-clear');
  if (clearBtn) clearBtn.onclick = async () => {
    const ok = await confirmDanger({
      title: '清除 R2 凭据',
      message: '将删除本机保存的 S3 Access Key / Secret。存储桶与对象不受影响，但之后无法再通过本面板浏览对象。',
      confirmLabel: '确认清除',
    });
    if (!ok) return;
    try {
      await api(`/r2/${local.id}/creds`, { method: 'DELETE' });
      toast('R2 凭据已清除'); viewR2({ ...ctx, e: epoch });
    } catch (e) { toast(e.message, true); }
  };
}

// --- 存储桶操作：创建、生命周期、自定义域、删除（需输入桶名确认） ---
function bindR2BucketActions({ ctx, acc, local }) {
  document.getElementById('r2-create').onclick = async () => {
    const name = document.getElementById('r2-name').value.trim();
    if (!name) return toast('请输入桶名', true);
    try {
      await cf('POST', `${acc}/r2/buckets`, { name });
      toast('存储桶已创建'); viewR2({ ...ctx, e: epoch });
    } catch (e) { toast(e.message, true); }
  };

  document.querySelectorAll('[data-r2-lc]').forEach((b) => b.onclick = () => {
    openR2Lifecycle(local.id, b.dataset.r2Lc);
  });

  document.querySelectorAll('[data-r2-cors]').forEach((b) => b.onclick = () => {
    openR2Cors(local.id, b.dataset.r2Cors);
  });

  document.querySelectorAll('[data-r2-dom]').forEach((b) => b.onclick = () => {
    openR2Domains(local.id, b.dataset.r2Dom);
  });

  document.querySelectorAll('[data-r2-del]').forEach((b) => b.onclick = async () => {
    const ok = await confirmDanger({
      title: '删除 R2 存储桶',
      message: `将删除存储桶 <b>${esc(b.dataset.r2Del)}</b>。桶内必须为空才能删除。`,
      requireText: b.dataset.r2Del,
    });
    if (!ok) return;
    try {
      await cf('DELETE', `${acc}/r2/buckets/${encodeURIComponent(b.dataset.r2Del)}`);
      toast('已删除'); viewR2({ ...ctx, e: epoch });
    } catch (e) { toast(e.message, true); }
  });
}


// ==================== 视图：R2 桶内对象 ====================
function r2ObjectUrl(accountId, bucket) {
  return `/api/r2/${accountId}/object?bucket=${encodeURIComponent(bucket)}`;
}

// 直传上限与分片大小：超过直传上限的文件自动改用 S3 Multipart
const R2_DIRECT_MAX = 32 * 1024 * 1024;
const R2_PART_SIZE = 8 * 1024 * 1024;

async function r2UploadFile(accountId, bucket, key, file, onProgress) {
  if (file.size <= R2_DIRECT_MAX) {
    await api(`/r2/${accountId}/object?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
    });
    return { mode: 'direct' };
  }

  const init = await api(`/r2/${accountId}/multipart/init`, {
    method: 'POST',
    body: JSON.stringify({ bucket, key, contentType: file.type || 'application/octet-stream' }),
  });
  const uploadId = init.uploadId;
  const parts = [];
  try {
    let offset = 0;
    let n = 1;
    while (offset < file.size) {
      const blob = file.slice(offset, Math.min(offset + R2_PART_SIZE, file.size));
      const r = await api(
        `/r2/${accountId}/multipart/part?bucket=${encodeURIComponent(bucket)}`
        + `&key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${n}`,
        { method: 'PUT', body: blob, headers: { 'Content-Type': 'application/octet-stream' } }
      );
      parts.push({ partNumber: r.partNumber, etag: r.etag });
      offset += R2_PART_SIZE;
      n += 1;
      if (onProgress) onProgress(Math.min(offset, file.size) / file.size);
    }
    await api(`/r2/${accountId}/multipart/complete`, {
      method: 'POST', body: JSON.stringify({ bucket, key, uploadId, parts }),
    });
    return { mode: 'multipart', parts: parts.length };
  } catch (e) {
    // 失败时终止分片会话，避免 R2 侧残留未完成的上传
    try {
      await api(`/r2/${accountId}/multipart?bucket=${encodeURIComponent(bucket)}`
        + `&key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
    } catch { /* 清理失败不掩盖原始错误 */ }
    throw e;
  }
}

async function viewR2Objects(ctx, bucket, prefix = '', cursor = '') {
  layout('#/r2', loadingState('读取对象列表…'));
  const local = pickAccount();
  try {
    const qs = new URLSearchParams({ bucket, prefix });
    if (cursor) qs.set('cursor', cursor);
    const data = await api(`/r2/${local.id}/objects?${qs.toString()}`, { signal: ctx.signal });

    const segs = String(prefix).split('/').filter(Boolean);
    const crumbs = [`<a href="#/r2/${encodeURIComponent(bucket)}">${esc(bucket)}</a>`];
    let acc2 = '';
    segs.forEach((s) => {
      acc2 += `${s}/`;
      crumbs.push(`<a href="#/r2/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(acc2)}">${esc(s)}</a>`);
    });

    const upHref = prefix
      ? `#/r2/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(segs.slice(0, -1).map((s) => `${s}/`).join(''))}`
      : `#/r2`;

    const rows = r2RowsHtml(data, bucket, prefix);

    setView(`
      <div class="card">
        <div class="toolbar">
          <a class="btn small" href="${upHref}">← 返回</a>
          <nav class="crumbs">${crumbs.join('<span class="sep">/</span>')}</nav>
          <span class="dim">${(data.objects || []).length} 个对象 · ${(data.prefixes || []).length} 个目录</span>
        </div>

        <div class="inline-form" style="margin:12px 0">
          <div style="flex:0">
            <label>上传到 <code class="mono">${esc(prefix || '/')}</code></label>
            <button class="btn primary" id="r2-pick">选择文件上传</button>
            <input type="file" id="r2-file" multiple style="display:none" />
          </div>
          <div class="hint" style="align-self:flex-end">超过 32 MB 的文件自动改用分片上传（8 MB/片）；同名对象会被覆盖。</div>
        </div>

        <div id="r2-up" class="dim" style="margin-bottom:10px"></div>

        ${(data.objects || []).length ? `<div id="r2-batch" class="batch-bar" hidden>
          <span>已选 <b id="r2-count">0</b> 个</span>
          <button class="btn small danger" id="r2-del-sel">删除选中</button>
          <button class="btn small" id="r2-sel-clear" style="margin-left:auto">取消选择</button>
        </div>
        <div id="r2-batch-out"></div>` : ''}

        ${rows ? `<div class="table-wrap"><table>
          <thead><tr>
            <th class="col-check"><input type="checkbox" id="r2-all" title="全选本页对象（不含目录）" /></th>
            <th>名称</th><th style="width:110px">大小</th><th style="width:190px">最后修改</th><th class="col-actions">操作</th>
          </tr></thead>
          <tbody>${rows}</tbody></table></div>`
          : emptyState('这里还没有对象', `当前前缀 ${prefix || '/'} 下为空。可用上方按钮上传。`)}

        <div class="toolbar" style="margin-top:12px">
          ${cursor ? `<a class="btn small" href="#/r2/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(prefix)}">回到第一页</a>` : ''}
          ${data.isTruncated ? `<a class="btn small primary" href="#/r2/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(prefix)}&cursor=${encodeURIComponent(data.nextToken || '')}">下一页 →</a>` : ''}
        </div>
      </div>`, ctx.e);

    bindR2Upload({ ctx, local, bucket, prefix, cursor });
    bindR2BatchDelete({ ctx, local, bucket, prefix, cursor });
    bindR2CopyMove({ ctx, local, bucket, prefix, cursor, objects: data.objects || [] });
    bindR2RowActions({ ctx, local, bucket, prefix, cursor });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="r2-obj"'), ctx.e);
    bindRetry(`#/r2/${encodeURIComponent(bucket)}`);
  }
}

// --- 对象行模板：目录行（无操作）与对象行（下载/复制/移动/删除） ---
function r2RowsHtml(data, bucket, prefix) {
  return [
    ...(data.prefixes || []).map((p) => {
      const name = p.slice(prefix.length);
      return `<tr>
        <td class="col-check"></td>
        <td><a href="#/r2/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(p)}">📁 ${esc(name)}</a></td>
        <td class="dim">目录</td><td class="dim">-</td><td class="col-actions"></td>
      </tr>`;
    }),
    ...(data.objects || []).map((o) => {
      const name = o.key.slice(prefix.length);
      return `<tr>
        <td class="col-check"><input type="checkbox" class="r2-pick" value="${esc(o.key)}" /></td>
        <td class="mono">${esc(name)}</td>
        <td class="dim">${fmtSize(o.size)}</td>
        <td class="mono dim">${fmtTime(o.lastModified)}</td>
        <td class="col-actions">
          <button class="btn small" data-dl="${esc(o.key)}">下载</button>
          <button class="btn small" data-r2-copy="${esc(o.key)}">复制</button>
          <button class="btn small" data-r2-move="${esc(o.key)}">移动</button>
          <button class="btn small danger" data-rm="${esc(o.key)}">删除</button>
        </td>
      </tr>`;
    }),
  ].join('');
}

// --- 上传：选择文件后逐个上传，>32MB 自动分片 ---
function bindR2Upload({ ctx, local, bucket, prefix, cursor }) {
  const joinPrefix = (name) => `${prefix}${name}`;
  const fileInput = document.getElementById('r2-file');
  const upBox = document.getElementById('r2-up');
  document.getElementById('r2-pick').onclick = () => fileInput.click();

  fileInput.onchange = async () => {
    const files = [...fileInput.files];
    if (!files.length) return;
    let done = 0;
    for (const f of files) {
      const label = `${done + 1} / ${files.length} · ${f.name}`;
      upBox.textContent = `正在上传 ${label}…`;
      try {
        await r2UploadFile(local.id, bucket, joinPrefix(f.name), f, (ratio) => {
          upBox.textContent = `正在上传 ${label} · ${Math.round(ratio * 100)}%`;
        });
        done += 1;
      } catch (e) {
        upBox.innerHTML = `<span style="color:var(--danger)">${esc(f.name)} 上传失败：${esc(e.message)}</span>`;
        return;
      }
    }
    toast(`已上传 ${done} 个文件`);
    viewR2Objects({ ...ctx, e: epoch }, bucket, prefix, cursor);
  };
}

// --- 批量选择 / 删除：一次提交服务端，部分失败保留清单不刷新 ---
function bindR2BatchDelete({ ctx, local, bucket, prefix, cursor }) {
  // ---- 批量选择 / 删除 ----
  // 逐条 DELETE 会让"删一个目录"变成几百次往返；这里一次提交给服务端，
  // 由它逐条删除并逐条回报失败（失败的 key 与原因都要让用户看到）。
  const batchOut = document.getElementById('r2-batch-out');
  const sel = bindSelection({
    itemSel: '.r2-pick', allId: 'r2-all', barId: 'r2-batch', countId: 'r2-count', clearId: 'r2-sel-clear',
  });

  const delSel = document.getElementById('r2-del-sel');
  if (delSel) delSel.onclick = async () => {
    const keys = sel.picks();
    if (!keys.length) return;
    const ok = await confirmDanger({
      title: '批量删除对象',
      message: `将在桶 <b>${esc(bucket)}</b> 的前缀 <code>${esc(prefix || '/')}</code> 下删除 `
        + `<b>${keys.length}</b> 个对象，删除后不可恢复。`,
      confirmLabel: `删除 ${keys.length} 个`,
    });
    if (!ok) return;
    delSel.disabled = true;
    batchOut.innerHTML = loadingState('正在删除…');
    try {
      const r = await api(`/r2/${local.id}/objects/batch-delete`, {
        method: 'POST', body: JSON.stringify({ bucket, keys }),
      });
      if (!r.failed.length) {
        toast(`已删除 ${r.deleted} 个对象`);
        viewR2Objects({ ...ctx, e: epoch }, bucket, prefix, cursor);
        return;
      }
      // 部分失败：不能直接刷新（失败清单会随之消失），也要说清"页面上仍列着已删掉的项"，
      // 否则用户会以为删除没生效。
      batchOut.innerHTML = `<div class="banner warn" style="margin-bottom:10px">
        已删除 <b>${r.deleted}</b> 个，<b>${r.failed.length}</b> 个失败。列表尚未刷新，已删除的项仍显示在页面上。
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>对象</th><th>失败原因</th></tr></thead>
        <tbody>${r.failed.map((f) => `<tr>
          <td class="mono">${esc(f.key)}</td><td class="dim">${esc(f.error || '未知错误')}</td>
        </tr>`).join('')}</tbody></table></div>
      <button class="btn small" id="r2-refresh" style="margin-top:10px">刷新列表</button>`;
      document.getElementById('r2-refresh').onclick = () =>
        viewR2Objects({ ...ctx, e: epoch }, bucket, prefix, cursor);
      delSel.disabled = false;
    } catch (e) {
      batchOut.innerHTML = errorBox(e);
      delSel.disabled = false;
    }
  };
}

// --- 复制 / 移动：走服务端 CopyObject；同名目标先确认覆盖 ---
function bindR2CopyMove({ ctx, local, bucket, prefix, cursor, objects }) {
  // 复制 / 移动：走服务端 CopyObject，对象不经过浏览器
  const copyMove = async (key, move) => {
    const to = await askText({
      title: move ? '移动对象' : '复制对象',
      label: move ? `把 ${key} 移动到（含路径）` : `把 ${key} 复制为（含路径）`,
      value: key, confirmLabel: '下一步',
    });
    if (to === null) return;
    const target = to.trim();
    if (!target) return toast('目标键不能为空', true);
    if (target === key) return toast('目标键与源相同，无需操作', true);
    // 同名键会被**静默覆盖**（S3 语义如此），动手前先说一句。
    // 只查当前页已加载的对象：跨页/跨前缀的同名键查不到，所以文案写的是"当前列表中"而不是"已存在"。
    const clash = objects.some((o) => o.key === target);
    if (clash) {
      const ok = await confirmDanger({
        title: '目标已存在，确认覆盖？',
        message: `当前列表中已有 <b class="mono">${esc(target)}</b>，`
          + `${move ? '移动' : '复制'}会用源对象的内容<b>覆盖它</b>，原内容不可恢复。`,
        confirmLabel: '覆盖',
      });
      if (!ok) return;
    }
    try {
      await api(`/r2/${local.id}/object/copy`, {
        method: 'POST', body: JSON.stringify({ bucket, from: key, to: target, move }),
      });
      toast(move ? `已移动到 ${target}` : `已复制为 ${target}`);
      viewR2Objects({ ...ctx, e: epoch }, bucket, prefix, cursor);
    } catch (e) { toast(e.message, true); }
  };
  document.querySelectorAll('[data-r2-copy]').forEach((b) => {
    b.onclick = () => copyMove(b.dataset.r2Copy, false);
  });
  document.querySelectorAll('[data-r2-move]').forEach((b) => {
    b.onclick = () => copyMove(b.dataset.r2Move, true);
  });
}

// --- 行操作：票据下载与单对象删除 ---
function bindR2RowActions({ ctx, local, bucket, prefix, cursor }) {
  document.querySelectorAll('[data-dl]').forEach((b) => b.onclick = async () => {
    const key = b.dataset.dl;
    b.disabled = true;
    try {
      const t = await api(`/r2/${local.id}/ticket`, {
        method: 'POST', body: JSON.stringify({ bucket, key }),
      });
      const a = document.createElement('a');
      a.href = `${r2ObjectUrl(local.id, bucket)}&key=${encodeURIComponent(key)}&ticket=${encodeURIComponent(t.ticket)}`;
      a.download = key.split('/').pop() || 'download';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) { toast(e.message, true); }
    b.disabled = false;
  });

  document.querySelectorAll('[data-rm]').forEach((b) => b.onclick = async () => {
    const key = b.dataset.rm;
    const ok = await confirmDanger({
      title: '删除对象',
      message: `删除 <b class="mono">${esc(key)}</b>？该操作不可恢复。`,
      requireText: key.split('/').pop(),
    });
    if (!ok) return;
    try {
      await api(`/r2/${local.id}/object?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`,
        { method: 'DELETE' });
      toast('对象已删除');
      viewR2Objects({ ...ctx, e: epoch }, bucket, prefix, cursor);
    } catch (e) { toast(e.message, true); }
  });
}
export { viewR2, viewR2Objects };
