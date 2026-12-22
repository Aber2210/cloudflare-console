/* Cloudflare Console — 视图：缓存 / 缓存规则 / 页面规则
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 * 三页在服务端同属 cache 写区域，界面上也是同一件事的三个层次。
 */
'use strict';
import {
  state, esc, toast, cf, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

import { viewPageRules } from './cache-page-rules.js';

// ==================== 视图：缓存 ====================
async function viewCache(ctx) {
  layout('#/cache', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    // 目标域名取不回来时绝不能退回 zones[0]：确认框里写的就是域名，
    // 用户照着输入反而会给错误域名"确认"一次清缓存。
    if (missing) {
      setView(zoneMissingBox('data-retry="cache"'), ctx.e);
      bindRetry('#/cache');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '缓存清除需要先有已接入 Cloudflare 的域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="c-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
          <span class="dim" id="c-zone-id"></span>
        </div>
        ${zonePickerHint(truncated)}
        <div class="grid c2" style="margin-top:16px">
          <div class="danger-zone">
            <h2>清除全部缓存</h2>
            <p class="hint">该域名下所有缓存文件立即失效，回源压力短暂升高。此操作不可撤销。</p>
            <button class="btn danger" id="c-purge-all">Purge Everything</button>
          </div>
          <div>
            <h2>按 URL / Tag 清除</h2>
            <label>URL 列表（每行一个，需完整 URL）</label>
            <textarea id="c-urls" style="min-height:90px" placeholder="https://example.com/style.css"></textarea>
            <label>Cache Tags（企业版，逗号分隔）</label>
            <input id="c-tags" placeholder="tag1,tag2" />
            <button class="btn primary" id="c-purge-files" style="margin-top:10px">清除指定内容</button>
          </div>
        </div>
      </div>`, ctx.e);

    document.getElementById('c-zone').onchange = (e) => {
      state.zoneId = e.target.value;
      localStorage.setItem('cf_zone', state.zoneId);
    };

    document.getElementById('c-purge-all').onclick = async () => {
      const zid = document.getElementById('c-zone').value;
      const zone = zones.find((z) => z.id === zid);
      const ok = await confirmDanger({
        title: '清除全部缓存',
        message: `域名 <b>${esc(zone.name)}</b> 的所有缓存将被清除。`,
        confirmLabel: '确认清除',
        requireText: zone.name,
      });
      if (!ok) return;
      try {
        await cf('POST', `/zones/${zid}/purge_cache`, { purge_everything: true });
        toast(`${zone.name} 缓存已全部清除`);
      } catch (e) { toast(e.message, true); }
    };

    document.getElementById('c-purge-files').onclick = async () => {
      const zid = document.getElementById('c-zone').value;
      const urls = document.getElementById('c-urls').value.split('\n').map((s) => s.trim()).filter(Boolean);
      const tags = document.getElementById('c-tags').value.split(',').map((s) => s.trim()).filter(Boolean);
      const body = {};
      if (urls.length) body.files = urls;
      if (tags.length) body.tags = tags;
      if (!Object.keys(body).length) return toast('请填写 URL 或 Tag', true);
      try {
        await cf('POST', `/zones/${zid}/purge_cache`, body);
        toast(`已提交 ${urls.length} 个 URL${tags.length ? ` / ${tags.length} 个 Tag` : ''} 的清除请求`);
      } catch (e) { toast(e.message, true); }
    };
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="cache"'), ctx.e);
    bindRetry('#/cache');
  }
}
// ==================== 视图：缓存规则（Cache Rules） ====================
const TTL_MODES = {
  respect_origin: '遵循源站',
  override_origin: '覆盖源站',
  bypass_by_default: '默认不缓存',
};

async function viewCacheRules(ctx) {
  layout('#/cache-rules', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="cache-rules"'), ctx.e);
      bindRetry('#/cache-rules');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '缓存规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">域名</label>
          <select id="cr-zone" style="max-width:240px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
          <span class="dim">缓存规则按顺序匹配，命中即停止</span>
        </div>
        ${zonePickerHint(truncated)}

        <div class="subsection">
          <h2 id="cr-form-title">新建规则</h2>
          <div id="cr-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
            正在编辑已有规则：<b id="cr-edit-name"></b>。保存会<b>原地更新</b>这条规则（不改变它的位置）。
          </div>
          <div class="inline-form">
            <div><label>描述</label><input id="cr-desc" placeholder="静态资源长缓存" /></div>
            <div style="flex:2"><label>表达式</label>
              <input id="cr-expr" class="mono" placeholder='(http.request.uri.path matches "\.(jpg|png|css|js)$")' /></div>
          </div>
          <div class="inline-form" style="margin-top:8px">
            <div><label>缓存</label>
              <select id="cr-cache"><option value="on">开启缓存</option><option value="off">绕过缓存（不缓存）</option></select></div>
            <div><label>Edge TTL</label>
              <select id="cr-edge-mode">${Object.entries(TTL_MODES).map(([k, v]) =>
                `<option value="${k}" ${k === 'override_origin' ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
            <div style="flex:0 0 110px"><label>Edge 秒数</label><input id="cr-edge-ttl" type="number" value="86400" /></div>
            <div><label>浏览器 TTL</label>
              <select id="cr-browser-mode">${Object.entries(TTL_MODES).map(([k, v]) =>
                `<option value="${k}" ${k === 'respect_origin' ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
            <div style="flex:0 0 110px"><label>浏览器秒数</label><input id="cr-browser-ttl" type="number" value="3600" /></div>
            <div style="flex:0"><button class="btn primary" id="cr-add">添加规则</button></div>
            <div style="flex:0"><button class="btn" id="cr-cancel" style="display:none">取消编辑</button></div>
          </div>
        </div>

        <div id="cr-out" style="margin-top:14px">${loadingState()}</div>
      </div>`, ctx.e);

    let rulesetId = null;
    // 编辑态：保存时按"有 id ⇒ PATCH 原地更新，无 id ⇒ POST 新建"分流
    let editing = null;
    let rulesById = new Map();

    const describe = (r) => {
      const p = r.action_parameters || {};
      if (p.cache === false) return '不缓存';
      const edge = p.edge_ttl ? `${TTL_MODES[p.edge_ttl.mode] || p.edge_ttl.mode}${p.edge_ttl.default ? ` ${p.edge_ttl.default}s` : ''}` : '继承';
      const browser = p.browser_ttl ? `${TTL_MODES[p.browser_ttl.mode] || p.browser_ttl.mode}${p.browser_ttl.default ? ` ${p.browser_ttl.default}s` : ''}` : '继承';
      return `缓存 · Edge: ${edge} · 浏览器: ${browser}`;
    };

    const load = async () => {
      const zid = document.getElementById('cr-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      const out = document.getElementById('cr-out');
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          ruleset = (await cf('GET', `/zones/${zid}/rulesets/phases/http_request_cache_settings/entrypoint`)).result;
        } catch (e) {
          if (e.status !== 404) throw e; // 未创建缓存规则集属正常
        }
        rulesetId = ruleset ? ruleset.id : null;
        const rules = (ruleset && ruleset.rules) || [];
        rulesById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>行为</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:340px">${esc(r.expression || '-')}</td>
            <td class="dim">${esc(describe(r))}</td>
            <td>${r.enabled ? '<span class="badge ok">启用</span>' : '<span class="badge">停用</span>'}</td>
            <td class="col-actions">
              <button class="btn small" data-cr-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-cr-toggle="${esc(r.id)}" data-cr-on="${r.enabled ? '1' : '0'}">${r.enabled ? '停用' : '启用'}</button>
              <button class="btn small danger" data-cr-del="${esc(r.id)}" data-cr-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
          : emptyState('暂无缓存规则', '用上方表单添加第一条，例如「静态资源缓存 1 天、HTML 不缓存」。');

        out.querySelectorAll('[data-cr-toggle]').forEach((b) => b.onclick = async () => {
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/rulesets/${rulesetId}/rules/${b.dataset.crToggle}`,
              { enabled: b.dataset.crOn !== '1' });
            toast('规则状态已更新'); load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
        out.querySelectorAll('[data-cr-edit]').forEach((b) => b.onclick = () => {
          const r = rulesById.get(b.dataset.crEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          editing = r;
          const p = r.action_parameters || {};
          const edge = p.edge_ttl || {};
          const browser = p.browser_ttl || {};
          document.getElementById('cr-desc').value = r.description || '';
          document.getElementById('cr-expr').value = r.expression || '';
          document.getElementById('cr-cache').value = p.cache === false ? 'off' : 'on';
          document.getElementById('cr-edge-mode').value = edge.mode || 'override_origin';
          if (edge.default) document.getElementById('cr-edge-ttl').value = String(edge.default);
          document.getElementById('cr-browser-mode').value = browser.mode || 'respect_origin';
          if (browser.default) document.getElementById('cr-browser-ttl').value = String(browser.default);
          document.getElementById('cr-form-title').textContent = '编辑规则';
          document.getElementById('cr-edit-name').textContent = r.description || r.id;
          document.getElementById('cr-edit-hint').style.display = '';
          document.getElementById('cr-add').textContent = '保存修改';
          document.getElementById('cr-cancel').style.display = '';
          document.getElementById('cr-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-cr-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '删除缓存规则',
            message: `删除规则 <b>${esc(b.dataset.crDesc)}</b>？删除后该路径回到默认缓存策略。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${rulesetId}/rules/${b.dataset.crDel}`);
            toast('规则已删除'); load();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    const resetForm = () => {
      editing = null;
      document.getElementById('cr-form-title').textContent = '新建规则';
      document.getElementById('cr-edit-hint').style.display = 'none';
      document.getElementById('cr-add').textContent = '添加规则';
      document.getElementById('cr-cancel').style.display = 'none';
      document.getElementById('cr-desc').value = '';
      document.getElementById('cr-expr').value = '';
    };
    document.getElementById('cr-cancel').onclick = resetForm;

    document.getElementById('cr-zone').onchange = load;

    document.getElementById('cr-add').onclick = async () => {
      const zid = document.getElementById('cr-zone').value;
      const expression = document.getElementById('cr-expr').value.trim();
      const description = document.getElementById('cr-desc').value.trim();
      if (!expression) return toast('请填写规则表达式', true);

      const cacheOn = document.getElementById('cr-cache').value === 'on';
      const edgeMode = document.getElementById('cr-edge-mode').value;
      const browserMode = document.getElementById('cr-browser-mode').value;
      const edgeTtl = Number(document.getElementById('cr-edge-ttl').value) || 86400;
      const browserTtl = Number(document.getElementById('cr-browser-ttl').value) || 3600;

      const params = { cache: cacheOn };
      if (cacheOn) {
        params.edge_ttl = edgeMode === 'override_origin'
          ? { mode: edgeMode, default: edgeTtl } : { mode: edgeMode };
        params.browser_ttl = browserMode === 'override_origin'
          ? { mode: browserMode, default: browserTtl } : { mode: browserMode };
      }

      const rule = {
        action: 'set_cache_settings',
        action_parameters: params,
        expression,
        description,
        enabled: true,
      };

      try {
        if (editing) {
          // 原地更新：提交完整规则（CF 的 PATCH 语义），enabled 沿用现状，别因为改个描述把规则悄悄启用
          await cf('PATCH', `/zones/${zid}/rulesets/${rulesetId}/rules/${encodeURIComponent(editing.id)}`,
            { ...rule, enabled: editing.enabled !== false });
          toast('规则已更新');
          resetForm();
          load();
          return;
        }
        if (rulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${rulesetId}/rules`, rule);
        } else {
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'Cache rules',
            kind: 'zone',
            phase: 'http_request_cache_settings',
            rules: [rule],
          });
        }
        toast('缓存规则已添加');
        load();
      } catch (e) { toast(e.message, true); }
    };

    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="cache-rules"'), ctx.e);
    bindRetry('#/cache-rules');
  }
}
export { viewCache, viewCacheRules, viewPageRules };
