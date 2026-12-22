/* Cloudflare Console — 视图：D1 / Pages
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 * 账户级开发者资源：D1（建库 / 删除 / SQL 控制台）与 Pages（建项目 / 触发部署 / 删除）。
 */
'use strict';
import {
  esc,
  fmtTime,
  fmtDay,
  fmtSize,
  toast,
  cf,
  accPath,
  confirmDanger,
  emptyState,
  loadingState,
  errorBox,
  applyWriteGuards,
  askText,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';

// ==================== 视图：D1 ====================
async function viewD1(ctx) {
  layout('#/d1', loadingState());
  try {
    const acc = accPath();
    const r = await cf('GET', `${acc}/d1/database`, undefined, { signal: ctx.signal });
    const dbs = r.result || [];

    setView(`<div class="card">
      <div class="toolbar"><h2 style="margin:0">D1 数据库</h2><span class="dim">${dbs.length} 个</span></div>
      <div class="inline-form" style="margin:12px 0">
        <div><label>库名</label><input id="d1-name" placeholder="my-db" /></div>
        <div style="flex:0"><button class="btn primary" id="d1-create">创建</button></div>
      </div>
      ${dbs.length ? `<div class="table-wrap"><table>
        <thead><tr><th>名称</th><th>UUID</th><th>大小</th><th>表数</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${dbs.map((d) => `<tr>
          <td class="mono">${esc(d.name)}</td>
          <td class="mono dim">${esc(d.uuid)}</td>
          <td>${fmtSize(d.file_size)}</td>
          <td>${d.num_tables ?? '-'}</td>
          <td class="col-actions">
            <button class="btn small" data-d1-q="${esc(d.uuid)}" data-d1-n="${esc(d.name)}">SQL 查询</button>
            <button class="btn small danger" data-d1-del="${esc(d.uuid)}" data-d1-n="${esc(d.name)}">删除</button>
          </td>
        </tr>`).join('')}</tbody></table></div>`
        : emptyState('暂无 D1 数据库', 'D1 是 Cloudflare 的 SQLite 兼容数据库，适合边缘应用。')}
    </div>
    <div id="d1-console"></div>`, ctx.e);

    document.getElementById('d1-create').onclick = async () => {
      const name = document.getElementById('d1-name').value.trim();
      if (!name) return toast('请输入库名', true);
      try {
        await cf('POST', `${acc}/d1/database`, { name });
        toast('数据库已创建'); viewD1({ ...ctx, e: epoch });
      } catch (e) { toast(e.message, true); }
    };

    document.querySelectorAll('[data-d1-del]').forEach((b) => b.onclick = async () => {
      const ok = await confirmDanger({
        title: '删除 D1 数据库',
        message: `将永久删除数据库 <b>${esc(b.dataset.d1N)}</b> 及全部表与数据，无法恢复。`,
        requireText: b.dataset.d1N,
      });
      if (!ok) return;
      try {
        await cf('DELETE', `${acc}/d1/database/${b.dataset.d1Del}`);
        toast('已删除'); viewD1({ ...ctx, e: epoch });
      } catch (e) { toast(e.message, true); }
    });

    document.querySelectorAll('[data-d1-q]').forEach((b) => b.onclick = () => {
      const box = document.getElementById('d1-console');
      box.innerHTML = `<div class="card">
        <h2>${esc(b.dataset.d1N)} · SQL 控制台</h2>
        <textarea id="d1-sql" placeholder="SELECT name FROM sqlite_master WHERE type='table';">SELECT name FROM sqlite_master WHERE type='table';</textarea>
        <div class="toolbar" style="margin-top:10px">
          <button class="btn primary" id="d1-run">执行</button>
          <span class="dim">支持多条语句；结果以 JSON 展示。</span>
        </div>
        <div id="d1-out" style="margin-top:12px"></div>
      </div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });

      document.getElementById('d1-run').onclick = async () => {
        const out = document.getElementById('d1-out');
        const sql = document.getElementById('d1-sql').value.trim();
        if (!sql) return toast('请输入 SQL', true);
        out.innerHTML = loadingState('执行中…');
        const btn = document.getElementById('d1-run');
        btn.disabled = true;
        try {
          const res = await cf('POST', `${acc}/d1/database/${b.dataset.d1Q}/query`, { sql });
          out.innerHTML = `<div class="json-view">${esc(JSON.stringify(res.result, null, 2))}</div>`;
        } catch (e) {
          out.innerHTML = errorBox(e);
        }
        btn.disabled = false;
      };
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="d1"'), ctx.e);
    bindRetry('#/d1');
  }
}
// ==================== 视图：Pages ====================
async function viewPages(ctx) {
  layout('#/pages', loadingState());
  try {
    const acc = accPath();
    const r = await cf('GET', `${acc}/pages/projects`, undefined, { signal: ctx.signal });
    const projects = r.result || [];

    setView(`<div class="card">
      <div class="toolbar"><h2 style="margin:0">Pages 项目</h2><span class="dim">${projects.length} 个</span></div>
      <div class="inline-form" style="margin:12px 0">
        <div><label>项目名</label><input id="pg-name" placeholder="my-site" autocomplete="off" /></div>
        <div><label>生产分支</label><input id="pg-branch" placeholder="main" value="main" /></div>
        <div style="flex:0"><button class="btn primary" id="pg-create">创建项目</button></div>
      </div>
      <p class="hint" style="margin:0 0 12px">
        项目名只能用小写字母、数字与连字符。Git 关联项目由 Cloudflare 侧绑定仓库；
        这里能创建项目、按分支触发部署、查看部署详情与构建日志、把生产回滚到旧的成功部署、重试失败部署、
        删除非最新的预览部署与项目，但不能上传文件内容（Direct Upload）。
      </p>
      ${projects.length ? `<div class="table-wrap"><table>
        <thead><tr><th>项目</th><th>生产分支</th><th>域名</th><th>创建时间</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${projects.map((p) => `<tr>
          <td class="mono">${esc(p.name)}</td>
          <td class="mono">${esc(p.production_branch || '-')}</td>
          <td class="mono dim">${(p.domains || []).map(esc).join('<br>') || '-'}</td>
          <td class="mono dim">${esc(fmtDay(p.created_on) || '-')}</td>
          <td class="col-actions">
            <button class="btn small" data-pg="${esc(p.name)}">部署历史</button>
            <button class="btn small" data-pg-domains="${esc(p.name)}">域名</button>
            <button class="btn small" data-pg-deploy="${esc(p.name)}" data-pg-branch="${esc(p.production_branch || 'main')}">触发部署</button>
            <button class="btn small danger" data-pg-del="${esc(p.name)}">删除</button>
          </td>
        </tr>`).join('')}</tbody></table></div>`
        : emptyState('暂无 Pages 项目', 'Pages 用于托管静态站点与全栈应用，先在上方创建第一个项目。')}
    </div>
    <div id="pg-detail"></div>`, ctx.e);

    const reload = () => viewPages({ ...ctx, e: epoch });

    const createBtn = document.getElementById('pg-create');
    createBtn.onclick = async () => {
      const name = document.getElementById('pg-name').value.trim().toLowerCase();
      const branch = document.getElementById('pg-branch').value.trim() || 'main';
      // 本地先挡一次：CF 的报错是 "invalid project name"，用户不知道该改什么
      if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(name)) {
        return toast('项目名只能用小写字母、数字与连字符（1-58 位，不能以连字符开头）', true);
      }
      createBtn.disabled = true;
      try {
        await cf('POST', `${acc}/pages/projects`, { name, production_branch: branch });
        toast(`项目 ${name} 已创建`);
        reload();
      } catch (e) {
        toast(e.message, true);
        createBtn.disabled = false;
      }
    };

    document.querySelectorAll('[data-pg-deploy]').forEach((b) => b.onclick = async () => {
      const name = b.dataset.pgDeploy;
      const branch = await askText({
        title: `触发部署 · ${name}`, label: '分支名', value: b.dataset.pgBranch || 'main', confirmLabel: '下一步',
      });
      if (branch === null) return;
      if (!branch.trim()) return toast('分支名不能为空', true);
      b.disabled = true;
      try {
        const r = await cf('POST', `${acc}/pages/projects/${encodeURIComponent(name)}/deployments`,
          { branch: branch.trim() });
        const d = (r && r.result) || {};
        toast(`已触发部署${d.id ? `（${d.id}）` : ''}，构建需要一点时间`);
        reload();
      } catch (e) {
        toast(e.message, true);
        b.disabled = false;
      }
    });

    document.querySelectorAll('[data-pg-del]').forEach((b) => b.onclick = async () => {
      const name = b.dataset.pgDel;
      const ok = await confirmDanger({
        title: '删除 Pages 项目',
        message: `将删除项目 <b class="mono">${esc(name)}</b> 及其全部部署记录与绑定域名，无法撤销。`,
        confirmLabel: '删除项目',
        requireText: name,
      });
      if (!ok) return;
      try {
        await cf('DELETE', `${acc}/pages/projects/${encodeURIComponent(name)}`);
        toast('项目已删除');
        reload();
      } catch (e) { toast(e.message, true); }
    });

    const depPath = (projectName, rel) =>
      `${acc}/pages/projects/${encodeURIComponent(projectName)}/deployments${rel || ''}`;

    const showDeploymentDetail = async (projectName, depId) => {
      const box = document.getElementById('pg-detail');
      box.innerHTML = `<div class="card">${loadingState()}</div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      try {
        const [detailR, logsR] = await Promise.all([
          cf('GET', depPath(projectName, `/${encodeURIComponent(depId)}`)),
          cf('GET', depPath(projectName, `/${encodeURIComponent(depId)}/history/logs`))
            .catch((e) => ({ __err: e })),
        ]);
        const d = detailR.result || {};
        const stages = Array.isArray(d.stages) ? d.stages : [];
        const bc = d.build_config || {};
        const meta = (d.deployment_trigger && d.deployment_trigger.metadata) || {};
        const logData = logsR.__err ? [] : ((logsR.result && logsR.result.data) || []);
        const logText = logData.map((l) => `${l.ts ? `[${l.ts}] ` : ''}${l.line == null ? '' : l.line}`).join('\n');
        box.innerHTML = `<div class="card">
          <div class="toolbar">
            <h2 style="margin:0">${esc(projectName)} · 部署详情</h2>
            <button class="btn small" data-pg-dep-back="${esc(projectName)}">返回部署列表</button>
          </div>
          <div class="kv-line"><span>部署 ID</span><b class="mono">${esc(d.id || depId)}</b></div>
          <div class="kv-line"><span>环境</span><b>${esc(d.environment || '-')}</b></div>
          <div class="kv-line"><span>分支</span><b class="mono">${esc(meta.branch || '-')}</b></div>
          <div class="kv-line"><span>触发方式</span><b>${esc((d.deployment_trigger && d.deployment_trigger.type) || '-')}</b></div>
          <div class="kv-line"><span>提交</span><b class="mono">${esc([meta.commit_hash, meta.commit_message].filter(Boolean).join(' · ') || '-')}</b></div>
          <div class="kv-line"><span>状态</span><b>${esc((d.latest_stage && d.latest_stage.name) || '-')} / ${esc((d.latest_stage && d.latest_stage.status) || '-')}</b></div>
          <div class="kv-line"><span>创建时间</span><b class="mono">${esc(fmtTime(d.created_on) || '-')}</b></div>
          <div class="kv-line"><span>访问地址</span><b class="mono">${esc(d.url || '-')}</b></div>
          ${stages.length ? `<div class="section-title">阶段</div>
            <div class="table-wrap"><table>
              <thead><tr><th>阶段</th><th>状态</th><th>开始</th><th>结束</th></tr></thead>
              <tbody>${stages.map((s) => `<tr>
                <td class="mono">${esc(s.name || '-')}</td>
                <td><span class="badge ${s.status === 'success' ? 'ok' : 'warn'}">${esc(s.status || '-')}</span></td>
                <td class="mono dim">${esc(fmtTime(s.started_on) || '-')}</td>
                <td class="mono dim">${esc(fmtTime(s.ended_on) || '-')}</td>
              </tr>`).join('')}</tbody></table></div>` : ''}
          <div class="section-title">构建配置</div>
          <div class="kv-line"><span>构建命令</span><b class="mono">${esc(bc.build_command || '-')}</b></div>
          <div class="kv-line"><span>输出目录</span><b class="mono">${esc(bc.destination_dir || '-')}</b></div>
          <div class="kv-line"><span>根目录</span><b class="mono">${esc(bc.root_dir || '-')}</b></div>
          <div class="section-title">构建日志</div>
          ${logText ? `<pre class="mono" style="max-height:360px;overflow:auto;white-space:pre-wrap">${esc(logText)}</pre>`
            : `<div class="dim">${logsR.__err ? `日志读取失败：${esc(logsR.__err.message)}` : '暂无构建日志'}</div>`}
        </div>`;
        applyWriteGuards(box);
        const back = box.querySelector('[data-pg-dep-back]');
        if (back) back.onclick = () => showDeployments(projectName);
      } catch (e) {
        box.innerHTML = errorBox(e);
      }
    };

    const showDeployments = async (projectName) => {
      const box = document.getElementById('pg-detail');
      box.innerHTML = `<div class="card">${loadingState()}</div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      try {
        const dr = await cf('GET', depPath(projectName));
        const deps = dr.result || [];
        const proj = projects.find((p) => p.name === projectName) || {};
        const canonicalId = (proj.canonical_deployment && proj.canonical_deployment.id)
          || (deps.find((d) => d.environment === 'production' && d.latest_stage && d.latest_stage.status === 'success') || {}).id;
        const branchOf = (d) => (d.deployment_trigger && d.deployment_trigger.metadata
          && d.deployment_trigger.metadata.branch) || '-';
        // 每个分支最新的部署不允许删除；生产部署也不显示删除
        const seenBranch = new Set();
        const latestOfBranch = new Set();
        for (const d of deps) {
          const br = branchOf(d);
          if (!seenBranch.has(br)) { seenBranch.add(br); latestOfBranch.add(d.id); }
        }
        box.innerHTML = `<div class="card">
          <div class="toolbar">
            <h2 style="margin:0">${esc(projectName)} · 部署历史</h2>
            <button class="btn small" data-pg-dep-refresh="${esc(projectName)}">刷新</button>
          </div>
          ${deps.length ? `<div class="table-wrap"><table>
            <thead><tr><th>环境</th><th>分支</th><th>状态</th><th>时间</th><th>部署 ID</th><th class="col-actions">操作</th></tr></thead>
            <tbody>${deps.slice(0, 20).map((d) => {
              const status = (d.latest_stage && d.latest_stage.status) || '-';
              const okStage = status === 'success';
              const isProd = d.environment === 'production';
              const canRollback = isProd && okStage && d.id !== canonicalId;
              const canRetry = status === 'failure' || status === 'canceled';
              const canDelete = !isProd && !latestOfBranch.has(d.id);
              return `<tr>
                <td><span class="badge ${isProd ? 'ok' : 'info'}">${esc(d.environment || '-')}</span>${d.id === canonicalId ? ' <span class="badge ok">当前生产</span>' : ''}</td>
                <td class="mono">${esc(branchOf(d))}</td>
                <td><span class="badge ${okStage ? 'ok' : 'warn'}">${esc(status)}</span></td>
                <td class="mono dim">${esc(fmtTime(d.created_on || d.modified_on) || '-')}</td>
                <td class="mono dim">${esc(String(d.id || '-').slice(0, 18))}</td>
                <td class="col-actions">
                  <button class="btn small" data-pg-dep-logs="${esc(d.id)}">日志</button>
                  ${canRollback ? `<button class="btn small" data-pg-dep-rollback="${esc(d.id)}">回滚到此部署</button>` : ''}
                  ${canRetry ? `<button class="btn small" data-pg-dep-retry="${esc(d.id)}">重试</button>` : ''}
                  ${canDelete ? `<button class="btn small danger" data-pg-dep-del="${esc(d.id)}">删除</button>` : ''}
                </td>
              </tr>`;
            }).join('')}</tbody></table></div>`
            : '<div class="dim">暂无部署记录</div>'}
        </div>`;
        applyWriteGuards(box);
        const refresh = box.querySelector('[data-pg-dep-refresh]');
        if (refresh) refresh.onclick = () => showDeployments(projectName);
        box.querySelectorAll('[data-pg-dep-logs]').forEach((b) => b.onclick = () =>
          showDeploymentDetail(projectName, b.dataset.pgDepLogs));
        box.querySelectorAll('[data-pg-dep-rollback]').forEach((b) => b.onclick = async () => {
          const id = b.dataset.pgDepRollback;
          const ok = await confirmDanger({
            title: '回滚生产部署',
            message: `将把 <b class="mono">${esc(projectName)}</b> 的线上生产版本切换到部署 <b class="mono">${esc(id)}</b>。`
              + '线上流量会立即改用该部署；较新的部署不会被删除，但生产域名不再指向它。',
            confirmLabel: '回滚生产',
          });
          if (!ok) return;
          b.disabled = true;
          try {
            await cf('POST', depPath(projectName, `/${encodeURIComponent(id)}/rollback`), {});
            toast('已回滚，生产版本已切换');
            reload();
          } catch (e) {
            toast(e.message, true);
            b.disabled = false;
          }
        });
        box.querySelectorAll('[data-pg-dep-retry]').forEach((b) => b.onclick = async () => {
          const id = b.dataset.pgDepRetry;
          b.disabled = true;
          try {
            await cf('POST', depPath(projectName, `/${encodeURIComponent(id)}/retry`), {});
            toast('已重新触发部署，构建需要一点时间');
            await showDeployments(projectName);
          } catch (e) {
            toast(e.message, true);
            b.disabled = false;
          }
        });
        box.querySelectorAll('[data-pg-dep-del]').forEach((b) => b.onclick = async () => {
          const id = b.dataset.pgDepDel;
          const ok = await confirmDanger({
            title: '删除部署',
            message: `将删除预览部署 <b class="mono">${esc(id)}</b>，其预览链接会立即失效，无法撤销（不会影响生产版本）。`,
            confirmLabel: '删除部署',
          });
          if (!ok) return;
          b.disabled = true;
          try {
            await cf('DELETE', depPath(projectName, `/${encodeURIComponent(id)}?force=true`));
            toast('部署已删除');
            await showDeployments(projectName);
          } catch (e) {
            toast(e.message, true);
            b.disabled = false;
          }
        });
      } catch (e) {
        box.innerHTML = errorBox(e);
      }
    };
    document.querySelectorAll('[data-pg]').forEach((b) => b.onclick = () => showDeployments(b.dataset.pg));

    // 自定义域名：Pages 项目的域名绑定只能通过 API 做，面板补上这一块
    const showDomains = async (projectName) => {
      const box = document.getElementById('pg-detail');
      box.innerHTML = `<div class="card">${loadingState()}</div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });

      const render = async () => {
        const r = await cf('GET', `${acc}/pages/projects/${encodeURIComponent(projectName)}/domains`);
        const list = r.result || [];
        box.innerHTML = `<div class="card">
          <h2>${esc(projectName)} · 自定义域名</h2>
          <div class="inline-form" style="margin:12px 0">
            <div><label>添加域名</label><input id="pg-dom-add-input" class="mono" placeholder="www.example.com" /></div>
            <div style="flex:0"><button class="btn primary" id="pg-dom-add">添加</button></div>
          </div>
          <p class="hint">添加后要把该域名 CNAME 到 <code>${esc(projectName)}.pages.dev</code>；
            证书由 Cloudflare 自动签发，状态为 pending 属正常。</p>
          ${list.length ? `<div class="table-wrap"><table>
            <thead><tr><th>域名</th><th>状态</th><th>证书</th><th class="col-actions">操作</th></tr></thead>
            <tbody>${list.map((d) => `<tr>
              <td class="mono">${esc(d.name)}</td>
              <td><span class="badge ${d.status === 'active' ? 'ok' : 'warn'}">${esc(d.status || '-')}</span></td>
              <td class="dim">${esc(d.certificate_status || '-')}</td>
              <td class="col-actions">
                ${d.status === 'active' ? '' : `<button class="btn small" data-pgd-retry="${esc(d.name)}">重新校验</button>`}
                <button class="btn small danger" data-pgd-del="${esc(d.name)}">删除</button>
              </td>
            </tr>`).join('')}</tbody></table></div>`
            : emptyState('还没有自定义域名', '用上方输入框添加第一个。')}
        </div>`;
        // 这个面板是独立渲染的（不走 setView），必须自己过一遍写守卫，
        // 否则 editor 会看到可点的「添加 / 解除绑定」，点下去才 403
        applyWriteGuards(box);

        document.getElementById('pg-dom-add').onclick = async () => {
          const input = document.getElementById('pg-dom-add-input');
          const dn = input.value.trim().toLowerCase();
          if (!dn) return toast('请填写域名', true);
          const btn = document.getElementById('pg-dom-add');
          btn.disabled = true;
          try {
            await cf('POST', `${acc}/pages/projects/${encodeURIComponent(projectName)}/domains`, { name: dn });
            toast('已添加，请按提示配置 CNAME');
            await render();
          } catch (e) {
            toast(e.message, true);
            btn.disabled = false;
          }
        };

        box.querySelectorAll('[data-pgd-retry]').forEach((b) => b.onclick = async () => {
          b.disabled = true;
          try {
            await cf('PATCH',
              `${acc}/pages/projects/${encodeURIComponent(projectName)}/domains/${encodeURIComponent(b.dataset.pgdRetry)}`, {});
            toast('已重新校验');
            await render();
          } catch (e) {
            toast(e.message, true);
            b.disabled = false;
          }
        });

        box.querySelectorAll('[data-pgd-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '解绑自定义域名',
            message: `将把 <b class="mono">${esc(b.dataset.pgdDel)}</b> 从 ${esc(projectName)} 解绑，`
              + '站点会立即不再响应该域名。',
            confirmLabel: '解绑',
          });
          if (!ok) return;
          try {
            await cf('DELETE',
              `${acc}/pages/projects/${encodeURIComponent(projectName)}/domains/${encodeURIComponent(b.dataset.pgdDel)}`);
            toast('已解绑');
            await render();
          } catch (e) { toast(e.message, true); }
        });
      };

      try {
        await render();
      } catch (e) {
        box.innerHTML = errorBox(e);
      }
    };

    document.querySelectorAll('[data-pg-domains]').forEach((b) => b.onclick = () => showDomains(b.dataset.pgDomains));
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="pages"'), ctx.e);
    bindRetry('#/pages');
  }
}

export { viewD1, viewPages };
