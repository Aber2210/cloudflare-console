/* Cloudflare Console — 基础组件与弹窗（空态/加载/错误框、焦点陷阱、确认/输入/范围/域名选择；从 core.js 拆出） */
'use strict';
import {
  esc, toast, api, cf, state, applyWriteGuards,
} from './core-base.js';

// ==================== 基础组件 ====================
function emptyState(title, desc, action = '') {
  return `<div class="empty-state">
    <div class="empty-icon">☁</div>
    <div class="empty-title">${esc(title)}</div>
    <div class="empty-desc">${esc(desc)}</div>
    ${action ? `<div style="margin-top:14px">${action}</div>` : ''}
  </div>`;
}

function loadingState(text = '加载中…') {
  return `<div class="loading"><span class="spinner"></span>${esc(text)}</div>`;
}

function errorBox(e, retryAttr = '') {
  const extra = retryAttr ? `<button class="btn small" ${retryAttr} style="margin-top:10px">重试</button>` : '';
  return `<div class="error-box"><strong>操作失败</strong><div>${esc(e.message || e)}</div>${extra}</div>`;
}

// ==================== 弹窗焦点陷阱 ====================
// R2-12：只有 role="dialog" + aria-modal 是不够的——键盘用户按 Tab 会走到遮罩**后面**的
// 页面上（屏幕阅读器看不见那些元素，焦点却在那里），等于把"模态"做成了摆设。
// 这里做最小实现：Tab / Shift+Tab 在弹窗内可聚焦元素之间循环，关闭时把焦点还给打开前的元素。
const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]), '
  + 'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusablesIn(root) {
  return [...root.querySelectorAll(FOCUSABLE_SEL)]
    .filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement);
}

/**
 * 给一个覆盖层装 Tab 循环。返回"卸载 + 归还焦点"的函数，调用方在 close 时执行。
 * 焦点可能已经被弹窗自己挪走（例如 input.focus()），所以打开前的元素由调用方在最开始记下。
 */
function trapFocus(overlay, returnTo = document.activeElement) {
  const onKey = (e) => {
    if (e.key !== 'Tab') return;
    const items = focusablesIn(overlay);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const inside = overlay.contains(active);
    if (e.shiftKey) {
      if (!inside || active === first) { e.preventDefault(); last.focus(); }
    } else if (!inside || active === last) {
      e.preventDefault();
      first.focus();
    }
  };
  overlay.addEventListener('keydown', onKey);
  return () => {
    overlay.removeEventListener('keydown', onKey);
    // 焦点归还：只在原元素还挂在文档上时做（页面可能已经整壳重绘）
    try {
      if (returnTo && returnTo.isConnected && typeof returnTo.focus === 'function') returnTo.focus();
    } catch { /* 忽略了：焦点归还失败不该影响关闭动作 */ }
  };
}

/**
 * 统一挂载弹窗：创建遮罩、挂载 DOM、记录触发元素、装焦点陷阱、绑定 Esc 与点击遮罩关闭。
 * 所有弹窗组件（确认/输入/选择/范围/域名/通用容器/选择 CF 账户）共用这一段——
 * 此前 7 份手写样板里，chooseCfAccount 就漏掉了焦点陷阱、Esc 与遮罩关闭。
 * onEscape 由调用方决定关闭值（confirmDanger 为 false，其余为 null）。
 */
function mountModal(html, onEscape = null) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = html;
  const returnTo = document.activeElement;
  document.body.appendChild(overlay);
  const releaseTrap = trapFocus(overlay, returnTo);
  applyWriteGuards(overlay);
  let closed = false;
  const onKey = (e) => { if (e.key === 'Escape' && onEscape) onEscape(); };
  const cleanup = () => {
    if (closed) return false;
    closed = true;
    overlay.remove();
    releaseTrap();
    document.removeEventListener('keydown', onKey);
    return true;
  };
  document.addEventListener('keydown', onKey);
  overlay.onclick = (e) => { if (e.target === overlay && onEscape) onEscape(); };
  return { overlay, cleanup };
}

