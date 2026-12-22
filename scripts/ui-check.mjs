// ui-check.mjs — 用无头 Edge + CDP 验证「登录 → 仪表盘」无运行时异常
// 前提：服务已在本机运行，且设置 ADMIN_PASSWORD=dom-test-pass-1（或用环境变量覆盖）
//      自动备份那一段会指向本地 S3 桩（http），因此实例需带 R2_ALLOW_INSECURE=1
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import totpMod from '../server/totp.js';

const EDGE = process.env.EDGE_PATH
  || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'; // CI 里可用 EDGE_PATH 指到别处
const APP = process.env.APP_URL || 'http://127.0.0.1:18950/';
const USER = process.env.ADMIN_USER || 'admin';
const PASS = process.env.ADMIN_PASSWORD || 'dom-test-pass-1';
// 端口不能写死 9333：上一次运行若留下孤儿浏览器进程（Windows 上 msedge 的启动器会立刻退出，
// 真正持有调试端口的是它的子进程），新实例就绑不上端口，getWsUrl 会连到**旧实例**的目标上，
// 表现是"页面能起来、某个 evaluate 忽然超时"——排查成本极高。这里每次挑一个空闲端口。
async function pickFreePort(start, tries = 40) {
  const net = await import('node:net');
  for (let p = start; p < start + tries; p += 1) {
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(p, '127.0.0.1');
    });
    if (free) return p;
  }
  return start;
}

const PORT = Number(process.env.CDP_PORT) || await pickFreePort(9333);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-cdp-'));

const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not ready */ }
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

let msgId = 0;
const pending = new Map();
const errors = [];

