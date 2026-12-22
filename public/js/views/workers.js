/* Cloudflare Console — 视图：Workers（脚本 / 路由 / 版本回滚）
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state,
  esc,
  fmtTime,
  toast,
  api,
  cf,
  accPath,
  pickAccount,
  loadZonePicker,
  ZONE_PICKER_MISSING,
  zonePickerHint,
  emptyState,
  loadingState,
  errorBox,
  confirmDanger,
  askText,
  applyWriteGuards,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';


// ==================== 视图：Workers ====================
async function viewWorkers(ctx) {
  layout('#/workers', loadingState());
  try {
    const acc = accPath();
    const [sr, zp] = await Promise.all([
      cf('GET', `${acc}/workers/scripts`, undefined, { signal: ctx.signal }),
      loadZonePicker(state.accountId, state.zoneId, ctx.signal),
    ]);
    const scripts = sr.result || [];
    const { zones, truncated, missing } = zp;

    setView(`
      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">Worker 脚本</h2>
          <span class="dim">${scripts.length} 个</span>
          <button class="btn primary" id="w-new" style="margin-left:auto">新建 / 部署脚本</button>
        </div>
        ${scripts.length ? `<div class="table-wrap"><table>
          <thead><tr><th>脚本名</th><th>最后修改</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${scripts.map((s) => `<tr>
            <td class="mono">${esc(s.id)}</td>
            <td class="mono dim">${fmtTime(s.modified_on)}</td>
            <td class="col-actions">
              <button class="btn small" data-w-view="${esc(s.id)}">查看源码</button>
              <button class="btn small" data-w-info="${esc(s.id)}">详情</button>
              <button class="btn small" data-w-edit="${esc(s.id)}">部署新版</button>
              <button class="btn small danger" data-w-del="${esc(s.id)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
          : emptyState('还没有 Worker 脚本', '点击右上角「新建 / 部署脚本」上传第一个 Worker。')}
      </div>

      <div class="card">
        <h2>Worker 路由</h2>
        <p class="hint">路由把域名上的路径映射到 Worker 脚本。</p>
        ${missing ? `<div class="error-box"><strong>操作失败</strong><div>${esc(ZONE_PICKER_MISSING)}</div>
            <div class="hint" style="margin-top:8px">脚本列表不受影响；换一个域名或到「域名」页确认该域名仍在。</div></div>`
            : `<div class="toolbar">
          <select id="w-zone" style="max-width:240px">
            <option value="">— 选择域名 —</option>
            ${zones.map((z) => `<option value="${z.id}">${esc(z.name)}</option>`).join('')}
          </select>
          <span id="w-routes-hint" class="dim"></span>
        </div>
        ${zonePickerHint(truncated)}
        <div id="w-routes"></div>`}
      </div>

      <div id="w-editor"></div>`, ctx.e);

    const editor = document.getElementById('w-editor');
    const routesBox = document.getElementById('w-routes');

    bindWorkerRoutes({ routesBox, zones, scripts });
    bindWorkerListActions({ acc, ctx, editor });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="workers"'), ctx.e);
    bindRetry('#/workers');
  }
}

// --- 路由管理：选择域名后加载路由列表，支持新增与删除；missing 时不渲染 #w-zone，绑定会跳过 ---
function bindWorkerRoutes({ routesBox, zones, scripts }) {
  // --- 路由管理 ---
  let currentZone = null;
  const loadRoutes = async () => {
    const zid = document.getElementById('w-zone').value;
    currentZone = zones.find((z) => z.id === zid) || null;
    if (!zid) { routesBox.innerHTML = '<div class="dim">选择域名后查看路由</div>'; return; }
    routesBox.innerHTML = loadingState();
    try {
      const r = await cf('GET', `/zones/${zid}/workers/routes`);
      const routes = r.result || [];
      routesBox.innerHTML = `
        <div class="inline-form" style="margin-bottom:12px">
          <div style="flex:2"><label>路由模式（支持 * 通配）</label>
            <input id="r-pattern" class="mono" placeholder="${esc(currentZone.name)}/api/*" /></div>
          <div><label>绑定脚本</label>
            <select id="r-script"><option value="">— 选择 —</option>
              ${scripts.map((s) => `<option>${esc(s.id)}</option>`).join('')}</select></div>
          <div style="flex:0"><button class="btn primary" id="r-add">添加路由</button></div>
        </div>
        ${routes.length ? `<div class="table-wrap"><table>
          <thead><tr><th>模式</th><th>脚本</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${routes.map((rt) => `<tr>
            <td class="mono">${esc(rt.pattern)}</td><td class="mono">${esc(rt.script || '-')}</td>
            <td class="col-actions"><button class="btn small danger" data-r-del="${esc(rt.id)}" data-r-pattern="${esc(rt.pattern)}">删除</button></td>
          </tr>`).join('')}</tbody></table></div>`
          : '<div class="dim">该域名暂无 Worker 路由</div>'}`;

      document.getElementById('r-add').onclick = async () => {
        const pattern = document.getElementById('r-pattern').value.trim();
        const script = document.getElementById('r-script').value;
        if (!pattern || !script) return toast('请填写路由模式并选择脚本', true);
        try {
          await cf('POST', `/zones/${zid}/workers/routes`, { pattern, script });
          toast('路由已添加'); loadRoutes();
        } catch (e) { toast(e.message, true); }
      };
      routesBox.querySelectorAll('[data-r-del]').forEach((b) => b.onclick = async () => {
        const ok = await confirmDanger({
          title: '删除 Worker 路由',
          message: `删除后 <b class="mono">${esc(b.dataset.rPattern)}</b> 将不再由 Worker 处理，回落到源站。`,
        });
        if (!ok) return;
        try {
          await cf('DELETE', `/zones/${zid}/workers/routes/${b.dataset.rDel}`);
          toast('路由已删除'); loadRoutes();
        } catch (e) { toast(e.message, true); }
      });
    } catch (e) {
      routesBox.innerHTML = errorBox(e);
    }
  };
  // missing 时整块路由表单没有渲染（不能退回别的域名，否则路由会挂错站点）
  const zoneSel = document.getElementById('w-zone');
  if (zoneSel) zoneSel.onchange = loadRoutes;
}

// --- 编辑器：新建 / 部署 / 查看源码共用同一表单 ---
function openWorkerEditor({ acc, ctx, editor, name = '', code = '' }) {
  editor.innerHTML = `<div class="card">
    <h2>${name ? `部署: ${esc(name)}` : '新建 Worker'}</h2>
    <div class="inline-form">
      <div><label>脚本名</label><input id="w-name" value="${esc(name)}" ${name ? 'readonly' : ''} placeholder="my-worker" /></div>
    </div>
    <label>脚本内容（ES Module 格式）</label>
    <textarea id="w-code" style="min-height:300px" spellcheck="false" placeholder="export default {&#10;  async fetch(request, env, ctx) {&#10;    return new Response('Hello from Worker');&#10;  }&#10;}">${esc(code)}</textarea>
    <div class="toolbar" style="margin-top:12px">
      <button class="btn primary" id="w-upload">部署</button>
      <button class="btn" id="w-cancel">取消</button>
      <span class="dim">部署会覆盖同名脚本；已有绑定（KV/R2/D1）会保留。</span>
    </div>
    <div id="w-msg" style="margin-top:10px"></div>
  </div>`;
  editor.scrollIntoView({ behavior: 'smooth', block: 'start' });

  document.getElementById('w-cancel').onclick = () => { editor.innerHTML = ''; };
  document.getElementById('w-upload').onclick = async () => {
    const scriptName = document.getElementById('w-name').value.trim();
    const code = document.getElementById('w-code').value;
    const msg = document.getElementById('w-msg');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(scriptName)) return toast('脚本名仅允许字母、数字与连字符', true);
    if (!code.trim()) return toast('脚本内容不能为空', true);

    const btn = document.getElementById('w-upload');
    btn.disabled = true; btn.textContent = '部署中…';
    msg.innerHTML = '';
    try {
      // 模块格式必须用 multipart 上传（metadata.main_module），否则会退回 service-worker 解析
      const fd = new FormData();
      fd.append('metadata', new Blob([JSON.stringify({
        main_module: 'worker.js',
        compatibility_date: new Date().toISOString().slice(0, 10),
      })], { type: 'application/json' }), 'metadata');
      fd.append('worker.js', new Blob([code], { type: 'application/javascript+module' }), 'worker.js');
      await cf('PUT', `${acc}/workers/scripts/${encodeURIComponent(scriptName)}`, fd);
      toast(`Worker ${scriptName} 已部署`);
      viewWorkers({ ...ctx, e: epoch });
    } catch (e) {
      msg.innerHTML = errorBox(e);
      btn.disabled = false; btn.textContent = '部署';
    }
  };
}

// --- 列表与详情入口：新建、查看源码、详情、部署新版、删除 ---
function bindWorkerListActions({ acc, ctx, editor }) {
  document.getElementById('w-new').onclick = () => openWorkerEditor({ acc, ctx, editor });

  document.querySelectorAll('[data-w-view]').forEach((b) => b.onclick = async () => {
    editor.innerHTML = `<div class="card">${loadingState('读取源码…')}</div>`;
    editor.scrollIntoView({ behavior: 'smooth' });
    try {
      const code = await cf('GET', `${acc}/workers/scripts/${encodeURIComponent(b.dataset.wView)}/content`,
        undefined, { accept: 'application/javascript' });
      editor.innerHTML = `<div class="card"><h2>${esc(b.dataset.wView)} · 源码</h2>
        <pre class="code">${esc(typeof code === 'string' ? code : JSON.stringify(code, null, 2))}</pre></div>`;
    } catch (e) { editor.innerHTML = errorBox(e); }
  });

  document.querySelectorAll('[data-w-info]').forEach((b) => b.onclick = async () => {
    const name = b.dataset.wInfo;
    editor.innerHTML = `<div class="card">${loadingState('读取脚本配置…')}</div>`;
    editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
    try {
      const [settingsRes, secretsRes, schedulesRes] = await Promise.all([
        cf('GET', `${acc}/workers/scripts/${encodeURIComponent(name)}/settings`).catch((e) => ({ __err: e })),
        cf('GET', `${acc}/workers/scripts/${encodeURIComponent(name)}/secrets`).catch(() => ({ result: [] })),
        cf('GET', `${acc}/workers/scripts/${encodeURIComponent(name)}/schedules`).catch(() => ({ result: { schedules: [] } })),
      ]);

      if (settingsRes.__err) {
        editor.innerHTML = `<div class="card"><h2>${esc(name)} · 配置</h2>${errorBox(settingsRes.__err)}</div>`;
        return;
      }

      // CF 的响应是 { success, result: {...} } —— 直接读 settingsRes.bindings 会永远拿到空数组，
      // 而"编辑明文变量"保存时提交的正是这个空数组（CF 是整体替换语义），等于把 KV/R2/D1 绑定删光。
      const st = settingsRes.result || {};
      const bindings = Array.isArray(st.bindings) ? st.bindings : [];
      const secrets = secretsRes.result || [];
      const crons = (schedulesRes.result && schedulesRes.result.schedules) || [];
      bindWorkerInfo({ acc, editor, name, st, bindings, secrets, crons });
    } catch (e) {
      editor.innerHTML = `<div class="card">${errorBox(e)}</div>`;
    }
  });

  document.querySelectorAll('[data-w-edit]').forEach((b) => b.onclick = async () => {
    try {
      const code = await cf('GET', `${acc}/workers/scripts/${encodeURIComponent(b.dataset.wEdit)}/content`,
        undefined, { accept: 'application/javascript' });
      openWorkerEditor({ acc, ctx, editor, name: b.dataset.wEdit, code: typeof code === 'string' ? code : '' });
    } catch (e) { toast(e.message, true); }
  });

  document.querySelectorAll('[data-w-del]').forEach((b) => b.onclick = async () => {
    const ok = await confirmDanger({
      title: '删除 Worker 脚本',
      message: `将删除脚本 <b class="mono">${esc(b.dataset.wDel)}</b>。引用它的路由会失效，相关 KV/R2/D1 绑定一并移除（数据本身不受影响）。`,
      requireText: b.dataset.wDel,
    });
    if (!ok) return;
    try {
      await cf('DELETE', `${acc}/workers/scripts/${encodeURIComponent(b.dataset.wDel)}`);
      toast('脚本已删除'); viewWorkers({ ...ctx, e: epoch });
    } catch (e) { toast(e.message, true); }
  });
}

// --- 绑定类型与目标展示（运行配置显示与绑定编辑器共用） ---
const WORKER_BINDING_TYPE_LABEL = {
  kv_namespace: 'KV', r2_bucket: 'R2', d1: 'D1', plain_text: '变量',
  secret_text: '密钥', service: 'Service', durable_object_namespace: 'Durable Object',
  analytics_engine_dataset: 'Analytics', queue: 'Queue', wasm_module: 'WASM',
  text_blob: 'Text', inherit: 'Inherit',
};
// 可由「编辑绑定」新增/移除的类型：KV / R2 / D1 资源绑定与 Service / Queue；其它绑定（含 Secret、明文变量等）原样保留
const WORKER_EDITABLE_BINDINGS = new Set(['kv_namespace', 'r2_bucket', 'd1', 'service', 'queue']);
function workerBindingTarget(bd) {
  return bd.namespace_id || bd.bucket_name || bd.database_id
    || bd.service || bd.class_name || bd.dataset || bd.queue_name
    || (bd.type === 'plain_text' ? bd.text : '') || '-';
}

// --- 详情面板：运行配置、版本历史 / 回滚、Cron、明文变量、绑定、Secrets ---
function bindWorkerInfo({ acc, editor, name, st, bindings, secrets, crons }) {
  editor.innerHTML = `<div class="card">
    <h2>${esc(name)} · 运行配置</h2>
    <div class="kv-line"><span>兼容日期</span><b class="mono">${esc(st.compatibility_date || '未设置')}</b></div>
    <div class="kv-line"><span>兼容标志</span><b class="mono">${esc((st.compatibility_flags || []).join(', ') || '无')}</b></div>
    <div class="kv-line"><span>入口模块</span><b class="mono">${esc(st.main_module || 'service-worker 格式')}</b></div>

    <div class="section-title">绑定 (Bindings，共 ${bindings.length} 个)</div>
    ${bindings.length ? `<div class="table-wrap"><table>
      <thead><tr><th>变量名</th><th>类型</th><th>目标资源</th></tr></thead>
      <tbody>${bindings.map((bd) => `<tr>
        <td class="mono">${esc(bd.name)}</td>
        <td><span class="badge info">${esc(WORKER_BINDING_TYPE_LABEL[bd.type] || bd.type)}</span></td>
        <td class="mono dim">${esc(String(workerBindingTarget(bd)).slice(0, 60))}</td>
      </tr>`).join('')}</tbody></table></div>`
      : '<div class="dim">该脚本没有绑定任何资源</div>'}

    <div class="section-title">密钥 (Secrets，值不可读，仅可增删)</div>
    <div class="toolbar">
      <button class="btn small" id="w-secret-add">添加密钥</button>
      <span class="dim">添加后需重新部署才会生效于新版本</span>
    </div>
    ${secrets.length ? `<div class="tag-list">${secrets.map((s) =>
      `<span class="tag mono">${esc(s.name)}
        <button class="tag-x" data-sec-del="${esc(s.name)}" title="删除">×</button></span>`).join('')}</div>`
      : '<div class="dim">未设置任何 Secret</div>'}

    <div class="section-title">定时触发器 (Cron)
      <button class="btn small" id="w-crons" style="margin-left:8px">编辑</button></div>
    ${crons.length ? `<div class="tag-list">${crons.map((c) =>
      `<span class="tag mono">${esc(c.cron)}</span>`).join('')}</div>`
      : '<div class="dim">未配置 Cron 触发器</div>'}

    <div class="section-title">版本历史（回滚 = 把流量切回旧版本）</div>
    <div id="w-versions"><span class="dim">加载中…</span></div>

    <div class="toolbar" style="margin-top:14px">
      <button class="btn" id="w-vars">编辑明文变量</button>
      <button class="btn" id="w-bindings">编辑绑定</button>
      <span class="dim">KV / R2 / D1 / Service / Queue 绑定可在这里新增或移除；明文变量与密钥分别管理</span>
    </div>
  </div>`;
  applyWriteGuards(editor);

  const reload = () => {
    const btn = document.querySelector(`[data-w-info="${name}"]`);
    if (btn) btn.click();
  };

  // 版本历史：CF 的「回滚」其实是新建一次 100% 指向旧版本的部署，
  // 所以这里要同时读 versions 与 deployments 才知道哪个是当前版本。
  (async () => {
    const box = document.getElementById('w-versions');
    if (!box) return;
    try {
      const [vr, dr] = await Promise.all([
        cf('GET', `${acc}/workers/scripts/${encodeURIComponent(name)}/versions`)
          .catch(() => ({ result: { items: [] } })),
        cf('GET', `${acc}/workers/scripts/${encodeURIComponent(name)}/deployments`)
          .catch(() => ({ result: null })),
      ]);
      // 上游两种形状都见过：{result:{items:[…]}} 与 {result:[…]}
      const items = (vr.result && (vr.result.items || (Array.isArray(vr.result) ? vr.result : []))) || [];
      const dep = dr.result && (Array.isArray(dr.result.versions) ? dr.result : null);
      const active = dep ? (dep.versions.find((v) => v.percentage === 100) || dep.versions[0]) : null;
      const activeId = active ? active.version_id : null;
      if (!items.length) {
        box.innerHTML = '<div class="dim">没有版本历史（旧式部署，或这个脚本还没部署过）</div>';
        return;
      }
      box.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th>版本</th><th>创建时间</th><th style="width:70px">状态</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${items.slice().reverse().map((v) => `<tr>
          <td class="mono">#${esc(String(v.number === undefined ? '-' : v.number))}
            <span class="dim" style="font-size:11px">${esc(v.id)}</span></td>
          <td class="mono dim">${v.created_on ? esc(fmtTime(v.created_on)) : '-'}</td>
          <td>${v.id === activeId ? '<span class="badge ok">当前</span>' : '<span class="dim">历史</span>'}</td>
          <td class="col-actions">${v.id === activeId ? '' :
`<button class="btn small" data-w-rollback="${esc(v.id)}" data-w-num="${esc(String(v.number === undefined ? '' : v.number))}">回滚到此版本</button>`}</td>
        </tr>`).join('')}</tbody></table></div>`;

      box.querySelectorAll('[data-w-rollback]').forEach((b) => b.onclick = async () => {
        const ok = await confirmDanger({
          title: '回滚 Worker 版本',
          message: `将把 <b>${esc(name)}</b> 的流量 100% 切到版本 <code>${esc(b.dataset.wNum || b.dataset.wRollback)}</code>。<br>`
            + '这是新建一次部署，不是删除版本——当前版本仍留在历史里，随时可以切回去。',
          confirmLabel: '回滚',
        });
        if (!ok) return;
        b.disabled = true;
        try {
          await api(`/workers/${pickAccount().id}/${encodeURIComponent(name)}/rollback`, {
            method: 'POST', body: JSON.stringify({ versionId: b.dataset.wRollback }),
          });
          toast('已切换到该版本');
          reload();
        } catch (e) {
          toast(e.message, true);
          b.disabled = false;
        }
      });
    } catch (e) {
      box.innerHTML = `<div class="hint">版本历史读取失败：${esc(e.message)}</div>`;
    }
  })();

  document.getElementById('w-crons').onclick = () => {
    editor.innerHTML = `<div class="card">
      <h2>${esc(name)} · 定时触发器</h2>
      <p class="hint">每行一个 cron 表达式，5 段（分 时 日 月 周），例如 <code>*/5 * * * *</code> 表示每 5 分钟。
        全部清空并保存即删除所有触发器。保存后通常需要几十秒到几分钟生效。</p>
      <textarea id="cron-list" style="min-height:130px" spellcheck="false" placeholder="*/5 * * * *">${esc(crons.map((c) => c.cron).join('\n'))}</textarea>
      <div class="toolbar" style="margin-top:12px">
        <button class="btn primary" id="cron-save">保存</button>
        <button class="btn" id="cron-cancel">返回</button>
      </div>
      <div id="cron-msg"></div>
    </div>`;

    document.getElementById('cron-cancel').onclick = reload;
    document.getElementById('cron-save').onclick = async () => {
      const msg = document.getElementById('cron-msg');
      const btn = document.getElementById('cron-save');
      const lines = document.getElementById('cron-list').value
        .split('\n').map((x) => x.trim()).filter(Boolean);
      // 本地先校验段数：CF 的报错是 "Invalid cron expression"，用户不知道该补哪一段
      const bad = lines.find((x) => x.split(/\s+/).length !== 5);
      if (bad !== undefined) {
        msg.innerHTML = `<div class="error-box">「${esc(bad)}」不是合法的 5 段 cron 表达式</div>`;
        return;
      }
      if (lines.length > 10) {
        msg.innerHTML = '<div class="error-box">触发器过多（最多 10 条）</div>';
        return;
      }
      btn.disabled = true; btn.textContent = '保存中…';
      msg.innerHTML = '';
      try {
        await cf('PUT', `${acc}/workers/scripts/${encodeURIComponent(name)}/schedules`, {
          schedules: lines.map((cron) => ({ cron })),
        });
        toast(lines.length ? `已更新 ${lines.length} 个触发器` : '已清空定时触发器');
        reload();
      } catch (e) {
        msg.innerHTML = errorBox(e);
        btn.disabled = false; btn.textContent = '保存';
      }
    };
  };

  document.getElementById('w-vars').onclick = () => {
    const varBindings = bindings.filter((bd) => bd.type === 'plain_text' || bd.type === 'text_blob');
    editor.innerHTML = `<div class="card">
      <h2>${esc(name)} · 明文变量</h2>
      <p class="hint">编辑已有变量或新增一个。保存时会提交完整 bindings 数组，资源绑定原样保留。</p>
      ${varBindings.length ? varBindings.map((v) => `
        <div class="inline-form" style="margin-bottom:8px">
          <div style="flex:0 0 220px"><label>名称</label><input value="${esc(v.name)}" readonly /></div>
          <div style="flex:2"><label>值</label><input data-var-name="${esc(v.name)}" value="${esc(v.text ?? '')}" /></div>
        </div>`).join('') : '<div class="dim">当前没有明文变量</div>'}
      <div class="inline-form" style="margin-top:10px">
        <div style="flex:0 0 220px"><label>新增变量名</label><input id="v-new-name" placeholder="API_BASE" /></div>
        <div style="flex:2"><label>值</label><input id="v-new-val" /></div>
      </div>
      <div class="toolbar" style="margin-top:14px">
        <button class="btn primary" id="v-save">保存</button>
        <button class="btn" id="v-cancel">返回</button>
      </div>
      <div id="v-msg"></div>
    </div>`;

    document.getElementById('v-cancel').onclick = reload;
    document.getElementById('v-save').onclick = async () => {
      const msg = document.getElementById('v-msg');
      const btn = document.getElementById('v-save');
      const updated = bindings.map((bd) => {
        if (bd.type !== 'plain_text' && bd.type !== 'text_blob') return bd;
        const input = editor.querySelector(`[data-var-name="${bd.name}"]`);
        return input ? { ...bd, text: input.value } : bd;
      });
      const newName = document.getElementById('v-new-name').value.trim();
      const newVal = document.getElementById('v-new-val').value;
      if (newName) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(newName)) {
          msg.innerHTML = '<div class="error-box">变量名需以字母或下划线开头，仅含字母数字下划线</div>';
          return;
        }
        if (updated.some((bd) => bd.name === newName)) {
          msg.innerHTML = '<div class="error-box">变量名已存在</div>';
          return;
        }
        updated.push({ type: 'plain_text', name: newName, text: newVal });
      }
      btn.disabled = true;
      try {
        await cf('PUT', `${acc}/workers/scripts/${encodeURIComponent(name)}/settings`, { bindings: updated });
        toast('变量已保存');
        reload();
      } catch (e) {
        msg.innerHTML = errorBox(e);
        btn.disabled = false;
      }
    };
    editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  document.getElementById('w-bindings').onclick = () => {
    openWorkerBindings({ acc, editor, name, bindings, reload });
  };

  document.getElementById('w-secret-add').onclick = async () => {
    const sName = await askText({
      title: '新增 Secret', label: 'Secret 名称（字母、数字、下划线）', confirmLabel: '下一步',
    });
    if (!sName) return;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(sName)) return toast('名称格式非法', true);
    const sVal = await askText({
      title: `Secret「${sName}」`,
      label: 'Secret 值（保存后不可再读取）',
      type: 'password',
      confirmLabel: '保存',
    });
    if (sVal === null) return;
    try {
      await cf('PUT', `${acc}/workers/scripts/${encodeURIComponent(name)}/secrets`, {
        name: sName, text: sVal, type: 'secret_text',
      });
      toast('Secret 已添加');
      reload();
    } catch (e) { toast(e.message, true); }
  };

  document.querySelectorAll('[data-sec-del]').forEach((b) => b.onclick = async () => {
    const ok = await confirmDanger({
      title: '删除 Secret',
      message: `删除 Secret <b class="mono">${esc(b.dataset.secDel)}</b>？删除后脚本读取该变量会得到 undefined。`,
    });
    if (!ok) return;
    try {
      await cf('DELETE', `${acc}/workers/scripts/${encodeURIComponent(name)}/secrets/${encodeURIComponent(b.dataset.secDel)}`);
      toast('Secret 已删除');
      reload();
    } catch (e) { toast(e.message, true); }
  });
}

// --- 绑定编辑器：新增/移除 KV / R2 / D1 / Service / Queue 绑定；保存时提交完整 bindings 数组 ---
function openWorkerBindings({ acc, editor, name, bindings, reload }) {
  const EDITABLE_TYPES = [
    ['kv_namespace', 'KV 命名空间'],
    ['r2_bucket', 'R2 存储桶'],
    ['d1', 'D1 数据库'],
    ['service', 'Worker 服务（Service Binding）'],
    ['queue', '队列（Queue）'],
  ];
  editor.innerHTML = `<div class="card">${loadingState('读取可绑定的资源…')}</div>`;
  editor.scrollIntoView({ behavior: 'smooth', block: 'start' });

  (async () => {
    const [kvR, r2R, d1R, scriptsR, queuesR] = await Promise.all([
      cf('GET', `${acc}/storage/kv/namespaces`).catch((e) => ({ __err: e })),
      cf('GET', `${acc}/r2/buckets`).catch((e) => ({ __err: e })),
      cf('GET', `${acc}/d1/database`).catch((e) => ({ __err: e })),
      cf('GET', `${acc}/workers/scripts`).catch((e) => ({ __err: e })),
      cf('GET', `${acc}/queues`).catch((e) => ({ __err: e })),
    ]);
    const resources = {
      kv_namespace: kvR.__err
        ? { ok: false, err: kvR.__err.message, items: [] }
        : { ok: true, err: '', items: (kvR.result || []).map((n) => ({ value: n.id, label: `${n.title || n.id}（${n.id}）` })) },
      r2_bucket: r2R.__err
        ? { ok: false, err: r2R.__err.message, items: [] }
        : { ok: true, err: '', items: ((r2R.result && r2R.result.buckets) || []).map((b) => ({ value: b.name, label: b.name })) },
      d1: d1R.__err
        ? { ok: false, err: d1R.__err.message, items: [] }
        : { ok: true, err: '', items: (d1R.result || []).map((d) => ({ value: d.uuid, label: `${d.name}（${d.uuid}）` })) },
      service: scriptsR.__err
        ? { ok: false, err: scriptsR.__err.message, items: [] }
        : { ok: true, err: '', items: (scriptsR.result || []).map((w) => ({ value: w.id, label: w.id })) },
      queue: queuesR.__err
        ? { ok: false, err: queuesR.__err.message, items: [] }
        : { ok: true, err: '', items: (queuesR.result || []).map((q) => ({ value: q.queue_name, label: `${q.queue_name}（${q.queue_id || q.queue_name}）` })) },
    };

    // 深拷贝当前绑定：编辑期间不改动原数组；保存前全部在 next 上操作
    const next = bindings.map((bd) => ({ ...bd }));

    editor.innerHTML = `<div class="card">
      <h2>${esc(name)} · 资源绑定</h2>
      <p class="hint">新增或移除 KV 命名空间 / R2 存储桶 / D1 数据库 / Worker 服务（Service Binding）/ 队列（Queue）绑定。保存时会提交完整 bindings 数组：
        其它类型绑定（明文变量、Secret、Durable Object 等）原样保留；移除绑定后脚本读取它会得到 undefined（需重新部署新版本生效）。</p>
      <div class="inline-form" style="margin:12px 0">
        <div><label>绑定类型</label><select id="wb-type">${EDITABLE_TYPES.map(([k, label]) =>
          `<option value="${k}">${label}</option>`).join('')}</select></div>
        <div><label>变量名</label><input id="wb-name" placeholder="MY_KV" autocomplete="off" /></div>
        <div style="flex:2"><label>目标资源</label><select id="wb-target" class="mono"></select></div>
        <div style="flex:0"><button class="btn primary" id="wb-add">加入列表</button></div>
      </div>
      <div id="wb-res-err" class="hint"></div>
      <div class="section-title">待保存的绑定列表（共 <span id="wb-count">0</span> 个）</div>
      <div id="wb-list"></div>
      <div class="toolbar" style="margin-top:14px">
        <button class="btn primary" id="wb-save">保存绑定</button>
        <button class="btn" id="wb-cancel">返回</button>
        <span class="dim">保存后需重新部署新版本才会生效</span>
      </div>
      <div id="wb-msg"></div>
    </div>`;
    applyWriteGuards(editor);

    const typeSel = document.getElementById('wb-type');
    const targetSel = document.getElementById('wb-target');
    const resErr = document.getElementById('wb-res-err');
    const syncTargets = () => {
      const type = typeSel.value;
      const res = resources[type] || { ok: true, err: '', items: [] };
      targetSel.innerHTML = res.items.length
        ? res.items.map((x) => `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('')
        : `<option value="">— ${res.ok ? '该账户暂无可选资源' : '读取失败，请检查 Token 权限'} —</option>`;
      resErr.textContent = res.ok
        ? (res.items.length ? '' : '（目标资源列表为空：可先在对应产品页创建，或确认 Token 有读取权限）')
        : `资源列表读取失败：${res.err}`;
    };
    typeSel.onchange = syncTargets;
    syncTargets();

    const renderList = () => {
      document.getElementById('wb-count').textContent = String(next.length);
      const box = document.getElementById('wb-list');
      box.innerHTML = next.length ? `<div class="table-wrap"><table>
        <thead><tr><th>变量名</th><th>类型</th><th>目标资源</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${next.map((bd, i) => `<tr>
          <td class="mono">${esc(bd.name)}</td>
          <td><span class="badge info">${esc(WORKER_BINDING_TYPE_LABEL[bd.type] || bd.type)}</span></td>
          <td class="mono dim">${esc(String(workerBindingTarget(bd)).slice(0, 70))}</td>
          <td class="col-actions">${WORKER_EDITABLE_BINDINGS.has(bd.type)
            ? `<button class="btn small danger" data-wb-del="${i}">移除</button>`
            : '<span class="dim">只读保留</span>'}</td>
        </tr>`).join('')}</tbody></table></div>`
        : '<div class="dim">该脚本没有任何绑定</div>';
      box.querySelectorAll('[data-wb-del]').forEach((b) => b.onclick = async () => {
        const idx = Number(b.dataset.wbDel);
        const bd = next[idx];
        if (!bd) return;
        const ok = await confirmDanger({
          title: '移除 Worker 绑定',
          message: `将从待保存列表移除 <b class="mono">${esc(bd.name)}</b>`
            + `（${esc(WORKER_BINDING_TYPE_LABEL[bd.type] || bd.type)}）。保存后脚本读取该绑定会得到 undefined。`,
          confirmLabel: '移除',
        });
        if (!ok) return;
        next.splice(idx, 1);
        renderList();
      });
      applyWriteGuards(editor);
    };
    renderList();

    document.getElementById('wb-add').onclick = () => {
      const type = typeSel.value;
      const varName = document.getElementById('wb-name').value.trim();
      const target = targetSel.value;
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(varName)) {
        return toast('绑定变量名需以字母或下划线开头，仅含字母数字下划线（最多 64 位）', true);
      }
      if (next.some((bd) => bd.name === varName)) {
        return toast(`绑定名 ${varName} 已存在（请先在列表中移除旧的再添加）`, true);
      }
      if (!target) return toast('请选择目标资源（若列表为空，请检查 Token 的读取权限）', true);
      if (type === 'kv_namespace') next.push({ type, name: varName, namespace_id: target });
      else if (type === 'r2_bucket') next.push({ type, name: varName, bucket_name: target });
      else if (type === 'd1') next.push({ type: 'd1', name: varName, database_id: target });
      else if (type === 'service') next.push({ type: 'service', name: varName, service: target, environment: 'production' });
      else next.push({ type: 'queue', name: varName, queue_name: target });
      document.getElementById('wb-name').value = '';
      renderList();
      toast(`已加入待保存列表：${varName}`);
    };

    document.getElementById('wb-cancel').onclick = reload;
    document.getElementById('wb-save').onclick = async () => {
      const msg = document.getElementById('wb-msg');
      const btn = document.getElementById('wb-save');
      btn.disabled = true; btn.textContent = '保存中…';
      msg.innerHTML = '';
      try {
        await cf('PUT', `${acc}/workers/scripts/${encodeURIComponent(name)}/settings`, { bindings: next });
        toast('Worker 绑定已保存');
        reload();
      } catch (e) {
        msg.innerHTML = errorBox(e);
        btn.disabled = false; btn.textContent = '保存绑定';
      }
    };
  })().catch((e) => {
    editor.innerHTML = errorBox(e);
  });
}

export { viewWorkers };