/** 危险操作二次确认：可要求输入资源名，防止误点 */
function confirmDanger({ title, message, confirmLabel = '确认删除', requireText = null }) {
  return new Promise((resolve) => {
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">${esc(title)}</div>
      <div class="modal-body">${message}</div>
      ${requireText ? `<div class="modal-field">
        <label>请输入 <code>${esc(requireText)}</code> 以确认</label>
        <input id="modal-input" autocomplete="off" />
      </div>` : ''}
      <div class="modal-actions">
        <button class="btn" data-modal-cancel>取消</button>
        <button class="btn danger" data-modal-ok ${requireText ? 'disabled' : ''}>${esc(confirmLabel)}</button>
      </div>
    </div>`, () => close(false));
    function close(v) { if (cleanup()) resolve(v); }

    const input = overlay.querySelector('#modal-input');
    const okBtn = overlay.querySelector('[data-modal-ok]');
    if (input) {
      input.focus();
      input.oninput = () => { okBtn.disabled = input.value.trim() !== requireText; };
    } else {
      okBtn.focus();
    }
    overlay.querySelector('[data-modal-cancel]').onclick = () => close(false);
    okBtn.onclick = () => close(true);
  });
}

/** 单输入弹窗（用于重置密码等无法用 confirm 表达的操作） */
function askText({ title, label, type = 'text', confirmLabel = '确定', placeholder = '', value = '' }) {
  return new Promise((resolve) => {
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">${esc(title)}</div>
      <div class="modal-field">
        <label>${esc(label)}</label>
        <input id="ask-input" type="${esc(type)}" autocomplete="new-password" placeholder="${esc(placeholder)}" value="${esc(value)}" />
      </div>
      <div class="modal-actions">
        <button class="btn" data-ask-cancel>取消</button>
        <button class="btn primary" data-ask-ok>${esc(confirmLabel)}</button>
      </div>
    </div>`, () => close(null));
    function close(v) {
      if (!cleanup()) return;
      document.removeEventListener('keydown', onKey);
      resolve(v);
    }
    const input = overlay.querySelector('#ask-input');
    const onKey = (e) => { if (e.key === 'Enter') close(input.value); };
    input.focus();
    if (value) input.select();
    overlay.querySelector('[data-ask-cancel]').onclick = () => close(null);
    overlay.querySelector('[data-ask-ok]').onclick = () => close(input.value);
    document.addEventListener('keydown', onKey);
  });
}

function openDialog({ title, body, width = 620, onMount = null }) {
  const w = Math.min(Math.max(Number(width) || 620, 320), 980);
  const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true" style="width:min(${w}px,100%)">
    <div class="modal-title">${esc(title)}</div>
    <div class="modal-body dialog-body" data-dialog-body>${body}</div>
    <div class="modal-actions"><button class="btn" data-dialog-close>关闭</button></div>
  </div>`, () => close());
  function close() { cleanup(); }

  const bodyEl = overlay.querySelector('[data-dialog-body]');
  // 弹窗是独立于 #view 的 DOM：渲染后也要过一次写守卫，否则「生命周期规则 / 自定义域」这类
  // 对话框里的按钮会绕过置灰（点下去才 403）
  applyWriteGuards(bodyEl);
  overlay.querySelector('[data-dialog-close]').onclick = close;

  const ctx = {
    overlay,
    body: bodyEl,
    close,
    setBody: (html) => { bodyEl.innerHTML = html; applyWriteGuards(bodyEl); },
  };
  if (onMount) onMount(ctx);
  return ctx;
}

/** 添加域名：域名 + 是否同时扫描导入现有 DNS 记录 */
function askNewZone() {
  return new Promise((resolve) => {
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">添加域名</div>
      <div class="modal-field">
        <label>域名</label>
        <input id="nz-name" placeholder="example.com" autocomplete="off" />
      </div>
      <div class="modal-field">
        <label class="scope-all-label">
          <input type="checkbox" id="nz-jump" checked /> 同时扫描并导入现有 DNS 记录
        </label>
      </div>
      <div class="dim" style="font-size:12px;line-height:1.6">
        创建后域名处于「待激活」，需要到注册商处把 NS 改成 Cloudflare 分配的两条地址才会生效。
        域名必须尚未接入 Cloudflare，且会占用套餐的域名配额。
      </div>
      <div class="modal-actions">
        <button class="btn" data-nz-cancel>取消</button>
        <button class="btn primary" data-nz-ok>创建</button>
      </div>
    </div>`, () => close(null));
    function close(v) { if (cleanup()) resolve(v); }

    const input = overlay.querySelector('#nz-name');
    const jump = overlay.querySelector('#nz-jump');
    const submit = () => {
      const name = input.value.trim().toLowerCase();
      // 本地先挡一次：CF 的报错是 "Invalid zone name" 之类，用户看不出该改什么
      if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(name)) {
        toast('域名格式不正确，例：example.com', true);
        input.focus();
        return;
      }
      close({ name, jumpStart: jump.checked });
    };
    overlay.querySelector('[data-nz-ok]').onclick = submit;
    overlay.querySelector('[data-nz-cancel]').onclick = () => close(null);
    input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
    input.focus();
  });
}

