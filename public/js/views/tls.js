/* Cloudflare Console — 视图：SSL / Zone 设置
 * 从 tls-firewall.js 按页面职责拆出（零构建，原生 ES Module）。依赖方向：core ← shell ← views ← app，不反向 import 入口。
 */
'use strict';
import {
  state, esc, toast, cf, loadZonePicker, zoneMissingBox, zonePickerHint, emptyState, loadingState, errorBox,
  applyWriteGuards,
} from '../core.js';
import { layout, setView, bindRetry } from '../shell.js';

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

export { viewTls };
