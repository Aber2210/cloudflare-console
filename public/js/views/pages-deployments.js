/* Cloudflare Console — 视图：Pages · 部署历史 / 详情 / 回滚 / 重试 / 删除预览
 * 独立面板模块：由 pages.js 调用，选择器与行为不变。
 */
'use strict';
import {
  esc, fmtTime, toast, cf, confirmDanger, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

export function pagesDeploymentsPanel({ acc, projects, reload }) {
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

  return { showDeploymentDetail, showDeployments };
}