function send(ws, method, params = {}, tmo = 20000) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    // 回应到达后必须清掉超时定时器：否则残留的 20s 定时器会把进程拖住，
    // 在异常提前退出时表现为“脚本已经失败却迟迟不结束”。
    const timer = setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} 超时`)); }, tmo);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

try {
  const wsUrl = await getWsUrl();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails?.exception?.description || 'unknown exception');
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(m.params.args.map((a) => a.value || a.description).join(' '));
    }
  };

  await send(ws, 'Runtime.enable');
  await send(ws, 'Page.enable');

  const evaluate = async (expression, tmo = 20000) => {
    const r = await send(ws, 'Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    }, tmo);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  };

  // ---- 整页导航 / 回登录页：显式超时 + 等待挂载 + 一次重载重试 + 明确错误 ----
  // 慢机或高负载 runner 上，Page.navigate 与首屏挂载可能远超固定 10s 等待；此前等待超时后
  // 仍继续读 document.getElementById('login-form').username，抛出的 TypeError 看起来像产品崩了，
  // 实际是夹具没等住。这里统一等待与一次重试；两次都失败必须抛错（主断言一条不放宽）。
  const waitUntil = async (expr, ms) => {
    for (let i = 0; i < Math.ceil(ms / 250); i++) {
      try {
        if (await evaluate(expr)) return true;
      } catch { /* 导航/重载期间执行上下文可能重建，下一轮再看 */ }
      await sleep(250);
    }
    return false;
  };
  const navTo = async (label) => {
    try {
      await send(ws, 'Page.navigate', { url: APP }, 45000);
    } catch (e) {
      console.log(`[ui] ${label}: Page.navigate 未在 45s 内返回（${e.message}），继续等待并允许一次重载重试`);
    }
  };
  const gotoApp = async (label = '页面') => {
    await navTo(label);
    if (await waitUntil(`!!document.getElementById('login-form') || !!document.querySelector('.sidebar')`, 15000)) return true;
    console.log(`[ui] ${label}: 15s 未挂载，执行一次 Page.reload 重试`);
    try { await send(ws, 'Page.reload', {}, 15000); } catch (e) { console.log(`[ui] ${label}: Page.reload 超时（${e.message}）`); }
    if (await waitUntil(`!!document.getElementById('login-form') || !!document.querySelector('.sidebar')`, 15000)) return true;
    throw new Error(`${label}未挂载（导航与重载重试均失败；服务或浏览器异常）`);
  };
  const gotoLogin = async (label = '登录页') => {
    await navTo(label);
    if (await waitUntil(`!!document.getElementById('login-form')`, 15000)) return true;
    console.log(`[ui] ${label}: 15s 未见 #login-form，执行一次 Page.reload 重试`);
    try { await send(ws, 'Page.reload', {}, 15000); } catch (e) { console.log(`[ui] ${label}: Page.reload 超时（${e.message}）`); }
    if (await waitUntil(`!!document.getElementById('login-form')`, 15000)) return true;
    throw new Error(`${label}未挂载 #login-form（导航与重载重试均失败；账号可能未真正登出或服务异常）`);
  };

  // 等待 SPA 真正挂载（首屏可能因服务刚启动而失败）
  await gotoApp('首次加载');

  // 登录页布局：卡片必须水平居中。
  // 曾经的 bug：#app 是 flex 容器，.login-wrap 没写 flex/width 就退化成"宽度=卡片宽度"的窄条，
  // justify-content:center 只在窄条内生效，整块被顶到左上角（连径向渐变背景也只铺那一条）。
  // 只看"页面渲染出来了"是发现不了的，必须量几何。
  if (await evaluate(`!!document.querySelector('.login-card')`)) {
    const geo = await evaluate(`(() => {
      const c = document.querySelector('.login-card');
      const b = c.getBoundingClientRect();
      const wrap = document.querySelector('.login-wrap').getBoundingClientRect();
      return {
        vw: innerWidth,
        cardCenter: Math.round(b.x + b.width / 2),
        viewCenter: Math.round(innerWidth / 2),
        wrapWidth: Math.round(wrap.width),
      };
    })()`);
    const off = geo.cardCenter - geo.viewCenter;
    console.log('登录卡片位置:', JSON.stringify(geo), '偏移', off, 'px');
    if (Math.abs(off) > 2) {
      errors.push(`登录卡片没有水平居中（中心偏移 ${off}px；视口宽 ${geo.vw}，容器宽 ${geo.wrapWidth}）`);
    } else if (geo.wrapWidth < geo.vw - 40) {
      errors.push(`登录容器没有铺满视口（${geo.wrapWidth}/${geo.vw}），背景渐变会只铺一条`);
    } else {
      console.log('登录页居中: 正常');
    }
  }

  // 提示语开关（APP_ENV / DEV_HINTS）：设了 EXPECT_HINTS 就断言登录页提示的有无
  if (process.env.EXPECT_HINTS) {
    const want = process.env.EXPECT_HINTS === 'on';
    const got = await evaluate(`(() => {
      const el = document.querySelector('.login-hint');
      return { present: !!el, text: (el ? el.textContent : '').replace(/\\s+/g, ' ').trim() };
    })()`);
    const env = await evaluate(`(async () => (await (await fetch('/api/public-config')).json()))()`);
    console.log('登录页提示:', JSON.stringify(got), '| env:', JSON.stringify(env));
    if (want && !got.present) errors.push('EXPECT_HINTS=on 但登录页没有提示文字');
    else if (want && !/docker logs/.test(got.text)) errors.push('EXPECT_HINTS=on 但提示里缺少容器命令说明');
    else if (!want && got.present) errors.push(`EXPECT_HINTS=off 但登录页仍显示提示：${got.text.slice(0, 60)}`);
    else if (want && env.hints !== true) errors.push('前端拿到了提示却与 /api/public-config 不一致');
    else console.log('提示语开关: 正常');
  }

  const loginOk = await evaluate(`(() => {
    const f = document.getElementById('login-form');
    if (!f) return 'no-form';
    f.username.value = ${JSON.stringify(USER)};
    f.password.value = ${JSON.stringify(PASS)};
    f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return 'submitted';
  })()`);

  await sleep(1800);

  // 等待登录完成（侧边栏出现），避免竞态导致误判
  let loggedIn = false;
  for (let i = 0; i < 40; i++) {
    loggedIn = await evaluate(`!!document.querySelector('.sidebar')`);
    if (loggedIn) break;
    await sleep(250);
  }
  if (!loggedIn) {
    const loginErr = await evaluate(`((document.getElementById('login-err')||{}).textContent||'').trim()`);
    throw new Error(`登录未完成：${loginErr || '未知原因'}`);
  }

  const state = await evaluate(`(() => ({
    hash: location.hash,
    hasSidebar: !!document.querySelector('.sidebar'),
    navCount: document.querySelectorAll('.nav a').length,
    title: (document.getElementById('page-title') || {}).textContent || '',
    viewHtmlLen: (document.getElementById('view') || {}).innerHTML?.length || 0,
    viewText: ((document.getElementById('view') || {}).textContent || '').slice(0, 160),
    toast: ((document.getElementById('toast-box') || {}).textContent || '').slice(0, 80),
  }))()`);

  console.log('登录提交:', loginOk);
  console.log('当前路由:', state.hash);
  console.log('侧边栏渲染:', state.hasSidebar, '| 导航项:', state.navCount);
  console.log('页面标题:', state.title);
  console.log('视图内容长度:', state.viewHtmlLen);
  console.log('视图摘要:', state.viewText.replace(/\s+/g, ' ').trim());
  if (state.toast) console.log('提示:', state.toast.replace(/\s+/g, ' ').trim());

  // N11：版本号单一来源——页脚显示的是 package.json（服务端 /login 下发）的版本，不是写死的字面量
  {
    const pkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    const pkgShort = `v${pkgVersion.split('.').slice(0, 2).join('.')}`;
    const footTxt = await evaluate(`((document.querySelector('.sidebar-footer') || {}).textContent || '').replace(/\\s+/g, ' ').trim()`);
    if (footTxt.includes(`${pkgShort} · 自托管`)) console.log(`页脚版本: ${pkgShort}（与 package.json 一致）`);
    else errors.push(`页脚版本不是 package.json 的 ${pkgShort}：${footTxt.slice(0, 60)}`);
  }

  // 可选：目标实例是"从 .bak 恢复过"的（EXPECT_RECOVERY=1），验证横幅真的出现在界面上。
  // 恢复必须"被看见"：只写进容器日志等于没说，用户随后只会觉得"我明明改过怎么没了"。
  if (process.env.EXPECT_RECOVERY === '1') {
    const rec = await evaluate(`(() => {
      const box = document.getElementById('recovery-banner');
      const btn = document.getElementById('recovery-dismiss');
      const before = !!box;
      if (btn) btn.click();
      return {
        shown: before,
        text: (box ? box.textContent : '').replace(/\\s+/g, ' ').trim().slice(0, 120),
        dismissed: !document.getElementById('recovery-banner'),
      };
    })()`);
    console.log('恢复横幅:', JSON.stringify(rec));
    if (!rec.shown) errors.push('从备份恢复后界面没有提示（横幅未出现）');
    else if (!/config\.json/.test(rec.text)) errors.push('恢复横幅没说明是哪个文件被恢复');
    else if (!rec.dismissed) errors.push('恢复横幅无法关闭（"知道了"按钮无效）');
    else console.log('恢复横幅: 正常');
  }

  // 移动端：390px 视口下不允许出现「整页」横向滚动。
  // 宽表格本来就该在 .table-wrap 里自己滚，一旦把整个文档撑宽，手机上会左右抖。
  await send(ws, 'Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  });
  {
    const overflow = [];
    for (const r of ['#/dashboard', '#/zones', '#/settings']) {
      await evaluate(`location.hash = ${JSON.stringify(r)}`);
      await sleep(900);
      const o = await evaluate(`({ sw: document.documentElement.scrollWidth, iw: innerWidth })`);
      if (o.sw > o.iw + 1) overflow.push(`${r} (${o.sw}>${o.iw})`);
    }
    if (overflow.length) errors.push(`移动端出现整页横向滚动：${overflow.join(' ')}`);
    else console.log('移动端 390px: 无整页横向滚动');

    // 断点是否真的生效：两列栅格必须折成一列（否则 320px 的 minmax 会把卡片顶出视口）
    await evaluate(`location.hash = '#/dashboard'`);
    await sleep(900);
    const cols = await evaluate(`(() => {
      const g = document.querySelector('.grid.c2, .grid.c3');
      return g ? getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length : -1;
    })()`);
    if (cols === 0 || cols > 1) errors.push(`移动端 390px 下栅格没有折成单列（列数=${cols}）`);
    else console.log('移动端栅格: 单列（断点生效）');
  }
  await send(ws, 'Emulation.clearDeviceMetricsOverride');

  // 可选：通过 API 种入一个账户（需服务端指向 scripts/cf-stub.mjs）
  let seededAccountId = null;
  if (process.env.SEED_ACCOUNT === '1') {
    const seed = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const r = await fetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
        body: JSON.stringify({ name: '示例账户', token: 'stub-token-abcdefghijklmnop' }),
      });
      const j = await r.json();
      return { status: r.status, verified: j.verified, cfAccountId: j.account && j.account.cfAccountId,
        id: j.account && j.account.id };
    })()`);
    console.log('种入账户:', JSON.stringify(seed));
    seededAccountId = seed.id;
    await evaluate(`location.hash = '#/overview'`);
    await sleep(1500);
    const ov = await evaluate(`((document.getElementById('view')||{}).textContent||'').replace(/\\s+/g,' ')`);
    console.log('总览摘要:', ov.slice(0, 220));
    const hasMetrics = /请求/.test(ov) && /带宽/.test(ov) && /缓存命中/.test(ov);
    if (!hasMetrics) errors.push('总览未渲染流量指标');
    else console.log('流量指标渲染: 正常');

    // 种入 R2 的 S3 凭据（指向 scripts/s3-stub.mjs），并验证桶内对象浏览
    const S3_URL = process.env.S3_STUB_URL || 'http://127.0.0.1:18992';
    const r2seed = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const r = await fetch('/api/r2/${seed.id}/creds', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
        body: JSON.stringify({
          accessKeyId: 'AKIDR2STUB0000000001',
          secretAccessKey: 'stubsecret000000000000000000000000000000000000000000000000',
          endpoint: ${JSON.stringify(S3_URL)},
        }),
      });
      const j = await r.json();
      return { status: r.status, error: j.error || null, configured: !!(j.account && j.account.r2) };
    })()`);
    console.log('种入 R2 凭据:', JSON.stringify(r2seed));

    await evaluate(`location.hash = '#/r2/demo-bucket'`);
    // 条件轮询替代固定 1600ms：慢机器上固定等待可能在列表渲染完成前就结束（N17）
    for (let i = 0; i < 40; i++) {
      const t = await evaluate(`((document.getElementById('view')||{}).textContent||'')`);
      if (/index\.html/.test(t)) break;
      await sleep(200);
    }
    const objs = await evaluate(`((document.getElementById('view')||{}).textContent||'').replace(/\\s+/g,' ')`);
    console.log('对象浏览摘要:', objs.slice(0, 200));
    const hasObjs = /index\.html/.test(objs) && /assets/.test(objs);
    if (!hasObjs) errors.push('R2 桶内对象列表未渲染');
    else console.log('R2 对象列表: 正常');

    // ===== R2 复制 / 移动：服务端 CopyObject（对象不经过浏览器）=====
    {
      const r2Copy = await evaluate(`(async () => {
        const waitFor = async (cond, ms = 8000) => {
          const until = Date.now() + ms;
          while (Date.now() < until) {
            if (cond()) return true;
            await new Promise((r) => setTimeout(r, 100));
          }
          return !!cond();
        };
        // 目标键输入走统一的 askText 弹窗（N55 起不再用原生 prompt）
        const askTarget = async (val) => {
          let input = null;
          if (!await waitFor(() => { input = document.getElementById('ask-input'); return !!input; }, 4000)) return false;
          input.value = val;
          const ok = document.querySelector('[data-ask-ok]');
          if (!ok) return false;
          ok.click();
          return true;
        };
        const btn = document.querySelector('[data-r2-copy]');
        if (!btn) return { err: 'no-copy-button' };
        const key = btn.dataset.r2Copy;
        const before = document.querySelectorAll('[data-rm]').length;
        btn.click();
        if (!await askTarget('index-copy.html')) return { err: 'no-ask-input' };
        const hasCopy = await waitFor(() =>
          [...document.querySelectorAll('[data-rm]')].some((x) => x.dataset.rm === 'index-copy.html'));
        let mv = null;
        await waitFor(() => {
          mv = [...document.querySelectorAll('[data-r2-move]')]
            .find((x) => x.dataset.r2Move === 'index-copy.html') || null;
          return !!mv;
        }, 4000);
        if (!mv) return { err: 'no-move-target', key, hasCopy };
        mv.click();
        if (!await askTarget('index-moved.html')) return { err: 'no-ask-input', key, hasCopy };
        await waitFor(() => {
          const ks = [...document.querySelectorAll('[data-rm]')].map((x) => x.dataset.rm);
          return ks.includes('index-moved.html') && !ks.includes('index-copy.html');
        });
        const keys = [...document.querySelectorAll('[data-rm]')].map((x) => x.dataset.rm);
        return {
          key,
          before,
          hasCopy,
          after: keys.length,
          hasMoved: keys.includes('index-moved.html'),
          copyGone: !keys.includes('index-copy.html'),
        };
      })()`);
      // 覆盖保护：目标键已存在时必须先确认；取消后不应发生任何写入
      const r2Overwrite = await evaluate(`(async () => {
        const waitFor = async (cond, ms = 4000) => {
          const until = Date.now() + ms;
          while (Date.now() < until) {
            if (cond()) return true;
            await new Promise((r) => setTimeout(r, 100));
          }
          return !!cond();
        };
        const btn = [...document.querySelectorAll('[data-r2-copy]')].find((x) => x.dataset.r2Copy === 'index.html');
        if (!btn) return { err: 'no-source' };
        const before = document.querySelectorAll('[data-rm]').length;
        btn.click();
        let input = null;
        if (!await waitFor(() => { input = document.getElementById('ask-input'); return !!input; }, 4000)) {
          return { err: 'no-ask-input', before };
        }
        input.value = 'index-moved.html';
        document.querySelector('[data-ask-ok]').click();
        let cancel = null;
        if (!await waitFor(() => { cancel = document.querySelector('[data-modal-cancel]'); return !!cancel; }, 4000)) {
          return { err: 'no-confirm', before };
        }
        cancel.click();
        await new Promise((r) => setTimeout(r, 900));
        return { before, after: document.querySelectorAll('[data-rm]').length };
      })()`);
      console.log('R2 覆盖保护:', JSON.stringify(r2Overwrite));
      if (r2Overwrite.err) errors.push(`R2 覆盖保护流程异常（${r2Overwrite.err}）`);
      else if (r2Overwrite.after !== r2Overwrite.before) {
        errors.push(`取消覆盖确认后仍然写入了（${r2Overwrite.before} → ${r2Overwrite.after}）`);
      } else console.log('R2 覆盖保护: 正常（取消后未写入）');

      console.log('R2 复制/移动:', JSON.stringify(r2Copy));
      if (r2Copy.err) errors.push(`R2 复制流程中断（${r2Copy.err}）`);
      else if (!r2Copy.hasCopy) errors.push('复制后列表里没有新对象');
      else if (!r2Copy.hasMoved || !r2Copy.copyGone) errors.push('移动后源没有消失或目标不存在');
      // 复制会新增一个对象，随后的"移动"只是在两个新键之间搬，所以 +1 才是对的
      else if (r2Copy.after !== r2Copy.before + 1) {
        errors.push(`复制+移动后对象总数不对（${r2Copy.before} → ${r2Copy.after}，应为 +1）`);
      }
      else console.log('R2 复制/移动: 正常');
    }

    // R2 批量删除：多选 → 确认 → 一次请求删掉，列表真的空了。
    // 放在"对象列表正常"之后：这里会真的删掉 assets/ 下两个文件，改动桩状态。
    await evaluate(`location.hash = '#/r2/demo-bucket?prefix=assets/'`);
    for (let i = 0; i < 40; i++) {
      const n = await evaluate(`document.querySelectorAll('.r2-pick').length`);
      if (n >= 2) break;
      await sleep(200);
    }
    const bulkSel = await evaluate(`(() => {
      const boxes = [...document.querySelectorAll('.r2-pick')];
      const all = document.getElementById('r2-all');
      if (!boxes.length || !all) return { n: 0 };
      all.click();
      return {
        n: boxes.length,
        checked: boxes.filter((b) => b.checked).length,
        barShown: !document.getElementById('r2-batch').hidden,
        countText: (document.getElementById('r2-count') || {}).textContent,
        btnLocked: (document.getElementById('r2-del-sel') || {}).disabled,
      };
    })()`);
    console.log('R2 批量选择:', JSON.stringify(bulkSel));
    if (bulkSel.n !== 2) errors.push(`assets/ 下应有 2 个对象，实际 ${bulkSel.n} 个`);
    if (bulkSel.checked !== bulkSel.n || !bulkSel.barShown) errors.push('全选没有联动出批量操作条');
    if (bulkSel.countText !== String(bulkSel.n)) errors.push(`已选计数不对（${bulkSel.countText}）`);

    const bulkDone = await evaluate(`(async () => {
      const waitFor = async (cond, ms = 6000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return !!cond();
      };
      document.getElementById('r2-del-sel').click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-dialog' };
      ok.click();
      await waitFor(() => document.querySelectorAll('.r2-pick').length === 0
        || /还没有对象/.test((document.getElementById('view') || {}).textContent || ''));
      return {
        left: document.querySelectorAll('.r2-pick').length,
        text: ((document.getElementById('view') || {}).textContent || '').replace(/\\s+/g, ' ').slice(0, 120),
      };
    })()`);
    console.log('R2 批量删除:', JSON.stringify(bulkDone));
    if (bulkDone.err) errors.push(`批量删除没有弹出确认框（${bulkDone.err}）`);
    else if (bulkDone.left !== 0) errors.push(`批量删除后列表仍有 ${bulkDone.left} 个对象`);
    else if (!/还没有对象/.test(bulkDone.text)) errors.push(`批量删除后不是空态（${bulkDone.text}）`);
    else console.log('R2 批量删除: 正常');

    // 有数据时的渲染断言：这 22 条路由此前只在「无凭据空态」下被验证过，
    // 而空态和有数据态走的是不同代码路径（列表遍历、字段格式化、图表取值）。
    // 模板里访问 undefined 字段、数字格式化失败这类错，既不会缩短 innerHTML，
    // 也不会抛异常，只看长度和"没报错"是抓不到的。期望值全部取自 scripts/cf-stub.mjs
    // 的夹具，改夹具必须同步改这里（否则这里会立刻红，这正是它的作用）。
    const WITH_DATA = [
      ['#/dashboard', [/域名总数/, /demo\.org/, /套餐分布/]],
      ['#/overview', [/请求总数/, /缓存命中率/, /切换到此凭据/]],
      ['#/accounts', [/示例账户/, /已验证/, /推荐 Token 权限/]],
      ['#/zones', [/共 3 个域名/, /example\.com/, /demo\.org/, /legacy\.net/, /共 3 条/]],
      ['#/analytics', [/每日请求量/, /请求总数/, /带宽用量/]],
      ['#/email', [/兜底规则/, /路由规则/, /目标收件地址/]],
      ['#/workers', [/demo-worker/, /Worker 路由/]],
      ['#/kv', [/DEMO_KV/, /ns-demo/]],
      ['#/r2', [/demo-bucket/, /已配置 · AKIDR2/]],  // 掩码：证明密钥没有回显明文
      ['#/d1', [/demo-db/, /d1-demo/, /SQL 查询/]],
      ['#/pages', [/demo-site/, /demo\.pages\.dev/]],
      ['#/cache', [/清除全部缓存/, /Purge Everything/]],
      ['#/cache-rules', [/静态资源长缓存/, /Edge TTL/]],
      ['#/page-rules', [/优先级/, /转发目标 URL/]],
      ['#/rules', [/旧域名跳转/, /https:\/\/example\.com\/legacy/, /博客路径重写/]],
      ['#/transform', [/请求头修改/, /X-Request-Context/, /响应加 nosniff/, /X-Content-Type-Options/, /源站覆盖/, /API 走独立源站/, /origin\.example\.net:8443/]],
      ['#/tls', [/当前：full/, /始终使用 HTTPS/]],
      ['#/firewall', [/拦截测试 IP/, /命中即停止/, /Cloudflare Managed Ruleset/, /管理后台启用托管规则/]],
      ['#/console', [/通用 API 控制台/]],
      ['#/audit', [/操作审计/, /匹配 \d+ 条/, /导出 CSV/]],
      ['#/alerts', [/还没有告警规则/]],  // 有凭据但没建规则：必须是明确空态而非空白
      ['#/settings', [/系统信息/, /用户与角色/]],
    ];
    for (const [route, expects] of WITH_DATA) {
      await evaluate(`location.hash = ${JSON.stringify(route)}`);
      let text = '';
      let miss = expects;
      for (let i = 0; i < 14; i++) {
        await sleep(300);
        text = await evaluate(`((document.getElementById('view')||{}).textContent||'').replace(/\\s+/g,' ')`);
        miss = expects.filter((re) => !re.test(text));
        if (!miss.length) break;
      }
      if (miss.length) {
        errors.push(`${route} 有数据时未渲染: ${miss.map(String).join(', ')}`);
        console.log(`  FAIL ${route.padEnd(14)} 缺 ${miss.map(String).join(', ')} | ${text.slice(0, 100)}`);
      } else {
        console.log(`  ok   ${route.padEnd(14)} 有数据渲染正常`);
      }
    }

    // ===== 新建 / 删除域名：端到端 =====
    // 面板不能只会"列出"——这里走完整链路：点按钮 → 填表 → 提交 → 列表刷新 → 二次确认删除。
    // 只验接口的话，弹窗字段接错、按钮没绑事件这类问题全都发现不了。
    await evaluate(`location.hash = '#/zones'`);
    await sleep(1200);
    const opened = await evaluate(`(() => {
      const b = document.getElementById('zone-add');
      if (!b) return 'no-button';
      b.click();
      return document.getElementById('nz-name') ? 'opened' : 'no-modal';
    })()`);
    if (opened !== 'opened') errors.push(`「添加域名」弹窗没有打开（${opened}）`);

    // 先试一个非法域名：应被前端挡住、弹窗不关
    const badSubmit = await evaluate(`(() => {
      const i = document.getElementById('nz-name');
      i.value = '不是域名';
      document.querySelector('[data-nz-ok]').click();
      return { stillOpen: !!document.getElementById('nz-name'), toast: (document.getElementById('toast-box')||{}).textContent || '' };
    })()`);
    if (!badSubmit.stillOpen) errors.push('非法域名时弹窗被关掉了（应在前端拦住）');
    else if (!/格式不正确/.test(badSubmit.toast)) errors.push('非法域名没有给出可操作的提示');

    await evaluate(`(() => {
      document.getElementById('nz-name').value = 'ui-made.example';
      document.querySelector('[data-nz-ok]').click();
    })()`);

    let zoneText = '';
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      zoneText = await evaluate(`(document.getElementById('view')||{}).textContent||''`);
      if (/ui-made\.example/.test(zoneText) && /共 4 个域名/.test(zoneText)) break;
    }
    if (!/ui-made\.example/.test(zoneText)) errors.push('新建域名后列表里没有出现该域名');
    else if (!/共 4 个域名/.test(zoneText)) errors.push('新建域名后总数没有更新');
    else console.log('新建域名: 正常');

    // 删除：必须输入域名才放行
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('tbody tr')].find((r) => r.textContent.includes('ui-made.example'));
      const btn = row && row.querySelector('[data-zone-del]');
      if (btn) btn.click();
    })()`);
    await sleep(350);
    const guard = await evaluate(`(() => {
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { modal: false };
      const disabledBefore = ok.disabled;
      const i = document.getElementById('modal-input');
      i.value = 'ui-made.example';
      i.dispatchEvent(new Event('input'));
      const enabledAfter = !ok.disabled;
      ok.click();
      return { modal: true, disabledBefore, enabledAfter };
    })()`);
    if (!guard.modal) errors.push('删除域名没有弹出确认框');
    else if (!guard.disabledBefore) errors.push('删除确认按钮在未输入域名时就可点击');
    else if (!guard.enabledAfter) errors.push('输入正确域名后删除按钮仍未解锁');
    else {
      let gone = false;
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        const t = await evaluate(`(document.getElementById('view')||{}).textContent||''`);
        if (!/ui-made\.example/.test(t) && /共 3 个域名/.test(t)) { gone = true; break; }
      }
      if (!gone) errors.push('确认删除后列表没有恢复（域名仍在或总数不对）');
      else console.log('删除域名: 正常');
    }

    // ===== KV 批量导出：按钮在位、点了真的产出数据 =====
    // 导入需要文件选择器，接口层的往返一致性由 smoke 第 32 段覆盖；这里只保证入口没有断链
    await evaluate(`location.hash = '#/kv'`);
    await sleep(1200);
    const kvBtns = await evaluate(`(() => ({
      exp: !!document.querySelector('[data-kv-export]'),
      imp: !!document.querySelector('[data-kv-import]'),
    }))()`);
    if (!kvBtns.exp || !kvBtns.imp) errors.push('KV 页缺少「导出 / 导入」按钮');
    else {
      await evaluate(`document.querySelector('[data-kv-export]').click()`);
      let toastText = '';
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        toastText = await evaluate(`((document.getElementById('toast-box')||{}).textContent||'')`);
        if (/已导出/.test(toastText)) break;
      }
      if (!/已导出\s*\d+\s*条/.test(toastText)) errors.push(`KV 导出没有成功提示（${toastText.slice(0, 40)}）`);
      else console.log('KV 导出: 正常');
    }

    // ===== KV 键：多选批量删除（与 R2 对象、DNS 记录同一套多选交互）=====
    const kvOpen = await evaluate(`(async () => {
      const b = document.querySelector('[data-kv-browse]');
      if (!b) return { err: 'no-browse' };
      b.click();
      await new Promise((r) => setTimeout(r, 900));
      return { n: document.querySelectorAll('.kv-pick').length };
    })()`);
    console.log('KV 浏览:', JSON.stringify(kvOpen));
    if (kvOpen.err) errors.push(`KV 页缺少「浏览键值」入口（${kvOpen.err}）`);
    else if (kvOpen.n < 2) errors.push(`KV 键列表只有 ${kvOpen.n} 个键，无法验证批量删除`);
    else {
      // ===== KV 前缀筛选：走服务端 prefix（不是前端过滤已加载的那 100 条）=====
      {
        const kvFilter = await evaluate(`(async () => {
          const input = document.getElementById('kv-prefix');
          if (!input) return { err: 'no-filter' };
          input.value = 'config/';
          document.getElementById('kv-search').click();
          await new Promise((r) => setTimeout(r, 800));
          const filtered = {
            keys: [...document.querySelectorAll('.kv-pick')].map((c) => c.value),
            hint: (document.getElementById('kv-filter-hint') || {}).textContent,
          };
          document.getElementById('kv-search-clear').click();
          await new Promise((r) => setTimeout(r, 800));
          return {
            filtered,
            all: document.querySelectorAll('.kv-pick').length,
            hintAfterClear: (document.getElementById('kv-filter-hint') || {}).textContent,
          };
        })()`);
        console.log('KV 前缀筛选:', JSON.stringify(kvFilter));
        if (kvFilter.err) errors.push(`KV 页缺少前缀筛选项（${kvFilter.err}）`);
        else if (kvFilter.filtered.keys.length !== 1 || kvFilter.filtered.keys[0] !== 'config/theme') {
          errors.push(`KV 前缀筛选结果不对（${JSON.stringify(kvFilter.filtered.keys)}）`);
        } else if (!/config\//.test(kvFilter.filtered.hint || '')) errors.push('KV 筛选后没有提示当前前缀');
        else if (kvFilter.all < 2) errors.push(`清除筛选后没有恢复全部键（${kvFilter.all}）`);
        else if (kvFilter.hintAfterClear) errors.push('清除筛选后提示没有消退');
        else console.log('KV 前缀筛选: 正常');
      }


      const kvDel = await evaluate(`(async () => {
        document.getElementById('kv-all').click();
        await new Promise((r) => setTimeout(r, 150));
        const count = (document.getElementById('kv-count') || {}).textContent;
        const barShown = !document.getElementById('kv-batch').hidden;
        document.getElementById('kv-del-sel').click();
        await new Promise((r) => setTimeout(r, 300));
        const ok = document.querySelector('[data-modal-ok]');
        if (!ok) return { err: 'no-dialog', count, barShown };
        ok.click();
        await new Promise((r) => setTimeout(r, 1600));
        return {
          count,
          barShown,
          left: document.querySelectorAll('.kv-pick').length,
          empty: /暂无键/.test(((document.getElementById('kv-list') || {}).textContent || '')),
        };
      })()`);
      console.log('KV 批量删除:', JSON.stringify(kvDel));
      if (kvDel.err) errors.push(`KV 批量删除没有弹出确认框（${kvDel.err}）`);
      else if (!kvDel.barShown) errors.push('KV 全选没有联动出批量操作条');
      else if (kvDel.count !== String(kvOpen.n)) errors.push(`KV 已选计数不对（${kvDel.count} / 应为 ${kvOpen.n}）`);
      else if (kvDel.left !== 0 || !kvDel.empty) errors.push(`KV 批量删除后仍剩 ${kvDel.left} 个键`);
      else console.log('KV 批量删除: 正常');
    }

    // ===== Worker 运行配置：绑定必须真的显示出来，且「保存明文变量」不能把资源绑定清空 =====
    // 这里曾经有个真 bug：接口返回的是 CF 信封 {success, result}，前端却直接读 settingsRes.bindings，
    // 于是绑定永远是空数组——卡片上显示"没有绑定"，而保存时提交的 bindings 就是 []，
    // 一次"改个变量值"就把 KV/R2/D1 绑定全删了。
    await evaluate(`location.hash = '#/workers'`);
    await sleep(1200);
    await evaluate(`(() => {
      const b = document.querySelector('[data-w-info="demo-worker"]');
      if (b) b.click();
    })()`);
    let diag = null;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      diag = await evaluate(`(() => {
        const t = document.body.textContent;
        return document.getElementById('w-vars') ? { hasVars: true, hasKv: t.includes('DEMO_KV'), hasVar: t.includes('API_BASE') } : null;
      })()`);
      if (diag) break;
    }
    if (!diag) errors.push('Worker 运行配置卡片没有渲染');
    else if (!diag.hasKv) errors.push('运行配置里看不到已有的 KV 绑定（信封没有解包？）');

    // 不改任何值直接保存：资源绑定必须原样保留
    const keepBindings = await evaluate(`(async () => {
      document.getElementById('w-vars').click();
      await new Promise((r) => setTimeout(r, 200));
      const save = document.getElementById('v-save');
      if (!save) return { err: 'no-editor' };
      save.click();
      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const info = document.querySelector('[data-w-info="demo-worker"]');
        const t = document.body.textContent;
        if (info && t.includes('DEMO_KV') && !document.getElementById('v-save')) return { reopened: true };
      }
      return { reopened: false };
    })()`);
    if (keepBindings.err) errors.push('「编辑明文变量」编辑器没有打开');
    else if (!keepBindings.reopened) errors.push('保存明文变量后卡片没有回到运行配置');
    else {
      // 再从服务端读一次，确认 KV 绑定确实还在（不是界面上残留）
      const still = await evaluate(`(async () => {
        const t = localStorage.getItem('cf_token');
        const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
        const r = await (await fetch('/api/cf/' + acc.id + '/accounts/' + acc.cfAccountId + '/workers/scripts/demo-worker/settings',
          { headers: { Authorization: 'Bearer ' + t } })).json();
        const list = (r.result && r.result.bindings) || [];
        return { total: list.length, names: list.map((x) => x.name), plain: list.filter((x) => x.type === 'plain_text').length };
      })()`);
      if (!still.names.includes('DEMO_KV')) {
        errors.push(`保存明文变量后 KV 绑定被清空了（剩余 ${still.total} 个：${still.names.join(',')}）`);
      } else if (still.plain !== 1) {
        errors.push(`明文变量数量异常（${still.plain} 个），保存逻辑可能重复追加`);
      } else {
        console.log('Worker 运行配置与保存: 绑定未被清空');
      }
    }

    // ===== Worker 定时触发器：能读出来 + 能改 =====
    // 之前这一块永远是"未配置"（桩没有 schedules 语义，前端又用 .catch 吞掉了 404），
    // 等于这个功能从来没被真正验证过。
    await evaluate(`location.hash = '#/workers'`);
    await sleep(1300);
    await evaluate(`(() => {
      const b = document.querySelector('[data-w-info="demo-worker"]');
      if (b) b.click();
    })()`);
    let cronDiag = null;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      cronDiag = await evaluate(`(() => {
        const edit = document.getElementById('w-crons');
        return edit ? { hasEdit: true, hasCron: document.body.textContent.includes('*/5 * * * *') } : null;
      })()`);
      if (cronDiag) break;
    }
    if (!cronDiag) errors.push('Worker 诊断卡片没有渲染（找不到定时触发器编辑按钮）');
    else if (!cronDiag.hasCron) errors.push('诊断卡片里看不到已有的 cron 表达式（读取链路不通）');
    else {
      const saved = await evaluate(`(async () => {
        document.getElementById('w-crons').click();
        await new Promise((r) => setTimeout(r, 200));
        const ta = document.getElementById('cron-list');
        if (!ta) return { err: 'no-editor' };
        const before = ta.value;
        ta.value = '0 3 * * *';
        document.getElementById('cron-save').click();
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const edit = document.getElementById('w-crons');
          if (edit && document.body.textContent.includes('0 3 * * *')) return { before, ok: true };
        }
        return { before, ok: false };
      })()`);
      if (saved.err) errors.push('定时触发器编辑器没有打开');
      else if (!/\/5 \* \* \* \*/.test(saved.before)) errors.push('编辑器没有带出已有表达式');
      else if (!saved.ok) errors.push('保存 cron 后诊断卡片没有刷新出新值');
      else console.log('Worker 定时触发器: 读取与修改正常');
    }

    // ===== Worker 资源绑定：新增/移除 KV 绑定，提交完整 bindings 且不丢旧绑定与明文变量 =====
    await evaluate(`location.hash = '#/workers'`);
    await sleep(1200);
    await evaluate(`(() => {
      const b = document.querySelector('[data-w-info="demo-worker"]');
      if (b) b.click();
    })()`);
    let bindBtn = false;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      bindBtn = await evaluate(`!!document.getElementById('w-bindings')`);
      if (bindBtn) break;
    }
    if (!bindBtn) errors.push('Worker 运行配置缺少「编辑绑定」入口');
    else {
      const added = await evaluate(`(async () => {
        document.getElementById('w-bindings').click();
        for (let i = 0; i < 24; i++) {
          await new Promise((r) => setTimeout(r, 250));
          if (document.getElementById('wb-type')) break;
        }
        const type = document.getElementById('wb-type');
        const target = document.getElementById('wb-target');
        if (!type || !target) return { err: 'no-editor' };
        const types = [...type.options].map((o) => o.value);
        type.value = 'kv_namespace';
        type.dispatchEvent(new Event('change'));
        const opts = [...target.options].map((o) => o.value);
        document.getElementById('wb-name').value = 'UI_KV';
        document.getElementById('wb-add').click();
        await new Promise((r) => setTimeout(r, 200));
        const listText = (document.getElementById('wb-list') || {}).textContent || '';
        if (!listText.includes('UI_KV')) return { err: 'not-added', opts, types };
        // Service 绑定：目标来自 workers/scripts
        type.value = 'service';
        type.dispatchEvent(new Event('change'));
        const serviceOpts = [...target.options].map((o) => o.value);
        if (serviceOpts.includes('demo-worker')) target.value = 'demo-worker';
        document.getElementById('wb-name').value = 'AUTH_SERVICE';
        document.getElementById('wb-add').click();
        await new Promise((r) => setTimeout(r, 200));
        // Queue 绑定：目标来自 queues
        type.value = 'queue';
        type.dispatchEvent(new Event('change'));
        const queueOpts = [...target.options].map((o) => o.value);
        if (queueOpts.includes('demo-queue')) target.value = 'demo-queue';
        document.getElementById('wb-name').value = 'JOBS';
        document.getElementById('wb-add').click();
        await new Promise((r) => setTimeout(r, 200));
        const listText2 = (document.getElementById('wb-list') || {}).textContent || '';
        if (!listText2.includes('AUTH_SERVICE') || !listText2.includes('JOBS')) {
          return { err: 'service-queue-not-added', opts, types, serviceOpts, queueOpts };
        }
        document.getElementById('wb-save').click();
        for (let i = 0; i < 24; i++) {
          await new Promise((r) => setTimeout(r, 250));
          if (!document.getElementById('wb-save') && (document.body.textContent || '').includes('DEMO_KV')) break;
        }
        const t = localStorage.getItem('cf_token');
        const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
        const r = await (await fetch('/api/cf/' + acc.id + '/accounts/' + acc.cfAccountId + '/workers/scripts/demo-worker/settings',
          { headers: { Authorization: 'Bearer ' + t } })).json();
        const list = (r.result && r.result.bindings) || [];
        return {
          opts, types, serviceOpts, queueOpts,
          names: list.map((x) => x.name),
          uiKv: list.find((x) => x.name === 'UI_KV'),
          authService: list.find((x) => x.name === 'AUTH_SERVICE'),
          jobs: list.find((x) => x.name === 'JOBS'),
          oldKv: list.find((x) => x.name === 'DEMO_KV'),
          plain: list.find((x) => x.name === 'API_BASE'),
        };
      })()`);
      if (added.err) errors.push(`Worker 绑定编辑器异常（${added.err}）`);
      else if (!added.opts || !added.opts.includes('ns-demo')) errors.push(`绑定目标下拉没有列出已有 KV（${JSON.stringify(added.opts)}）`);
      else if (!added.types || !added.types.includes('service') || !added.types.includes('queue')) {
        errors.push(`绑定类型下拉缺少 Service / Queue（${JSON.stringify(added.types)}）`);
      } else if (!added.serviceOpts || !added.serviceOpts.includes('demo-worker')) {
        errors.push(`Service 绑定目标下拉没有列出 Worker 脚本（${JSON.stringify(added.serviceOpts)}）`);
      } else if (!added.queueOpts || !added.queueOpts.includes('demo-queue')) {
        errors.push(`Queue 绑定目标下拉没有列出队列（${JSON.stringify(added.queueOpts)}）`);
      } else if (!added.uiKv || added.uiKv.type !== 'kv_namespace' || added.uiKv.namespace_id !== 'ns-demo') {
        errors.push(`新增 KV 绑定没有正确落库（${JSON.stringify(added.names)}）`);
      } else if (!added.authService || added.authService.type !== 'service' || added.authService.service !== 'demo-worker'
        || added.authService.environment !== 'production') {
        errors.push(`新增 Service 绑定没有正确落库（${JSON.stringify(added.authService)}）`);
      } else if (!added.jobs || added.jobs.type !== 'queue' || added.jobs.queue_name !== 'demo-queue') {
        errors.push(`新增 Queue 绑定没有正确落库（${JSON.stringify(added.jobs)}）`);
      } else if (!added.oldKv || !added.plain) {
        errors.push(`保存绑定后原有绑定丢失（${JSON.stringify(added.names)}）`);
      } else {
        const removed = await evaluate(`(async () => {
          document.getElementById('w-bindings').click();
          for (let i = 0; i < 24; i++) {
            await new Promise((r) => setTimeout(r, 250));
            if (document.getElementById('wb-type')) break;
          }
          const removeByName = async (label) => {
            const rows = [...document.querySelectorAll('#wb-list tbody tr')];
            const row = rows.find((tr) => tr.textContent.includes(label));
            const del = row && row.querySelector('[data-wb-del]');
            if (!del) return false;
            del.click();
            for (let i = 0; i < 20; i++) {
              await new Promise((r) => setTimeout(r, 200));
              const ok = document.querySelector('[data-modal-ok]');
              if (ok) { ok.click(); break; }
            }
            await new Promise((r) => setTimeout(r, 250));
            return true;
          };
          if (!(await removeByName('UI_KV'))) return { err: 'no-del-kv' };
          if (!(await removeByName('JOBS'))) return { err: 'no-del-queue' };
          const afterList = (document.getElementById('wb-list') || {}).textContent || '';
          if (afterList.includes('UI_KV') || afterList.includes('JOBS')) return { err: 'not-removed-from-list' };
          document.getElementById('wb-save').click();
          for (let i = 0; i < 24; i++) {
            await new Promise((r) => setTimeout(r, 250));
            if (!document.getElementById('wb-save') && (document.body.textContent || '').includes('DEMO_KV')) break;
          }
          const t = localStorage.getItem('cf_token');
          const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
          const r = await (await fetch('/api/cf/' + acc.id + '/accounts/' + acc.cfAccountId + '/workers/scripts/demo-worker/settings',
            { headers: { Authorization: 'Bearer ' + t } })).json();
          const list = (r.result && r.result.bindings) || [];
          return {
            names: list.map((x) => x.name),
            oldKv: !!list.find((x) => x.name === 'DEMO_KV'),
            oldPlain: !!list.find((x) => x.name === 'API_BASE'),
            authService: !!list.find((x) => x.name === 'AUTH_SERVICE' && x.type === 'service'),
          };
        })()`);
        if (removed.err) errors.push(`Worker 绑定移除流程异常（${removed.err}）`);
        else if (removed.names.includes('UI_KV')) errors.push('界面移除后 KV 绑定仍在服务端');
        else if (removed.names.includes('JOBS')) errors.push('界面移除后 Queue 绑定仍在服务端');
        else if (!removed.authService) errors.push('移除 KV/Queue 绑定后 Service 绑定丢失');
        else if (!removed.oldKv || !removed.oldPlain) errors.push(`移除一条绑定后其它绑定丢失（${JSON.stringify(removed.names)}）`);
        else console.log('Worker 绑定编辑: KV / Service / Queue 新增/移除与完整提交正常');
      }
    }

    // ===== R2 桶配置：生命周期规则与自定义域 =====
    // 这两块最容易"看起来能用"：读到了就渲染，写入是整体替换（PUT），
    // 所以必须验证「加一条不会把老规则顶掉」，而不只是"点了没报错"。
    await evaluate(`location.hash = '#/r2'`);
    await sleep(1300);
    await evaluate(`(() => {
      const b = document.querySelector('[data-r2-lc="demo-bucket"]');
      if (b) b.click();
    })()`);
    let lcDlg = null;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      lcDlg = await evaluate(`(() => {
        const d = document.querySelector('.dialog-body');
        if (!d) return null;
        const t = d.textContent;
        return { hasExisting: t.includes('logs/') && t.includes('7 天后删除'), leak: /undefined|NaN/.test(t) };
      })()`);
      if (lcDlg) break;
    }
    if (!lcDlg) errors.push('生命周期面板没有渲染（点「生命周期」没反应）');
    else if (lcDlg.leak) errors.push('生命周期面板出现 undefined/NaN');
    else if (!lcDlg.hasExisting) errors.push('生命周期面板没读到已有规则（logs/ · 7 天）');
    else {
      const added = await evaluate(`(async () => {
        document.getElementById('lc-prefix').value = 'ui/';
        document.getElementById('lc-days').value = '14';
        document.getElementById('lc-add').click();
        for (let i = 0; i < 24; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const t = (document.querySelector('.dialog-body') || {}).textContent || '';
          if (t.includes('ui/') && t.includes('14 天后删除')) return { ok: true, keptOld: t.includes('logs/') };
        }
        return { ok: false };
      })()`);
      if (!added.ok) errors.push('添加生命周期规则后面板没有刷新');
      else if (!added.keptOld) errors.push('添加规则后原规则消失了（整体替换把它顶掉了）');
      else console.log('R2 生命周期: 读取与新增正常');
    }
    await evaluate(`(() => {
      const b = document.querySelector('[data-dialog-close]');
      if (b) b.click();
    })()`);
    await sleep(400);

    await evaluate(`(() => {
      const b = document.querySelector('[data-r2-dom="demo-bucket"]');
      if (b) b.click();
    })()`);
    let dmDlg = null;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      dmDlg = await evaluate(`(() => {
        const d = document.querySelector('.dialog-body');
        if (!d) return null;
        const t = d.textContent;
        return { hasCustom: t.includes('cdn.example.com'), hasManaged: /\\.r2\\.dev/.test(t), leak: /undefined|NaN/.test(t) };
      })()`);
      if (dmDlg) break;
    }
    if (!dmDlg) errors.push('自定义域面板没有渲染（点「自定义域」没反应）');
    else if (dmDlg.leak) errors.push('自定义域面板出现 undefined/NaN');
    else if (!dmDlg.hasCustom) errors.push('自定义域面板没读到已绑定的域名');
    else if (!dmDlg.hasManaged) errors.push('自定义域面板没显示托管域（*.r2.dev）');
    else {
      const added = await evaluate(`(async () => {
        document.getElementById('dm-domain').value = 'ui.example.com';
        document.getElementById('dm-add').click();
        for (let i = 0; i < 24; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const t = (document.querySelector('.dialog-body') || {}).textContent || '';
          if (t.includes('ui.example.com')) return { ok: true, keptOld: t.includes('cdn.example.com') };
        }
        return { ok: false };
      })()`);
      if (!added.ok) errors.push('绑定域名后面板没有刷新出新域名');
      else if (!added.keptOld) errors.push('绑定新域名后原有域名消失了');
      else console.log('R2 自定义域: 读取与绑定正常');
    }
    await evaluate(`(() => {
      const b = document.querySelector('[data-dialog-close]');
      if (b) b.click();
    })()`);
    await sleep(300);

    // ===== R2 桶 CORS：打开弹窗 → 非法 origin 被前端拦住 → 添加 → 服务端读回 → 删除并读回 =====
    const corsFlow = await evaluate(`(async () => {
      const waitFor = async (fn, ms = 6000) => {
        for (let i = 0; i < ms / 150; i++) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      };
      const t = localStorage.getItem('cf_token');
      const h = { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' };
      const acc = (await (await fetch('/api/accounts', { headers: h })).json()).accounts[0];
      const url = '/api/r2/' + acc.id + '/cors?bucket=demo-bucket';
      const readCors = async () => (await (await fetch(url, { headers: h })).json()).rules || [];
      const btn = document.querySelector('[data-r2-cors="demo-bucket"]');
      if (!btn) return { err: 'no-cors-button' };
      btn.click();
      const body = await waitFor(() => {
        const d = document.querySelector('.dialog-body');
        return d && d.textContent.includes('https://app.example.com') ? d : null;
      });
      if (!body) return { err: 'dialog-not-shown' };
      const before = await readCors();
      document.getElementById('cors-origins').value = 'https://bad.example.com/path';
      document.getElementById('cors-add').click();
      await new Promise((r) => setTimeout(r, 300));
      const badBlocked = (await readCors()).length === before.length;
      document.getElementById('cors-origins').value = 'https://ui.example.com, https://*.ui.example.org';
      document.getElementById('cors-m-PUT').checked = true;
      document.getElementById('cors-headers').value = 'authorization, content-type';
      document.getElementById('cors-expose').value = 'ETag';
      document.getElementById('cors-maxage').value = '1200';
      document.getElementById('cors-add').click();
      const added = await waitFor(() => {
        const d = document.querySelector('.dialog-body');
        const t = d ? d.textContent : '';
        return t.includes('https://ui.example.com') && t.includes('1200') ? d : null;
      });
      if (!added) return { err: 'add-not-reflected', badBlocked };
      const afterAdd = await readCors();
      const nw = afterAdd.find((r) => r.allowed && r.allowed.origins && r.allowed.origins.includes('https://ui.example.com'));
      if (!nw) return { err: 'add-not-persisted', afterAdd };
      const delBtn = document.querySelector('[data-cors-del="' + afterAdd.indexOf(nw) + '"]');
      if (!delBtn) return { err: 'no-del-button' };
      delBtn.click();
      const ok = await waitFor(() => document.querySelector('[data-modal-ok]'));
      if (!ok) return { err: 'no-del-confirm' };
      ok.click();
      await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-cors-del]')];
        const d = document.querySelector('.dialog-body');
        return rows.length === before.length && d && !d.textContent.includes('https://ui.example.com') ? rows : null;
      });
      const afterDel = await readCors();
      const closeBtn = document.querySelector('[data-dialog-close]');
      if (closeBtn) closeBtn.click();
      return {
        beforeLen: before.length, badBlocked,
        newOrigins: nw.allowed.origins, methods: nw.allowed.methods, hdrs: nw.allowed.headers,
        expose: nw.exposeHeaders, maxAge: nw.maxAgeSeconds,
        afterDelLen: afterDel.length, keptOld: afterDel.some((r) => r.id === 'cors1'),
      };
    })()`);
    console.log('R2 CORS 配置:', JSON.stringify(corsFlow));
    if (corsFlow.err) errors.push(`R2 CORS 流程中断（${corsFlow.err}）`);
    else if (!corsFlow.badBlocked) errors.push('非法 CORS origin（带路径）没有被前端拦住');
    else if (!Array.isArray(corsFlow.newOrigins) || corsFlow.newOrigins.length !== 2
      || !corsFlow.newOrigins.includes('https://*.ui.example.org')
      || !Array.isArray(corsFlow.methods) || !corsFlow.methods.includes('PUT')
      || !Array.isArray(corsFlow.hdrs) || !corsFlow.hdrs.includes('authorization')
      || !Array.isArray(corsFlow.expose) || !corsFlow.expose.includes('ETag')
      || corsFlow.maxAge !== 1200) {
      errors.push(`CORS 规则读回不对（${JSON.stringify(corsFlow)}）`);
    } else if (corsFlow.afterDelLen !== corsFlow.beforeLen || !corsFlow.keptOld) {
      errors.push(`删除 CORS 规则后列表不对（${JSON.stringify(corsFlow)}）`);
    } else console.log('R2 CORS 配置: 正常');

    // 再从服务端读一次：落库了才算数（界面刷新只说明前端自己记住了）
    const r2persist = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const h = { Authorization: 'Bearer ' + t };
      const acc = (await (await fetch('/api/accounts', { headers: h })).json()).accounts[0];
      const lc = await (await fetch('/api/r2/' + acc.id + '/lifecycle?bucket=demo-bucket', { headers: h })).json();
      const dm = await (await fetch('/api/r2/' + acc.id + '/domains?bucket=demo-bucket', { headers: h })).json();
      return {
        rules: (lc.rules || []).map((r) => (r.conditions && r.conditions.prefix) || ''),
        domains: (dm.custom || []).map((d) => d.domain),
      };
    })()`);
    if (!r2persist.rules.includes('ui/') || !r2persist.rules.includes('logs/')) {
      errors.push(`生命周期规则没有正确落库（${JSON.stringify(r2persist.rules)}）`);
    } else if (!r2persist.domains.includes('ui.example.com')) {
      errors.push(`自定义域没有落库（${JSON.stringify(r2persist.domains)}）`);
    } else {
      console.log('R2 桶配置落库: 规则与域名都已保存');
    }
  }

  // 逐个路由渲染：无凭据时应显示空态/错误态，但不得抛异常
  const routes = ['#/dashboard', '#/overview', '#/accounts', '#/zones', '#/analytics', '#/email', '#/workers',
    '#/kv', '#/r2', '#/d1', '#/pages', '#/cache', '#/cache-rules', '#/page-rules', '#/rules', '#/transform', '#/tls', '#/firewall',
    '#/console', '#/audit', '#/alerts', '#/settings'];
  const broken = [];
  for (const r of routes) {
    const before = errors.length;
    await evaluate(`location.hash = ${JSON.stringify(r)}`);
    // 等待视图渲染完成（最多 3s）
    let info = { len: 0, title: '', text: '' };
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      info = await evaluate(`(() => ({
        len: (document.getElementById('view') || {}).innerHTML?.length || 0,
        title: (document.getElementById('page-title') || {}).textContent || '',
        text: ((document.getElementById('view') || {}).textContent || '').replace(/\\s+/g,' ').slice(0, 400),
      }))()`);
      if (info.len > 40) break;
    }
    // 渲染出来的文字里不该出现 JS 值漏到界面的痕迹：模板访问 undefined 字段会印出 "undefined"，
    // 数字格式化失败会印出 "NaN" —— 这两种既不会让 innerHTML 变短，也不会抛异常，光看长度看不出来。
    const leaks = ['undefined', 'NaN', '[object Object]'].filter((k) => info.text.includes(k));
    const newErrs = errors.slice(before);
    const ok = info.len > 40 && newErrs.length === 0 && leaks.length === 0;
    if (leaks.length) errors.push(`${r} 渲染结果含未定义值: ${leaks.join('/')}`);
    if (!ok) broken.push({ route: r, len: info.len, errs: newErrs, leaks });
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${r.padEnd(14)} len=${info.len} ${info.text.slice(0, 60).trim()}`);
    if (process.env.DUMP_ROUTES === '1') console.log(`    └ ${info.text.trim()}`);
  }

  // 时间显示：必须是浏览器本地时区，而不是把服务器存的 UTC 原样印出来。
  // 把浏览器时区钉成 Asia/Shanghai（UTC+8）再断言"最新一行的时间约等于现在"：
  // 若哪天有人把 fmtTime 改回 slice(0,19)，这里会立刻差出整整 8 小时。
  // 注意：CI 里 TZ 常常本来就是 UTC，那种环境下这条断言是失效的 —— 所以必须显式钉时区。
  await send(ws, 'Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
  await evaluate(`location.hash = '#/audit'`);
  await sleep(1600);
  const tz = await evaluate(`(() => {
    const parse = (s) => {
      const m = /^(\\d{4})-(\\d{2})-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2})$/.exec(s || '');
      return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN;
    };
    const cells = [...document.querySelectorAll('.col-time')].map((c) => c.textContent.trim());
    const newest = parse(cells[0]);
    return {
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      offsetMin: -new Date().getTimezoneOffset(),
      cells: cells.slice(0, 2),
      skewSec: Number.isNaN(newest) ? null : Math.round((Date.now() - newest) / 1000),
      hasHint: /时间为本地时区/.test((document.getElementById('view') || {}).textContent || ''),
    };
  })()`);
  console.log('时间显示:', JSON.stringify(tz));
  if (tz.zone !== 'Asia/Shanghai' || tz.offsetMin !== 480) {
    errors.push(`时区覆盖未生效（${tz.zone} / ${tz.offsetMin}min），本项检查失去意义`);
  } else if (tz.skewSec === null) {
    errors.push('审计表里读不到时间列（.col-time 未渲染）');
  } else if (Math.abs(tz.skewSec) > 600) {
    errors.push(`审计时间没按本地时区显示：最新一行与现在相差 ${tz.skewSec}s（UTC+8 下按 UTC 呈现会差 28800s）`);
  } else if (!tz.hasHint) {
    errors.push('日志窗口提示里没说明「时间为本地时区」');
  } else {
    console.log('时间按本地时区显示: 正常');
  }
  await send(ws, 'Emulation.setTimezoneOverride', { timezoneId: '' });

  // 告警历史卡片：结构 + 筛选控件；没有数据时必须是明确空态而不是空白（含"为什么没记录"的说明）
  await evaluate(`location.hash = '#/alerts'`);
  await sleep(1700);
  const hist = await evaluate(`(() => {
    const card = document.getElementById('alert-history');
    if (!card) return { err: '告警历史卡片未渲染' };
    return {
      selects: card.querySelectorAll('select').length,
      rows: card.querySelectorAll('tbody tr').length,
      hasExport: !!document.getElementById('ah-export'),
      empty: /还没有告警历史/.test(card.textContent),
      meta: /回溯/.test(card.textContent),
    };
  })()`);
  console.log('告警历史卡片:', JSON.stringify(hist));
  if (hist.err) errors.push(hist.err);
  else {
    if (hist.selects !== 2) errors.push('告警历史缺少「规则/结果」筛选');
    if (!hist.hasExport) errors.push('告警历史缺少导出按钮');
    if (hist.rows === 0 && !hist.empty) errors.push('告警历史无数据时未显示空态');
    if (hist.rows > 0 && !hist.meta) errors.push('告警历史缺少回溯窗口提示');
    else if (hist.rows > 0) console.log('告警历史渲染: 正常');
  }

  // 规则类型下拉：类型表由服务端下发（前端不硬编码），新增类型必须真的出现在界面上，
  // 且选中后单位/取值范围跟着切换——否则新建规则时会用上一个类型的阈值语义。
  const typeInfo = await evaluate(`(() => {
    const sel = document.getElementById('al-type');
    if (!sel) return { err: '找不到规则类型下拉' };
    const opts = [...sel.options].map((o) => ({ v: o.value, t: o.textContent }));
    if (!opts.some((o) => o.v === 'worker_errors')) return { opts };
    sel.value = 'worker_errors';
    sel.dispatchEvent(new Event('change'));
    return {
      opts,
      unit: (document.getElementById('al-unit') || {}).textContent || '',
      hint: (document.getElementById('al-hint') || {}).textContent || '',
      threshold: (document.getElementById('al-threshold') || {}).value,
    };
  })()`);
  if (typeInfo.err) errors.push(typeInfo.err);
  else if (!typeInfo.opts.some((o) => o.v === 'worker_errors')) {
    errors.push('规则类型下拉里没有「Worker 异常率」（服务端类型表没下发？）');
  } else if (typeInfo.unit !== '%' || !/Worker/.test(typeInfo.hint) || !typeInfo.threshold) {
    errors.push('选中 Worker 类型后单位/说明/默认阈值没有跟着切换');
  } else {
    console.log('告警类型下拉: Worker 异常率可用（默认阈值 ' + typeInfo.threshold + ' ' + typeInfo.unit + '）');
  }

  // 设置页的「日志外发」卡片：状态由服务端下发，未配置时也必须说清「未配置」而不是空白
  await evaluate(`location.hash = '#/settings'`);
  await sleep(1500);
  const lf = await evaluate(`(() => {
    const box = document.getElementById('lf-box');
    if (!box) return { err: '设置页没有日志外发卡片' };
    const badge = document.getElementById('lf-badge');
    const t = box.textContent || '';
    return { badge: badge ? badge.textContent.trim() : '', leak: /undefined|NaN/.test(t), empty: !t.trim() };
  })()`);
  if (lf.err) errors.push(lf.err);
  else if (lf.empty) errors.push('日志外发卡片没有内容（接口失败也没有提示？）');
  else if (lf.leak) errors.push('日志外发卡片出现 undefined/NaN');
  else console.log('日志外发卡片:', lf.badge || '(无徽标)');

  // 可选：批量操作的交互（勾选 → 批量条出现 → 五个动作按钮齐备）
  if (process.env.SEED_ACCOUNT === '1' && seededAccountId) {
    await evaluate(`location.hash = '#/zones'`);
    await sleep(1400);
    const batch = await evaluate(`(() => {
      const boxes = [...document.querySelectorAll('.zone-pick')];
      if (!boxes.length) return { boxes: 0 };
      boxes.forEach((b) => { b.checked = true; b.dispatchEvent(new Event('change')); });
      const bar = document.getElementById('zone-batch');
      const all = document.getElementById('zone-all');
      return {
        boxes: boxes.length,
        barVisible: !!bar && !bar.hidden,
        count: (document.getElementById('zone-count') || {}).textContent || '',
        buttons: bar ? bar.querySelectorAll('[data-batch]').length : 0,
        allChecked: !!all && all.checked === true,
      };
    })()`);
    console.log('批量操作条:', JSON.stringify(batch));
    if (!batch.barVisible || batch.buttons < 5) errors.push('勾选域名后批量操作条未出现');
    else console.log('批量选择交互: 正常');
    if (!batch.allChecked) errors.push('全选后表头复选框未同步勾选');
  }

  // 多账户总览切换凭据：多账户总览的「切换到此凭据」必须真的生效。
  // 这条以前只断言"页面上有这行文字"，而按钮里调的是 app.js 模块作用域的 render()——
  // 点下去必然 ReferenceError，页面不刷新但 state 已被改掉（下一次导航突然落到另一个账户）。
  // 因此必须真的点一次，并核对顶栏 #acc-select 跟着变（PM O-5：顶栏不更新的问题一起验）。
  if (process.env.SEED_ACCOUNT === '1' && seededAccountId) {
    const seed2 = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t };
      const ul = await (await fetch('/api/accounts', { headers: H })).json();
      const dup = (ul.accounts || []).find((a) => a.name === '第二账户');
      if (dup) return { status: 200, id: dup.id, reused: true };
      const r = await fetch('/api/accounts', {
        method: 'POST', headers: H,
        body: JSON.stringify({ name: '第二账户', token: 'stub-token-second-abcdefg' }),
      });
      const j = await r.json();
      return { status: r.status, id: j.account && j.account.id, error: j.error || null };
    })()`);
    if (seed2.status !== 200 || !seed2.id) {
      errors.push(`F17 准备第二个凭据失败：${seed2.status} ${seed2.error || ''}`);
    } else {
      await evaluate(`location.hash = '#/overview'`);
      await sleep(1800);
      const beforeErrs = errors.length;
      const sw = await evaluate(`(async () => {
        // 先记录当前账户：切换按钮每张卡一个，要点"不是当前那个"
        const cur = document.getElementById('acc-select') ? document.getElementById('acc-select').value : '';
        const btns = [...document.querySelectorAll('[data-switch]')];
        const target = ${JSON.stringify(seed2.id)};
        const btn = btns.find((b) => b.dataset.switch === target);
        if (!btn) return { err: '总览页没有目标账户的切换按钮', cur, count: btns.length };
        btn.click();
        // 等整壳重绘（rerender → viewOverview 会重新请求 /api/overview）
        let val = '';
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const sel = document.getElementById('acc-select');
          val = sel ? sel.value : '';
          if (val === target) break;
        }
        return {
          cur,
          target,
          val,
          hash: location.hash,
          stored: localStorage.getItem('cf_account'),
          toast: ((document.getElementById('toast-box') || {}).textContent || '').trim(),
          hasSwitchBtn: btns.length,
        };
      })()`);
      console.log('F17 切换凭据:', JSON.stringify(sw));
      const newErrs = errors.slice(beforeErrs);
      if (sw.err) errors.push(`F17 切换凭据异常：${sw.err}`);
      else if (newErrs.length) errors.push(`F17 切换凭据抛了未捕获异常：${newErrs.join(' / ')}`);
      else if (sw.val !== sw.target) errors.push(`F17 切换后顶栏凭据选择器没同步（${sw.cur} → ${sw.val}，期望 ${sw.target}）`);
      else if (sw.stored !== sw.target) errors.push(`F17 切换后 localStorage 未写入目标凭据（${sw.stored}）`);
      else console.log('F17 切换凭据 + 顶栏同步: 正常');

      // 切回原账户：后面的断言默认在第一个凭据上跑（R2 凭据也挂在它身上）
      const back = await evaluate(`(async () => {
        const target = ${JSON.stringify(seededAccountId)};
        const btn = [...document.querySelectorAll('[data-switch]')].find((b) => b.dataset.switch === target);
        if (!btn) return { err: '没有切回原账户的按钮' };
        btn.click();
        let val = '';
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const sel = document.getElementById('acc-select');
          val = sel ? sel.value : '';
          if (val === target) break;
        }
        return { val };
      })()`);
      if (back.err || back.val !== seededAccountId) {
        errors.push(`F17 切回原凭据失败（${back.err || back.val}）`);
      }
    }

    // 目标域名不可得报错：目标域名取不回来时必须明确报错，**绝不**静默回落到 zones[0]。
    // 旧实现是 `zones.some(id) ? id : zones[0].id`：51+ 域名的账户从第 2 页点进来，
    // 页面会显示另一个域名，接着"应用 SSL 模式"就改错了站点。
    // 这里用"上游根本不认识的 zone id"走同一条失败分支。
    // 注意不能用 32 位 hex 的假 id：cf-stub 对未知 hex id 会造一个 unknown.example（通配授权需要反查），
    // 那样单取是成功的，验不到 missing；用非 hex 的 id 才会真的 404。
    {
      const GHOST = 'g'.repeat(32);
      await evaluate(`localStorage.setItem('cf_zone', ${JSON.stringify(GHOST)}); location.reload();`);
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        if (await evaluate(`!!document.querySelector('.sidebar')`)) break;
      }
      await evaluate(`location.hash = '#/tls'`);
      await sleep(1800);
      const miss = await evaluate(`(() => ({
        hasSelect: !!document.getElementById('s-zone'),
        text: ((document.getElementById('view') || {}).textContent || '').replace(/\\s+/g, ' ').trim(),
      }))()`);
      console.log('F18 目标域名不可得:', JSON.stringify(miss));
      if (miss.hasSelect) errors.push('F18 目标域名取不回来时仍渲染了域名下拉（可能已回落到 zones[0]）');
      else if (!/无法加载该域名/.test(miss.text)) errors.push(`F18 目标域名不可得时没有报错（${miss.text.slice(0, 80)}）`);
      else if (/example\.com/.test(miss.text)) errors.push('F18 报错的同时仍显示/选中了别的域名（回落未被禁止）');
      else console.log('F18 目标域名不可得: 正确报错且未回落');

      // 还原：清掉临时 zone id，避免影响后续页面（不设 = 由页面选第一个，属正常默认而不是"回落"）
      await evaluate(`localStorage.setItem('cf_zone', ''); location.reload();`);
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        if (await evaluate(`!!document.querySelector('.sidebar')`)) break;
      }
    }
  }

  // 可选：域名级授权的交互（弹窗单选 / 置灰 / 保存后回写与服务端落库）
  if (process.env.SEED_ACCOUNT === '1' && seededAccountId) {
    const ZU = 'zoneuser1';
    const mkz = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t };
      // 幂等：上一次运行残留的同名用户先清掉，保证默认态一定是「不限域名」
      const ul = await (await fetch('/api/users', { headers: H })).json();
      for (const u of (ul.users || [])) {
        if (u.username === ${JSON.stringify(ZU)}) await fetch('/api/users/' + u.id, { method: 'DELETE', headers: H });
      }
      const r = await fetch('/api/users', {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: ${JSON.stringify(ZU)}, password: 'Zq9-zone-scope-x', role: 'viewer', all: true }),
      });
      const j = await r.json();
      return { status: r.status, error: j.error || null, zoneMode: j.user && j.user.scope && j.user.scope.zoneMode };
    })()`);
    console.log('种入域名范围测试用户:', JSON.stringify(mkz));
    if (mkz.status !== 200) errors.push(`创建域名范围测试用户失败：${mkz.status} ${mkz.error || ''}`);

    await evaluate(`location.hash = '#/settings'`);
    await sleep(1300);
    // 打开该用户行的「域名范围」弹窗（管理员那一行的按钮是禁用的）
    const modal = await evaluate(`(async () => {
      const rows = [...document.querySelectorAll('#users-box tbody tr')];
      const row = rows.find((r) => r.textContent.includes(${JSON.stringify(ZU)}));
      if (!row) return { err: '未找到用户行' };
      const btn = row.querySelector('[data-u-zone]');
      if (!btn) return { err: '未找到域名范围按钮' };
      if (btn.disabled) return { err: '域名范围按钮被误置灰' };
      btn.click();
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('.modal-overlay')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const ov = document.querySelector('.modal-overlay');
      if (!ov) return { err: '弹窗未打开' };
      const radios = [...ov.querySelectorAll('input[name=zmode]')];
      const boxes = [...ov.querySelectorAll('#zone-pick-list input[type=checkbox]')];
      const pat = ov.querySelector('#zone-patterns');
      const r0 = radios[0] ? radios[0].getBoundingClientRect() : { width: 0, height: 0 };
      return {
        radios: radios.length,
        defaultMode: (ov.querySelector('input[name=zmode]:checked') || {}).value || '',
        boxes: boxes.length,
        disabledWhenAll: boxes.length ? boxes.every((b) => b.disabled) : null,
        hasPatternInput: !!pat,
        patternDisabledWhenAll: pat ? pat.disabled : null,
        radioW: Math.round(r0.width), radioH: Math.round(r0.height),
      };
    })()`);
    console.log('域名范围弹窗:', JSON.stringify(modal));
    if (modal.err) errors.push(`域名范围弹窗异常：${modal.err}`);
    else {
      if (modal.radios !== 2) errors.push('域名范围弹窗未提供两个单选模式');
      if (modal.defaultMode !== 'all') errors.push('域名范围弹窗默认未选中「不限域名」');
      if (modal.boxes < 1) errors.push('域名范围弹窗未列出任何域名');
      if (modal.disabledWhenAll !== true) errors.push('选「不限域名」时域名勾选框未置灰');
      if (!modal.hasPatternInput) errors.push('域名范围弹窗缺少通配模式输入框');
      if (modal.patternDisabledWhenAll !== true) errors.push('选「不限域名」时通配输入框未置灰');
      // 单选框必须保持控件尺寸：曾被通用 input{width:100%} 拉成整行，把文字挤到最右
      if (modal.radioW > 24 || modal.radioH > 24) errors.push(`单选框被拉宽（${modal.radioW}x${modal.radioH}）`);
      else console.log('域名范围弹窗布局: 正常');
    }

    const save = await evaluate(`(async () => {
      const ov = document.querySelector('.modal-overlay');
      if (!ov) return { err: '弹窗已关闭' };
      const lr = ov.querySelector('input[name=zmode][value=list]');
      lr.checked = true;
      lr.dispatchEvent(new Event('change'));
      const enabled = [...ov.querySelectorAll('#zone-pick-list input[type=checkbox]')].filter((b) => !b.disabled);
      if (!enabled.length) return { err: '切到「仅授权」后勾选框仍不可用' };
      enabled[0].checked = true;
      const zoneId = enabled[0].value;
      ov.querySelector('[data-zone-ok]').click();
      for (let i = 0; i < 40; i++) {
        if (!document.querySelector('.modal-overlay')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 300));
      // 同下：表格要等重渲染，固定等待会读到旧行
      let cell = '';
      for (let i = 0; i < 24; i++) {
        const rows = [...document.querySelectorAll('#users-box tbody tr')];
        const row = rows.find((r) => r.textContent.includes(${JSON.stringify(ZU)}));
        cell = row ? row.children[4].textContent.trim() : '';
        if (/个域名/.test(cell)) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const t = localStorage.getItem('cf_token');
      const ur = await fetch('/api/users', { headers: { Authorization: 'Bearer ' + t } });
      const uj = await ur.json();
      const usr = (uj.users || []).find((u) => u.username === ${JSON.stringify(ZU)});
      return {
        zoneId,
        closed: !document.querySelector('.modal-overlay'),
        cell,
        toast: ((document.getElementById('toast-box') || {}).textContent || '').trim(),
        saved: usr ? { zoneMode: usr.scope.zoneMode, zoneIds: usr.scope.zoneIds, all: usr.scope.all } : null,
      };
    })()`);
    console.log('域名范围保存:', JSON.stringify(save));
    if (save.err) errors.push(`域名范围保存异常：${save.err}`);
    else {
      if (!save.closed) errors.push('保存后弹窗未关闭');
      if (!save.saved || save.saved.zoneMode !== 'list') errors.push('域名范围未落库为 list 模式');
      else if (!save.saved.zoneIds.includes(save.zoneId)) errors.push('勾选的域名未落库');
      if (save.saved && save.saved.all !== true) errors.push('仅改域名范围却改动了凭据范围（增量合并失效）');
      if (!/1 个域名/.test(save.cell)) errors.push(`域名范围列未回写（实际：${save.cell}）`);
      else console.log('域名范围回写: 正常');
    }

    // 通配模式：非法值必须被前端拦住（弹窗不关），合法值保存后列回写「N 条通配」
    const wild = await evaluate(`(async () => {
      const openModal = async () => {
        const rows = [...document.querySelectorAll('#users-box tbody tr')];
        const row = rows.find((r) => r.textContent.includes(${JSON.stringify(ZU)}));
        if (!row) return null;
        row.querySelector('[data-u-zone]').click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.modal-overlay')) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        return document.querySelector('.modal-overlay');
      };
      const ov = await openModal();
      if (!ov) return { err: '弹窗未打开' };
      const pi = ov.querySelector('#zone-patterns');
      if (!pi) return { err: '缺少通配输入框' };
      if (pi.disabled) return { err: '已是 list 模式但输入框仍被置灰' };

      // 非法模式：应提示错误并保持弹窗打开
      pi.value = 'not a domain';
      ov.querySelector('[data-zone-ok]').click();
      await new Promise((r) => setTimeout(r, 250));
      const stillOpen = !!document.querySelector('.modal-overlay');
      const errToast = ((document.getElementById('toast-box') || {}).textContent || '').trim();
      if (!stillOpen) return { err: '非法模式被当成合法值保存了' };

      // 合法值：保存并核对落库（故意用全角逗号，中文输入法下最常见，不能被当成域名的一部分）
      pi.value = '*.example.com，example.com';
      ov.querySelector('[data-zone-ok]').click();
      for (let i = 0; i < 40; i++) {
        if (!document.querySelector('.modal-overlay')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // 表格是「PUT 成功后再拉一次 /api/users」重渲染的，比弹窗关闭晚一拍：
      // 固定 sleep 会读到上一版的行（"1 个域名"），因此轮询等它落定。
      let cell = '';
      for (let i = 0; i < 24; i++) {
        const rows = [...document.querySelectorAll('#users-box tbody tr')];
        const row = rows.find((r) => r.textContent.includes(${JSON.stringify(ZU)}));
        cell = row ? row.children[4].textContent.trim() : '';
        if (/条通配/.test(cell)) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const t = localStorage.getItem('cf_token');
      const uj = await (await fetch('/api/users', { headers: { Authorization: 'Bearer ' + t } })).json();
      const usr = (uj.users || []).find((u) => u.username === ${JSON.stringify(ZU)});
      return {
        stillOpenOnInvalid: stillOpen,
        errToast,
        closed: !document.querySelector('.modal-overlay'),
        cell,
        saved: usr ? { patterns: usr.scope.zonePatterns, ids: usr.scope.zoneIds, all: usr.scope.all } : null,
      };
    })()`);
    console.log('通配模式:', JSON.stringify(wild));
    if (wild.err) errors.push(`通配模式交互异常：${wild.err}`);
    else {
      if (!wild.stillOpenOnInvalid) errors.push('非法通配模式未在前端拦截');
      if (!/不合法/.test(wild.errToast)) errors.push('非法通配模式未给出提示');
      if (!wild.closed) errors.push('合法通配模式保存后弹窗未关闭');
      const pats = (wild.saved && wild.saved.patterns) || [];
      if (pats.length !== 2) errors.push(`通配模式未落库（实际 ${pats.length} 条）`);
      if (wild.saved && wild.saved.ids.length !== 1) errors.push('保存通配时把已勾选的域名弄丢了');
      if (wild.saved && wild.saved.all !== true) errors.push('保存通配时改动了凭据范围');
      if (!/2 条通配/.test(wild.cell)) errors.push(`域名范围列未显示通配数（实际：${wild.cell}）`);
      else console.log('通配模式回写: 正常');
    }

    // 角色变更二次确认：角色是"三选一 + 二次确认"，且落到界面上写的那个角色。
    // 旧实现是轮换按钮：admin 点「降为只读」实际发 editor（被 store 静默丢弃，仍是 admin），
    // editor 点「升为管理员」实际发 viewer —— 文案与结果相反，且无需确认。
    const roleChange = await evaluate(`(async () => {
      const rowOf = () => [...document.querySelectorAll('#users-box tbody tr')]
        .find((r) => r.textContent.includes(${JSON.stringify(ZU)}));
      // 表格是"保存成功后重新拉 /api/users"再重渲染的，中间会短暂显示 loading：
      // 固定时刻读行会偶发读到 loading 态（表现为"未找到用户行"）。
      let row = null;
      for (let i = 0; i < 40; i++) {
        row = rowOf();
        if (row) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!row) return { err: '未找到用户行' };
      const sel = row.querySelector('select[data-u-role]');
      if (!sel) return { err: '角色列不是下拉选择器' };
      const before = sel.value;
      sel.value = 'editor';
      sel.dispatchEvent(new Event('change'));
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('[data-modal-ok]')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const ok = document.querySelector('[data-modal-ok]');
      const body = document.querySelector('.modal-body');
      if (!ok) { sel.value = before; return { err: '角色变更没有弹二次确认', before }; }
      const modalText = (body ? body.textContent : '').replace(/\\s+/g, ' ').trim();
      ok.click();
      // 注意不能只等 "select.value === editor"：那是我们自己刚设上去的，重渲染前也是这个值。
      // 必须等表格真的重渲染过一次（loadUsers 会整块替换，select 是新的 DOM 节点），
      // 否则既证明不了回写，也会在 loading 窗口里读到"没有用户行"。
      let uiValue = '';
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const r2 = rowOf();
        const s2 = r2 && r2.querySelector('select[data-u-role]');
        if (s2 && s2 !== sel) { uiValue = s2.value; break; }
      }
      const t = localStorage.getItem('cf_token');
      const uj = await (await fetch('/api/users', { headers: { Authorization: 'Bearer ' + t } })).json();
      const usr = (uj.users || []).find((u) => u.username === ${JSON.stringify(ZU)});
      return { before, modalText, uiValue, apiRole: usr ? usr.role : null, closed: !document.querySelector('[data-modal-ok]') };
    })()`);
    console.log('F20 角色变更:', JSON.stringify(roleChange));
    if (roleChange.err) errors.push(`F20 角色变更异常：${roleChange.err}`);
    else {
      if (roleChange.before !== 'viewer') errors.push(`F20 前置状态不对（期望 viewer，实际 ${roleChange.before}）`);
      if (!/只读/.test(roleChange.modalText) || !/可写/.test(roleChange.modalText)) {
        errors.push(`F20 二次确认文案没写明从哪个角色改到哪个（${roleChange.modalText.slice(0, 60)}）`);
      }
      if (roleChange.apiRole !== 'editor') errors.push(`F20 选「可写」后服务端角色不是 editor（${roleChange.apiRole}）`);
      else if (roleChange.uiValue !== 'editor') errors.push(`F20 变更后表格未回写 editor（${roleChange.uiValue}）`);
      else console.log('F20 角色改可写: 正常');
    }

    // 取消确认必须把下拉恢复成原值（否则界面显示新角色、服务端还是旧的）
    const roleCancel = await evaluate(`(async () => {
      const rowOf = () => [...document.querySelectorAll('#users-box tbody tr')]
        .find((r) => r.textContent.includes(${JSON.stringify(ZU)}));
      let row = null;
      for (let i = 0; i < 40; i++) {
        row = rowOf();
        if (row) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!row) return { err: '未找到用户行' };
      const sel = row.querySelector('select[data-u-role]');
      if (!sel) return { err: '未找到角色下拉' };
      sel.value = 'admin';
      sel.dispatchEvent(new Event('change'));
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('[data-modal-cancel]')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const cancel = document.querySelector('[data-modal-cancel]');
      if (!cancel) { sel.value = 'editor'; return { err: '没有确认框' }; }
      cancel.click();
      await new Promise((r) => setTimeout(r, 300));
      const r2 = rowOf();
      const s2 = r2 && r2.querySelector('select[data-u-role]');
      const t = localStorage.getItem('cf_token');
      const uj = await (await fetch('/api/users', { headers: { Authorization: 'Bearer ' + t } })).json();
      const usr = (uj.users || []).find((u) => u.username === ${JSON.stringify(ZU)});
      return { uiValue: s2 ? s2.value : '', apiRole: usr ? usr.role : null };
    })()`);
    console.log('F20 取消确认:', JSON.stringify(roleCancel));
    if (roleCancel.err) errors.push(`F20 取消确认异常：${roleCancel.err}`);
    else if (roleCancel.uiValue !== 'editor' || roleCancel.apiRole !== 'editor') {
      errors.push(`F20 取消后没有恢复原值（下拉 ${roleCancel.uiValue} / 服务端 ${roleCancel.apiRole}）`);
    } else console.log('F20 取消确认恢复原值: 正常');
  }

  // 备份与恢复：控件齐全 + 「覆盖恢复」必须被确认输入解锁 + 导出真的能走通
  {
    await evaluate(`location.hash = '#/settings'`);
    await sleep(600);
    const bk = await evaluate(`(async () => {
      const pass = document.getElementById('bk-pass');
      const pass2 = document.getElementById('bk-pass2');
      const file = document.getElementById('bk-file');
      const expBtn = document.getElementById('bk-export');
      const applyBox = document.getElementById('bk-apply');
      const restoreBtn = document.getElementById('bk-restore');
      const confirmEl = document.getElementById('bk-confirm');
      const inspBtn = document.getElementById('bk-inspect');
      if (!pass || !pass2 || !file || !expBtn || !applyBox || !restoreBtn || !confirmEl || !inspBtn) {
        return { err: '备份卡片控件不全' };
      }

      // 默认：恢复区隐藏、"覆盖恢复"禁用
      const hiddenByDefault = applyBox.style.display === 'none';
      const disabledByDefault = restoreBtn.disabled === true;

      // 输入 RESTORE 才解锁（大小写不敏感），输错立刻锁回去
      confirmEl.value = 'RESTORE';
      confirmEl.dispatchEvent(new Event('input'));
      const unlocked = restoreBtn.disabled === false;
      confirmEl.value = 'restore';
      confirmEl.dispatchEvent(new Event('input'));
      const caseInsensitive = restoreBtn.disabled === false;
      confirmEl.value = 'nope';
      confirmEl.dispatchEvent(new Event('input'));
      const reLocked = restoreBtn.disabled === true;

      // 两次口令不一致：前端必须拦住，且不发起请求
      pass.value = 'aaaaaaaaaa1';
      pass2.value = 'bbbbbbbbbb2';
      expBtn.click();
      await new Promise((r) => setTimeout(r, 400));
      const mismatchCaught = /不一致/.test((document.getElementById('toast-box') || {}).textContent || '');

      // 口令一致：真的导出一次，成功提示必须出现
      pass.value = 'ui-check-pass-1';
      pass2.value = 'ui-check-pass-1';
      expBtn.click();
      let hint = '';
      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 250));
        hint = (document.getElementById('bk-export-msg') || {}).textContent || '';
        if (/已导出/.test(hint)) break;
      }
      return {
        hiddenByDefault, disabledByDefault, unlocked, caseInsensitive, reLocked,
        mismatchCaught, exportedHint: hint.replace(/\\s+/g, ' ').trim().slice(0, 80),
        isFileInput: file.type === 'file',
      };
    })()`);
    console.log('备份与恢复卡片:', JSON.stringify(bk));
    if (bk.err) errors.push(bk.err);
    else {
      if (!bk.isFileInput) errors.push('备份恢复区没有文件选择控件');
      if (!bk.hiddenByDefault) errors.push('恢复确认区默认应为隐藏');
      if (!bk.disabledByDefault) errors.push('「覆盖恢复」默认应为禁用');
      if (!bk.unlocked) errors.push('输入 RESTORE 后「覆盖恢复」未解锁');
      if (!bk.caseInsensitive) errors.push('确认词大小写处理不正确');
      if (!bk.reLocked) errors.push('确认词被改错后「覆盖恢复」未重新禁用');
      if (!bk.mismatchCaught) errors.push('两次口令不一致时未在前端拦截');
      if (!/已导出/.test(bk.exportedHint)) errors.push(`导出未给出成功提示（实际：${bk.exportedHint}）`);
      else console.log('备份导出交互: 正常');
    }
  }

  // 自动备份：状态区渲染 + 密钥字段永不回填 + 保存/测试连接/立即备份/启用四个动作真的能走通
  {
    const AB_S3_URL = process.env.S3_STUB_URL || 'http://127.0.0.1:18992';
    await evaluate(`location.hash = '#/settings'`);
    await sleep(700);
    const ab = await evaluate(`(async () => {
      const ids = ['ab-status','ab-interval','ab-retain','ab-prefix','ab-enabled','ab-endpoint',
        'ab-region','ab-bucket','ab-ak','ab-sk','ab-pass','ab-pass2','ab-save','ab-test','ab-run','ab-msg'];
      const miss = ids.filter((id) => !document.getElementById(id));
      if (miss.length) return { err: '自动备份卡片控件缺失：' + miss.join(',') };

      const g = (id) => document.getElementById(id);
      const flat = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
      const statusText = () => flat(g('ab-status'));
      const msgText = () => flat(g('ab-msg'));
      const waitFor = async (fn, n) => {
        for (let i = 0; i < (n || 24); i++) {
          await new Promise((r) => setTimeout(r, 250));
          if (fn()) return true;
        }
        return false;
      };

      // 等状态区从骨架屏变成真实内容
      await waitFor(() => /状态/.test(statusText()), 24);
      const initial = statusText();

      // 填一份指向本地 S3 桩的配置（先不启用）
      g('ab-interval').value = '12';
      g('ab-retain').value = '3';
      g('ab-prefix').value = 'ui-auto';
      g('ab-endpoint').value = ${JSON.stringify(AB_S3_URL)};
      g('ab-region').value = 'auto';
      g('ab-bucket').value = 'ui-bucket';
      g('ab-ak').value = 'AKIAUITEST123456';
      g('ab-sk').value = 'ui-check-secret-1';
      g('ab-pass').value = 'ui-auto-pass-1';
      g('ab-pass2').value = 'ui-auto-pass-1';
      g('ab-enabled').checked = false;
      g('ab-save').click();
      const saved = await waitFor(() => /已保存/.test(msgText()), 40);
      const afterSave = statusText();

      // 密钥类字段必须被清空，只用 placeholder 报"已保存"
      const noEcho = g('ab-ak').value === '' && g('ab-sk').value === '' && g('ab-pass').value === '';
      const maskedHint = /已保存/.test(g('ab-ak').placeholder || '')
        && /已保存/.test(g('ab-sk').placeholder || '')
        && /已设置/.test(g('ab-pass').placeholder || '');

      // 测试连接
      g('ab-test').click();
      const testOk = await waitFor(() => /连接成功/.test(msgText()), 40);
      const testMsg = msgText();

      // 立即备份一次（走后端真上传到 S3 桩）
      g('ab-run').click();
      const runOk = await waitFor(() => /已上传/.test(msgText()), 60);
      const runMsg = msgText();
      // 状态区是另一次请求刷新的，和提示条不是同一条 async 路径：
      // 直接读会偶发读到旧内容（"还没有运行记录"），必须等它自己变过来
      const runRefreshed = await waitFor(() => /上次运行成功/.test(statusText()), 40);
      const afterRun = statusText();

      // 启用：状态区应切到"已启用"并给出下次运行时间
      g('ab-enabled').checked = true;
      g('ab-save').click();
      const enabledOk = await waitFor(() => /已启用/.test(statusText()) && /下次运行/.test(statusText()), 40);

      // 收尾：关掉定时器，避免影响后续（以及下次检查）
      g('ab-enabled').checked = false;
      g('ab-save').click();
      await waitFor(() => /未启用|未配置/.test(statusText()), 40);

      return {
        initial: initial.slice(0, 60), saved, afterSave: afterSave.slice(0, 70),
        noEcho, maskedHint, testOk, testMsg: testMsg.slice(0, 70),
        runOk, runMsg: runMsg.slice(0, 90), afterRun: afterRun.slice(0, 70), enabledOk, runRefreshed,
      };
    })()`, 120000);
    console.log('自动备份卡片:', JSON.stringify(ab));
    if (ab.err) errors.push(ab.err);
    else {
      if (!ab.saved) errors.push('自动备份配置保存后没有成功提示');
      if (!/已配置但未启用/.test(ab.afterSave)) errors.push(`保存后状态区未显示「已配置但未启用」（实际：${ab.afterSave}）`);
      if (!ab.noEcho) errors.push('自动备份的密钥/口令字段被回填了明文');
      if (!ab.maskedHint) errors.push('自动备份的密钥字段未用 placeholder 提示「已保存」');
      if (!ab.testOk) errors.push(`「测试连接」未成功（实际：${ab.testMsg}）`);
      if (!ab.runOk) errors.push(`「立即备份一次」未成功（实际：${ab.runMsg}）`);
      if (!/cf-console-backup-/.test(ab.runMsg)) errors.push('备份成功提示里没有对象键');
      if (!ab.runRefreshed || !/成功/.test(ab.afterRun)) errors.push('备份完成后状态区未刷新为成功');
      if (!ab.enabledOk) errors.push('启用定时备份后状态区未显示下次运行时间');
      if (!ab.noEcho && !ab.maskedHint) errors.push('密钥字段既不回填也不提示，用户无法判断是否已保存');
      else console.log('自动备份交互（保存/连接/备份/启用）: 正常');

    // 目标类型切换：选 WebDAV 时只显示 WebDAV 字段（两套同时显示会让人填错地方）
    const abTarget = await evaluate(`(() => {
      const sel = document.getElementById('ab-target');
      if (!sel) return { err: '自动备份卡片缺少目标类型选择' };
      const s3f = document.getElementById('ab-s3-fields');
      const wdf = document.getElementById('ab-webdav-fields');
      if (!s3f || !wdf) return { err: '自动备份卡片缺少目标字段容器' };
      sel.value = 'webdav';
      sel.dispatchEvent(new Event('change'));
      const a = { s3: s3f.style.display, wd: wdf.style.display, hasUrl: !!document.getElementById('ab-wd-url') };
      sel.value = 's3';
      sel.dispatchEvent(new Event('change'));
      const b = { s3: s3f.style.display, wd: wdf.style.display };
      return { a, b };
    })()`);
    if (abTarget.err) errors.push(abTarget.err);
    else if (abTarget.a.s3 !== 'none' || abTarget.a.wd === 'none' || !abTarget.a.hasUrl) {
      errors.push('切到 WebDAV 后字段显示不对');
    } else if (abTarget.b.s3 === 'none' || abTarget.b.wd !== 'none') {
      errors.push('切回 S3 后字段显示不对');
    } else console.log('自动备份目标切换: 正常');
    }
  }

  // DNS 页的「解析预览」是 DNSTools（普通 <script> 挂全局）唯一的运行时触点。
  // 它此前从没被 UI 检查覆盖过：拆模块时若加载顺序/全局引用出问题，只有这里会炸，
  // 路由渲染、按钮状态、"无运行时错误"全都看不出来。这里只解析、不写数据。
  if (process.env.SEED_ACCOUNT === '1' && seededAccountId) {
    await evaluate(`location.hash = '#/dns/${'c'.repeat(32)}'`);
    await sleep(1600);
    const dnsTools = await evaluate(`(async () => {
      const ta = document.getElementById('d-import');
      const btn = document.getElementById('d-preview');
      if (!ta || !btn) return { err: 'no-form' };
      ta.value = 'www 300 IN A 203.0.113.77';
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const out = (document.getElementById('d-import-out') || {}).textContent || '';
      return { out: out.replace(/\\s+/g, ' ').trim().slice(0, 120) };
    })()`);
    console.log('DNS 解析预览:', JSON.stringify(dnsTools));
    if (dnsTools.err) errors.push(`DNS 导入表单缺失（${dnsTools.err}）`);
    else if (!/解析出 1 条记录/.test(dnsTools.out)) errors.push(`DNS 解析预览没有结果（${dnsTools.out}）`);
    else console.log('DNSTools 解析可用: 正常');

    // ===== DNSSEC 管理：未启用 → 启用（确认）→ 界面显示 DS 且接口读回 active → 禁用 → 读回 disabled =====
    {
      const dnssecFlow = await evaluate(`(async () => {
        const waitFor = async (fn, ms = 5000) => {
          for (let i = 0; i < ms / 150; i++) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 150));
          }
          return null;
        };
        const card = await waitFor(() => document.getElementById('d-dnssec'));
        if (!card) return { err: 'no-dnssec-card' };
        const en = document.getElementById('d-dnssec-enable');
        if (!en) return { err: 'not-disabled-initially' };
        en.click();
        const ok1 = await waitFor(() => document.querySelector('[data-modal-ok]'));
        if (!ok1) return { err: 'no-confirm-enable' };
        ok1.click();
        const disableBtn = await waitFor(() => document.getElementById('d-dnssec-disable'));
        if (!disableBtn) return { err: 'not-active-after-enable' };
        const dsShown = /IN DS/.test((document.getElementById('d-dnssec-ds') || {}).textContent || '');
        const t = localStorage.getItem('cf_token');
        const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
        const z = 'c'.repeat(32);
        const r1 = await (await fetch('/api/cf/' + acc.id + '/zones/' + z + '/dnssec', { headers: { Authorization: 'Bearer ' + t } })).json();
        disableBtn.click();
        const ok2 = await waitFor(() => document.querySelector('[data-modal-ok]'));
        if (!ok2) return { err: 'no-confirm-disable' };
        ok2.click();
        const back = await waitFor(() => document.getElementById('d-dnssec-enable'));
        const r2 = await (await fetch('/api/cf/' + acc.id + '/zones/' + z + '/dnssec', { headers: { Authorization: 'Bearer ' + t } })).json();
        return { dsShown, api1: r1.result && r1.result.status, api2: r2.result && r2.result.status, back: !!back };
      })()`);
      console.log('DNSSEC 管理:', JSON.stringify(dnssecFlow));
      if (dnssecFlow.err) errors.push(`DNSSEC 流程中断（${dnssecFlow.err}）`);
      else if (!dnssecFlow.dsShown) errors.push('启用 DNSSEC 后界面没有显示 DS 记录');
      else if (dnssecFlow.api1 !== 'active') errors.push(`启用后接口状态不对（${dnssecFlow.api1}）`);
      else if (!dnssecFlow.back || dnssecFlow.api2 !== 'disabled') {
        errors.push(`禁用后界面/接口状态不对（back=${dnssecFlow.back}, api=${dnssecFlow.api2}）`);
      } else console.log('DNSSEC 管理: 正常');
    }

    // ===== SSL/TLS 设置扩展：最低 TLS / TLS 1.3 / 机会性加密 / HSTS 嵌套对象 =====
    {
      await evaluate(`location.hash = '#/tls'`);
      let tlsReady = false;
      for (let i = 0; i < 32; i++) {
        await sleep(250);
        tlsReady = await evaluate(`!!document.getElementById('set-mintls') && !!document.getElementById('set-hsts-save')`);
        if (tlsReady) break;
      }
      if (!tlsReady) {
        errors.push('TLS 页扩展设置表单没有渲染（min_tls_version / tls_1_3 / HSTS）');
      } else {
        const tlsFlow = await evaluate(`(async () => {
          const waitFor = async (fn, ms = 6000) => {
            for (let i = 0; i < ms / 150; i++) {
              const v = fn();
              if (v) return v;
              await new Promise((r) => setTimeout(r, 150));
            }
            return null;
          };
          const zid = 'c'.repeat(32);
          const zSel = document.getElementById('s-zone');
          if (zSel && zSel.value !== zid && [...zSel.options].some((o) => o.value === zid)) {
            zSel.value = zid;
            zSel.dispatchEvent(new Event('change'));
          }
          const mintls = await waitFor(() => document.getElementById('set-mintls'));
          const tls13 = await waitFor(() => document.getElementById('set-tls13'));
          const hstsSave = await waitFor(() => document.getElementById('set-hsts-save'));
          if (!mintls || !tls13 || !hstsSave) return { err: 'missing-controls' };
          const hasOe = !!document.querySelector('[data-toggle="opportunistic_encryption"]');
          mintls.value = '1.3';
          document.querySelector('[data-set="min_tls_version"]').click();
          const mintlsBack = await waitFor(() => {
            const el = document.getElementById('set-mintls');
            const b = document.querySelector('[data-set="min_tls_version"]');
            return el && el.value === '1.3' && b && !b.disabled ? el : null;
          });
          const t3 = document.getElementById('set-tls13');
          t3.value = 'off';
          document.querySelector('[data-set="tls_1_3"]').click();
          const tls13Back = await waitFor(() => {
            const el = document.getElementById('set-tls13');
            const b = document.querySelector('[data-set="tls_1_3"]');
            return el && el.value === 'off' && b && !b.disabled ? el : null;
          });
          const hs = await waitFor(() => document.getElementById('set-hsts-save'));
          document.getElementById('hsts-enabled').checked = true;
          document.getElementById('hsts-sub').checked = true;
          document.getElementById('hsts-nosniff').checked = true;
          document.getElementById('hsts-age').value = '15552000';
          hs.click();
          const hstsBack = await waitFor(() => {
            const en = document.getElementById('hsts-enabled');
            const age = document.getElementById('hsts-age');
            const b = document.getElementById('set-hsts-save');
            return en && en.checked && age && age.value === '15552000' && b && !b.disabled ? en : null;
          });
          // 扩展设置：brotli 开关 / cache_level 选择 / 数值项（browser_cache_ttl / challenge_ttl）
          const brotliBtn = await waitFor(() => document.querySelector('[data-toggle="brotli"]'));
          if (!brotliBtn) return { err: 'no-brotli-toggle' };
          brotliBtn.click();
          const brotliBack = await waitFor(() => {
            const b = document.querySelector('[data-toggle="brotli"]');
            return b && b.dataset.on === 'false' ? b : null;
          });
          const cacheSel = document.getElementById('set-cache-level');
          const cacheBtn = document.querySelector('[data-set="cache_level"]');
          if (!cacheSel || !cacheBtn) return { err: 'no-cache-level' };
          cacheSel.value = 'aggressive';
          cacheBtn.click();
          const cacheBack = await waitFor(() => {
            const el = document.getElementById('set-cache-level');
            const b = document.querySelector('[data-set="cache_level"]');
            return el && el.value === 'aggressive' && b && !b.disabled ? el : null;
          });
          const bttl = document.getElementById('set-browser-cache-ttl');
          const cttl = document.getElementById('set-challenge-ttl');
          const bttlBtn = document.querySelector('[data-num="browser_cache_ttl"]');
          const cttlBtn = document.querySelector('[data-num="challenge_ttl"]');
          if (!bttl || !cttl || !bttlBtn || !cttlBtn) return { err: 'no-numeric-controls' };
          bttl.value = '7200';
          bttlBtn.click();
          const bttlBack = await waitFor(() => {
            const el = document.getElementById('set-browser-cache-ttl');
            const b = document.querySelector('[data-num="browser_cache_ttl"]');
            return el && el.value === '7200' && b && !b.disabled ? el : null;
          });
          const c2 = document.getElementById('set-challenge-ttl');
          const c2Btn = document.querySelector('[data-num="challenge_ttl"]');
          if (c2 && c2Btn) { c2.value = '7200'; c2Btn.click(); }
          const cttlBack = await waitFor(() => {
            const el = document.getElementById('set-challenge-ttl');
            const b = document.querySelector('[data-num="challenge_ttl"]');
            return el && el.value === '7200' && b && !b.disabled ? el : null;
          });
          const t = localStorage.getItem('cf_token');
          const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
          const r = await (await fetch('/api/cf/' + acc.id + '/zones/' + zid + '/settings',
            { headers: { Authorization: 'Bearer ' + t } })).json();
          const map = Object.fromEntries((r.result || []).map((s) => [s.id, s.value]));
          const hsts = map.security_header && map.security_header.strict_transport_security;
          return {
            hasOe,
            mintls: !!mintlsBack, tls13: !!tls13Back, hsts: !!hstsBack,
            brotli: !!brotliBack, cacheLevel: !!cacheBack, bttl: !!bttlBack, cttl: !!cttlBack,
            api: {
              mintls: map.min_tls_version, tls13: map.tls_1_3, oe: map.opportunistic_encryption,
              hsts: hsts && {
                enabled: hsts.enabled, max_age: hsts.max_age,
                sub: hsts.include_subdomains, nosniff: hsts.nosniff,
              },
            },
            ext: {
              brotli: map.brotli, cache_level: map.cache_level,
              browser_cache_ttl: map.browser_cache_ttl, challenge_ttl: map.challenge_ttl,
            },
          };
        })()`);
        console.log('TLS 设置扩展:', JSON.stringify(tlsFlow));
        if (tlsFlow.err) errors.push(`TLS 设置扩展流程中断（${tlsFlow.err}）`);
        else if (!tlsFlow.hasOe) errors.push('TLS 页缺少机会性加密开关');
        else if (!tlsFlow.mintls || tlsFlow.api.mintls !== '1.3') {
          errors.push(`min_tls_version 保存后读回不对（${tlsFlow.api.mintls}）`);
        } else if (!tlsFlow.tls13 || tlsFlow.api.tls13 !== 'off') {
          errors.push(`tls_1_3 保存后读回不对（${tlsFlow.api.tls13}）`);
        } else if (!tlsFlow.hsts || !tlsFlow.api.hsts || tlsFlow.api.hsts.enabled !== true
          || tlsFlow.api.hsts.max_age !== 15552000 || tlsFlow.api.hsts.sub !== true
          || tlsFlow.api.hsts.nosniff !== true) {
          errors.push(`HSTS 没有按嵌套对象形状落库（${JSON.stringify(tlsFlow.api.hsts)}）`);
        } else if (!tlsFlow.brotli || !tlsFlow.cacheLevel || !tlsFlow.bttl || !tlsFlow.cttl
          || !tlsFlow.ext || tlsFlow.ext.brotli !== 'off' || tlsFlow.ext.cache_level !== 'aggressive'
          || tlsFlow.ext.browser_cache_ttl !== 7200 || tlsFlow.ext.challenge_ttl !== 7200) {
          errors.push(`Zone 设置扩展（brotli/cache_level/数值项）读回不对（${JSON.stringify(tlsFlow.ext)}）`);
        } else console.log('TLS 设置扩展: 正常（含 Zone 设置扩展）');
      }
      // 回到 DNS 页：后续筛选/分页/批量断言仍在 DNS 页上进行
      await evaluate(`location.hash = '#/dns/${'c'.repeat(32)}'`);
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        if (await evaluate(`!!document.getElementById('d-filter-type')`)) break;
      }
    }

    // ===== DNS 筛选：类型 / 名称（都走服务端查询参数）=====
    {
      // 注意：每次筛选都会整页重渲染，旧的 DOM 句柄随即脱离文档——赋值要用**重新查到**的元素，
      // 否则 value 写在了已卸载的 input 上，看起来"筛选没生效"
      const dnsFilter = await evaluate(`(async () => {
        const q = (id) => document.getElementById(id);
        if (!q('d-filter-type') || !q('d-filter-name')) return { err: 'no-filter' };
        const total = document.querySelectorAll('[data-dns-del]').length;

        q('d-filter-type').value = 'CNAME';
        q('d-filter-apply').click();
        await new Promise((r) => setTimeout(r, 1400));
        const byType = {
          rows: document.querySelectorAll('[data-dns-del]').length,
          badge: /已筛选/.test((q('view') || {}).textContent || ''),
        };

        q('d-filter-clear').click();
        await new Promise((r) => setTimeout(r, 1400));

        q('d-filter-name').value = 'www.example.com';
        q('d-filter-apply').click();
        await new Promise((r) => setTimeout(r, 1400));
        const byName = document.querySelectorAll('[data-dns-del]').length;

        q('d-filter-clear').click();
        await new Promise((r) => setTimeout(r, 1400));
        return { total, byType, byName, restored: document.querySelectorAll('[data-dns-del]').length };
      })()`);
      console.log('DNS 筛选:', JSON.stringify(dnsFilter));
      if (dnsFilter.err) errors.push(`DNS 页缺少筛选项（${dnsFilter.err}）`);
      else if (dnsFilter.byType.rows !== 1 || !dnsFilter.byType.badge) {
        errors.push(`按类型筛选结果不对（${dnsFilter.byType.rows} 行 / badge=${dnsFilter.byType.badge}）`);
      } else if (dnsFilter.byName !== 1) errors.push(`按名称精确筛选结果不对（${dnsFilter.byName} 行）`);
      else if (dnsFilter.restored !== dnsFilter.total) {
        errors.push(`清除筛选后没有恢复（${dnsFilter.restored} / ${dnsFilter.total}）`);
      } else console.log('DNS 筛选: 正常');
    }

    // 分页控件：3 条记录只有 1 页，就不该出现"上一页/下一页"（避免死按钮），
    // 同时"共 N 条"必须来自 result_info 而不是当前页长度
    {
      const pager = await evaluate(`(() => ({
        next: !!document.getElementById('d-next'),
        prev: !!document.getElementById('d-prev'),
        count: /共 \\d+ 条/.exec((document.getElementById('view') || {}).textContent || '')?.[0] || '',
      }))()`);
      console.log('DNS 分页控件:', JSON.stringify(pager));
      if (pager.next || pager.prev) errors.push('只有 1 页时不该渲染翻页按钮');
      else if (pager.count !== '共 3 条') errors.push(`总数文案不对（${pager.count}）`);
      else console.log('DNS 分页控件: 正常（单页不显示翻页）');
    }

    // DNS 批量改 TTL：全选 → 选 1 小时 → 应用，列表里三行都变成 3600s
    {
      const ttlResult = await evaluate(`(async () => {
        const all = document.getElementById('d-all');
        if (!all || !document.getElementById('d-ttl-sel')) return { err: 'no-ttl-control' };
        const before = [...document.querySelectorAll('.dns-pick')].length;
        all.click();
        await new Promise((r) => setTimeout(r, 150));
        document.getElementById('d-bulk-ttl').value = '3600';
        document.getElementById('d-ttl-sel').click();
        await new Promise((r) => setTimeout(r, 1600));
        const rows = [...document.querySelectorAll('[data-dns-del]')].map((b) => b.closest('tr').textContent);
        return {
          before,
          rows: rows.length,
          all3600: rows.length > 0 && rows.every((t) => /3600s/.test(t)),
        };
      })()`);
      console.log('DNS 批量改 TTL:', JSON.stringify(ttlResult));
      if (ttlResult.err) errors.push(`DNS 页缺少批量 TTL 控件（${ttlResult.err}）`);
      else if (!ttlResult.all3600) errors.push('批量改 TTL 后列表里没有全部变成 3600s');
      else console.log('DNS 批量改 TTL: 正常');
    }

    // DNS 多选批量删除：选 1 条 → 确认 → 列表少 1 条（走 dns_records/batch，一次请求一条审计）
    const dnsBatch = await evaluate(`(async () => {
      const boxes = [...document.querySelectorAll('.dns-pick')];
      if (!boxes.length) return { err: 'no-rows' };
      const beforeCount = boxes.length;
      boxes[0].click();
      await new Promise((r) => setTimeout(r, 150));
      const bar = document.getElementById('d-batch');
      const count = (document.getElementById('d-count') || {}).textContent;
      const btn = document.getElementById('d-del-sel');
      if (!btn) return { err: 'no-button', beforeCount };
      btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-dialog', beforeCount };
      ok.click();
      await new Promise((r) => setTimeout(r, 1600));
      return {
        beforeCount,
        barShown: bar ? !bar.hidden : null,
        count,
        afterCount: document.querySelectorAll('[data-dns-del]').length,
      };
    })()`);
    console.log('DNS 批量删除:', JSON.stringify(dnsBatch));
    if (dnsBatch.err) errors.push(`DNS 批量删除流程中断（${dnsBatch.err}）`);
    else if (!dnsBatch.barShown || dnsBatch.count !== '1') errors.push('DNS 勾选没有联动出批量操作条');
    else if (dnsBatch.afterCount !== dnsBatch.beforeCount - 1) {
      errors.push(`DNS 批量删除后条数不对（${dnsBatch.beforeCount} → ${dnsBatch.afterCount}）`);
    } else console.log('DNS 批量删除: 正常');

    // DNS 批量导入：走 dns_records/batch 的 posts（一次往返），导入后列表里能看到新记录
    const dnsImport = await evaluate(`(async () => {
      const ta = document.getElementById('d-import');
      const preview = document.getElementById('d-preview');
      const run = document.getElementById('d-import-run');
      if (!ta || !preview || !run) return { err: 'no-import-controls' };
      const before = document.querySelectorAll('[data-dns-del]').length;
      ta.value = 'imported 300 IN A 203.0.113.88';
      preview.click();
      await new Promise((r) => setTimeout(r, 400));
      run.click();
      await new Promise((r) => setTimeout(r, 300));
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-dialog', before };
      ok.click();
      // 成功 1.2s 后页面会整页重渲染（清掉导入面板），先轮询抓取结果文案，再等列表刷新
      let out = '';
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 100));
        out = (document.getElementById('d-import-out') || {}).textContent || '';
        if (/导入完成/.test(out)) break;
      }
      await new Promise((r) => setTimeout(r, 3200));
      return {
        before,
        after: document.querySelectorAll('[data-dns-del]').length,
        out: out.replace(/\\s+/g, ' ').trim().slice(0, 120),
      };
    })()`);
    console.log('DNS 批量导入:', JSON.stringify(dnsImport));
    if (dnsImport.err) errors.push(`DNS 批量导入流程中断（${dnsImport.err}）`);
    else if (!/成功 1 条/.test(dnsImport.out)) errors.push(`DNS 批量导入结果文案不对（${dnsImport.out}）`);
    else if (dnsImport.after !== dnsImport.before + 1) errors.push(`DNS 批量导入后列表条数不对（${dnsImport.before} → ${dnsImport.after}）`);
    else console.log('DNS 批量导入: 正常');

    // 缓存规则「编辑」：回填 → 改描述 → 保存 → 列表里读到新描述（原地更新，不新增一条）
    await evaluate(`location.hash = '#/cache-rules'`);
    await sleep(1800);
    const crEdit = await evaluate(`(async () => {
      const btn = document.querySelector('[data-cr-edit]');
      if (!btn) return { err: 'no-edit-button' };
      const rowsBefore = document.querySelectorAll('[data-cr-edit]').length;
      btn.click();
      await new Promise((r) => setTimeout(r, 200));
      const desc = document.getElementById('cr-desc');
      const expr = document.getElementById('cr-expr');
      const prefilled = { desc: desc.value, expr: expr.value };
      const saving = document.getElementById('cr-add').textContent;
      const hint = document.getElementById('cr-edit-hint').style.display !== 'none';
      desc.value = 'UI 改过的描述';
      document.getElementById('cr-add').click();
      await new Promise((r) => setTimeout(r, 1600));
      const text = (document.getElementById('cr-out') || {}).textContent || '';
      return {
        rowsBefore,
        prefilled,
        saving,
        hint,
        rowsAfter: document.querySelectorAll('[data-cr-edit]').length,
        updated: /UI 改过的描述/.test(text),
        formReset: document.getElementById('cr-add').textContent,
      };
    })()`);
    console.log('缓存规则编辑:', JSON.stringify(crEdit));
    if (crEdit.err) errors.push(`缓存规则页缺少「编辑」入口（${crEdit.err}）`);
    else if (crEdit.prefilled.desc !== '静态资源长缓存' || crEdit.prefilled.expr !== 'true') {
      errors.push(`编辑没有回填原值（${JSON.stringify(crEdit.prefilled)}）`);
    } else if (crEdit.saving !== '保存修改' || !crEdit.hint) errors.push('进入编辑态后按钮/提示没有切换');
    else if (!crEdit.updated) errors.push('保存后列表里看不到新描述（编辑没有真的落库）');
    else if (crEdit.rowsAfter !== crEdit.rowsBefore) errors.push('编辑后规则条数变了（编辑被做成了新增）');
    else if (crEdit.formReset !== '添加规则') errors.push('保存后表单没有退出编辑态');
    else console.log('缓存规则编辑: 正常');

    // 页面规则「编辑」：转发型规则要能回填转发目标，且提示里写明优先级不变
    await evaluate(`location.hash = '#/page-rules'`);
    await sleep(1800);
    const prEdit = await evaluate(`(async () => {
      const btns = [...document.querySelectorAll('[data-pr-edit]')];
      if (!btns.length) return { err: 'no-edit-button' };
      btns[btns.length - 1].click();   // 最后一条是转发型（pr2）
      await new Promise((r) => setTimeout(r, 200));
      const t = (document.getElementById('pr-edit-hint') || {}).textContent || '';
      return {
        url: document.getElementById('pr-url').value,
        fwd: document.getElementById('pr-fwd-url').value,
        code: document.getElementById('pr-fwd-code').value,
        prio: (document.getElementById('pr-edit-prio') || {}).textContent,
        hint: t.replace(/\\s+/g, ' ').trim().slice(0, 40),
        cancelShown: document.getElementById('pr-cancel').style.display !== 'none',
      };
    })()`);
    console.log('页面规则编辑:', JSON.stringify(prEdit));
    if (prEdit.err) errors.push(`页面规则页缺少「编辑」入口（${prEdit.err}）`);
    else if (prEdit.url !== '*example.com/old/*') errors.push(`页面规则编辑没有回填 URL（${prEdit.url}）`);
    else if (!/example\.com\/new/.test(prEdit.fwd) || prEdit.code !== '301') {
      errors.push(`转发型规则没有回填转发目标/状态码（${prEdit.fwd} / ${prEdit.code}）`);
    }     else if (prEdit.prio !== '2') errors.push(`编辑提示里的优先级不对（${prEdit.prio}）`);
    else if (!prEdit.cancelShown) errors.push('进入编辑态后没有「取消编辑」');
    else console.log('页面规则编辑: 正常');

    // 防火墙规则「编辑」：回填 → 改描述 → 保存 → 列表里是新的、条数不变（原地更新）
    await evaluate(`location.hash = '#/firewall'`);
    await sleep(1800);
    const fwEdit = await evaluate(`(async () => {
      const btn = document.querySelector('[data-fw-edit]');
      if (!btn) return { err: 'no-edit-button' };
      const rowsBefore = document.querySelectorAll('[data-fw-edit]').length;
      btn.click();
      await new Promise((r) => setTimeout(r, 200));
      const prefilled = {
        desc: document.getElementById('f-desc').value,
        expr: document.getElementById('f-expr').value,
        action: document.getElementById('f-action').value,
      };
      const saving = document.getElementById('f-add').textContent;
      const hint = document.getElementById('f-edit-hint').style.display !== 'none';
      document.getElementById('f-desc').value = 'UI 改过的防火墙规则';
      document.getElementById('f-add').click();
      await new Promise((r) => setTimeout(r, 1600));
      const text = (document.getElementById('f-out') || {}).textContent || '';
      return {
        rowsBefore,
        prefilled,
        saving,
        hint,
        rowsAfter: document.querySelectorAll('[data-fw-edit]').length,
        updated: /UI 改过的防火墙规则/.test(text),
        formReset: document.getElementById('f-add').textContent,
      };
    })()`);
    console.log('防火墙规则编辑:', JSON.stringify(fwEdit));
    if (fwEdit.err) errors.push(`防火墙页缺少「编辑」入口（${fwEdit.err}）`);
    else if (fwEdit.prefilled.desc !== '拦截测试 IP' || fwEdit.prefilled.expr !== 'ip.src eq 203.0.113.1') {
      errors.push(`防火墙编辑没有回填原值（${JSON.stringify(fwEdit.prefilled)}）`);
    } else if (fwEdit.saving !== '保存修改' || !fwEdit.hint) errors.push('防火墙编辑态没有切换按钮/提示');
    else if (!fwEdit.updated) errors.push('防火墙规则保存后列表里看不到新描述');
    else if (fwEdit.rowsAfter !== fwEdit.rowsBefore) errors.push('防火墙规则编辑后条数变了（被做成了新增）');
    else if (fwEdit.formReset !== '添加规则') errors.push('防火墙规则保存后没有退出编辑态');
    else console.log('防火墙规则编辑: 正常');

    // ===== WAF 速率限制规则（http_ratelimit）：编辑 / 新增 / 停用 / 删除 =====
    {
      const rlFlow = await evaluate(`(async () => {
        const waitFor = async (fn, ms = 6000) => {
          for (let i = 0; i < ms / 150; i++) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 150));
          }
          return null;
        };
        const editBtn = await waitFor(() => document.querySelector('[data-rl-edit="rl1"]'));
        if (!editBtn) return { err: 'no-rl-rule' };
        const rows0 = [...document.querySelectorAll('[data-rl-edit]')].length;
        editBtn.click();
        await new Promise((r) => setTimeout(r, 200));
        const prefill = {
          desc: document.getElementById('rl-desc').value,
          expr: document.getElementById('rl-expr').value,
          action: document.getElementById('rl-action').value,
          req: document.getElementById('rl-req').value,
          period: document.getElementById('rl-period').value,
          mit: document.getElementById('rl-mit').value,
        };
        document.getElementById('rl-desc').value = 'UI 改过的限流规则';
        document.getElementById('rl-action').value = 'block';
        document.getElementById('rl-req').value = '42';
        document.getElementById('rl-period').value = '120';
        document.getElementById('rl-mit').value = '120';
        document.getElementById('rl-add').click();
        const back1 = await waitFor(() => {
          const b = document.querySelector('[data-rl-edit="rl1"]');
          const row = b && b.closest('tr');
          return row && row.textContent.includes('UI 改过的限流规则') && !document.getElementById('rl-add').disabled ? row : null;
        });
        if (!back1) return { err: 'edit-not-reflected', prefill };
        const zid = 'c'.repeat(32);
        const t = localStorage.getItem('cf_token');
        const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
        const rlUrl = '/api/cf/' + acc.id + '/zones/' + zid + '/rulesets/phases/http_ratelimit/entrypoint';
        const readRules = async () => {
          const j = await (await fetch(rlUrl, { headers: { Authorization: 'Bearer ' + t } })).json();
          return (j.result && j.result.rules) || [];
        };
        const afterEdit = await readRules();
        const e0 = afterEdit.find((r) => r.id === 'rl1');
        document.getElementById('rl-desc').value = 'UI 新增限流';
        document.getElementById('rl-expr').value = '(http.request.uri.path eq "/login")';
        document.getElementById('rl-action').value = 'js_challenge';
        document.getElementById('rl-req').value = '15';
        document.getElementById('rl-period').value = '10';
        document.getElementById('rl-mit').value = '30';
        document.getElementById('rl-add').click();
        const back2 = await waitFor(() => {
          const rows = [...document.querySelectorAll('[data-rl-edit]')];
          return rows.length === rows0 + 1 && !document.getElementById('rl-add').disabled ? rows : null;
        });
        if (!back2) return { err: 'add-not-reflected', prefill, afterEdit };
        const afterAdd = await readRules();
        const nw = afterAdd.find((r) => r.description === 'UI 新增限流');
        if (!nw) return { err: 'new-rule-missing', afterAdd };
        const tgl = document.querySelector('[data-rl-toggle="' + nw.id + '"]');
        if (!tgl) return { err: 'no-toggle' };
        tgl.click();
        const offRow = await waitFor(() => {
          const row = document.querySelector('[data-rl-toggle="' + nw.id + '"]');
          return row && row.dataset.on === 'false' ? row : null;
        });
        const afterToggle = await readRules();
        const nwOff = afterToggle.find((r) => r.id === nw.id);
        const del = document.querySelector('[data-rl-del="' + nw.id + '"]');
        if (!del) return { err: 'no-del' };
        del.click();
        const okBtn = await waitFor(() => document.querySelector('[data-modal-ok]'));
        if (!okBtn) return { err: 'no-del-confirm' };
        okBtn.click();
        const back3 = await waitFor(() => {
          const rows = [...document.querySelectorAll('[data-rl-edit]')];
          return rows.length === rows0 && !document.querySelector('[data-modal-ok]') ? rows : null;
        });
        const afterDel = await readRules();
        return {
          rows0, prefill,
          edited: e0 && { desc: e0.description, action: e0.action, period: e0.ratelimit && e0.ratelimit.period,
            req: e0.ratelimit && e0.ratelimit.requests_per_period, mit: e0.ratelimit && e0.ratelimit.mitigation_timeout,
            expr: e0.expression, enabled: e0.enabled },
          added: nw && { action: nw.action, period: nw.ratelimit && nw.ratelimit.period,
            req: nw.ratelimit && nw.ratelimit.requests_per_period, mit: nw.ratelimit && nw.ratelimit.mitigation_timeout,
            chars: nw.ratelimit && nw.ratelimit.characteristics },
          toggledOff: !!(nwOff && nwOff.enabled === false && nwOff.ratelimit && nwOff.ratelimit.period === 10),
          delBack: !!back3, left: afterDel.map((r) => r.id),
        };
      })()`);
      console.log('速率限制规则管理:', JSON.stringify(rlFlow));
      if (rlFlow.err) errors.push(`速率限制规则流程中断（${rlFlow.err}）`);
      else if (rlFlow.prefill.desc !== '登录接口限流' || rlFlow.prefill.req !== '30' || rlFlow.prefill.period !== '60') {
        errors.push(`限流规则编辑没有回填原值（${JSON.stringify(rlFlow.prefill)}）`);
      } else if (!rlFlow.edited || rlFlow.edited.desc !== 'UI 改过的限流规则' || rlFlow.edited.action !== 'block'
        || rlFlow.edited.period !== 120 || rlFlow.edited.req !== 42 || rlFlow.edited.mit !== 120 || !rlFlow.edited.enabled) {
        errors.push(`限流规则原地更新读回不对（${JSON.stringify(rlFlow.edited)}）`);
      } else if (!rlFlow.added || rlFlow.added.action !== 'js_challenge' || rlFlow.added.period !== 10
        || rlFlow.added.req !== 15 || rlFlow.added.mit !== 30 || !rlFlow.added.chars?.includes('ip.src')) {
        errors.push(`新增限流规则读回不对（${JSON.stringify(rlFlow.added)}）`);
      } else if (!rlFlow.toggledOff) errors.push('停用限流规则后接口读回 enabled=false 不对');
      else if (!rlFlow.delBack || rlFlow.left.length !== rlFlow.rows0 || !rlFlow.left.includes('rl1')) {
        errors.push(`删除新增限流规则后列表不对（${JSON.stringify(rlFlow.left)}）`);
      } else console.log('速率限制规则管理: 正常');
    }

    // ===== 重定向 / URL 重写规则（#/rules）：编辑回填 / 校验 / 新增 / 停用 / 删除 / 重写编辑 =====
    await evaluate(`location.hash = '#/rules'`);
    await sleep(1800);
    const ruFlow = await evaluate(`(async () => {
      const waitFor = async (fn, ms = 6000) => {
        for (let i = 0; i < ms / 150; i++) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      };
      const t = localStorage.getItem('cf_token');
      const zid = 'c'.repeat(32);
      const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
      const apiBase = '/api/cf/' + acc.id + '/zones/' + zid;
      const readAt = async (phase) => {
        const j = await (await fetch(apiBase + '/rulesets/phases/' + phase + '/entrypoint',
          { headers: { Authorization: 'Bearer ' + t } })).json();
        return (j.result && j.result.rules) || [];
      };

      const rdEditBtn = await waitFor(() => document.querySelector('[data-rd-edit="rd1"]'));
      if (!rdEditBtn) return { err: 'no-rd-rule' };
      const rdRows0 = document.querySelectorAll('[data-rd-edit]').length;
      rdEditBtn.click();
      await new Promise((r) => setTimeout(r, 200));
      const rdPrefill = {
        desc: document.getElementById('rd-desc').value,
        expr: document.getElementById('rd-expr').value,
        status: document.getElementById('rd-status').value,
        target: document.getElementById('rd-target').value,
        preserve: document.getElementById('rd-preserve').checked,
        saving: document.getElementById('rd-add').textContent,
        hint: document.getElementById('rd-edit-hint').style.display !== 'none',
      };
      document.getElementById('rd-desc').value = 'UI 改过的重定向';
      document.getElementById('rd-status').value = '302';
      document.getElementById('rd-target').value = 'https://example.com/ui-redirect';
      document.getElementById('rd-preserve').checked = false;
      document.getElementById('rd-add').click();
      const rdSaved = await waitFor(() => {
        const b = document.querySelector('[data-rd-edit="rd1"]');
        const row = b && b.closest('tr');
        return row && row.textContent.includes('UI 改过的重定向') && !document.getElementById('rd-add').disabled ? row : null;
      });
      if (!rdSaved) return { err: 'rd-edit-not-reflected', rdPrefill };
      const rdAfterEdit = await readAt('http_request_dynamic_redirect');
      const rd1 = rdAfterEdit.find((r) => r.id === 'rd1');

      // 前端校验：非 http(s) 目标被拦住（不发请求、不出新行）
      document.getElementById('rd-desc').value = '非法目标';
      document.getElementById('rd-expr').value = 'true';
      document.getElementById('rd-status').value = '301';
      document.getElementById('rd-target').value = 'ftp://example.com/x';
      document.getElementById('rd-add').click();
      await new Promise((r) => setTimeout(r, 400));
      const rdBadBlocked = document.querySelectorAll('[data-rd-edit]').length === rdRows0;
      document.getElementById('rd-target').value = 'https://example.com/ui-new';
      document.getElementById('rd-desc').value = 'UI 新增重定向';
      document.getElementById('rd-expr').value = '(http.request.uri.path eq "/ui-old")';
      document.getElementById('rd-status').value = '307';
      document.getElementById('rd-preserve').checked = true;
      document.getElementById('rd-add').click();
      const rdAddedRow = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-rd-edit]')];
        return rows.length === rdRows0 + 1 && !document.getElementById('rd-add').disabled ? rows : null;
      });
      if (!rdAddedRow) return { err: 'rd-add-not-reflected', rdPrefill, rdBadBlocked };
      const rdAfterAdd = await readAt('http_request_dynamic_redirect');
      const rdNew = rdAfterAdd.find((r) => r.description === 'UI 新增重定向');
      if (!rdNew) return { err: 'rd-new-missing', rdAfterAdd };
      const rdTgl = document.querySelector('[data-rd-toggle="' + rdNew.id + '"]');
      if (!rdTgl) return { err: 'rd-no-toggle' };
      rdTgl.click();
      const rdOffBtn = await waitFor(() => {
        const b = document.querySelector('[data-rd-toggle="' + rdNew.id + '"]');
        return b && b.dataset.on === 'false' ? b : null;
      });
      const rdAfterToggle = await readAt('http_request_dynamic_redirect');
      const rdNewOff = rdAfterToggle.find((r) => r.id === rdNew.id);
      const rdDel = document.querySelector('[data-rd-del="' + rdNew.id + '"]');
      if (!rdDel) return { err: 'rd-no-del' };
      rdDel.click();
      const rdOk = await waitFor(() => document.querySelector('[data-modal-ok]'));
      if (!rdOk) return { err: 'rd-no-confirm' };
      rdOk.click();
      const rdBack = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-rd-edit]')];
        return rows.length === rdRows0 && !document.querySelector('[data-modal-ok]') ? rows : null;
      });
      const rdFinal = await readAt('http_request_dynamic_redirect');

      // URL 重写：编辑 tf1 → 保存 → 接口读回
      const tfEditBtn = await waitFor(() => document.querySelector('[data-tf-edit="tf1"]'));
      if (!tfEditBtn) return { err: 'no-tf-rule' };
      tfEditBtn.click();
      await new Promise((r) => setTimeout(r, 200));
      const tfPrefill = {
        desc: document.getElementById('tf-desc').value,
        expr: document.getElementById('tf-expr').value,
        path: document.getElementById('tf-path').value,
        saving: document.getElementById('tf-add').textContent,
      };
      document.getElementById('tf-desc').value = 'UI 改过的重写';
      document.getElementById('tf-path').value = '/ui-press/';
      document.getElementById('tf-add').click();
      const tfSaved = await waitFor(() => {
        const b = document.querySelector('[data-tf-edit="tf1"]');
        const row = b && b.closest('tr');
        return row && row.textContent.includes('UI 改过的重写') && !document.getElementById('tf-add').disabled ? row : null;
      });
      if (!tfSaved) return { err: 'tf-edit-not-reflected', tfPrefill };
      const tfAfter = await readAt('http_request_transform');
      const tf1 = tfAfter.find((r) => r.id === 'tf1');
      return {
        rdPrefill, rdBadBlocked,
        rd1: rd1 && {
          desc: rd1.description,
          status: rd1.action_parameters && rd1.action_parameters.from_value && rd1.action_parameters.from_value.status_code,
          target: rd1.action_parameters && rd1.action_parameters.from_value
            && rd1.action_parameters.from_value.target_url && rd1.action_parameters.from_value.target_url.value,
          preserve: rd1.action_parameters && rd1.action_parameters.from_value
            && rd1.action_parameters.from_value.preserve_query_string,
        },
        rdNew: {
          status: rdNew.action_parameters && rdNew.action_parameters.from_value
            && rdNew.action_parameters.from_value.status_code,
          preserve: rdNew.action_parameters && rdNew.action_parameters.from_value
            && rdNew.action_parameters.from_value.preserve_query_string,
        },
        rdToggledOff: !!(rdNewOff && rdNewOff.enabled === false
          && rdNewOff.action_parameters && rdNewOff.action_parameters.from_value
          && rdNewOff.action_parameters.from_value.status_code === 307),
        rdBack: !!rdBack,
        rdLeft: rdFinal.map((r) => r.id),
        tfPrefill,
        tf1: tf1 && { desc: tf1.description, path: tf1.action_parameters && tf1.action_parameters.uri
          && tf1.action_parameters.uri.path && tf1.action_parameters.uri.path.value },
        tfRows: document.querySelectorAll('[data-tf-edit]').length,
      };
    })()`);
    console.log('重定向 / URL 重写规则管理:', JSON.stringify(ruFlow));
    if (ruFlow.err) errors.push(`重定向 / 重写规则流程中断（${ruFlow.err}）`);
    else if (ruFlow.rdPrefill.desc !== '旧域名跳转' || ruFlow.rdPrefill.status !== '301'
      || ruFlow.rdPrefill.target !== 'https://example.com/legacy' || !ruFlow.rdPrefill.preserve
      || ruFlow.rdPrefill.saving !== '保存修改' || !ruFlow.rdPrefill.hint) {
      errors.push(`重定向规则编辑没有正确回填（${JSON.stringify(ruFlow.rdPrefill)}）`);
    } else if (!ruFlow.rdBadBlocked) errors.push('非法重定向目标（ftp://）没有被前端拦住');
    else if (!ruFlow.rd1 || ruFlow.rd1.desc !== 'UI 改过的重定向' || ruFlow.rd1.status !== 302
      || ruFlow.rd1.target !== 'https://example.com/ui-redirect' || ruFlow.rd1.preserve !== false) {
      errors.push(`重定向规则原地更新读回不对（${JSON.stringify(ruFlow.rd1)}）`);
    } else if (!ruFlow.rdNew || ruFlow.rdNew.status !== 307 || ruFlow.rdNew.preserve !== true) {
      errors.push(`新增重定向规则读回不对（${JSON.stringify(ruFlow.rdNew)}）`);
    } else if (!ruFlow.rdToggledOff) errors.push('停用重定向规则后接口读回 enabled=false 不对');
    else if (!ruFlow.rdBack || ruFlow.rdLeft.length !== 1 || ruFlow.rdLeft[0] !== 'rd1') {
      errors.push(`删除新增重定向规则后列表不对（${JSON.stringify(ruFlow.rdLeft)}）`);
    } else if (ruFlow.tfPrefill.desc !== '博客路径重写'
      || ruFlow.tfPrefill.expr !== '(starts_with(http.request.uri.path, "/blog/"))'
      || ruFlow.tfPrefill.path !== '/marketing/' || ruFlow.tfPrefill.saving !== '保存修改') {
      errors.push(`URL 重写规则编辑没有正确回填（${JSON.stringify(ruFlow.tfPrefill)}）`);
    } else if (!ruFlow.tf1 || ruFlow.tf1.desc !== 'UI 改过的重写' || ruFlow.tf1.path !== '/ui-press/') {
      errors.push(`URL 重写规则原地更新读回不对（${JSON.stringify(ruFlow.tf1)}）`);
    } else if (ruFlow.tfRows !== 1) errors.push(`URL 重写规则编辑后条数变了（${ruFlow.tfRows}）`);
    else console.log('重定向 / URL 重写规则管理: 正常');

    // ===== WAF 托管规则集：编辑 / 部署 OWASP / 停用 / 移除 =====
    await evaluate(`location.hash = '#/firewall'`);
    await sleep(1800);
    const mgFlow = await evaluate(`(async () => {
      const waitFor = async (fn, ms = 6000) => {
        for (let i = 0; i < ms / 150; i++) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      };
      const t = localStorage.getItem('cf_token');
      const zid = 'c'.repeat(32);
      const acc = (await (await fetch('/api/accounts', { headers: { Authorization: 'Bearer ' + t } })).json()).accounts[0];
      const apiBase = '/api/cf/' + acc.id + '/zones/' + zid;
      const readMg = async () => {
        const j = await (await fetch(apiBase + '/rulesets/phases/http_request_firewall_managed/entrypoint',
          { headers: { Authorization: 'Bearer ' + t } })).json();
        return (j.result && j.result.rules) || [];
      };
      const CF = 'efb7b8c949ac4650a09736fc376e9aee';
      const OWASP = '4814384a9e5d4991b9815dcfc25d2f1f';
      const editBtn = await waitFor(() => document.querySelector('[data-mg-edit="mg1"]'));
      if (!editBtn) return { err: 'no-mg-rule' };
      const rows0 = document.querySelectorAll('[data-mg-edit]').length;
      const catOptions = [...document.querySelectorAll('#mg-ruleset option')].map((o) => o.value);
      const catHint = (document.getElementById('mg-cat-hint') || {}).textContent || '';
      editBtn.click();
      await new Promise((r) => setTimeout(r, 200));
      const prefill = {
        expr: document.getElementById('mg-expr').value,
        desc: document.getElementById('mg-desc').value,
        selected: document.getElementById('mg-ruleset').value,
        selDisabled: document.getElementById('mg-ruleset').disabled,
        saving: document.getElementById('mg-deploy').textContent,
        hint: document.getElementById('mg-edit-hint').style.display !== 'none',
      };
      document.getElementById('mg-expr').value = '(http.request.uri.path contains "/ui-admin")';
      document.getElementById('mg-desc').value = 'UI 改过的托管规则';
      document.getElementById('mg-deploy').click();
      const saved = await waitFor(() => {
        const b = document.querySelector('[data-mg-edit="mg1"]');
        const row = b && b.closest('tr');
        return row && row.textContent.includes('UI 改过的托管规则') && !document.getElementById('mg-deploy').disabled ? row : null;
      });
      if (!saved) return { err: 'edit-not-reflected', prefill, catOptions };
      const afterEdit = await readMg();
      const r1 = afterEdit.find((r) => r.id === 'mg1');
      document.getElementById('mg-ruleset').value = OWASP;
      document.getElementById('mg-expr').value = '(http.request.uri.path contains "/ui-shop")';
      document.getElementById('mg-desc').value = 'UI 部署 OWASP';
      document.getElementById('mg-deploy').click();
      const added = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-mg-edit]')];
        return rows.length === rows0 + 1 && !document.getElementById('mg-deploy').disabled ? rows : null;
      });
      if (!added) return { err: 'deploy-not-reflected', prefill, afterEdit };
      const afterDeploy = await readMg();
      const nw = afterDeploy.find((r) => r.description === 'UI 部署 OWASP');
      if (!nw) return { err: 'new-rule-missing', afterDeploy };
      const tgl = document.querySelector('[data-mg-toggle="' + nw.id + '"]');
      if (!tgl) return { err: 'no-toggle' };
      tgl.click();
      const offBtn = await waitFor(() => {
        const b = document.querySelector('[data-mg-toggle="' + nw.id + '"]');
        return b && b.dataset.on === 'false' ? b : null;
      });
      const afterToggle = await readMg();
      const nwOff = afterToggle.find((r) => r.id === nw.id);
      const del = document.querySelector('[data-mg-del="' + nw.id + '"]');
      if (!del) return { err: 'no-del' };
      del.click();
      const ok = await waitFor(() => document.querySelector('[data-modal-ok]'));
      if (!ok) return { err: 'no-confirm' };
      ok.click();
      const back = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-mg-edit]')];
        return rows.length === rows0 && !document.querySelector('[data-modal-ok]') ? rows : null;
      });
      const final = await readMg();
      return {
        rows0, catOptions, catHint, prefill,
        edited: r1 && {
          desc: r1.description, expr: r1.expression,
          apId: r1.action_parameters && r1.action_parameters.id,
          apVer: r1.action_parameters && r1.action_parameters.version,
        },
        added: {
          id: nw.id, action: nw.action,
          apId: nw.action_parameters && nw.action_parameters.id,
          apVer: nw.action_parameters && nw.action_parameters.version,
        },
        toggledOff: !!(nwOff && nwOff.enabled === false && nwOff.action_parameters
          && nwOff.action_parameters.id === OWASP && nwOff.action_parameters.version === 'latest'),
        back: !!back,
        left: final.map((r) => r.id),
      };
    })()`);
    console.log('WAF 托管规则集管理:', JSON.stringify(mgFlow));
    if (mgFlow.err) errors.push(`WAF 托管规则集流程中断（${mgFlow.err}）`);
    else if (!mgFlow.catOptions.includes('efb7b8c949ac4650a09736fc376e9aee')
      || !mgFlow.catOptions.includes('4814384a9e5d4991b9815dcfc25d2f1f')
      || !/2 个托管规则集/.test(mgFlow.catHint)) {
      errors.push(`托管规则集目录未正确渲染（${JSON.stringify({ opts: mgFlow.catOptions, hint: mgFlow.catHint })}）`);
    } else if (mgFlow.prefill.expr !== '(http.request.uri.path contains "/admin")'
      || mgFlow.prefill.desc !== '管理后台启用托管规则'
      || mgFlow.prefill.selected !== 'efb7b8c949ac4650a09736fc376e9aee'
      || !mgFlow.prefill.selDisabled || mgFlow.prefill.saving !== '保存修改' || !mgFlow.prefill.hint) {
      errors.push(`托管规则编辑没有正确回填（${JSON.stringify(mgFlow.prefill)}）`);
    } else if (!mgFlow.edited || mgFlow.edited.desc !== 'UI 改过的托管规则'
      || mgFlow.edited.expr !== '(http.request.uri.path contains "/ui-admin")'
      || mgFlow.edited.apId !== 'efb7b8c949ac4650a09736fc376e9aee' || mgFlow.edited.apVer !== 'latest') {
      errors.push(`托管规则编辑读回不对（${JSON.stringify(mgFlow.edited)}）`);
    } else if (mgFlow.added.action !== 'execute'
      || mgFlow.added.apId !== '4814384a9e5d4991b9815dcfc25d2f1f' || mgFlow.added.apVer !== 'latest') {
      errors.push(`部署托管规则读回不对（${JSON.stringify(mgFlow.added)}）`);
    } else if (!mgFlow.toggledOff) errors.push('停用托管规则后接口读回 enabled=false 或 action_parameters 丢失');
    else if (!mgFlow.back || mgFlow.left.length !== 1 || mgFlow.left[0] !== 'mg1') {
      errors.push(`移除托管规则后列表不对（${JSON.stringify(mgFlow.left)}）`);
    } else console.log('WAF 托管规则集管理: 正常');

    // ===== Transform 请求/响应头修改（#/transform）：编辑回填 → 保存读回 → 新增（多 Header 行）→ 停用 → 删除 =====
    await evaluate(`location.hash = '#/transform'`);
    await sleep(1800);
    const trFlow = await evaluate(`(async () => {
      const waitFor = async (fn, ms = 6000) => {
        for (let i = 0; i < ms / 150; i++) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      };
      const t = localStorage.getItem('cf_token');
      const h = { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' };
      const acc = (await (await fetch('/api/accounts', { headers: h })).json()).accounts[0];
      const zid = 'c'.repeat(32);
      const apiBase = '/api/transform/' + acc.id + '/headers/';
      const readKind = async (kind) => {
        const j = await (await fetch(apiBase + kind + '?zone=' + zid, { headers: h })).json();
        return (j.ruleset && j.ruleset.rules) || [];
      };
      const rqEdit = await waitFor(() => document.querySelector('[data-rq-edit="rq1"]'));
      if (!rqEdit) return { err: 'no-rq-rule' };
      rqEdit.click();
      await new Promise((r) => setTimeout(r, 250));
      const row = document.querySelector('[data-rq-row]');
      const prefill = {
        desc: document.getElementById('rq-desc').value,
        expr: document.getElementById('rq-expr').value,
        hname: row && row.querySelector('.rq-hname').value,
        hop: row && row.querySelector('.rq-hop').value,
        hval: row && row.querySelector('.rq-hval').value,
        saving: document.getElementById('rq-save').textContent,
      };
      document.getElementById('rq-desc').value = 'UI 改过的请求头规则';
      if (row) row.querySelector('.rq-hval').value = 'ui-request-header';
      document.getElementById('rq-save').click();
      const saved = await waitFor(() => {
        const b = document.querySelector('[data-rq-edit="rq1"]');
        const tr = b && b.closest('tr');
        return tr && tr.textContent.includes('UI 改过的请求头规则') && !document.getElementById('rq-save').disabled ? tr : null;
      });
      if (!saved) return { err: 'rq-edit-not-reflected', prefill };
      const rqAfterEdit = await readKind('request');
      const rq1 = rqAfterEdit.find((r) => r.id === 'rq1');

      document.getElementById('rs-row-add').click();
      await new Promise((r) => setTimeout(r, 150));
      const rsRows2 = [...document.querySelectorAll('[data-rs-row]')];
      if (rsRows2.length !== 2) return { err: 'rs-row-add-failed', prefill };
      const [r1, r2] = rsRows2;
      document.getElementById('rs-desc').value = 'UI 新增响应头规则';
      document.getElementById('rs-expr').value = '(http.request.uri.path contains "/ui/")';
      r1.querySelector('.rs-hname').value = 'X-Ui-Set';
      r1.querySelector('.rs-hop').value = 'set';
      r1.querySelector('.rs-hval').value = '1';
      r2.querySelector('.rs-hname').value = 'X-Ui-Add';
      r2.querySelector('.rs-hop').value = 'add';
      r2.querySelector('.rs-hmode').value = 'expression';
      r2.querySelector('.rs-hval').value = 'cf.ray_id';
      document.getElementById('rs-save').click();
      const rsAdded = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-rs-edit]')];
        return rows.length === 2 && !document.getElementById('rs-save').disabled ? rows : null;
      });
      if (!rsAdded) return { err: 'rs-add-not-reflected', prefill };
      const rsAfterAdd = await readKind('response');
      const nw = rsAfterAdd.find((r) => r.description === 'UI 新增响应头规则');
      if (!nw) return { err: 'rs-add-not-persisted', rsAfterAdd };
      const tgl = document.querySelector('[data-rs-toggle="' + nw.id + '"]');
      if (!tgl) return { err: 'no-rs-toggle' };
      tgl.click();
      const toggled = await waitFor(() => {
        const b = document.querySelector('[data-rs-toggle="' + nw.id + '"]');
        return b && b.dataset.on === 'false' ? b : null;
      });
      const rsAfterToggle = await readKind('response');
      const nwOff = rsAfterToggle.find((r) => r.id === nw.id);
      const del = document.querySelector('[data-rs-del="' + nw.id + '"]');
      if (!del) return { err: 'no-rs-del' };
      del.click();
      const ok = await waitFor(() => document.querySelector('[data-modal-ok]'));
      if (!ok) return { err: 'no-rs-del-confirm' };
      ok.click();
      const back = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-rs-edit]')];
        return rows.length === 1 && !document.querySelector('[data-modal-ok]') ? rows : null;
      });
      const rsFinal = await readKind('response');
      return {
        prefill,
        rq1: rq1 && { desc: rq1.description, hdr: rq1.action_parameters && rq1.action_parameters.headers
          && rq1.action_parameters.headers['X-Request-Context'] },
        newRule: { hdrs: nw.action_parameters && nw.action_parameters.headers, expr: nw.expression },
        toggledOff: !!(nwOff && nwOff.enabled === false),
        back: !!back, left: rsFinal.map((r) => r.id),
      };
    })()`);
    console.log('Transform 头修改:', JSON.stringify(trFlow));
    if (trFlow.err) errors.push(`Transform 头修改流程中断（${trFlow.err}）`);
    else if (trFlow.prefill.desc !== '给 API 请求加请求头'
      || trFlow.prefill.expr !== '(starts_with(http.request.uri.path, "/api/"))'
      || trFlow.prefill.hname !== 'X-Request-Context' || trFlow.prefill.hop !== 'set'
      || trFlow.prefill.hval !== 'cf-console' || trFlow.prefill.saving !== '保存修改') {
      errors.push(`请求头规则编辑没有正确回填（${JSON.stringify(trFlow.prefill)}）`);
    } else if (!trFlow.rq1 || trFlow.rq1.desc !== 'UI 改过的请求头规则'
      || !trFlow.rq1.hdr || trFlow.rq1.hdr.value !== 'ui-request-header') {
      errors.push(`请求头规则编辑读回不对（${JSON.stringify(trFlow.rq1)}）`);
    } else if (!trFlow.newRule.hdrs || trFlow.newRule.hdrs['X-Ui-Set']?.value !== '1'
      || trFlow.newRule.hdrs['X-Ui-Add']?.operation !== 'add'
      || trFlow.newRule.hdrs['X-Ui-Add']?.expression !== 'cf.ray_id') {
      errors.push(`新增响应头规则读回不对（${JSON.stringify(trFlow.newRule)}）`);
    } else if (!trFlow.toggledOff) errors.push('停用响应头修改规则后接口读回 enabled 不为 false');
    else if (!trFlow.back || trFlow.left.length !== 1 || trFlow.left[0] !== 'rs1') {
      errors.push(`删除新增响应头规则后列表不对（${JSON.stringify(trFlow.left)}）`);
    } else console.log('Transform 请求/响应头修改: 正常');

    // ===== Origin Rules（#/transform 第三张卡片）：回填 → 保存读回（只留 origin）+ 新增 → 停用 → 删除 =====
    const orFlow = await evaluate(`(async () => {
      const waitFor = async (fn, ms = 6000) => {
        for (let i = 0; i < ms / 150; i++) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      };
      const t = localStorage.getItem('cf_token');
      const h = { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' };
      const acc = (await (await fetch('/api/accounts', { headers: h })).json()).accounts[0];
      const zid = 'c'.repeat(32);
      const url = '/api/transform/' + acc.id + '/origin?zone=' + zid;
      const readOr = async () => {
        const j = await (await fetch(url, { headers: h })).json();
        return (j.ruleset && j.ruleset.rules) || [];
      };
      const editBtn = await waitFor(() => document.querySelector('[data-or-edit="or1"]'));
      if (!editBtn) return { err: 'no-or-rule' };
      editBtn.click();
      await new Promise((r) => setTimeout(r, 200));
      const prefill = {
        desc: document.getElementById('or-desc').value,
        expr: document.getElementById('or-expr').value,
        host: document.getElementById('or-host').value,
        port: document.getElementById('or-port').value,
        hostHeader: document.getElementById('or-host-header').value,
        sni: document.getElementById('or-sni').value,
        saving: document.getElementById('or-save').textContent,
      };
      document.getElementById('or-desc').value = 'UI 改过的源站规则';
      document.getElementById('or-host').value = 'origin3.example.net';
      document.getElementById('or-port').value = '9443';
      document.getElementById('or-host-header').value = '';
      document.getElementById('or-sni').value = '';
      document.getElementById('or-save').click();
      const saved = await waitFor(() => {
        const b = document.querySelector('[data-or-edit="or1"]');
        const tr = b && b.closest('tr');
        return tr && tr.textContent.includes('UI 改过的源站规则') && !document.getElementById('or-save').disabled ? tr : null;
      });
      if (!saved) return { err: 'or-edit-not-reflected', prefill };
      const afterEdit = await readOr();
      const or1 = afterEdit.find((r) => r.id === 'or1');

      document.getElementById('or-desc').value = 'UI 新增源站规则';
      document.getElementById('or-expr').value = '(starts_with(http.request.uri.path, "/ui-api/"))';
      document.getElementById('or-host').value = 'ui-origin.example.net';
      document.getElementById('or-port').value = '443';
      document.getElementById('or-host-header').value = 'ui-origin.example.net';
      document.getElementById('or-save').click();
      const added = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-or-edit]')];
        return rows.length === 2 && !document.getElementById('or-save').disabled ? rows : null;
      });
      if (!added) return { err: 'or-add-not-reflected', prefill };
      const afterAdd = await readOr();
      const nw = afterAdd.find((r) => r.description === 'UI 新增源站规则');
      if (!nw) return { err: 'or-add-not-persisted', afterAdd };
      const tgl = document.querySelector('[data-or-toggle="' + nw.id + '"]');
      if (!tgl) return { err: 'no-or-toggle' };
      tgl.click();
      const toggled = await waitFor(() => {
        const b = document.querySelector('[data-or-toggle="' + nw.id + '"]');
        return b && b.dataset.on === 'false' ? b : null;
      });
      const afterToggle = await readOr();
      const nwOff = afterToggle.find((r) => r.id === nw.id);
      const del = document.querySelector('[data-or-del="' + nw.id + '"]');
      if (!del) return { err: 'no-or-del' };
      del.click();
      const ok = await waitFor(() => document.querySelector('[data-modal-ok]'));
      if (!ok) return { err: 'no-or-del-confirm' };
      ok.click();
      const back = await waitFor(() => {
        const rows = [...document.querySelectorAll('[data-or-edit]')];
        return rows.length === 1 && !document.querySelector('[data-modal-ok]') ? rows : null;
      });
      const final = await readOr();
      return {
        prefill,
        or1: or1 && { desc: or1.description, enabled: or1.enabled, ap: or1.action_parameters },
        added: nw.action_parameters,
        toggledOff: !!(nwOff && nwOff.enabled === false),
        back: !!back, left: final.map((r) => r.id),
      };
    })()`);
    console.log('Origin Rules 管理:', JSON.stringify(orFlow));
    if (orFlow.err) errors.push(`Origin Rules 流程中断（${orFlow.err}）`);
    else if (orFlow.prefill.desc !== 'API 走独立源站'
      || orFlow.prefill.expr !== '(starts_with(http.request.uri.path, "/api/"))'
      || orFlow.prefill.host !== 'origin.example.net' || orFlow.prefill.port !== '8443'
      || orFlow.prefill.hostHeader !== 'origin.example.net' || orFlow.prefill.sni !== 'origin.example.net'
      || orFlow.prefill.saving !== '保存修改') {
      errors.push(`Origin Rules 编辑没有正确回填（${JSON.stringify(orFlow.prefill)}）`);
    } else if (!orFlow.or1 || orFlow.or1.desc !== 'UI 改过的源站规则' || orFlow.or1.enabled !== true
      || !orFlow.or1.ap || !orFlow.or1.ap.origin || orFlow.or1.ap.origin.host !== 'origin3.example.net'
      || orFlow.or1.ap.origin.port !== 9443 || orFlow.or1.ap.host_header !== undefined || orFlow.or1.ap.sni !== undefined) {
      errors.push(`Origin Rules 编辑读回不对（${JSON.stringify(orFlow.or1)}）`);
    } else if (!orFlow.added || orFlow.added.origin?.host !== 'ui-origin.example.net'
      || orFlow.added.origin?.port !== 443 || orFlow.added.host_header !== 'ui-origin.example.net') {
      errors.push(`新增 Origin 规则读回不对（${JSON.stringify(orFlow.added)}）`);
    } else if (!orFlow.toggledOff) errors.push('停用 Origin 规则后接口读回 enabled 不为 false');
    else if (!orFlow.back || orFlow.left.length !== 1 || orFlow.left[0] !== 'or1') {
      errors.push(`删除新增 Origin 规则后列表不对（${JSON.stringify(orFlow.left)}）`);
    } else console.log('Origin Rules 管理: 正常');

    // ===== Email 路由：规则就地编辑 + 停用/启用 =====
    await evaluate(`location.hash = '#/email'`);
    await sleep(1800);
    const emailEdit = await evaluate(`(async () => {
      const btn = document.querySelector('[data-e-edit]');
      if (!btn) return { err: 'no-edit-button' };
      const rowsBefore = document.querySelectorAll('[data-e-edit]').length;
      btn.click();
      await new Promise((r) => setTimeout(r, 250));
      const prefilled = {
        from: document.getElementById('e-from').value,
        to: document.getElementById('e-to').value,
        saving: document.getElementById('e-rule-add').textContent,
        prio: (document.getElementById('e-edit-prio') || {}).textContent,
      };
      document.getElementById('e-from').value = 'hey';
      document.getElementById('e-rule-add').click();
      await new Promise((r) => setTimeout(r, 1700));
      const text = (document.getElementById('view') || {}).textContent || '';
      return {
        rowsBefore,
        prefilled,
        rowsAfter: document.querySelectorAll('[data-e-edit]').length,
        updated: /hey@example\.com/.test(text),
        formReset: document.getElementById('e-rule-add').textContent,
      };
    })()`);
    console.log('Email 规则编辑:', JSON.stringify(emailEdit));
    if (emailEdit.err) errors.push(`Email 页缺少「编辑」入口（${emailEdit.err}）`);
    else if (emailEdit.prefilled.from !== 'hello' || emailEdit.prefilled.to !== 'demo@example.com') {
      errors.push(`邮件规则编辑没有回填（${JSON.stringify(emailEdit.prefilled)}）`);
    } else if (emailEdit.prefilled.saving !== '保存修改') errors.push('邮件规则编辑态没有切换按钮文案');
    else if (!emailEdit.updated) errors.push('邮件规则保存后列表里看不到新地址');
    else if (emailEdit.rowsAfter !== emailEdit.rowsBefore) errors.push('邮件规则编辑后条数变了（被做成了新增）');
    else if (emailEdit.formReset !== '添加规则') errors.push('邮件规则保存后没有退出编辑态');
    else console.log('Email 规则编辑: 正常');

    // 规则启停 + 目标地址删除
    const emailExtra = await evaluate(`(async () => {
      // 轮询等待整页重绘完成（固定 sleep 在慢机器上会拿到旧 DOM → 误报 no-addr-del）
      const waitFor = async (cond, ms = 6000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return !!cond();
      };
      const tgl = document.querySelector('[data-e-toggle]');
      if (!tgl) return { err: 'no-toggle' };
      const beforeText = tgl.textContent.trim();
      tgl.click();
      await waitFor(() => {
        const b = document.querySelector('[data-e-toggle]');
        return b && b.textContent.trim() === '启用';
      });
      const t2 = document.querySelector('[data-e-toggle]');
      const afterText = t2 ? t2.textContent.trim() : '';
      const disabledBadge = /停用/.test((document.getElementById('view') || {}).textContent || '');
      if (t2) {
        t2.click();
        await waitFor(() => {
          const b = document.querySelector('[data-e-toggle]');
          return b && b.textContent.trim() === '停用' && document.querySelectorAll('[data-e-addr-del]').length > 0;
        });
      }

      const addrBefore = document.querySelectorAll('[data-e-addr-del]').length;
      const dels = [...document.querySelectorAll('[data-e-addr-del]')];
      if (!dels.length) return { err: 'no-addr-del', beforeText, afterText };
      dels[dels.length - 1].click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-dialog', beforeText, afterText, addrBefore };
      ok.click();
      await waitFor(() => document.querySelectorAll('[data-e-addr-del]').length === addrBefore - 1);
      return {
        beforeText,
        afterText,
        disabledBadge,
        addrBefore,
        addrAfter: document.querySelectorAll('[data-e-addr-del]').length,
        toggleBack: (document.querySelector('[data-e-toggle]') || {}).textContent,
      };
    })()`);
    console.log('Email 规则启停/地址删除:', JSON.stringify(emailExtra));
    if (emailExtra.err) errors.push(`Email 启停/地址删除流程中断（${emailExtra.err}）`);
    else if (emailExtra.beforeText !== '停用' || emailExtra.afterText !== '启用') {
      errors.push(`规则启停文案没有切换（${emailExtra.beforeText} → ${emailExtra.afterText}）`);
    } else if (!emailExtra.disabledBadge) errors.push('规则停用后列表里没有显示"停用"状态');
    else if (emailExtra.addrBefore !== 2 || emailExtra.addrAfter !== 1) {
      errors.push(`删除目标地址后条数不对（${emailExtra.addrBefore} → ${emailExtra.addrAfter}）`);
    } else if ((emailExtra.toggleBack || '').trim() !== '停用') errors.push('再次启用后按钮文案没有回到"停用"');
    else console.log('Email 规则启停/地址删除: 正常');

    // 停用 → 出现「启用 Email Routing」；再启用回来（顺手验证状态是服务端读回来的）
    const emailToggle = await evaluate(`(async () => {
      const waitFor = async (cond, ms = 6000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return !!cond();
      };
      const dis = document.getElementById('e-disable');
      if (!dis) return { err: 'no-disable-button' };
      dis.click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-dialog' };
      ok.click();
      await waitFor(() => !!document.getElementById('e-enable'));
      // 注意：整页 textContent 的前 80 字是工具栏（域名下拉），判定要扫全文
      const off = {
        enableBtn: !!document.getElementById('e-enable'),
        text: ((document.getElementById('view') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
      };
      const en = document.getElementById('e-enable');
      if (!en) return { err: 'no-enable-button', off };
      en.click();
      await waitFor(() => !!document.getElementById('e-disable')
        && document.querySelectorAll('[data-e-edit]').length > 0);
      const on = {
        disableBtn: !!document.getElementById('e-disable'),
        hasRules: document.querySelectorAll('[data-e-edit]').length > 0,
      };
      return { off, on };
    })()`);
    console.log('Email 停用/启用:', JSON.stringify(emailToggle));
    if (emailToggle.err) errors.push(`Email 停用流程中断（${emailToggle.err}）`);
    else if (!emailToggle.off.enableBtn || !/未启用/.test(emailToggle.off.text)) {
      errors.push(`停用后界面没有切到"未启用"（${emailToggle.off.text.slice(0, 120)}）`);
    } else if (!emailToggle.on.disableBtn || !emailToggle.on.hasRules) {
      errors.push('重新启用后规则与停用按钮没有回来');
    } else console.log('Email 停用/启用: 正常');

    // ===== Pages 自定义域名：打开面板 → 添加 → 列表变化 → 解绑 =====
    await evaluate(`location.hash = '#/pages'`);
    for (let i = 0; i < 40; i++) {
      if (await evaluate(`!!document.querySelector('[data-pg-domains]')`)) break;
      await sleep(200);
    }
    const pgDom = await evaluate(`(async () => {
      const waitFor = async (cond, ms = 6000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return !!cond();
      };
      const entry = document.querySelector('[data-pg-domains]');
      if (!entry) return { err: 'no-entry' };
      entry.click();
      await waitFor(() => !!document.getElementById('pg-dom-add-input'), 5000);
      const panel = document.getElementById('pg-detail');
      if (!panel || !document.getElementById('pg-dom-add-input')) return { err: 'no-panel' };
      const before = document.querySelectorAll('[data-pgd-del]').length;
      document.getElementById('pg-dom-add-input').value = 'blog.example.com';
      document.getElementById('pg-dom-add').click();
      await waitFor(() => [...document.querySelectorAll('[data-pgd-del]')]
        .some((x) => x.dataset.pgdDel === 'blog.example.com'));
      const after = document.querySelectorAll('[data-pgd-del]').length;
      const row = [...document.querySelectorAll('[data-pgd-del]')]
        .find((x) => x.dataset.pgdDel === 'blog.example.com');
      if (!row) return { err: 'not-added', before, after };
      row.click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-dialog', before, after };
      ok.click();
      await waitFor(() => document.querySelectorAll('[data-pgd-del]').length === before);
      return {
        before,
        after,
        final: document.querySelectorAll('[data-pgd-del]').length,
        hint: /CNAME/.test((document.getElementById('pg-detail') || {}).textContent || ''),
      };
    })()`);
    console.log('Pages 自定义域名:', JSON.stringify(pgDom));
    if (pgDom.err) errors.push(`Pages 域名流程中断（${pgDom.err}）`);
    else if (pgDom.before !== 2) errors.push(`域名面板初始应有 2 条，实际 ${pgDom.before}`);
    else if (pgDom.after !== 3) errors.push(`添加域名后列表没有变成 3 条（${pgDom.after}）`);
    else if (pgDom.final !== 2) errors.push(`解绑后列表没有回到 2 条（${pgDom.final}）`);
    else if (!pgDom.hint) errors.push('域名面板没有提示 CNAME 指向');
    else console.log('Pages 自定义域名: 正常');

    // ===== Pages 部署生命周期：详情/日志 → 重试失败预览 → 回滚旧生产 → 删除旧预览 =====
    const pgDep = await evaluate(`(async () => {
      const waitFor = async (cond, ms = 8000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return !!cond();
      };
      const panel = () => document.getElementById('pg-detail');
      const txt = () => (panel() || {}).textContent || '';
      const history = document.querySelector('[data-pg="demo-site"]');
      if (!history) return { err: 'no-history-entry' };
      history.click();
      await waitFor(() => document.querySelectorAll('[data-pg-dep-logs]').length === 3, 6000);
      const rows0 = document.querySelectorAll('[data-pg-dep-logs]').length;
      const curProd0 = /当前生产/.test(txt());
      const rollback0 = document.querySelector('[data-pg-dep-rollback="dep-demo-1"]');
      const retry0 = document.querySelector('[data-pg-dep-retry="dep-demo-2"]');
      if (!rollback0 || !retry0) return { err: 'missing-actions', rows0, curProd0 };
      // 部署详情 + 构建日志
      document.querySelector('[data-pg-dep-logs="dep-demo-3"]').click();
      await waitFor(() => /Deployment complete/.test(txt()), 6000);
      const logText = txt();
      const detailOk = /npm run build/.test(logText) && /Deployment complete/.test(logText)
        && !!document.querySelector('[data-pg-dep-back]');
      document.querySelector('[data-pg-dep-back]').click();
      await waitFor(() => document.querySelectorAll('[data-pg-dep-logs]').length === 3, 6000);
      // 重试失败预览（dep-demo-2）→ 新增一条 queued 预览部署
      document.querySelector('[data-pg-dep-retry="dep-demo-2"]').click();
      await waitFor(() => document.querySelectorAll('[data-pg-dep-logs]').length === 4, 8000);
      const rowsAfterRetry = document.querySelectorAll('[data-pg-dep-logs]').length;
      const newest = document.querySelector('[data-pg-dep-logs]');
      const newestId = newest ? newest.dataset.pgDepLogs : '';
      // 回滚到旧成功生产（dep-demo-1）
      const rb = document.querySelector('[data-pg-dep-rollback="dep-demo-1"]');
      if (!rb) return { rows0, curProd0, detailOk, rowsAfterRetry, newestId, err: 'no-rollback' };
      rb.click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { rows0, curProd0, detailOk, rowsAfterRetry, newestId, err: 'no-rollback-dialog' };
      ok.click();
      // 回滚后整页重载：重新打开部署历史，当前生产徽标应落到 dep-demo-1
      await waitFor(() => !!document.getElementById('pg-create')
        && document.querySelectorAll('#pg-detail [data-pg-dep-logs]').length === 0, 8000);
      document.querySelector('[data-pg="demo-site"]').click();
      await waitFor(() => document.querySelectorAll('[data-pg-dep-logs]').length === 4, 8000);
      const rowOf = (id) => {
        const b = document.querySelector('[data-pg-dep-logs="' + id + '"]');
        return b ? b.closest('tr') : null;
      };
      const rbRow = rowOf('dep-demo-1');
      const curRow = rowOf('dep-demo-3');
      const badgeOnDep1 = !!rbRow && /当前生产/.test(rbRow.textContent || '');
      const badgeOnDep3 = !!curRow && /当前生产/.test(curRow.textContent || '');
      // 重试产生了更新的 feat-login 预览，旧失败预览 dep-demo-2 此时可删除
      const del = document.querySelector('[data-pg-dep-del="dep-demo-2"]');
      if (!del) return { rows0, curProd0, detailOk, rowsAfterRetry, newestId, badgeOnDep1, badgeOnDep3, err: 'no-delete-btn' };
      del.click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok2 = document.querySelector('[data-modal-ok]');
      if (!ok2) return { rows0, curProd0, detailOk, rowsAfterRetry, badgeOnDep1, badgeOnDep3, err: 'no-delete-dialog' };
      ok2.click();
      await waitFor(() => document.querySelectorAll('[data-pg-dep-logs]').length === 3
        && !document.querySelector('[data-pg-dep-logs="dep-demo-2"]'), 8000);
      return {
        rows0, curProd0, detailOk, rowsAfterRetry, newestId, badgeOnDep1, badgeOnDep3,
        rowsFinal: document.querySelectorAll('[data-pg-dep-logs]').length,
        stillThere: !!document.querySelector('[data-pg-dep-logs="dep-demo-2"]'),
      };
    })()`);
    console.log('Pages 部署生命周期:', JSON.stringify(pgDep));
    if (pgDep.err) errors.push(`Pages 部署流程中断（${pgDep.err}）`);
    else if (pgDep.rows0 !== 3) errors.push(`Pages 部署历史初始应有 3 条，实际 ${pgDep.rows0}`);
    else if (!pgDep.curProd0) errors.push('Pages 部署历史没有标出「当前生产」');
    else if (!pgDep.detailOk) errors.push('Pages 部署详情/构建日志没有显示（缺构建日志、构建配置或返回按钮）');
    else if (pgDep.rowsAfterRetry !== 4) errors.push(`重试失败部署后部署历史应为 4 条，实际 ${pgDep.rowsAfterRetry}`);
    else if (!pgDep.badgeOnDep1 || pgDep.badgeOnDep3) errors.push('回滚后「当前生产」徽标没有切换到 dep-demo-1');
    else if (pgDep.rowsFinal !== 3 || pgDep.stillThere) errors.push(`删除旧预览部署后列表应回到 3 条，实际 ${pgDep.rowsFinal}`);
    else console.log('Pages 部署生命周期: 正常');

    // ===== Pages 项目设置：构建配置 / 生产分支 / 环境变量（secret 只写不回显）=====
    const pgSet = await evaluate(`(async () => {
      const waitFor = async (cond, ms = 8000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return !!cond();
      };
      const waitPanel = () => waitFor(() => !!document.getElementById('pgs-branch')
        && document.querySelectorAll('#pgs-env-tables tbody tr').length >= 3, 6000);
      const entry = document.querySelector('[data-pg-settings="demo-site"]');
      if (!entry) return { err: 'no-settings-entry' };
      entry.click();
      await waitPanel();
      const secretInput = () => document.querySelector('[data-pgs-val="production|API_TOKEN"]');
      const init = {
        branch: document.getElementById('pgs-branch').value,
        cmd: document.getElementById('pgs-build-cmd').value,
        dest: document.getElementById('pgs-dest').value,
        rows: document.querySelectorAll('#pgs-env-tables tbody tr').length,
        secretPlaceholder: (secretInput() || {}).placeholder || '',
        secretValue: (secretInput() || {}).value || '',
        leakReal: /real-secret-value-123/.test(document.body.textContent || ''),
      };
      if (!secretInput()) return { err: 'no-secret-row', init };
      document.getElementById('pgs-build-cmd').value = 'pnpm run generate';
      document.getElementById('pgs-dest').value = 'dist/web';
      document.getElementById('pgs-branch').value = 'release';
      document.querySelector('[data-pgs-val="production|SITE_NAME"]').value = 'Demo Site UI';
      const typeSel = document.getElementById('pgs-new-type');
      const addVar = async (env, key, type, value, sel) => {
        document.getElementById('pgs-new-env').value = env;
        document.getElementById('pgs-new-name').value = key;
        typeSel.value = type;
        typeSel.dispatchEvent(new Event('change'));
        document.getElementById('pgs-new-value').value = value;
        document.getElementById('pgs-add').click();
        await waitFor(() => !!document.querySelector(sel), 4000);
      };
      await addVar('preview', 'FEATURE_FLAG', 'plain_text', 'beta', '[data-pgs-val="preview|FEATURE_FLAG"]');
      await addVar('preview', 'DEPLOY_KEY', 'secret_text', 'ui-new-secret-777', '[data-pgs-val="preview|DEPLOY_KEY"]');
      const delBtn = document.querySelector('[data-pgs-del="preview|SITE_NAME"]');
      if (!delBtn) return { err: 'no-delete-btn', init };
      delBtn.click();
      await waitFor(() => !document.querySelector('[data-pgs-del="preview|SITE_NAME"]'), 4000);
      document.getElementById('pgs-save').click();
      await waitFor(() => !!document.querySelector('[data-modal-ok]'), 4000);
      const ok = document.querySelector('[data-modal-ok]');
      if (!ok) return { err: 'no-save-dialog', init };
      const modalText = (ok.closest('div') ? document.body.textContent : '') || '';
      const modalDelete = /将删除/.test(modalText) && /环境变量/.test(modalText);
      ok.click();
      await waitFor(() => !!document.getElementById('pg-create') && !document.getElementById('pgs-branch'), 8000);
      // 重新打开设置读回
      const entry2 = document.querySelector('[data-pg-settings="demo-site"]');
      if (!entry2) return { err: 'no-reopen-entry', init, modalDelete };
      entry2.click();
      await waitPanel();
      const after = {
        branch: document.getElementById('pgs-branch').value,
        cmd: document.getElementById('pgs-build-cmd').value,
        dest: document.getElementById('pgs-dest').value,
        siteName: (document.querySelector('[data-pgs-val="production|SITE_NAME"]') || {}).value || '',
        hasPreviewFeature: !!document.querySelector('[data-pgs-val="preview|FEATURE_FLAG"]'),
        previewFeatureValue: (document.querySelector('[data-pgs-val="preview|FEATURE_FLAG"]') || {}).value || '',
        hasPreviewSite: !!document.querySelector('[data-pgs-val="preview|SITE_NAME"]'),
        hasDeployKey: !!document.querySelector('[data-pgs-val="preview|DEPLOY_KEY"]'),
        deployKeyValue: (document.querySelector('[data-pgs-val="preview|DEPLOY_KEY"]') || {}).value || '',
        deployKeyPlaceholder: (document.querySelector('[data-pgs-val="preview|DEPLOY_KEY"]') || {}).placeholder || '',
        apiTokenPlaceholder: (document.querySelector('[data-pgs-val="production|API_TOKEN"]') || {}).placeholder || '',
        leakNew: /ui-new-secret-777/.test(document.body.textContent || ''),
        leakReal: /real-secret-value-123/.test(document.body.textContent || ''),
      };
      return { init, after, modalDelete };
    })()`);
    console.log('Pages 项目设置:', JSON.stringify(pgSet));
    if (pgSet.err) errors.push(`Pages 设置流程中断（${pgSet.err}）`);
    else if (pgSet.init.branch !== 'main' || pgSet.init.cmd !== 'npm run build') {
      errors.push(`Pages 设置初值未回填（${JSON.stringify(pgSet.init)}）`);
    } else if (pgSet.init.rows !== 3) errors.push(`Pages 环境变量初始应有 3 行，实际 ${pgSet.init.rows}`);
    else if (!/已配置/.test(pgSet.init.secretPlaceholder) || pgSet.init.secretValue !== '' || pgSet.init.leakReal) {
      errors.push('Pages 设置的 secret 变量被回显或未显示「已配置」占位');
    } else if (!pgSet.after) errors.push('Pages 设置保存后没有读回');
    else if (pgSet.after.branch !== 'release' || pgSet.after.cmd !== 'pnpm run generate' || pgSet.after.dest !== 'dist/web') {
      errors.push(`Pages 设置构建配置读回不符（${pgSet.after.branch}/${pgSet.after.cmd}/${pgSet.after.dest}）`);
    } else if (pgSet.after.siteName !== 'Demo Site UI') errors.push(`Pages 明文变量读回不符（${pgSet.after.siteName}）`);
    else if (!pgSet.after.hasPreviewFeature || pgSet.after.previewFeatureValue !== 'beta') errors.push('Pages 新增 preview 明文变量读回失败');
    else if (!pgSet.after.hasDeployKey || pgSet.after.deployKeyValue !== '' || !/已配置/.test(pgSet.after.deployKeyPlaceholder)) {
      errors.push('Pages 新增 secret 变量未脱敏或未显示「已配置」');
    } else if (pgSet.after.hasPreviewSite) errors.push('Pages 删除 preview SITE_NAME 未生效');
    else if (!pgSet.modalDelete) errors.push('Pages 设置删除变量保存时没有出现确认弹窗');
    else if (pgSet.after.leakNew || pgSet.after.leakReal) errors.push('Pages 设置页面泄露了 secret 真实值');
    else if (!/已配置/.test(pgSet.after.apiTokenPlaceholder)) errors.push('Pages 原有 secret API_TOKEN 未显示「已配置」占位');
    else console.log('Pages 项目设置: 正常');

    // ===== 移动端 390px：带数据的页面（此前只查了空态页面）=====
    // README 里"手机断点 390px 无整页横向滚动"这条承诺，最容易被表格 / 批量操作条打破；
    // 空态页面没有表格也没有批量条，查了等于没查。
    await send(ws, 'Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    {
      const routes = ['#/zones', `#/dns/${'c'.repeat(32)}`, '#/kv', '#/r2/demo-bucket', '#/audit', '#/settings'];
      const bad = [];
      for (const r of routes) {
        await evaluate(`location.hash = ${JSON.stringify(r)}`);
        await sleep(1100);
        const o = await evaluate(`({ sw: document.documentElement.scrollWidth, iw: innerWidth })`);
        if (o.sw > o.iw + 1) bad.push(`${r} (${o.sw}>${o.iw})`);
      }
      if (bad.length) errors.push(`移动端带数据页面出现整页横向滚动：${bad.join(' ')}`);
      else console.log('移动端 390px（带数据页面）: 无整页横向滚动');

      // 批量操作条是 390px 下最容易溢出的组件（TTL 下拉 + 改 TTL + 删除 + 取消）
      await evaluate(`location.hash = '#/dns/${'c'.repeat(32)}'`);
      await sleep(1100);
      const bar = await evaluate(`(async () => {
        const all = document.getElementById('d-all');
        if (!all) return { err: 'no-checkbox' };
        all.click();
        await new Promise((r) => setTimeout(r, 250));
        const b = document.getElementById('d-batch');
        if (!b || b.hidden) return { err: 'bar-hidden' };
        const rect = b.getBoundingClientRect();
        const btns = [...b.querySelectorAll('button, select')];
        return {
          right: Math.round(rect.right),
          iw: innerWidth,
          sw: document.documentElement.scrollWidth,
          visible: btns.filter((x) => x.offsetParent !== null).length,
          total: btns.length,
        };
      })()`);
      console.log('移动端批量条:', JSON.stringify(bar));
      if (bar.err) errors.push(`移动端批量条不可用（${bar.err}）`);
      else if (bar.right > bar.iw + 1 || bar.sw > bar.iw + 1) {
        errors.push(`移动端批量条撑破视口（right=${bar.right} / scrollWidth=${bar.sw} / iw=${bar.iw}）`);
      } else if (bar.visible !== bar.total) {
        errors.push(`移动端批量条里有控件被布局藏掉（可见 ${bar.visible}/${bar.total}）`);
      } else console.log(`移动端批量条: 正常（${bar.visible} 个控件全部可见）`);
    }
    await send(ws, 'Emulation.clearDeviceMetricsOverride');
  }

  // 可选：验证 editor（按区域可写）的界面置灰。
  // 这是"点了才 403"的直接对照：同样的页面，没被授权的按钮必须**在点击前**就是 disabled，
  // 并且 title 能说清原因；被授权的区域必须依然可点（否则就是把权限做成了"全灰"）。
  if (process.env.SEED_EDITOR === '1' && seededAccountId) {
    const ED_P1 = 'Zx7-editor-start';
    const ED_P2 = 'Zx7-editor-final';
    const mk = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t };
      const ul = await (await fetch('/api/users', { headers: H })).json();
      for (const u of (ul.users || [])) {
        if (u.username === 'editor1') await fetch('/api/users/' + u.id, { method: 'DELETE', headers: H });
      }
      const r = await fetch('/api/users', {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: 'editor1', password: ${JSON.stringify(ED_P1)},
          role: 'editor', scope: { all: true, writeAreas: ['dns', 'kv'] } }),
      });
      const j = await r.json();
      // 新用户首登必须改密：先在 API 层改掉，再用新口令走登录表单
      const lo = await (await fetch('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'editor1', password: ${JSON.stringify(ED_P1)} }),
      })).json();
      const H2 = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + lo.token };
      const pw = await fetch('/api/password', {
        method: 'POST', headers: H2,
        body: JSON.stringify({ oldPassword: ${JSON.stringify(ED_P1)}, newPassword: ${JSON.stringify(ED_P2)} }),
      });
      return { status: r.status, error: j.error || null, pw: pw.status, role: lo.role, areas: lo.writeAreas };
    })()`);
    console.log('种入 editor:', JSON.stringify(mk));
    if (mk.status !== 200) errors.push(`editor 种入失败（${mk.status} ${mk.error || ''}）`);
    if (!Array.isArray(mk.areas) || !mk.areas.includes('dns') || !mk.areas.includes('kv')) {
      errors.push('登录响应没有下发写区域（界面将无法置灰，或新区域没被带出来）');
    }

    await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
      localStorage.clear();
      return true;
    })()`);
    await gotoLogin('登录页（editor）');
    await evaluate(`(() => {
      const f = document.getElementById('login-form');
      f.username.value = 'editor1';
      f.password.value = ${JSON.stringify(ED_P2)};
      f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      return 'submitted';
    })()`);
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (await evaluate(`!!document.querySelector('.sidebar')`)) break;
    }
    await sleep(400);

    // 域名列表：添加域名（无区域归属）必须灰；清缓存（cache 未授权）必须灰
    await evaluate(`location.hash = '#/zones'`);
    await sleep(1500);
    const zs = await evaluate(`(() => {
      const pick = (s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        return { dis: !!el.disabled, locked: el.classList.contains('is-locked'), title: el.title || '' };
      };
      const locked = [...document.querySelectorAll('.is-locked')];
      return {
        roleChip: ((document.querySelector('.role-chip') || {}).textContent || '').trim(),
        topbar: ((document.querySelector('.topbar') || {}).textContent || '').replace(/\\s+/g, ' '),
        add: pick('#zone-add'),
        cache: pick('[data-zone-cache]'),
        batch: document.querySelectorAll('[data-batch]').length,
        batchLocked: [...document.querySelectorAll('[data-batch]')].every((b) => b.disabled),
        lockedCount: locked.length,
        noReason: locked.filter((el) => !el.title).length,
      };
    })()`);
    console.log('editor · 域名页:', JSON.stringify(zs));
    if (zs.roleChip !== '可写') errors.push(`editor 的角色徽标不对（${zs.roleChip}）`);
    if (!/可写：DNS \/ KV/.test(zs.topbar)) errors.push(`editor 顶栏没有列出可写区域（${zs.topbar.slice(0, 60)}）`);
    if (!zs.add || !zs.add.dis) errors.push('editor 仍能点「添加域名」（该操作只有管理员可以）');
    if (!zs.cache || !zs.cache.dis) errors.push('editor 未被授权 cache，却仍能点「清缓存」');
    if (zs.batch && !zs.batchLocked) errors.push('editor 仍能点批量操作（跨区域，应整体禁用）');
    if (zs.lockedCount === 0) errors.push('域名页没有任何按钮被置灰');
    if (zs.noReason > 0) errors.push(`${zs.noReason} 个置灰按钮缺少原因说明（title）`);

    // DNS 页：dns 已授权 ⇒ 编辑/删除/导入都必须可点
    await evaluate(`location.hash = '#/dns/${'c'.repeat(32)}'`);
    await sleep(1600);
    const dnsState = await evaluate(`(() => {
      const d = document.querySelector('[data-dns-del]');
      return {
        rows: document.querySelectorAll('[data-dns-del]').length,
        del: d ? { dis: !!d.disabled, locked: d.classList.contains('is-locked') } : null,
        add: (() => { const b = document.getElementById('d-add'); return b ? !!b.disabled : null; })(),
        run: (() => { const b = document.getElementById('d-import-run'); return b ? !!b.disabled : null; })(),
      };
    })()`);
    console.log('editor · DNS 页:', JSON.stringify(dnsState));
    if (!dnsState.rows) errors.push('editor 的 DNS 页没有渲染出记录（前置数据缺失，后面的断言不可信）');
    else if (!dnsState.del || dnsState.del.dis) errors.push('editor 已被授权 dns，删除按钮却被置灰');
    if (dnsState.add) errors.push('editor 已被授权 dns，添加记录却不可点');
    if (dnsState.run) errors.push('editor 已被授权 dns，批量导入却不可点');

    // KV 已授权 ⇒ 可点；缓存 / R2 / D1 未授权 ⇒ 必须灰。
    // 这一组是"写区域从三块扩到六块"的界面侧证据：只验证灰不够，还要验证该亮的确实亮着。
    await evaluate(`location.hash = '#/kv'`);
    await sleep(1400);
    const kvState = await evaluate(`(() => {
      const pick = (s) => { const el = document.querySelector(s); return el ? { dis: !!el.disabled, title: el.title || '' } : null; };
      return { create: pick('#kv-create'), del: pick('[data-kv-del]'), imp: pick('[data-kv-import]') };
    })()`);
    console.log('editor · KV 页:', JSON.stringify(kvState));
    if (!kvState.create || kvState.create.dis) errors.push('editor 已被授权 kv，创建命名空间却不可点');
    if (!kvState.del || kvState.del.dis) errors.push('editor 已被授权 kv，删除命名空间却不可点');
    if (!kvState.imp || kvState.imp.dis) errors.push('editor 已被授权 kv，导入却不可点');

    await evaluate(`location.hash = '#/r2'`);
    await sleep(1600);
    const r2State = await evaluate(`(() => {
      const pick = (s) => { const el = document.querySelector(s); return el ? { dis: !!el.disabled, title: el.title || '' } : null; };
      return { create: pick('#r2-create'), del: pick('[data-r2-del]'), creds: pick('#r2-save'), lc: pick('[data-r2-lc]'), cors: pick('[data-r2-cors]') };
    })()`);
    console.log('editor · R2 页:', JSON.stringify(r2State));
    if (!r2State.create || !r2State.create.dis) errors.push('editor 未被授权 r2，却仍能点「创建桶」');
    if (r2State.del && !r2State.del.dis) errors.push('editor 未被授权 r2，却仍能点「删除桶」');
    if (!r2State.creds || !r2State.creds.dis) errors.push('editor 仍能改 R2 S3 凭据（该操作不属于任何区域）');
    if (!r2State.cors || !r2State.cors.dis) errors.push('editor 未被授权 r2，却仍能点「CORS」');

    // 弹窗内的写控件也要置灰：openDialog 是独立于 #view 的 DOM，漏挂钩子就会"点进去才 403"
    if (r2State.lc && !r2State.lc.dis) {
      await evaluate(`document.querySelector('[data-r2-lc]').click()`);
      await sleep(1400);
      const lcDlg = await evaluate(`(() => {
        const b = document.getElementById('lc-add');
        return b ? { dis: !!b.disabled, title: b.title || '' } : { missing: true };
      })()`);
      console.log('editor · 生命周期弹窗:', JSON.stringify(lcDlg));
      if (lcDlg.missing) errors.push('editor 打不开生命周期弹窗（前置失败，弹窗内断言不可信）');
      else if (!lcDlg.dis) errors.push('弹窗里的「添加规则」没有置灰（openDialog 未过写守卫）');
      else if (!/r2|R2/.test(lcDlg.title)) errors.push(`弹窗内按钮的置灰原因没提到 r2（${lcDlg.title}）`);
      await evaluate(`(() => { const b = document.querySelector('[data-dialog-close]'); if (b) b.click(); return 1; })()`);
      await sleep(300);
    } else {
      errors.push('editor 的生命周期入口本身被置灰了（只读入口不该禁）');
    }

    await evaluate(`location.hash = '#/d1'`);
    await sleep(1400);
    const d1State = await evaluate(`(() => { const b = document.getElementById('d1-create'); return b ? { dis: !!b.disabled, title: b.title || '' } : null; })()`);
    console.log('editor · D1 页:', JSON.stringify(d1State));
    if (d1State && !d1State.dis) errors.push('editor 未被授权 d1，却仍能点「创建数据库」');

    // Pages 是同批新增的第七块区域：本轮的 editor 没有 pages，三个写操作都得灰
    await evaluate(`location.hash = '#/pages'`);
    await sleep(1400);
    const pgState = await evaluate(`(() => {
      const pick = (s) => { const el = document.querySelector(s); return el ? { dis: !!el.disabled, title: el.title || '' } : null; };
      return {
        create: pick('#pg-create'),
        deploy: pick('[data-pg-deploy]'),
        del: pick('[data-pg-del]'),
        history: pick('[data-pg]'),
      };
    })()`);
    console.log('editor · Pages 页:', JSON.stringify(pgState));
    if (!pgState.create || !pgState.create.dis) errors.push('editor 未被授权 pages，却仍能点「创建项目」');
    if (pgState.deploy && !pgState.deploy.dis) errors.push('editor 未被授权 pages，却仍能点「触发部署」');
    if (pgState.del && !pgState.del.dis) errors.push('editor 未被授权 pages，却仍能点「删除」');
    if (pgState.history && pgState.history.dis) errors.push('「部署历史」是只读入口，不该被置灰');

    // 域名面板是独立渲染的（不走 setView / openDialog），必须自己过写守卫：
    // 否则 editor 能看到可点的「添加 / 解绑」，点下去才 403
    if (pgState.create && pgState.create.dis) {
      await evaluate(`document.querySelector('[data-pg-domains]').click()`);
      await sleep(1400);
      const pgDomGuard = await evaluate(`(() => {
        const add = document.getElementById('pg-dom-add');
        const del = document.querySelector('[data-pgd-del]');
        return add ? { add: !!add.disabled, addTitle: add.title || '', del: del ? !!del.disabled : null } : { missing: true };
      })()`);
      console.log('editor · Pages 域名面板:', JSON.stringify(pgDomGuard));
      if (pgDomGuard.missing) errors.push('editor 打不开 Pages 域名面板（前置失败，断言不可信）');
      else if (!pgDomGuard.add) errors.push('域名面板的「添加」没有过写守卫（editor 可点，点了才 403）');
      else if (pgDomGuard.del === false) errors.push('域名面板的「解绑」没有过写守卫');

      // 部署历史面板同样独立渲染：回滚 / 重试 / 删除写按钮必须置灰，日志与刷新是只读入口
      await evaluate(`document.querySelector('[data-pg="demo-site"]').click()`);
      await sleep(1400);
      const pgDepGuard = await evaluate(`(() => {
        const writeBtns = [...document.querySelectorAll('[data-pg-dep-rollback],[data-pg-dep-retry],[data-pg-dep-del]')];
        const logs = document.querySelector('[data-pg-dep-logs]');
        const refresh = document.querySelector('[data-pg-dep-refresh]');
        return {
          count: writeBtns.length,
          allDis: writeBtns.length > 0 && writeBtns.every((b) => b.disabled),
          logsDis: logs ? !!logs.disabled : null,
          refreshDis: refresh ? !!refresh.disabled : null,
        };
      })()`);
      console.log('editor · Pages 部署面板:', JSON.stringify(pgDepGuard));
      if (!pgDepGuard.count) errors.push('editor 打不开 Pages 部署面板（前置失败，断言不可信）');
      else if (!pgDepGuard.allDis) errors.push('部署面板的「回滚 / 重试 / 删除」没有过写守卫（editor 可点，点了才 403）');
      else if (pgDepGuard.logsDis === true) errors.push('「日志」是只读入口，不该被置灰');
      else if (pgDepGuard.refreshDis === true) errors.push('「刷新」是只读入口，不该被置灰');

      // 项目设置面板：保存 / 添加 / 删除写按钮必须置灰
      await evaluate(`document.querySelector('[data-pg-settings="demo-site"]').click()`);
      let pgSetGuard = null;
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        pgSetGuard = await evaluate(`(() => {
          const save = document.getElementById('pgs-save');
          if (!save) return null;
          const add = document.getElementById('pgs-add');
          const del = document.querySelector('[data-pgs-del]');
          return {
            save: { dis: !!save.disabled, title: save.title || '' },
            add: add ? { dis: !!add.disabled } : null,
            del: del ? { dis: !!del.disabled } : null,
          };
        })()`);
        if (pgSetGuard) break;
      }
      console.log('editor · Pages 设置面板:', JSON.stringify(pgSetGuard));
      if (!pgSetGuard) errors.push('editor 打不开 Pages 设置面板（前置失败，断言不可信）');
      else if (!pgSetGuard.save.dis || !pgSetGuard.add || !pgSetGuard.add.dis || !pgSetGuard.del || !pgSetGuard.del.dis) {
        errors.push('Pages 设置面板的「保存 / 添加 / 删除」没有过写守卫（editor 可点，点了才 403）');
      }
    }

    await evaluate(`location.hash = '#/cache'`);
    await sleep(1400);
    const cacheState = await evaluate(`(() => {
      const a = document.getElementById('c-purge-all');
      const b = document.getElementById('c-purge-files');
      return { all: a ? !!a.disabled : null, files: b ? !!b.disabled : null };
    })()`);
    console.log('editor · 缓存页:', JSON.stringify(cacheState));
    if (cacheState.all === false) errors.push('editor 未被授权 cache，却仍能点 Purge Everything');
    if (cacheState.files === false) errors.push('editor 未被授权 cache，却仍能点「清除指定内容」');

    // SSL/TLS 设置页：settings 写端点不在任何写区域里（管理员专属）；
    // 该页是 load 后局部 innerHTML 重绘，必须自己过 applyWriteGuards，扩展表单控件也要置灰
    await evaluate(`location.hash = '#/tls'`);
    let tlsEd = null;
    for (let i = 0; i < 32; i++) {
      await sleep(250);
      tlsEd = await evaluate(`(() => {
        const pick = (el) => el ? { dis: !!el.disabled, locked: el.classList.contains('is-locked'), title: el.title || '' } : null;
        const save = document.getElementById('set-hsts-save');
        if (!save) return null;
        return {
          save: pick(save),
          btn: pick(document.querySelector('[data-set]')),
          age: pick(document.getElementById('hsts-age')),
          toggle: pick(document.querySelector('[data-toggle]')),
          num: pick(document.querySelector('[data-num]')),
          cacheSel: pick(document.getElementById('set-cache-level')),
          bttl: pick(document.getElementById('set-browser-cache-ttl')),
        };
      })()`);
      if (tlsEd) break;
    }
    console.log('editor · TLS 页:', JSON.stringify(tlsEd));
    if (!tlsEd) errors.push('editor 的 TLS 设置表单没有渲染（前置失败，置灰断言不可信）');
    else if (!tlsEd.save || !tlsEd.save.dis) errors.push('editor 未被授权修改设置，却仍能点「保存 HSTS」');
    else if (!tlsEd.btn || !tlsEd.btn.dis) errors.push('editor 未被授权修改设置，却仍能点「应用」');
    else if (!tlsEd.toggle || !tlsEd.toggle.dis) errors.push('editor 未被授权修改设置，却仍能点开关');
    else if (tlsEd.age && !tlsEd.age.dis) errors.push('editor 未被授权修改设置，HSTS max_age 输入框却可编辑');
    else if (!tlsEd.num || !tlsEd.num.dis) errors.push('editor 未被授权修改设置，数值设置「应用」按钮却可点');
    else if (!tlsEd.bttl || !tlsEd.bttl.dis) errors.push('editor 未被授权修改设置，browser_cache_ttl 输入框却可编辑');
    else if (!tlsEd.cacheSel || !tlsEd.cacheSel.dis) errors.push('editor 未被授权修改设置，cache_level 下拉却可改');

    // 防火墙页：速率限制/防火墙规则/托管规则集是卡片局部重绘后渲染的，必须同样被写守卫置灰
    await evaluate(`location.hash = '#/firewall'`);
    let fwEd = null;
    for (let i = 0; i < 32; i++) {
      await sleep(250);
      fwEd = await evaluate(`(() => {
        const pick = (el) => el ? { dis: !!el.disabled, locked: el.classList.contains('is-locked'), title: el.title || '' } : null;
        const add = document.getElementById('rl-add');
        if (!add || !document.querySelector('[data-mg-edit]')) return null;
        return {
          rlAdd: pick(add),
          rlEdit: pick(document.querySelector('[data-rl-edit]')),
          rlToggle: pick(document.querySelector('[data-rl-toggle]')),
          fwAdd: pick(document.getElementById('f-add')),
          mgDeploy: pick(document.getElementById('mg-deploy')),
          mgEdit: pick(document.querySelector('[data-mg-edit]')),
          mgToggle: pick(document.querySelector('[data-mg-toggle]')),
        };
      })()`);
      if (fwEd) break;
    }
    console.log('editor · 防火墙页:', JSON.stringify(fwEd));
    if (!fwEd) errors.push('editor 的防火墙页没有渲染（前置失败，置灰断言不可信）');
    else if (!fwEd.rlAdd || !fwEd.rlAdd.dis) errors.push('editor 未被授权修改规则，却仍能点限流「添加规则」');
    else if (!fwEd.rlEdit || !fwEd.rlEdit.dis) errors.push('editor 未被授权修改规则，限流「编辑」按钮却可点');
    else if (!fwEd.rlToggle || !fwEd.rlToggle.dis) errors.push('editor 未被授权修改规则，限流启停按钮却可点');
    else if (!fwEd.fwAdd || !fwEd.fwAdd.dis) errors.push('editor 未被授权修改规则，防火墙「添加规则」却可点');
    else if (!fwEd.mgDeploy || !fwEd.mgDeploy.dis) errors.push('editor 未被授权修改规则，托管规则集「部署规则」却可点');
    else if (!fwEd.mgEdit || !fwEd.mgEdit.dis) errors.push('editor 未被授权修改规则，托管规则集「编辑」按钮却可点');
    else if (!fwEd.mgToggle || !fwEd.mgToggle.dis) errors.push('editor 未被授权修改规则，托管规则集启停按钮却可点');

    // 重定向 / URL 重写页：Rulesets 写端点不属于任何可写区域（管理员专属），静态与动态按钮都要置灰
    await evaluate(`location.hash = '#/rules'`);
    let ruEd = null;
    for (let i = 0; i < 32; i++) {
      await sleep(250);
      ruEd = await evaluate(`(() => {
        const pick = (el) => el ? { dis: !!el.disabled, locked: el.classList.contains('is-locked'), title: el.title || '' } : null;
        const add = document.getElementById('rd-add');
        if (!add) return null;
        return {
          rdAdd: pick(add),
          rdEdit: pick(document.querySelector('[data-rd-edit]')),
          rdToggle: pick(document.querySelector('[data-rd-toggle]')),
          tfAdd: pick(document.getElementById('tf-add')),
          tfEdit: pick(document.querySelector('[data-tf-edit]')),
          tfToggle: pick(document.querySelector('[data-tf-toggle]')),
        };
      })()`);
      if (ruEd) break;
    }
    console.log('editor · 重定向 / 重写页:', JSON.stringify(ruEd));
    if (!ruEd) errors.push('editor 的重定向 / 重写页没有渲染（前置失败，置灰断言不可信）');
    else {
      const lockedKeys = ['rdAdd', 'rdEdit', 'rdToggle', 'tfAdd', 'tfEdit', 'tfToggle'];
      const notLocked = lockedKeys.filter((k) => !ruEd[k] || !ruEd[k].dis || !ruEd[k].locked);
      if (notLocked.length) errors.push(`editor 未被授权修改规则，重定向 / 重写页仍可点：${notLocked.join(',')}`);
      else if (lockedKeys.some((k) => !/管理员/.test(ruEd[k].title))) {
        errors.push('重定向 / 重写页置灰按钮的 title 没有说明只有管理员可用');
      }
    }

    // Transform 页：请求/响应头修改也是管理员专属（写端点未登记写区域）；含动态 Header 行删除按钮
    await evaluate(`location.hash = '#/transform'`);
    let trEd = null;
    for (let i = 0; i < 32; i++) {
      await sleep(250);
      trEd = await evaluate(`(() => {
        const pick = (el) => el ? { dis: !!el.disabled, locked: el.classList.contains('is-locked'), title: el.title || '' } : null;
        const save = document.getElementById('rq-save');
        if (!save || !document.querySelector('[data-rq-edit]') || !document.querySelector('[data-or-edit]')) return null;
        return {
          rqSave: pick(save), rqAddRow: pick(document.getElementById('rq-row-add')),
          rqEdit: pick(document.querySelector('[data-rq-edit]')), rqToggle: pick(document.querySelector('[data-rq-toggle]')),
          rqDel: pick(document.querySelector('[data-rq-hdel]')),
          rsSave: pick(document.getElementById('rs-save')), rsEdit: pick(document.querySelector('[data-rs-edit]')),
          orSave: pick(document.getElementById('or-save')), orEdit: pick(document.querySelector('[data-or-edit]')),
          orToggle: pick(document.querySelector('[data-or-toggle]')),
        };
      })()`);
      if (trEd) break;
    }
    console.log('editor · Transform 页:', JSON.stringify(trEd));
    if (!trEd) errors.push('editor 的 Transform 页没有渲染（前置失败，置灰断言不可信）');
    else {
      const keys = ['rqSave', 'rqAddRow', 'rqEdit', 'rqToggle', 'rqDel', 'rsSave', 'rsEdit', 'orSave', 'orEdit', 'orToggle'];
      const bad = keys.filter((k) => !trEd[k] || !trEd[k].dis || !trEd[k].locked);
      if (bad.length) errors.push(`editor 未被授权修改规则，Transform 页仍可点：${bad.join(',')}`);
      else if (keys.some((k) => !/管理员/.test(trEd[k].title))) errors.push('Transform 页置灰按钮 title 未说明只有管理员可用');
    }

    // 自助操作不能被误伤：改自己的密码必须可点
    await evaluate(`location.hash = '#/settings'`);
    await sleep(1500);
    const selfPw = await evaluate(`(() => {
      const b = document.getElementById('pw-save');
      return b ? { dis: !!b.disabled, locked: b.classList.contains('is-locked') } : null;
    })()`);
    if (!selfPw || selfPw.dis || selfPw.locked) errors.push('editor 被误伤：改自己的密码不可点');
    else console.log('editor 仍可修改自己的密码: 正常');

    // 后面的只读账户断言要用管理员身份种入用户：这里必须切回管理员再继续
    await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
      localStorage.clear();
      return true;
    })()`);
    await gotoLogin('登录页（管理员）');
    await evaluate(`(() => {
      const f = document.getElementById('login-form');
      f.username.value = ${JSON.stringify(USER)};
      f.password.value = ${JSON.stringify(PASS)};
      f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      return 'submitted';
    })()`);
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (await evaluate(`!!document.querySelector('.sidebar')`)) break;
    }
    await sleep(400);
  }

  // ==================== R2-1 / R2-12：管理员首登改密 + 弹窗焦点陷阱 ====================
  // R2-1 是第 2 轮唯一的 P1：管理员首登时设置页一次冒出 4 个"操作失败"错误框 + 8 条重复
  // toast，而且改密成功后那些卡片还写着"请先修改初始密码"（此时已经是假话）。
  // 这里用真实浏览器把「新建 admin → 首登 → 改密」整条旅程跑一遍。
  {
    const R2_USER = 'r2first';
    const R2_P1 = 'Zx7-r2-first-1';
    const R2_P2 = 'Zx7-r2-second-2';

    const loginAs = async (username, password) => {
      await evaluate(`(async () => {
        const t = localStorage.getItem('cf_token');
        if (t) await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
        localStorage.clear();
        return true;
      })()`);
      await gotoLogin('登录页（' + username + '）');
      await evaluate(`(() => {
        const f = document.getElementById('login-form');
        f.username.value = ${JSON.stringify(username)};
        f.password.value = ${JSON.stringify(password)};
        f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        return 'submitted';
      })()`);
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        if (await evaluate(`!!document.querySelector('.sidebar')`)) break;
      }
      await sleep(600);
    };

    const mkAdmin = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t };
      const ul = await (await fetch('/api/users', { headers: H })).json();
      for (const u of (ul.users || [])) {
        if (u.username === ${JSON.stringify(R2_USER)}) await fetch('/api/users/' + u.id, { method: 'DELETE', headers: H });
      }
      const r = await fetch('/api/users', {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: ${JSON.stringify(R2_USER)}, password: ${JSON.stringify(R2_P1)}, role: 'admin' }),
      });
      const j = await r.json();
      return { status: r.status, error: j.error || null, role: j.user && j.user.role };
    })()`);
    console.log('R2-1 种入管理员:', JSON.stringify(mkAdmin));
    if (mkAdmin.status !== 200) errors.push(`R2-1 管理员种入失败（${mkAdmin.status} ${mkAdmin.error || ''}）`);

    await loginAs(R2_USER, R2_P1);
    let first = null;
    let firstTicks = 0;
    for (let i = 0; i < 16; i++) {
      await sleep(250);
      firstTicks = i + 1;
      first = await evaluate(`(() => ({
        hash: location.hash,
        errBoxes: document.querySelectorAll('#view .error-box').length,
        toasts: [...document.querySelectorAll('#toast-box .toast')].map((t) => t.textContent),
        banner: !!document.getElementById('must-change-banner'),
        cardTitles: [...document.querySelectorAll('#view .card h2')].map((h) => h.textContent.trim()),
        blocks: {
          users: !!document.getElementById('users-box'),
          audit: !!document.getElementById('audit-box'),
          logforward: !!document.getElementById('lf-box'),
          autobackup: !!document.getElementById('ab-run'),
        },
        note: !!document.getElementById('admin-locked-note'),
      }))()`);
      if (first && first.hash === '#/settings' && !first.errBoxes) break;
    }
    console.log(`R2-1 首登设置页（第 ${firstTicks} 次轮询 ≈ ${firstTicks * 250}ms）:`, JSON.stringify(first));

    const dupToasts = (first.toasts || []).filter((t) => /请先修改初始密码/.test(t)).length;
    if (first.errBoxes !== 0) {
      errors.push(`R2-1 管理员首登设置了 ${first.errBoxes} 个"操作失败"错误框（应为 0）`);
    } else console.log('R2-1 管理员首登 error-box 数: 0');
    if (dupToasts > 1) errors.push(`R2-1 "请先修改初始密码"重复弹了 ${dupToasts} 次（应为 ≤1）`);
    else console.log(`R2-1 重复 toast: ${dupToasts} 条`);
    if (!first.banner) errors.push('R2-1 首登未显示强制改密横幅');
    if (/用户与角色|操作审计|日志外发|备份与恢复|自动备份/.test((first.cardTitles || []).join('|'))) {
      errors.push('R2-1 未改密时仍渲染管理员区块卡片（每个都会拿到一个 409）');
    }
    if (first.blocks.users || first.blocks.audit || first.blocks.logforward || first.blocks.autobackup) {
      errors.push('R2-1 未改密时仍挂载管理员区块容器（会发起必然 409 的请求）');
    }
    if (!first.note) errors.push('R2-1 未显示"改密后可管理用户 / 审计 / 备份"的说明');

    // 改密（走真实表单 + 真实按钮）
    await evaluate(`(() => {
      document.getElementById('pw-old').value = ${JSON.stringify(R2_P1)};
      document.getElementById('pw-new').value = ${JSON.stringify(R2_P2)};
      document.getElementById('pw-new2').value = ${JSON.stringify(R2_P2)};
      document.getElementById('pw-save').click();
      return 'clicked';
    })()`);
    let healed = null;
    let healTicks = 0;
    for (let i = 0; i < 16; i++) {
      await sleep(250);
      healTicks = i + 1;
      healed = await evaluate(`(() => ({
        hash: location.hash,
        userTable: !!document.querySelector('#users-box table'),
        usersErr: !!document.querySelector('#users-box .error-box'),
        banner: !!document.getElementById('must-change-banner'),
        errBoxes: document.querySelectorAll('#view .error-box').length,
        picker: (document.getElementById('acc-select') || {}).value || '',
        toasts: [...document.querySelectorAll('#toast-box .toast')].map((t) => t.textContent),
      }))()`);
      if (healed.userTable) break;
    }
    console.log(`R2-1 改密后（第 ${healTicks} 次轮询 ≈ ${healTicks * 250}ms）:`, JSON.stringify(healed));
    if (!healed.userTable) errors.push('R2-1 改密后 #users-box 没有出现用户表格（视图没有重跑）');
    if (healed.usersErr) errors.push('R2-1 改密后 #users-box 仍是"操作失败"（错误卡片不自愈）');
    if (healed.banner) errors.push('R2-1 改密后横幅 #must-change-banner 仍在');
    if (healed.errBoxes !== 0) errors.push(`R2-1 改密后仍有 ${healed.errBoxes} 个错误框`);
    if (!healed.picker) errors.push('R2-1 改密后顶栏凭据选择器仍为空（loadAccounts 没有重新执行）');
    if (!/密码已修改/.test((healed.toasts || []).join('|'))) errors.push('R2-1 改密成功后没有提示');

    // ---------- R2-12：弹窗焦点陷阱（真实 Tab 键，不是合成事件） ----------
    await evaluate(`location.hash = '#/zones'`);
    await sleep(1400);
    const opened = await evaluate(`(async () => {
      const b = document.getElementById('zone-add');
      if (!b) return { missing: true };
      b.click();
      await new Promise((r) => setTimeout(r, 350));
      return {
        missing: false,
        overlay: !!document.querySelector('.modal-overlay'),
        modal: !!document.querySelector('.modal[role="dialog"]'),
      };
    })()`);
    if (opened.missing || !opened.overlay) {
      errors.push('R2-12 打不开「添加域名」弹窗（前置失败，焦点断言不可信）');
    } else {
      const FOCUS_SEL = 'a[href], button:not([disabled]), input:not([disabled]), '
        + 'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      const setup = await evaluate(`(() => {
        const ov = document.querySelector('.modal-overlay');
        const list = [...ov.querySelectorAll(${JSON.stringify(FOCUS_SEL)})]
          .filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
        if (!list.length) return { n: 0, lastIsActive: false };
        list[list.length - 1].focus();
        return {
          n: list.length,
          lastIsActive: document.activeElement === list[list.length - 1],
          lastTag: (list[list.length - 1].tagName || '') + '#' + (list[list.length - 1].id || ''),
        };
      })()`);
      if (!setup.lastIsActive) errors.push('R2-12 无法把焦点放到弹窗的最后一个可聚焦元素');

      const keyTab = async (shift = false) => {
        const modifiers = shift ? 8 : 0;
        await send(ws, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown', windowsVirtualKeyCode: 9, code: 'Tab', key: 'Tab', modifiers,
        });
        await send(ws, 'Input.dispatchKeyEvent', {
          type: 'keyUp', windowsVirtualKeyCode: 9, code: 'Tab', key: 'Tab', modifiers,
        });
        await sleep(70);
      };
      // 关键一步：从**最后**一个元素按 Tab。没有陷阱时焦点会走到遮罩后面（activeElement 变成 body），
      // 因此这条断言能真的证伪"只加了 role=dialog 就算模态"的实现。
      await keyTab(false);
      const wrapped = await evaluate(`(() => {
        const ov = document.querySelector('.modal-overlay');
        const list = [...ov.querySelectorAll(${JSON.stringify(FOCUS_SEL)})]
          .filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
        return {
          inside: ov.contains(document.activeElement),
          atFirst: document.activeElement === list[0],
          tag: (document.activeElement.tagName || '') + '#' + (document.activeElement.id || ''),
        };
      })()`);
      console.log('R2-12 Tab 回绕:', JSON.stringify(wrapped), '可聚焦元素', setup.n);
      if (!wrapped.inside || !wrapped.atFirst) {
        errors.push(`R2-12 从末项按 Tab 没有回到弹窗内首项（activeElement=${wrapped.tag}）`);
      }
      let escaped = 0;
      let escapedTag = '';
      for (let i = 0; i < 10; i++) {
        await keyTab(i % 3 === 2);
        const st = await evaluate(`(() => {
          const ov = document.querySelector('.modal-overlay');
          return {
            inside: !!ov && ov.contains(document.activeElement),
            tag: (document.activeElement.tagName || '') + '#' + (document.activeElement.id || ''),
          };
        })()`);
        if (!st.inside) { escaped += 1; escapedTag = st.tag; }
      }
      if (escaped) {
        errors.push(`R2-12 连按 Tab 10 次有 ${escaped} 次焦点跑到弹窗之外（最后落在 ${escapedTag}）`);
      } else console.log('R2-12 Tab 焦点始终在弹窗内: 正常');

      await evaluate(`(() => { const b = document.querySelector('[data-nz-cancel]'); if (b) b.click(); return true; })()`);
      await sleep(250);
      const closed = await evaluate(`(() => ({
        overlay: !!document.querySelector('.modal-overlay'),
        active: (document.activeElement.id || document.activeElement.tagName || ''),
      }))()`);
      if (closed.overlay) errors.push('R2-12 取消后弹窗没有关闭');
      else console.log('R2-12 关闭后焦点归还:', closed.active);
    }

    // 后面的只读账户断言要用管理员身份种入用户
    await loginAs(USER, PASS);
  }

  // 可选：验证只读账户的界面表现（置灰 / 徽标 / 无用户管理）
  if (process.env.SEED_VIEWER === '1' && seededAccountId) {
    const VIEWER_PASS = 'Zx7-quiet-harbor';
    const mk = await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t };
      // 幂等：重复运行时先删掉同名用户，否则会拿上一次残留的账号（密码可能已被改过）
      const ul = await (await fetch('/api/users', { headers: H })).json();
      for (const u of (ul.users || [])) {
        if (u.username === 'viewer1') await fetch('/api/users/' + u.id, { method: 'DELETE', headers: H });
      }
      const r = await fetch('/api/users', {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: 'viewer1', password: ${JSON.stringify(VIEWER_PASS)},
          role: 'viewer', accountIds: [${JSON.stringify(seededAccountId)}] }),
      });
      const j = await r.json();
      return { status: r.status, error: j.error || null, id: j.user && j.user.id };
    })()`);
    console.log('种入只读用户:', JSON.stringify(mk));
    if (mk.status !== 200) errors.push(`只读用户种入失败（${mk.status} ${mk.error || ''}）`);

    await evaluate(`(async () => {
      const t = localStorage.getItem('cf_token');
      await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
      localStorage.clear();
      return true;
    })()`);
    await gotoLogin('登录页（只读账户）');
    await evaluate(`(() => {
      const f = document.getElementById('login-form');
      f.username.value = 'viewer1';
      f.password.value = ${JSON.stringify(VIEWER_PASS)};
      f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      return 'submitted';
    })()`);
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (await evaluate(`!!document.querySelector('.sidebar')`)) break;
    }
    await sleep(600);
    const vm = await evaluate(`(() => ({
      readonly: document.body.classList.contains('readonly'),
      badge: ((document.querySelector('.topbar') || {}).textContent || '').includes('只读模式'),
      roleChip: ((document.querySelector('.role-chip') || {}).textContent || '').trim(),
      writeBtns: document.querySelectorAll('#view .btn.primary, #view .btn.danger').length,
      nav: [...document.querySelectorAll('.nav a')].map((a) => a.textContent.trim()).join('|'),
    }))()`);
    console.log('只读账户界面:', JSON.stringify(vm));
    if (!vm.readonly) errors.push('只读账户未进入 readonly 模式');
    if (!vm.badge) errors.push('只读账户未显示只读徽标');
    if (/审计日志|告警/.test(vm.nav)) errors.push('只读账户仍能看到审计/告警入口');
    else console.log('只读账户隐藏管理员专属导航: 正常');

    await evaluate(`location.hash = '#/settings'`);
    await sleep(1200);
    const st = await evaluate(`(() => ({
      hasUsersBox: !!document.getElementById('users-box'),
      hasAbCard: !!document.getElementById('ab-run'),
      pwClickable: (() => {
        const b = document.getElementById('pw-save');
        return !!b && getComputedStyle(b).pointerEvents !== 'none';
      })(),
      text: ((document.getElementById('view') || {}).textContent || '').slice(0, 80),
    }))()`);
    if (st.hasUsersBox) errors.push('只读账户仍能看到用户管理卡片');
    else console.log('只读账户隐藏用户管理: 正常');
    if (st.hasAbCard) errors.push('只读账户仍能看到自动备份卡片');
    if (!st.pwClickable) errors.push('只读账户无法点击「修改密码」（被置灰规则误伤）');
    else console.log('只读账户仍可修改自己的密码: 正常');

    await evaluate(`location.hash = '#/settings'`);

    // ===== 两步验证（TOTP）：设置页启用 → 登出 → 登录页二次验证 → 设置页禁用 =====
    {
      // 只读测试用户仍是初始密码（改密前服务端拦截自助 2FA 与其它写操作），
      // 这里切回已改密的管理员做自助 2FA 端到端（两步验证与角色无关）。
      await evaluate(`(async () => {
        const t = localStorage.getItem('cf_token');
        if (t) await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
        localStorage.clear();
        return true;
      })()`);
      await gotoLogin('登录页（2FA 管理员）');
      await evaluate(`(() => {
        const f = document.getElementById('login-form');
        f.username.value = ${JSON.stringify(USER)};
        f.password.value = ${JSON.stringify(PASS)};
        f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        return true;
      })()`);
      let adminBack = false;
      for (let i = 0; i < 48; i++) {
        await sleep(250);
        adminBack = await evaluate(`!!document.querySelector('.sidebar') && !document.getElementById('login-form')`);
        if (adminBack) break;
      }
      if (!adminBack) {
        const le = await evaluate(`(document.getElementById('login-err') || {}).textContent || ''`);
        errors.push(`2FA 测试前切回管理员登录失败（${String(le).slice(0, 120)}）`);
      } else {
        await evaluate(`location.hash = '#/settings'`);
      }

      let totpUi = null;
      for (let i = 0; i < 32; i++) {
        await sleep(250);
        totpUi = await evaluate(`(() => {
          const b = document.getElementById('totp-start-btn');
          if (!b) return null;
          return { badge: (document.getElementById('totp-badge') || {}).textContent || '', offHidden: document.getElementById('totp-off-box').hidden };
        })()`);
        if (totpUi && totpUi.badge === '未启用') break;
      }
      if (!totpUi || totpUi.badge !== '未启用') {
        errors.push(`2FA 卡片初始状态不对（${JSON.stringify(totpUi)}）`);
      } else {
        const setup = await evaluate(`(async () => {
          document.getElementById('totp-start-btn').click();
          for (let i = 0; i < 40; i++) {
            await new Promise((r) => setTimeout(r, 150));
            const box = document.getElementById('totp-setup-box');
            const sec = (document.getElementById('totp-secret') || {}).textContent || '';
            if (box && !box.hidden && sec) return { secret: sec, uri: (document.getElementById('totp-uri') || {}).textContent || '' };
          }
          return { err: 'setup-not-shown', msg: (document.getElementById('totp-msg') || {}).textContent || '' };
        })()`);
        if (setup.err) errors.push(`2FA 启用引导未显示（${setup.err} ${setup.msg || ''}）`);
        else if (!/^[A-Z2-7]{32}$/.test(setup.secret) || !setup.uri.startsWith('otpauth://totp/')) {
          errors.push(`2FA 密钥/otpauth URI 格式不对（${JSON.stringify(setup).slice(0, 120)}）`);
        } else {
          const setupCode = totpMod.codeAt(setup.secret, Date.now()) || '';
          const enabled = await evaluate(`(async () => {
            document.getElementById('totp-confirm-code').value = ${JSON.stringify(setupCode)};
            document.getElementById('totp-enable-btn').click();
            for (let i = 0; i < 50; i++) {
              await new Promise((r) => setTimeout(r, 150));
              const box = document.getElementById('totp-recovery-box');
              const txt = (document.getElementById('totp-recovery-codes') || {}).textContent || '';
              if (box && !box.hidden && txt.trim()) {
                const codes = txt.trim().split(/\\s+/);
                document.getElementById('totp-recovery-ok').click();
                return { codes: codes.length, sample: codes[0] || '', onShown: !document.getElementById('totp-on-box').hidden, badge: (document.getElementById('totp-badge') || {}).textContent || '' };
              }
            }
            return { err: 'no-recovery-box', msg: (document.getElementById('totp-msg') || {}).textContent || '' };
          })()`);
          if (enabled.err) errors.push(`2FA 启用失败（${enabled.err} ${enabled.msg || ''}）`);
          else if (enabled.codes !== 8 || !/^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/.test(enabled.sample) || !enabled.onShown || enabled.badge !== '已启用') {
            errors.push(`2FA 启用后界面状态不对（${JSON.stringify(enabled)}）`);
          } else {
            await evaluate(`(async () => {
              const t = localStorage.getItem('cf_token');
              await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
              localStorage.clear();
              return true;
            })()`);
            await gotoLogin('登录页（两步验证）');
            await evaluate(`(() => {
              const f = document.getElementById('login-form');
              f.username.value = ${JSON.stringify(USER)};
              f.password.value = ${JSON.stringify(PASS)};
              f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
              return true;
            })()`);
            let totpPrompt = false;
            for (let i = 0; i < 40; i++) {
              await sleep(250);
              totpPrompt = await evaluate(`(() => {
                const w = document.getElementById('login-totp-wrap');
                const inp = document.getElementById('login-totp');
                return !!w && getComputedStyle(w).display !== 'none' && !!inp;
              })()`);
              if (totpPrompt) break;
            }
            if (!totpPrompt) errors.push('登录页提交密码后没有出现两步验证码输入');
            else {
              const loginCode = totpMod.codeAt(setup.secret, Date.now() + 30000) || '';
              await evaluate(`(() => {
                document.getElementById('login-totp').value = ${JSON.stringify(loginCode)};
                const f = document.getElementById('login-form');
                f.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
                return true;
              })()`);
              let loggedIn = false;
              for (let i = 0; i < 48; i++) {
                await sleep(250);
                loggedIn = await evaluate(`!!document.querySelector('.sidebar') && !document.getElementById('login-form')`);
                if (loggedIn) break;
              }
              if (!loggedIn) {
                const le = await evaluate(`(document.getElementById('login-err') || {}).textContent || ''`);
                errors.push(`2FA 登录未成功（${le.slice(0, 120)}）`);
              } else {
                await evaluate(`location.hash = '#/settings'`);
                let disReady = false;
                for (let i = 0; i < 32; i++) {
                  await sleep(250);
                  disReady = await evaluate(`(() => {
                    const b = document.getElementById('totp-disable-btn');
                    return !!b && !document.getElementById('totp-on-box').hidden && (document.getElementById('totp-badge') || {}).textContent === '已启用';
                  })()`);
                  if (disReady) break;
                }
                if (!disReady) errors.push('2FA 登录后设置页未显示已启用状态');
                else {
                  const dis = await evaluate(`(async () => {
                    document.getElementById('totp-disable-pw').value = ${JSON.stringify(PASS)};
                    document.getElementById('totp-disable-code').value = ${JSON.stringify(enabled.sample)};
                    document.getElementById('totp-disable-btn').click();
                    for (let i = 0; i < 40; i++) {
                      await new Promise((r) => setTimeout(r, 100));
                      const ok = document.querySelector('[data-modal-ok]');
                      if (ok) { ok.click(); break; }
                    }
                    for (let i = 0; i < 60; i++) {
                      await new Promise((r) => setTimeout(r, 150));
                      const off = document.getElementById('totp-off-box');
                      const badge = (document.getElementById('totp-badge') || {}).textContent || '';
                      if (off && !off.hidden && badge === '未启用') {
                        const t = localStorage.getItem('cf_token');
                        const me = await (await fetch('/api/me', { headers: { Authorization: 'Bearer ' + t } })).json();
                        return { disabled: true, meEnabled: !!me.totpEnabled };
                      }
                    }
                    return { err: 'disable-not-applied', msg: (document.getElementById('totp-msg') || {}).textContent || '' };
                  })()`);
                  if (dis.err) errors.push(`2FA 禁用流程失败（${dis.err} ${dis.msg || ''}）`);
                  else if (dis.meEnabled) errors.push('2FA 禁用后服务端 /me 仍显示已启用');
                  else console.log('2FA 管理: 启用/登录二次验证/禁用: 正常');
                }
              }
            }
          }
        }
      }
    }
  }

  console.log('\n运行时错误:', errors.length ? errors : '无');
  if (broken.length) console.log('异常路由:', broken);

  const ok = state.hasSidebar && state.navCount >= 20 && state.viewHtmlLen > 100
    && errors.length === 0 && broken.length === 0;
  console.log(ok ? '\nUI CHECK: PASS' : '\nUI CHECK: FAIL');
  process.exitCode = ok ? 0 : 1;
  ws.close();
} catch (e) {
  console.error('UI 检查异常:', e.message);
  process.exitCode = 1;
} finally {
  // Windows 上 edge.kill() 只杀掉启动器；真正的浏览器进程留在后台并继续占着调试端口
  try {
    if (process.platform === 'win32' && edge.pid) {
      // unref：异常退出时即使 Edge 僵住，taskkill 子进程也不能把 Node 主进程拖住
      const killer = spawn('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' });
      killer.unref();
    } else {
      edge.kill();
    }
  } catch { /* 清理失败不影响结论 */ }
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 目录被占用就算了 */ }
}
