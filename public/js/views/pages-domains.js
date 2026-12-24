/* Cloudflare Console — 视图：Pages · 自定义域名面板
 * 独立面板模块：由 pages.js 调用，选择器与行为不变。
 */
'use strict';
import {
  esc, toast, cf, confirmDanger, emptyState, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

export function pagesDomainsPanel(acc) {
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

  return showDomains;
}
