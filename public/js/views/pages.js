/* Cloudflare Console — 视图：Pages（项目列表 / 创建 / 触发部署 / 删除与面板调度）
 * 面板按变化原因拆到 pages-domains / pages-deployments / pages-settings（零构建，原生 ES Module）。
 * 依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  esc, fmtDay, toast, cf, accPath, confirmDanger, emptyState, loadingState, errorBox, askText,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';
import { pagesDomainsPanel } from './pages-domains.js';
import { pagesDeploymentsPanel } from './pages-deployments.js';
import { pagesSettingsPanel } from './pages-settings.js';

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
            <button class="btn small" data-pg-settings="${esc(p.name)}">设置</button>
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

    const pagesDeps = pagesDeploymentsPanel({ acc, projects, reload });
    const showDeployments = pagesDeps.showDeployments;
    const showDomains = pagesDomainsPanel(acc);
    const showSettings = pagesSettingsPanel({ acc, reload });
    document.querySelectorAll('[data-pg]').forEach((b) => b.onclick = () => showDeployments(b.dataset.pg));
    document.querySelectorAll('[data-pg-domains]').forEach((b) => b.onclick = () => showDomains(b.dataset.pgDomains));
    document.querySelectorAll('[data-pg-settings]').forEach((b) => b.onclick = () => showSettings(b.dataset.pgSettings));
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="pages"'), ctx.e);
    bindRetry('#/pages');
  }
}

export { viewPages };
