/* Cloudflare Console — 视图：Redirect / URL Rewrite 规则（页面壳）
 * 两个 phase 的规则卡片逻辑分别位于 rules-redirect.js / rules-rewrite.js。
 * Rulesets 两个 phase：http_request_dynamic_redirect 与 http_request_transform；404 视为尚未创建。
 */
'use strict';
import {
  state, esc, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import { layout, setView, bindRetry } from '../shell.js';
import { REDIRECT_STATUSES, mountRedirectRules } from './rules-redirect.js';
import { mountRewriteRules } from './rules-rewrite.js';


async function viewRules(ctx) {
  layout('#/rules', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="rules"'), ctx.e);
      bindRetry('#/rules');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '重定向与 URL 重写规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="ru-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">动态重定向（Dynamic Redirect）</h2>
          <span class="dim" style="margin-left:auto">Rulesets phase http_request_dynamic_redirect</span>
        </div>
        <p class="hint">满足表达式时把请求跳转到目标 URL（301/302/307/308）。规则按顺序求值，命中第一条即执行；目标地址必须以 <code>http://</code> 或 <code>https://</code> 开头。</p>
        <div id="rd-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="rd-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="rd-desc" placeholder="旧域名跳转" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="rd-expr" class="mono" placeholder='(http.host eq "old.example.com")' /></div>
          <div style="flex:0 0 200px"><label>状态码</label>
            <select id="rd-status">${REDIRECT_STATUSES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div style="flex:1.4"><label>目标 URL</label>
            <input id="rd-target" class="mono" placeholder="https://example.com/new" /></div>
          <div style="flex:0 0 auto"><label>保留查询串</label>
            <input id="rd-preserve" type="checkbox" checked /></div>
          <div style="flex:0"><button class="btn primary" id="rd-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="rd-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="rd-out">${loadingState()}</div>
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">URL 重写（URL Rewrite）</h2>
          <span class="dim" style="margin-left:auto">Rulesets phase http_request_transform</span>
        </div>
        <p class="hint">满足表达式时把请求的 URI 路径改写为指定路径后再回源（浏览器地址栏不变）。路径必须是静态路径，以 <code>/</code> 开头且不含空白。</p>
        <div id="tf-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="tf-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="tf-desc" placeholder="博客路径重写" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="tf-expr" class="mono" placeholder='(starts_with(http.request.uri.path, "/blog/"))' /></div>
          <div style="flex:1"><label>重写后的路径</label>
            <input id="tf-path" class="mono" placeholder="/marketing/" /></div>
          <div style="flex:0"><button class="btn primary" id="tf-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="tf-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="tf-out">${loadingState()}</div>
      </div>`, ctx.e);
    const rd = mountRedirectRules();
    const tf = mountRewriteRules();
    document.getElementById('ru-zone').onchange = () => {
      const zid = document.getElementById('ru-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      rd.reset();
      tf.reset();
      rd.load();
      tf.load();
    };
    await Promise.all([rd.load(), tf.load()]);

  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="rules"'), ctx.e);
    bindRetry('#/rules');
  }
}

export { viewRules };