/** 授权范围选择器：全部凭据 / 指定凭据 */
function askScope({ title, accounts, scope }) {
  return new Promise((resolve) => {
    const all = !scope || scope.all !== false;
    const selected = new Set((scope && scope.accountIds) || []);
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">${esc(title)}</div>
      <div class="modal-field">
        <label class="scope-all-label">
          <input type="checkbox" id="scope-all" ${all ? 'checked' : ''} /> 全部凭据（含以后新增的）
        </label>
      </div>
      <div class="modal-field">
        <label>或只授权以下凭据（只读账户只能看到勾选项）</label>
        <div id="scope-list" class="scope-list">
          ${accounts.length ? accounts.map((a) => `<label>
            <input type="checkbox" value="${esc(a.id)}" ${selected.has(a.id) ? 'checked' : ''} ${all ? 'disabled' : ''} />
            <span>${esc(a.name)}${a.cfAccountName ? ` <span class="dim">· ${esc(a.cfAccountName)}</span>` : ''}</span>
          </label>`).join('') : '<span class="dim">还没有凭据</span>'}
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn" data-scope-cancel>取消</button>
        <button class="btn primary" data-scope-ok>保存</button>
      </div>
    </div>`, () => close(null));
    function close(v) { if (cleanup()) resolve(v); }

    const allBox = overlay.querySelector('#scope-all');
    const list = overlay.querySelector('#scope-list');
    allBox.onchange = () => {
      list.querySelectorAll('input[type=checkbox]').forEach((c) => { c.disabled = allBox.checked; });
    };
    overlay.querySelector('[data-scope-cancel]').onclick = () => close(null);
    overlay.querySelector('[data-scope-ok]').onclick = () => {
      if (allBox.checked) return close({ all: true });
      const ids = [...list.querySelectorAll('input[type=checkbox]')]
        .filter((c) => c.checked).map((c) => c.value);
      close({ all: false, accountIds: ids });
    };
  });
}

/** 下拉选择弹窗：批量操作需要先确定「改成什么值」 */
function askChoice({ title, label, options, confirmLabel = '执行' }) {
  return new Promise((resolve) => {
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">${esc(title)}</div>
      <div class="modal-field">
        <label>${esc(label)}</label>
        <select id="ask-choice">${options
      .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select>
      </div>
      <div class="modal-actions">
        <button class="btn" data-ask-cancel>取消</button>
        <button class="btn primary" data-ask-ok>${esc(confirmLabel)}</button>
      </div>
    </div>`, () => close(null));
    function close(v) { if (cleanup()) resolve(v); }

    const sel = overlay.querySelector('#ask-choice');
    sel.focus();
    overlay.querySelector('[data-ask-cancel]').onclick = () => close(null);
    overlay.querySelector('[data-ask-ok]').onclick = () => close(sel.value);
  });
}

/** 域名范围选择器：拉取目标用户可见凭据下的域名列表 */
// 与服务端 store.normalizeZonePatterns 保持同一套规则，避免"前端放行、后端静默丢弃"
const ZONE_PATTERN_RE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_ZONE_PATTERNS = 50;

