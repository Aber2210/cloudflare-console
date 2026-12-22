/* Cloudflare Console — 视图：SSL / Zone 设置 / 防火墙
 * 从 app.js 拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 * 两者都是"按域名改配置"的同一类页面（同一个域名下拉、同样的 load 结构）。
 */
'use strict';
import {
  state, esc, toast, cf, pickAccount, confirmDanger, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
  applyWriteGuards,
} from '../core.js';
import {
  layout, setView, bindRetry,
} from '../shell.js';

// ==================== 视图：SSL / Zone 设置 ====================
const SSL_MODES = { off: 'Off（不加密）', flexible: 'Flexible（仅回源 HTTP）', full: 'Full', strict: 'Full (strict)' };
const MIN_TLS_VERSIONS = [
  ['1.0', 'TLS 1.0（兼容最旧客户端，最弱）'],
  ['1.1', 'TLS 1.1'],
  ['1.2', 'TLS 1.2（推荐）'],
  ['1.3', 'TLS 1.3（仅允许 1.3）'],
];
const TLS_1_3_MODES = [
  ['on', '开启（1-RTT）'],
  ['zrt', '开启 + 0-RTT（Zero Round Trip）'],
  ['off', '关闭'],
];
const TOGGLE_SETTINGS = [
  ['always_use_https', '始终使用 HTTPS', '将所有 HTTP 请求重定向到 HTTPS'],
  ['automatic_https_rewrites', '自动 HTTPS 重写', '把页面内的 http:// 资源改写为 https://'],
  ['opportunistic_encryption', '机会性加密（OE）', '自动为支持 HTTPS 的源站链接启用加密（需源站支持）'],
  ['development_mode', '开发模式', '临时绕过缓存，便于调试（3 小时后自动关闭）'],
  ['browser_check', '浏览器完整性检查', '拦截常见恶意/异常浏览器特征（部分正常客户端可能被质询）'],
  ['email_obfuscation', 'Email 地址混淆', '隐藏页面中的邮箱地址，防止被爬虫抓取'],
  ['hotlink_protection', '防盗链（Hotlink Protection）', '阻止其它站点直接引用本站图片'],
  ['brotli', 'Brotli 压缩', '对支持 Brotli 的客户端使用更优压缩'],
  ['http3', 'HTTP/3（QUIC）', '对支持的客户端启用 HTTP/3'],
  ['websockets', 'WebSocket', '允许 WebSocket 连接'],
  ['ipv6', 'IPv6 兼容', '接受 IPv6 客户端连接'],
  ['rocket_loader', 'Rocket Loader', '异步加载 JavaScript；可能影响依赖执行顺序的页面，套餐不可用时只读'],
  ['webp', 'WebP 图片交付', '对支持的客户端自动交付 WebP（受套餐限制）'],
];
const SELECT_SETTINGS = [
  ['cache_level', '缓存级别', '规则未命中/未覆盖时生效；Cache Rules 优先级更高', [
    ['bypass', 'Bypass（不缓存）'], ['basic', 'Basic'], ['simplified', 'Simplified（忽略查询串）'],
    ['aggressive', 'Aggressive（缓存全部静态资源）'], ['cache_everything', 'Cache Everything（含 HTML）'],
  ]],
  ['polish', '图片优化（Polish）', '压缩图片减小体积；受套餐/区域限制，不可编辑时只读', [
    ['off', '关闭'], ['lossless', '无损（lossless）'], ['lossy', '有损（lossy）'],
  ]],
];
const NUMERIC_SETTINGS = [
  ['browser_cache_ttl', '浏览器缓存 TTL（秒）', '浏览器端缓存时长；0 表示遵循源站响应头（上游按套餐校验档位）', 0, 31536000],
  ['challenge_ttl', '质询放行时长（秒）', '通过一次质询后免再次质询的时长（300–31536000 秒）', 300, 31536000],
];
const SECURITY_LEVELS = { off: '关闭', essentially_off: '基本关闭', low: '低', medium: '中', high: '高', under_attack: "I'm Under Attack" };

