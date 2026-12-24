/* Cloudflare Console — 视图：防火墙（Rulesets）
 * 页面壳：域名选择、三张规则卡片模板与域切换重载；三个规则族各自的变化在 firewall-rules / firewall-ratelimit / firewall-managed 中。
 * 依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state, esc, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
} from '../core.js';
import { layout, setView, bindRetry } from '../shell.js';
import { FIREWALL_ACTIONS, mountFirewallRules } from './firewall-rules.js';
import { RATE_LIMIT_ACTIONS, RATE_LIMIT_PERIODS, mountRateLimitRules } from './firewall-ratelimit.js';
import { mountManagedRulesets } from './firewall-managed.js';

async function viewFirewall(ctx) {
  layout('#/firewall', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="firewall"'), ctx.e);
      bindRetry('#/firewall');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', '防火墙规则作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="f-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
        <div id="f-edit-hint" class="banner warn" style="display:none;margin:12px 0 0">
          正在编辑 <b id="f-edit-name"></b>。保存是<b>原地更新</b>——规则按顺序求值，删除再新建会把它挪到最后。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="f-desc" placeholder="block bad bots" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="f-expr" class="mono" placeholder='(cf.client.bot) or (ip.geoip.country eq "CN")' /></div>
          <div style="flex:0 0 170px"><label>动作</label>
            <select id="f-action">${FIREWALL_ACTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div style="flex:0"><button class="btn primary" id="f-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="f-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="f-out">${loadingState()}</div>
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">速率限制规则</h2>
          <span class="dim" style="margin-left:auto">按来源 IP（ip.src）计数</span>
        </div>
        <p class="hint">基于 Rulesets <code>http_ratelimit</code> phase：在<b>周期</b>内超过<b>阈值</b>次后执行动作，并持续<b>缓解时间</b>。免费套餐通常仅支持 10 秒周期与 1 条规则，其余组合由上游按套餐校验。</p>
        <div id="rl-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="rl-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序。
        </div>
        <div class="inline-form" style="margin:14px 0">
          <div><label>规则描述</label><input id="rl-desc" placeholder="登录接口限流" /></div>
          <div style="flex:2"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="rl-expr" class="mono" placeholder='(http.request.uri.path eq "/login")' /></div>
          <div style="flex:0 0 150px"><label>动作</label>
            <select id="rl-action">${RATE_LIMIT_ACTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div style="flex:0 0 120px"><label>阈值（次）</label><input id="rl-req" type="number" min="1" max="1000000" step="1" value="100" /></div>
          <div style="flex:0 0 130px"><label>周期</label>
            <select id="rl-period">${RATE_LIMIT_PERIODS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
          <div style="flex:0 0 130px"><label>缓解时间（秒）</label><input id="rl-mit" type="number" min="10" max="86400" step="1" value="60" /></div>
          <div style="flex:0"><button class="btn primary" id="rl-add">添加规则</button></div>
          <div style="flex:0"><button class="btn" id="rl-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="rl-out">${loadingState()}</div>
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin:0">WAF 托管规则集</h2>
          <span class="dim" style="margin-left:auto">Rulesets phase http_request_firewall_managed · execute 规则</span>
        </div>
        <p class="hint">把账户级托管规则集（如 Cloudflare Managed Ruleset / OWASP Core Ruleset）以 <code>execute</code> 规则部署到当前域名。托管规则内容由 Cloudflare 维护，这里控制部署哪套、匹配表达式与启停；<b>部署后对匹配流量立即生效</b>。</p>
        <div id="mg-edit-hint" class="banner warn" style="display:none;margin:0 0 10px">
          正在编辑 <b id="mg-edit-name"></b>。保存是<b>原地更新</b>——不会改变规则顺序，托管规则集的其余参数（版本/覆盖项）原样保留。
        </div>
        <div id="mg-cat-hint" class="hint" style="margin:0 0 10px"></div>
        <div class="inline-form" style="margin:14px 0">
          <div style="flex:1.6"><label>托管规则集</label>
            <select id="mg-ruleset"><option value="">加载中…</option></select></div>
          <div style="flex:1.8"><label>表达式（Cloudflare Rules 语法）</label>
            <input id="mg-expr" class="mono" placeholder="true" value="true" /></div>
          <div><label>描述</label><input id="mg-desc" placeholder="部署 Cloudflare Managed Ruleset" /></div>
          <div style="flex:0"><button class="btn primary" id="mg-deploy">部署规则</button></div>
          <div style="flex:0"><button class="btn" id="mg-cancel" style="display:none">取消编辑</button></div>
        </div>
        <div id="mg-out">${loadingState()}</div>
      </div>`, ctx.e);
    const rules = mountFirewallRules();
    const rl = mountRateLimitRules();
    const mg = mountManagedRulesets();
    const reloadAll = () => {
      rules.reset();
      rl.reset();
      mg.reset();
      rules.load();
      rl.load();
      mg.load();
    };
    document.getElementById('f-zone').onchange = reloadAll;
    await Promise.all([rules.load(), rl.load(), mg.load()]);
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="firewall"'), ctx.e);
    bindRetry('#/firewall');
  }
}

export { viewFirewall };