async function askZones({ title, accounts, zoneMode, zoneIds, zonePatterns }) {
  // 凭据多时不在打开弹窗时一次拉完：先取前 ASK_ZONES_BATCH 个，其余按需分批加载并明示未加载数量，
  // 避免 100 个凭据的开窗要等 100×RTT，也避免静默只显示前 10 个看起来像"其他凭据没有域名"。
  const ASK_ZONES_BATCH = 10;
  const groups = [];
  const fetchGroup = async (a) => {
    try {
      const r = await api(`/cf/${a.id}/zones?per_page=50`);
      return { account: a, zones: r.result || [] };
    } catch (e) {
      return { account: a, zones: [], error: e.message };
    }
  };
  for (const a of accounts.slice(0, ASK_ZONES_BATCH)) groups.push(await fetchGroup(a));
  const selected = new Set((zoneIds || []).map((z) => String(z).toLowerCase()));
  const limited = zoneMode === 'list';
  const groupHtml = (g) => `
            <div class="dim" style="margin:4px 0 2px;font-size:11.5px">${esc(g.account.name)}${g.error ? ` · 读取失败` : ''}</div>
            ${g.error ? `<div class="dim" style="font-size:12px">${esc(g.error)}</div>`
    : (g.zones.length ? g.zones.map((z) => `<label>
                <input type="checkbox" value="${esc(z.id)}" ${selected.has(String(z.id).toLowerCase()) ? 'checked' : ''} ${limited ? '' : 'disabled'} />
                <span>${esc(z.name)}</span>
              </label>`).join('')
      : '<div class="dim" style="font-size:12px">该凭据下没有域名</div>')}`;

  return new Promise((resolve) => {
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">${esc(title)}</div>
      <div class="modal-field">
        <label class="scope-all-label">
          <input type="radio" name="zmode" value="all" ${limited ? '' : 'checked'} /> 不限域名（可见凭据下全部域名）
        </label>
        <label class="scope-all-label" style="margin-top:6px">
          <input type="radio" name="zmode" value="list" ${limited ? 'checked' : ''} /> 仅授权以下域名
        </label>
      </div>
      <div class="modal-field">
        <label>通配模式</label>
        <input id="zone-patterns" placeholder="*.example.com, example.com"
          value="${esc((zonePatterns || []).join(', '))}" ${limited ? '' : 'disabled'} />
        <div class="hint" style="font-size:11.5px;margin-top:5px">
          <code>*.example.com</code> 覆盖所有子域名（<b>不含</b> example.com 本身），以后新建的子域也会自动包含；
          要连主域一起授权就再加一条 <code>example.com</code>。多个模式用逗号或换行分隔。
        </div>
      </div>
      <div class="modal-field">
        <label>或按域名逐个勾选</label>
        <div id="zone-pick-list" class="scope-list">
          ${groups.length ? groups.map(groupHtml).join('') : '<span class="dim">没有可用凭据</span>'}
        </div>
        ${accounts.length > groups.length ? `<div id="zone-more-box" class="dim" style="font-size:12px;margin-top:8px">
          <span id="zone-more-note">仅列出前 ${groups.length} 个凭据的域名，还有 ${accounts.length - groups.length} 个凭据未加载（通配模式不受影响）。</span>
          <button class="btn" id="zone-load-more" type="button" style="margin-left:6px">加载其余 ${accounts.length - groups.length} 个凭据的域名</button>
        </div>` : ''}
      </div>
      <div class="hint" style="font-size:11.5px">
        仅限制域名维度：DNS、缓存、SSL、防火墙、流量分析、批量操作都会被挡；R2 / Workers / D1 等账户级功能不受影响。
        通配模式与勾选是「并集」；两者都为空 ⇒ 该用户看不到任何域名（fail-closed）。
      </div>
      <div class="modal-actions">
        <button class="btn" data-zone-cancel>取消</button>
        <button class="btn primary" data-zone-ok>保存</button>
      </div>
    </div>`, () => close(null));
    function close(v) { if (cleanup()) resolve(v); }

    const list = overlay.querySelector('#zone-pick-list');
    const patInput = overlay.querySelector('#zone-patterns');
    const boxes = () => [...list.querySelectorAll('input[type=checkbox]')];
    const modeOf = () => (overlay.querySelector('input[name=zmode]:checked') || {}).value || 'all';

    const applyMode = () => {
      const on = modeOf() === 'list';
      boxes().forEach((c) => { c.disabled = !on; });
      patInput.disabled = !on;
    };
    overlay.querySelectorAll('input[name=zmode]').forEach((r) => {
      r.onchange = applyMode;
    });
    // 懒加载其余凭据的域名：每批 ASK_ZONES_BATCH 个，追加到列表并继承当前「仅授权」勾选态
    const moreBtn = overlay.querySelector('#zone-load-more');
    if (moreBtn) {
      moreBtn.onclick = async () => {
        moreBtn.disabled = true;
        moreBtn.textContent = '加载中…';
        while (groups.length < accounts.length) {
          const batch = accounts.slice(groups.length, groups.length + ASK_ZONES_BATCH);
          let appended = '';
          for (const a of batch) {
            const g = await fetchGroup(a);
            groups.push(g);
            appended += groupHtml(g);
          }
          if (!overlay.isConnected) return; // 加载途中弹窗已关闭：不再改动已移除的 DOM
          list.insertAdjacentHTML('beforeend', appended);
          applyMode();
          const left = accounts.length - groups.length;
          const note = overlay.querySelector('#zone-more-note');
          if (note) {
            note.textContent = left > 0
              ? `已列出前 ${groups.length} 个凭据的域名，还有 ${left} 个凭据未加载（通配模式不受影响）。`
              : `已加载全部 ${accounts.length} 个凭据的域名。`;
          }
          if (left > 0) moreBtn.textContent = `加载其余 ${left} 个凭据的域名`;
        }
        moreBtn.remove();
      };
    }
    overlay.querySelector('[data-zone-cancel]').onclick = () => close(null);
    overlay.querySelector('[data-zone-ok]').onclick = () => {
      if (modeOf() !== 'list') return close({ zoneMode: 'all', zoneIds: [], zonePatterns: [] });
      // 与服务端同一套规则：非法模式在这里就拦住，避免"保存成功但被静默丢弃"
      // 分隔符要吃掉中文输入法常打的 ，、；，否则它们会被当成域名的一部分
      const pats = [];
      for (const raw of patInput.value.split(/[,，、;；\s]+/)) {
        const p = raw.trim().toLowerCase().replace(/\.$/, '');
        if (!p) continue;
        if (!ZONE_PATTERN_RE.test(p)) {
          toast(`通配模式「${p}」不合法：应为 example.com 或 *.example.com，多条用逗号分隔`, true);
          return;
        }
        if (!pats.includes(p)) pats.push(p);
      }
      if (pats.length > MAX_ZONE_PATTERNS) {
        toast(`通配模式最多 ${MAX_ZONE_PATTERNS} 条`, true);
        return;
      }
      close({
        zoneMode: 'list',
        zoneIds: boxes().filter((c) => c.checked).map((c) => c.value),
        zonePatterns: pats,
      });
    };
  });
}

/** 选择 Cloudflare 账户（Token 验证通过后列出可访问账户）：与其它弹窗共用焦点陷阱/Esc/遮罩关闭 */
function askCfAccount(list, currentId) {
  return new Promise((resolve) => {
    const items = Array.isArray(list) ? list : [];
    const { overlay, cleanup } = mountModal(`<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">选择 Cloudflare 账户</div>
      <div class="modal-body">该 Token 可访问 ${items.length} 个 Cloudflare 账户，请选择要管理的一个。</div>
      <div class="modal-field"><label>Cloudflare 账户</label><select id="cf-acc-sel">${items.map((a) =>
        `<option value="${esc(a.id)}" ${a.id === currentId ? 'selected' : ''}>${esc(a.name)} — ${esc(a.id)}</option>`).join('')}</select></div>
      <div class="modal-actions"><button class="btn" data-cf-cancel>取消</button><button class="btn primary" data-cf-ok>确定</button></div>
    </div>`, () => close(null));
    function close(v) { if (cleanup()) resolve(v); }

    const sel = overlay.querySelector('#cf-acc-sel');
    sel.focus();
    overlay.querySelector('[data-cf-cancel]').onclick = () => close(null);
    overlay.querySelector('[data-cf-ok]').onclick = () => {
      const id = sel.value;
      close(items.find((a) => a.id === id) || null);
    };
  });
}

export {
  emptyState, loadingState, errorBox, confirmDanger, askText, openDialog,
  askNewZone, askScope, askChoice, askCfAccount, ZONE_PATTERN_RE, MAX_ZONE_PATTERNS, askZones,
};