async function viewTls(ctx) {
  layout('#/tls', loadingState());
  try {
    const { zones, truncated, missing } = await loadZonePicker(state.accountId, state.zoneId, ctx.signal);
    if (missing) {
      setView(zoneMissingBox('data-retry="tls"'), ctx.e);
      bindRetry('#/tls');
      return;
    }
    if (!zones.length) {
      setView(emptyState('该账户下没有域名', 'SSL 与安全设置作用于具体域名。'), ctx.e);
      return;
    }
    const sel = zones.some((z) => z.id === state.zoneId) ? state.zoneId : zones[0].id;

    setView(`
      <div class="card">
        <div class="toolbar">
          <label style="margin:0">目标域名</label>
          <select id="s-zone" style="max-width:260px">${zones.map((z) =>
            `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select>
        </div>
        ${zonePickerHint(truncated)}
        <div id="s-body">${loadingState()}</div>
      </div>`, ctx.e);

    const load = async () => {
      const zid = document.getElementById('s-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      const body = document.getElementById('s-body');
      body.innerHTML = loadingState();
      try {
        const r = await cf('GET', `/zones/${zid}/settings`);
        const map = {};
        const editable = {};
        (r.result || []).forEach((s) => {
          map[s.id] = s.value;
          editable[s.id] = s.editable !== false; // 缺省视为可编辑；明确 false 时按只读处理（套餐限制）
        });
        const ro = (id) => (editable[id] === false ? 'disabled' : '');
        const notEditable = (id) => (editable[id] === false ? '（当前套餐不可编辑）' : '');
        const hstsCfg = (map.security_header && typeof map.security_header === 'object'
          && map.security_header.strict_transport_security) || {};
        const hstsOn = hstsCfg.enabled === true;
        const hstsAge = Number.isFinite(Number(hstsCfg.max_age)) ? Number(hstsCfg.max_age) : 0;

        body.innerHTML = `
          <div class="setting-row">
            <div><div class="setting-name">SSL/TLS 加密模式</div>
              <div class="hint">当前：<b>${esc(map.ssl || '-')}</b></div></div>
            <select id="set-ssl" style="max-width:240px">${Object.entries(SSL_MODES).map(([k, v]) =>
              `<option value="${k}" ${k === map.ssl ? 'selected' : ''}>${v}</option>`).join('')}</select>
            <button class="btn" data-set="ssl" data-val-el="set-ssl">应用</button>
          </div>
          <div class="setting-row">
            <div><div class="setting-name">安全级别</div>
              <div class="hint">越高越严格，可能误伤正常流量</div></div>
            <select id="set-seclv" style="max-width:240px">${Object.entries(SECURITY_LEVELS).map(([k, v]) =>
              `<option value="${k}" ${k === map.security_level ? 'selected' : ''}>${v}</option>`).join('')}</select>
            <button class="btn" data-set="security_level" data-val-el="set-seclv">应用</button>
          </div>
          <div class="setting-row">
            <div><div class="setting-name">最低 TLS 版本</div>
              <div class="hint">低于该版本的客户端连接会被拒绝${notEditable('min_tls_version')}</div></div>
            <select id="set-mintls" style="max-width:240px" ${ro('min_tls_version')}>${MIN_TLS_VERSIONS.map(([k, l]) =>
              `<option value="${k}" ${k === String(map.min_tls_version ?? '1.2') ? 'selected' : ''}>${l}</option>`).join('')}</select>
            <button class="btn" data-set="min_tls_version" data-val-el="set-mintls" ${ro('min_tls_version')}>应用</button>
          </div>
          <div class="setting-row">
            <div><div class="setting-name">TLS 1.3</div>
              <div class="hint">0-RTT（zrt）降低握手延迟，但存在重放风险${notEditable('tls_1_3')}</div></div>
            <select id="set-tls13" style="max-width:240px" ${ro('tls_1_3')}>${TLS_1_3_MODES.map(([k, l]) =>
              `<option value="${k}" ${k === String(map.tls_1_3 ?? 'on') ? 'selected' : ''}>${l}</option>`).join('')}</select>
            <button class="btn" data-set="tls_1_3" data-val-el="set-tls13" ${ro('tls_1_3')}>应用</button>
          </div>
          ${SELECT_SETTINGS.map(([id, name, desc, opts]) => `
          <div class="setting-row">
            <div><div class="setting-name">${esc(name)}</div><div class="hint">${esc(desc)}${notEditable(id)}</div></div>
            <select id="set-${id.replace(/_/g, '-')}" style="max-width:280px" ${ro(id)}>${opts.map(([k, l]) =>
              `<option value="${k}" ${k === String(map[id] ?? opts[0][0]) ? 'selected' : ''}>${l}</option>`).join('')}</select>
            <button class="btn" data-set="${id}" data-val-el="set-${id.replace(/_/g, '-')}" ${ro(id)}>应用</button>
          </div>`).join('')}
          ${TOGGLE_SETTINGS.map(([id, name, desc]) => {
            const on = map[id] === 'on';
            return `<div class="setting-row">
              <div><div class="setting-name">${esc(name)}</div><div class="hint">${esc(desc)}${notEditable(id)}</div></div>
              <span class="badge ${on ? 'ok' : ''}">${on ? '已开启' : '已关闭'}</span>
              <button class="btn" data-toggle="${id}" data-on="${on}" ${ro(id)}>${on ? '关闭' : '开启'}</button>
            </div>`;
          }).join('')}
          ${NUMERIC_SETTINGS.map(([id, name, desc, min, max]) => `
          <div class="setting-row">
            <div><div class="setting-name">${esc(name)}</div><div class="hint">${esc(desc)}${notEditable(id)}</div></div>
            <input id="set-${id.replace(/_/g, '-')}" type="number" min="${min}" max="${max}" step="1"
              value="${esc(String(map[id] ?? min))}" style="max-width:180px" ${ro(id)} />
            <button class="btn" data-num="${id}" data-num-el="set-${id.replace(/_/g, '-')}"
              data-min="${min}" data-max="${max}" ${ro(id)}>应用</button>
          </div>`).join('')}
          <div class="setting-row" style="display:block">
            <div><div class="setting-name">HSTS（Strict-Transport-Security）</div>
              <div class="hint">启用后浏览器会在 max_age 秒内强制用 HTTPS 访问该域名；preload 会写入浏览器内置列表且撤销很慢，请确认全站与子域都支持 HTTPS 再开启。${notEditable('security_header')}</div></div>
            <div class="inline-form" style="margin:10px 0 0;flex-wrap:wrap">
              <label style="flex:0 0 auto;display:flex;align-items:center;gap:6px">
                <input type="checkbox" id="hsts-enabled" ${hstsOn ? 'checked' : ''} ${ro('security_header')} style="width:auto" /> 启用</label>
              <label style="flex:0 0 auto;display:flex;align-items:center;gap:6px">
                <input type="checkbox" id="hsts-sub" ${hstsCfg.include_subdomains === true ? 'checked' : ''} ${ro('security_header')} style="width:auto" /> 包含子域名</label>
              <label style="flex:0 0 auto;display:flex;align-items:center;gap:6px">
                <input type="checkbox" id="hsts-preload" ${hstsCfg.preload === true ? 'checked' : ''} ${ro('security_header')} style="width:auto" /> preload</label>
              <label style="flex:0 0 auto;display:flex;align-items:center;gap:6px">
                <input type="checkbox" id="hsts-nosniff" ${hstsCfg.nosniff === true ? 'checked' : ''} ${ro('security_header')} style="width:auto" /> nosniff</label>
              <div style="flex:0 0 180px"><label>max_age（秒）</label>
                <input id="hsts-age" type="number" min="0" step="1" value="${esc(String(hstsAge))}" ${ro('security_header')} /></div>
              <div style="flex:0"><button class="btn primary" id="set-hsts-save" ${ro('security_header')}>保存 HSTS</button></div>
            </div>
            <div id="hsts-msg" style="margin-top:8px"></div>
          </div>`;
        applyWriteGuards(body);

        body.querySelectorAll('[data-set]').forEach((b) => b.onclick = async () => {
          const key = b.dataset.set;
          const val = document.getElementById(b.dataset.valEl).value;
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/settings/${key}`, { value: val });
            toast(`${key} 已更新为 ${val}`);
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
        body.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
          const key = b.dataset.toggle;
          const next = b.dataset.on === 'true' ? 'off' : 'on';
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/settings/${key}`, { value: next });
            toast(`${key} → ${next}`);
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
        body.querySelectorAll('[data-num]').forEach((b) => b.onclick = async () => {
          const key = b.dataset.num;
          const raw = String(document.getElementById(b.dataset.numEl).value || '').trim();
          const min = Number(b.dataset.min);
          const max = Number(b.dataset.max);
          if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
            return toast(`${key} 需为 ${min}–${max} 的整数`, true);
          }
          b.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/settings/${key}`, { value: Number(raw) });
            toast(`${key} 已更新为 ${raw}`);
            load();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });
        const hstsSave = document.getElementById('set-hsts-save');
        if (hstsSave) hstsSave.onclick = async () => {
          const msg = document.getElementById('hsts-msg');
          if (msg) msg.innerHTML = '';
          const ageText = String(document.getElementById('hsts-age').value || '').trim();
          if (!/^\d+$/.test(ageText) || !Number.isSafeInteger(Number(ageText))) {
            toast('max_age 必须是非负整数（秒）', true);
            return;
          }
          const value = {
            strict_transport_security: {
              enabled: document.getElementById('hsts-enabled').checked,
              max_age: Number(ageText),
              include_subdomains: document.getElementById('hsts-sub').checked,
              preload: document.getElementById('hsts-preload').checked,
              nosniff: document.getElementById('hsts-nosniff').checked,
            },
          };
          hstsSave.disabled = true;
          try {
            await cf('PATCH', `/zones/${zid}/settings/security_header`, { value });
            toast('HSTS 已更新');
            load();
          } catch (e) {
            if (msg) msg.innerHTML = errorBox(e);
            hstsSave.disabled = false;
          }
        };
      } catch (e) {
        body.innerHTML = errorBox(e);
      }
    };
    document.getElementById('s-zone').onchange = load;
    await load();
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="tls"'), ctx.e);
    bindRetry('#/tls');
  }
}
// ==================== 视图：防火墙（Rulesets） ====================
const FIREWALL_ACTIONS = [
  ['block', '阻止 (block)'],
  ['managed_challenge', '托管质询'],
  ['js_challenge', 'JS 质询'],
  ['interactive_challenge', '交互式质询'],
  ['skip', '跳过 (skip)'],
];
// 速率限制（Rulesets http_ratelimit phase）：免费套餐常用 10 秒周期与 1 条规则，其余由上游按套餐校验
const RATE_LIMIT_ACTIONS = [
  ['block', '阻止 (block)'],
  ['managed_challenge', '托管质询'],
  ['js_challenge', 'JS 质询'],
];
const RATE_LIMIT_PERIODS = [
  [10, '10 秒'],
  [60, '1 分钟'],
  [120, '2 分钟'],
  [600, '10 分钟'],
  [3600, '1 小时'],
];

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

    let rulesetId = null;
    let editing = null;          // 正在编辑的规则；null = 新建
    let rulesById = new Map();

    const load = async () => {
      const zid = document.getElementById('f-zone').value;
      state.zoneId = zid; localStorage.setItem('cf_zone', zid);
      const out = document.getElementById('f-out');
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          const r = await cf('GET', `/zones/${zid}/rulesets/phases/http_request_firewall_custom/entrypoint`);
          ruleset = r.result;
        } catch (e) {
          if (e.status !== 404) throw e; // 没有自定义规则集属正常情况
        }
        const rules = (ruleset && ruleset.rules) || [];
        rulesetId = ruleset ? ruleset.id : null;
        rulesById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>动作</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:420px">${esc(r.expression || '-')}</td>
            <td><span class="badge ${r.action === 'block' ? 'no' : 'info'}">${esc(r.action)}</span></td>
            <td class="col-actions">
              <button class="btn small" data-fw-edit="${esc(r.id)}">编辑</button>
              <button class="btn small danger" data-fw-del="${esc(r.id)}" data-fw-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`).join('')}</tbody></table>
          <p class="hint">规则按顺序求值，命中即停止。免费版最多 5 条自定义规则。</p></div>`
          : emptyState('暂无自定义防火墙规则', '使用上方表单添加第一条规则，例如拦截已知恶意爬虫。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-fw-edit]').forEach((b) => b.onclick = () => {
          const r = rulesById.get(b.dataset.fwEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          editing = r;
          document.getElementById('f-desc').value = r.description || '';
          document.getElementById('f-expr').value = r.expression || '';
          document.getElementById('f-action').value = r.action || 'block';
          document.getElementById('f-edit-name').textContent = r.description || r.id;
          document.getElementById('f-edit-hint').style.display = '';
          document.getElementById('f-add').textContent = '保存修改';
          document.getElementById('f-cancel').style.display = '';
          document.getElementById('f-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-fw-del]').forEach((b) => b.onclick = async () => {
          const ok = await confirmDanger({
            title: '删除防火墙规则',
            message: `删除规则 <b>${esc(b.dataset.fwDesc)}</b>？该规则立即停止生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${rulesetId}/rules/${b.dataset.fwDel}`);
            toast('规则已删除'); load();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    const resetForm = () => {
      editing = null;
      document.getElementById('f-edit-hint').style.display = 'none';
      document.getElementById('f-add').textContent = '添加规则';
      document.getElementById('f-cancel').style.display = 'none';
      document.getElementById('f-desc').value = '';
      document.getElementById('f-expr').value = '';
    };
    document.getElementById('f-cancel').onclick = resetForm;

    // ---- 速率限制规则（http_ratelimit phase）----
    let rlRulesetId = null;
    let rlEditing = null;
    let rlById = new Map();

    const rlPayload = (r) => {
      const lim = r.ratelimit || {};
      return {
        action: r.action,
        expression: r.expression,
        description: r.description || '',
        enabled: r.enabled !== false,
        ratelimit: {
          characteristics: Array.isArray(lim.characteristics) && lim.characteristics.length
            ? [...lim.characteristics] : ['ip.src'],
          period: lim.period,
          requests_per_period: lim.requests_per_period,
          mitigation_timeout: lim.mitigation_timeout,
        },
      };
    };

    const resetRlForm = () => {
      rlEditing = null;
      document.getElementById('rl-edit-hint').style.display = 'none';
      document.getElementById('rl-add').textContent = '添加规则';
      document.getElementById('rl-cancel').style.display = 'none';
      document.getElementById('rl-desc').value = '';
      document.getElementById('rl-expr').value = '';
      document.getElementById('rl-action').value = 'block';
      document.getElementById('rl-req').value = '100';
      document.getElementById('rl-period').value = '10';
      document.getElementById('rl-mit').value = '60';
    };

    const loadRl = async () => {
      const zid = document.getElementById('f-zone').value;
      const out = document.getElementById('rl-out');
      if (!out) return;
      out.innerHTML = loadingState();
      try {
        let ruleset = null;
        try {
          const r = await cf('GET', `/zones/${zid}/rulesets/phases/http_ratelimit/entrypoint`);
          ruleset = r.result;
        } catch (e) {
          if (e.status !== 404) throw e; // 尚未创建限流规则集属正常情况
        }
        const rules = (ruleset && ruleset.rules) || [];
        rlRulesetId = ruleset ? ruleset.id : null;
        rlById = new Map(rules.map((r) => [r.id, r]));

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>表达式</th><th>动作</th><th>阈值</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => {
            const lim = r.ratelimit || {};
            const on = r.enabled !== false;
            return `<tr>
            <td>${esc(r.description || '-')}</td>
            <td class="mono" style="max-width:340px">${esc(r.expression || '-')}</td>
            <td><span class="badge ${r.action === 'block' ? 'no' : 'info'}">${esc(r.action)}</span></td>
            <td class="mono">${esc(String(lim.requests_per_period ?? '-'))} 次 / ${esc(String(lim.period ?? '-'))} 秒<br><span class="dim">缓解 ${esc(String(lim.mitigation_timeout ?? '-'))} 秒</span></td>
            <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
            <td class="col-actions">
              <button class="btn small" data-rl-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-rl-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
              <button class="btn small danger" data-rl-del="${esc(r.id)}" data-rl-desc="${esc(r.description || r.id)}">删除</button>
            </td>
          </tr>`;
          }).join('')}</tbody></table>
          <p class="hint">计数特征：ip.src；规则按顺序求值。免费版最多 1 条、周期 10 秒。</p></div>`
          : emptyState('暂无速率限制规则', '使用上方表单添加第一条规则，例如限制单个 IP 对 /login 的请求频率。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-rl-edit]').forEach((b) => b.onclick = () => {
          const r = rlById.get(b.dataset.rlEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          const lim = r.ratelimit || {};
          rlEditing = r;
          document.getElementById('rl-desc').value = r.description || '';
          document.getElementById('rl-expr').value = r.expression || '';
          document.getElementById('rl-action').value = r.action || 'block';
          document.getElementById('rl-req').value = String(lim.requests_per_period ?? 100);
          document.getElementById('rl-period').value = String(lim.period ?? 10);
          document.getElementById('rl-mit').value = String(lim.mitigation_timeout ?? 60);
          document.getElementById('rl-edit-name').textContent = r.description || r.id;
          document.getElementById('rl-edit-hint').style.display = '';
          document.getElementById('rl-add').textContent = '保存修改';
          document.getElementById('rl-cancel').style.display = '';
        });

        out.querySelectorAll('[data-rl-toggle]').forEach((b) => b.onclick = async () => {
          const r = rlById.get(b.dataset.rlToggle);
          if (!r || !rlRulesetId) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            const next = !(r.enabled !== false);
            await cf('PATCH', `/zones/${zid}/rulesets/${rlRulesetId}/rules/${encodeURIComponent(r.id)}`, {
              ...rlPayload(r), enabled: next,
            });
            toast(next ? '已启用速率限制规则' : '已停用速率限制规则');
            loadRl();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        out.querySelectorAll('[data-rl-del]').forEach((b) => b.onclick = async () => {
          if (!rlRulesetId) return;
          const ok = await confirmDanger({
            title: '删除速率限制规则',
            message: `删除规则 <b>${esc(b.dataset.rlDesc)}</b>？删除后该限流立即停止生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${rlRulesetId}/rules/${encodeURIComponent(b.dataset.rlDel)}`);
            toast('速率限制规则已删除');
            if (rlEditing && rlEditing.id === b.dataset.rlDel) resetRlForm();
            loadRl();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    document.getElementById('rl-cancel').onclick = resetRlForm;
    document.getElementById('rl-add').onclick = async () => {
      const zid = document.getElementById('f-zone').value;
      const expression = document.getElementById('rl-expr').value.trim();
      const action = document.getElementById('rl-action').value;
      const description = document.getElementById('rl-desc').value.trim();
      const reqText = String(document.getElementById('rl-req').value || '').trim();
      const period = Number(document.getElementById('rl-period').value);
      const mitText = String(document.getElementById('rl-mit').value || '').trim();
      if (!expression) return toast('请填写规则表达式（例如 true 或 (http.request.uri.path eq "/login")）', true);
      if (!/^\d+$/.test(reqText) || Number(reqText) < 1 || Number(reqText) > 1000000) {
        return toast('阈值（requests_per_period）必须是 1–1000000 的整数', true);
      }
      if (!RATE_LIMIT_PERIODS.some(([v]) => v === period)) return toast('周期不在支持列表', true);
      if (!/^\d+$/.test(mitText) || Number(mitText) < 10 || Number(mitText) > 86400) {
        return toast('缓解时间（mitigation_timeout）必须是 10–86400 秒的整数', true);
      }
      const payload = {
        action, expression, description, enabled: true,
        ratelimit: {
          characteristics: ['ip.src'],
          period,
          requests_per_period: Number(reqText),
          mitigation_timeout: Number(mitText),
        },
      };
      const btn = document.getElementById('rl-add');
      btn.disabled = true;
      try {
        if (rlEditing) {
          await cf('PATCH', `/zones/${zid}/rulesets/${rlRulesetId}/rules/${encodeURIComponent(rlEditing.id)}`, {
            ...payload, enabled: rlEditing.enabled !== false,
          });
          toast('速率限制规则已更新');
          resetRlForm();
          loadRl();
          return;
        }
        if (rlRulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${rlRulesetId}/rules`, payload);
        } else {
          // 该 zone 尚无速率限制规则集：创建入口规则集并带上首条规则
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'Rate limiting rules',
            kind: 'zone',
            phase: 'http_ratelimit',
            rules: [payload],
          });
        }
        toast('速率限制规则已添加');
        loadRl();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };

    // ---- WAF 托管规则集（http_request_firewall_managed）：账户目录 + zone 入口 execute 规则 ----
    let mgCatalog = [];
    let mgRulesetId = null;
    let mgEditing = null;
    let mgById = new Map();

    const resetMgForm = () => {
      mgEditing = null;
      const hint = document.getElementById('mg-edit-hint');
      if (hint) hint.style.display = 'none';
      const add = document.getElementById('mg-deploy');
      if (add) add.textContent = '部署规则';
      const cancel = document.getElementById('mg-cancel');
      if (cancel) cancel.style.display = 'none';
      const sel = document.getElementById('mg-ruleset');
      if (sel) {
        sel.disabled = false;
        if (mgCatalog.length) sel.value = mgCatalog[0].id;
      }
      const expr = document.getElementById('mg-expr');
      if (expr) expr.value = 'true';
      const desc = document.getElementById('mg-desc');
      if (desc) desc.value = '';
    };

    const loadManaged = async () => {
      const zid = document.getElementById('f-zone').value;
      const out = document.getElementById('mg-out');
      const sel = document.getElementById('mg-ruleset');
      const catHint = document.getElementById('mg-cat-hint');
      if (!out || !sel) return;
      out.innerHTML = loadingState();
      try {
        const acc = pickAccount();
        const cfAcc = acc && acc.cfAccountId;
        const [catRes, epRes] = await Promise.all([
          cfAcc ? cf('GET', `/accounts/${cfAcc}/rulesets`).catch((e) => ({ __err: e }))
            : Promise.resolve({ __err: new Error('尚未绑定 Cloudflare 账户 ID') }),
          cf('GET', `/zones/${zid}/rulesets/phases/http_request_firewall_managed/entrypoint`).catch((e) => {
            if (e.status === 404) return null; // 尚未部署托管规则集
            throw e;
          }),
        ]);
        let catalogErr = null;
        if (catRes && catRes.__err) {
          catalogErr = catRes.__err;
          mgCatalog = [];
        } else {
          mgCatalog = ((catRes && catRes.result) || []).filter((rs) =>
            rs && (rs.kind === 'managed' || rs.phase === 'http_request_firewall_managed'));
        }
        const prior = sel.value;
        sel.innerHTML = mgCatalog.length
          ? mgCatalog.map((rs) => `<option value="${esc(rs.id)}">${esc(rs.name || rs.id)}</option>`).join('')
          : '<option value="">（未发现可用托管规则集）</option>';
        if (mgEditing) {
          const curId = (mgEditing.action_parameters && mgEditing.action_parameters.id) || '';
          if (curId && !mgCatalog.some((rs) => rs.id === curId)) {
            const o = document.createElement('option');
            o.value = curId;
            o.textContent = `${curId}（当前已部署）`;
            sel.appendChild(o);
          }
          if (curId) sel.value = curId;
          sel.disabled = true;
        } else {
          sel.disabled = false;
          if (prior && Array.from(sel.options).some((o) => o.value === prior)) sel.value = prior;
          else if (mgCatalog.length) sel.value = mgCatalog[0].id;
        }
        if (catHint) {
          catHint.textContent = catalogErr
            ? `无法读取账户托管规则集列表：${catalogErr.message}（仍可查看、启停或移除已部署规则）`
            : `已发现 ${mgCatalog.length} 个托管规则集${cfAcc ? `（账户 ${cfAcc}）` : ''}`;
        }

        const ruleset = epRes ? epRes.result : null;
        const rules = (ruleset && Array.isArray(ruleset.rules)) ? ruleset.rules : [];
        mgRulesetId = ruleset ? ruleset.id : null;
        mgById = new Map(rules.map((r) => [r.id, r]));
        const nameOf = (id) => {
          const hit = mgCatalog.find((rs) => rs.id === id);
          return hit ? (hit.name || id) : (id || '-');
        };

        out.innerHTML = rules.length ? `<div class="table-wrap"><table>
          <thead><tr><th>描述</th><th>托管规则集</th><th>表达式</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody>${rules.map((r) => {
            const on = r.enabled !== false;
            const mid = (r.action_parameters && r.action_parameters.id) || '';
            return `<tr>
            <td>${esc(r.description || '-')}</td>
            <td><span title="${esc(mid)}">${esc(nameOf(mid))}</span></td>
            <td class="mono" style="max-width:360px">${esc(r.expression || '-')}</td>
            <td><span class="badge ${on ? 'ok' : ''}">${on ? '已启用' : '已停用'}</span></td>
            <td class="col-actions">
              <button class="btn small" data-mg-edit="${esc(r.id)}">编辑</button>
              <button class="btn small" data-mg-toggle="${esc(r.id)}" data-on="${on}">${on ? '停用' : '启用'}</button>
              <button class="btn small danger" data-mg-del="${esc(r.id)}" data-mg-desc="${esc(r.description || r.id)}">移除</button>
            </td>
          </tr>`;
          }).join('')}</tbody></table>
          <p class="hint">execute 规则按顺序求值；同一托管规则集可以部署多条，移除规则立即停止生效。</p></div>`
          : emptyState('尚未部署托管规则集', '使用上方表单选择账户托管规则集并部署第一条 execute 规则。');
        applyWriteGuards(out);

        out.querySelectorAll('[data-mg-edit]').forEach((b) => b.onclick = () => {
          const r = mgById.get(b.dataset.mgEdit);
          if (!r) return toast('规则已变化，请刷新后重试', true);
          const mid = (r.action_parameters && r.action_parameters.id) || '';
          mgEditing = r;
          if (mid) {
            if (!Array.from(sel.options).some((o) => o.value === mid)) {
              const o = document.createElement('option');
              o.value = mid;
              o.textContent = `${mid}（当前已部署）`;
              sel.appendChild(o);
            }
            sel.value = mid;
          }
          sel.disabled = true;
          document.getElementById('mg-expr').value = r.expression || 'true';
          document.getElementById('mg-desc').value = r.description || '';
          document.getElementById('mg-edit-name').textContent = r.description || r.id;
          document.getElementById('mg-edit-hint').style.display = '';
          document.getElementById('mg-deploy').textContent = '保存修改';
          document.getElementById('mg-cancel').style.display = '';
          document.getElementById('mg-expr').scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        out.querySelectorAll('[data-mg-toggle]').forEach((b) => b.onclick = async () => {
          const r = mgById.get(b.dataset.mgToggle);
          if (!r || !mgRulesetId) return toast('规则已变化，请刷新后重试', true);
          b.disabled = true;
          try {
            const next = !(r.enabled !== false);
            await cf('PATCH', `/zones/${zid}/rulesets/${mgRulesetId}/rules/${encodeURIComponent(r.id)}`, {
              action: r.action || 'execute',
              action_parameters: r.action_parameters || {},
              expression: r.expression || '',
              description: r.description || '',
              enabled: next,
            });
            toast(next ? '已启用托管规则集规则' : '已停用托管规则集规则');
            loadManaged();
          } catch (e) { toast(e.message, true); b.disabled = false; }
        });

        out.querySelectorAll('[data-mg-del]').forEach((b) => b.onclick = async () => {
          if (!mgRulesetId) return;
          const ok = await confirmDanger({
            title: '移除托管规则集规则',
            message: `从当前域名移除 <b>${esc(b.dataset.mgDesc)}</b>？移除后该托管规则集不再对匹配流量生效。`,
          });
          if (!ok) return;
          try {
            await cf('DELETE', `/zones/${zid}/rulesets/${mgRulesetId}/rules/${encodeURIComponent(b.dataset.mgDel)}`);
            toast('托管规则集规则已移除');
            if (mgEditing && mgEditing.id === b.dataset.mgDel) resetMgForm();
            loadManaged();
          } catch (e) { toast(e.message, true); }
        });
      } catch (e) {
        out.innerHTML = errorBox(e);
      }
    };

    document.getElementById('mg-cancel').onclick = () => {
      resetMgForm();
      loadManaged();
    };
    document.getElementById('mg-deploy').onclick = async () => {
      const zid = document.getElementById('f-zone').value;
      const managedId = String(document.getElementById('mg-ruleset').value || '').trim();
      const expression = document.getElementById('mg-expr').value.trim();
      const description = document.getElementById('mg-desc').value.trim();
      if (!/^[a-f0-9]{32}$/i.test(managedId)) {
        return toast('请选择有效的托管规则集（规则集 ID 应为 32 位十六进制）', true);
      }
      if (!expression) return toast('请填写规则表达式（例如 true 或 (http.request.uri.path contains "/admin")）', true);
      const btn = document.getElementById('mg-deploy');
      btn.disabled = true;
      try {
        if (mgEditing) {
          const origAp = mgEditing.action_parameters || {};
          await cf('PATCH', `/zones/${zid}/rulesets/${mgRulesetId}/rules/${encodeURIComponent(mgEditing.id)}`, {
            action: mgEditing.action || 'execute',
            action_parameters: { ...origAp, id: managedId },
            expression,
            description,
            enabled: mgEditing.enabled !== false,
          });
          toast('托管规则集规则已更新');
          resetMgForm();
          loadManaged();
          return;
        }
        const rule = {
          action: 'execute',
          action_parameters: { id: managedId, version: 'latest' },
          expression,
          description,
          enabled: true,
        };
        if (mgRulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${mgRulesetId}/rules`, rule);
        } else {
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'WAF managed rules',
            kind: 'zone',
            phase: 'http_request_firewall_managed',
            rules: [rule],
          });
        }
        toast('托管规则集规则已部署');
        loadManaged();
      } catch (e) { toast(e.message, true); }
      finally { btn.disabled = false; }
    };

    const reloadAll = () => {
      resetForm();
      resetRlForm();
      resetMgForm();
      load();
      loadRl();
      loadManaged();
    };
    document.getElementById('f-zone').onchange = reloadAll;

    document.getElementById('f-add').onclick = async () => {
      const zid = document.getElementById('f-zone').value;
      const expression = document.getElementById('f-expr').value.trim();
      const action = document.getElementById('f-action').value;
      const description = document.getElementById('f-desc').value.trim();
      if (!expression) return toast('请填写规则表达式', true);
      try {
        if (editing) {
          // 原地更新：提交完整规则，enabled 沿用现状（编辑描述不该顺手启用一条停用规则）
          await cf('PATCH', `/zones/${zid}/rulesets/${rulesetId}/rules/${encodeURIComponent(editing.id)}`, {
            action, expression, description, enabled: editing.enabled !== false,
          });
          toast('规则已更新');
          resetForm();
          load();
          return;
        }
        if (rulesetId) {
          await cf('POST', `/zones/${zid}/rulesets/${rulesetId}/rules`, {
            action, expression, description, enabled: true,
          });
        } else {
          // 该 zone 尚无自定义规则集：创建入口规则集并带上首条规则
          await cf('POST', `/zones/${zid}/rulesets`, {
            name: 'Custom firewall rules',
            kind: 'zone',
            phase: 'http_request_firewall_custom',
            rules: [{ action, expression, description, enabled: true }],
          });
        }
        toast('规则已添加'); load();
      } catch (e) { toast(e.message, true); }
    };

    await Promise.all([load(), loadRl(), loadManaged()]);
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="firewall"'), ctx.e);
    bindRetry('#/firewall');
  }
}

export { viewTls, viewFirewall };
