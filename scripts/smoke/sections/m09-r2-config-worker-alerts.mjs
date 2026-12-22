// scripts/smoke/sections/m09-r2-config-worker-alerts.mjs — R2 桶生命周期/自定义域、Worker 异常率告警
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { S } from '../harness.mjs';

export async function run() {
  const {
    BASE, DATA, ENV, ROOT, PORT, STUB_PORT, S3_PORT, WEBHOOK_PORT, ACCOUNT_ID, PNG,
    check, startServer, waitReady, settlePassword,
    stub, s3Stub, hookServer, seen, s3Seen, s3Store, mpuStore, hookSeen, extraServers,
    require, DNSTools, s3mod, cryptoMod, server,
    R2A, Z1, ZID, accId, actions, addBody, audit, authH, before, bin, certEval, certRule, content, created, exText, exitCode, health, hook, hookUrl, list, me, missing, mkRule, pkg, rs, storeMod, zones,
  } = S;

  console.log('\n== 34. R2 桶配置：生命周期规则 / 自定义域 ==');
  {
    // 仓库桩 + 独立实例：这些是账户级端点，内联桩没有。
    const stubPort = PORT + 180;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r2cfg-'));
    const port = PORT + 181;
    extraServers.push(startServer({
      PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', CF_API_PORT: String(stubPort),
    }));
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const login = async (u, p) => (await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p }),
    })).json());
    const lg = await login('tester', 'str0ng-pass-9');
    const H = { Authorization: `Bearer ${lg.token}`, 'Content-Type': 'application/json' };

    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'R2 配置测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;

    // ---- 生命周期 ----
    const lcUrl = `${base}/api/r2/${accId}/lifecycle?bucket=demo-bucket`;
    const getLc = async () => (await (await fetch(lcUrl, { headers: H })).json());
    const putLc = (rules) => fetch(lcUrl, { method: 'PUT', headers: H, body: JSON.stringify({ rules }) });

    const lc0 = await getLc();
    check('读到桶上已有的生命周期规则（logs/ 前缀、7 天）',
      (lc0.rules || []).length === 1
      && lc0.rules[0].conditions.prefix === 'logs/'
      && lc0.rules[0].deleteObjectsTransition.condition.maxAge === 7 * 86400,
      JSON.stringify(lc0.rules).slice(0, 160));

    // CF 的 PUT 是整体替换：最容易出的 bug 是「只发新规则」，把老规则顶掉。
    const rule2 = {
      id: 'lc-new',
      enabled: true,
      conditions: { prefix: 'tmp/' },
      deleteObjectsTransition: { condition: { type: 'Age', maxAge: 30 * 86400 } },
      abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 3 * 86400 } },
    };
    const put1 = await putLc([...lc0.rules, rule2]);
    check('添加一条规则成功', put1.status === 200, String(put1.status));

    const lc1 = await getLc();
    check('原有规则没有被新规则顶掉（整体替换语义下最容易丢的就是它）',
      lc1.rules.length === 2
      && lc1.rules.some((r) => r.id === 'lc-existing') && lc1.rules.some((r) => r.id === 'lc-new'),
      JSON.stringify(lc1.rules.map((r) => r.id)));

    await putLc(lc1.rules.map((r) => (r.id === 'lc-new' ? { ...r, enabled: false } : r)));
    const lc2 = await getLc();
    check('停用只影响目标规则（其余规则保持原样）',
      lc2.rules.find((r) => r.id === 'lc-new').enabled === false
      && lc2.rules.find((r) => r.id === 'lc-existing').enabled === true,
      JSON.stringify(lc2.rules.map((r) => `${r.id}:${r.enabled}`)));

    await putLc(lc2.rules.filter((r) => r.id !== 'lc-new'));
    const lc3 = await getLc();
    check('删除规则后只剩原有那条', lc3.rules.length === 1 && lc3.rules[0].id === 'lc-existing',
      JSON.stringify(lc3.rules.map((r) => r.id)));

    const badAge = await putLc([{ id: 'x', deleteObjectsTransition: { condition: { type: 'Age', maxAge: 0 } } }]);
    check('maxAge 为 0 被拒（400），错误里说清是哪条哪个字段',
      badAge.status === 400 && /maxAge/.test((await badAge.json()).error), String(badAge.status));

    const badShape = await putLc({ nope: 1 });
    check('rules 不是数组被拒（400）', badShape.status === 400, String(badShape.status));

    const noAction = await putLc([{ id: 'y', enabled: true }]);
    check('没有任何过渡动作的规则被拒（400，否则存进去也永远不生效）',
      noAction.status === 400, String(noAction.status));

    const badBucket = await fetch(`${base}/api/r2/${accId}/lifecycle?bucket=INVALID_BUCKET`, { headers: H });
    check('非法桶名被拒（400）', badBucket.status === 400, String(badBucket.status));

    // ---- CORS 策略（PUT 整表替换，origins/methods/headers/maxAge 校验 + 审计）----
    const corsUrl = `${base}/api/r2/${accId}/cors?bucket=demo-bucket`;
    const getCors = async () => (await (await fetch(corsUrl, { headers: H })).json());
    const putCors = (rules) => fetch(corsUrl, { method: 'PUT', headers: H, body: JSON.stringify({ rules }) });

    const cors0 = await getCors();
    const corsR0 = (cors0.rules || [])[0] || {};
    check('读到桶上已有的 CORS 规则（origins/methods/headers/exposeHeaders/maxAge）',
      (cors0.rules || []).length === 1 && corsR0.id === 'cors1'
        && corsR0.allowed && corsR0.allowed.origins && corsR0.allowed.origins[0] === 'https://app.example.com'
        && Array.isArray(corsR0.allowed.methods) && corsR0.allowed.methods.includes('GET')
        && Array.isArray(corsR0.allowed.headers) && corsR0.allowed.headers.includes('content-type')
        && Array.isArray(corsR0.exposeHeaders) && corsR0.maxAgeSeconds === 3600,
      JSON.stringify(cors0.rules).slice(0, 220));

    const corsNew = {
      id: 'cors2',
      allowed: { origins: ['https://*.example.org', 'http://localhost:3000'], methods: ['GET', 'POST'], headers: ['authorization'] },
      exposeHeaders: ['cf-cache-status'],
      maxAgeSeconds: 600,
    };
    const putC = await putCors([...cors0.rules, corsNew]);
    const cors1 = await getCors();
    check('保存 CORS 策略成功且原有规则未被顶掉（PUT 整体替换语义下最容易丢的就是它）',
      putC.status === 200 && cors1.rules.length === 2
        && cors1.rules.some((r) => r.id === 'cors1') && cors1.rules.some((r) => r.id === 'cors2'),
      JSON.stringify(cors1.rules.map((r) => r && r.id)));

    const badOriginPath = await putCors([{ allowed: { origins: ['https://app.example.com/path'], methods: ['GET'] } }]);
    const badOriginPathBody = await badOriginPath.json();
    check('CORS origin 带路径被拒（400，服务端先挡而非等上游）',
      badOriginPath.status === 400 && /CORS 规则非法/.test(badOriginPathBody.error || ''),
      `${badOriginPath.status} ${badOriginPathBody.error}`);

    const badOriginStar = await putCors([{ allowed: { origins: ['https://*.a*.example.com'], methods: ['GET'] } }]);
    check('CORS origin 多个通配符被拒（400）', badOriginStar.status === 400, String(badOriginStar.status));

    const badMethod = await putCors([{ allowed: { origins: ['*'], methods: ['TRACE'] } }]);
    check('CORS method 不在 GET/PUT/POST/DELETE/HEAD 内被拒（400）', badMethod.status === 400, String(badMethod.status));

    const badAge2 = await putCors([{ allowed: { origins: ['*'], methods: ['GET'] }, maxAgeSeconds: 999999 }]);
    check('CORS maxAgeSeconds 超出 0–86400 被拒（400）', badAge2.status === 400, String(badAge2.status));

    const delC = await fetch(corsUrl, { method: 'DELETE', headers: H });
    const corsAfterDel = await getCors();
    check('清空 CORS 策略成功（读回为空）',
      delC.status === 200 && (corsAfterDel.rules || []).length === 0,
      JSON.stringify({ status: delC.status, left: (corsAfterDel.rules || []).length }));

    // ---- 自定义域 ----
    const dmUrl = `${base}/api/r2/${accId}/domains?bucket=demo-bucket`;
    const getDm = async () => (await (await fetch(dmUrl, { headers: H })).json());

    const dm0 = await getDm();
    check('读到已绑定的自定义域与托管域',
      (dm0.custom || []).some((d) => d.domain === 'cdn.example.com')
      && dm0.managed && /\.r2\.dev$/.test(dm0.managed.domain),
      JSON.stringify({ custom: (dm0.custom || []).map((d) => d.domain), managed: dm0.managed }));

    const add = await fetch(dmUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ domain: 'assets.example.com' }),
    });
    const addJ = await add.json();
    check('绑定新域名时自动识别出所属站点（不再要求用户手填 32 位 zone id）',
      add.status === 200 && /^[a-f0-9]{32}$/.test(addJ.zoneId || ''), JSON.stringify(addJ).slice(0, 120));

    const dm1 = await getDm();
    check('新域名出现在列表里，原有域名没被顶掉',
      dm1.custom.length === 2 && dm1.custom.some((d) => d.domain === 'assets.example.com'),
      JSON.stringify(dm1.custom.map((d) => d.domain)));

    const dup = await fetch(dmUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ domain: 'assets.example.com' }),
    });
    check('重复绑定被上游拒绝（409），错误透传给前端', dup.status === 409, String(dup.status));

    const badDom = await fetch(dmUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ domain: '不是域名' }),
    });
    check('非法域名被拒（400）', badDom.status === 400, String(badDom.status));

    const noZone = await fetch(dmUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ domain: 'cdn.nowhere-zone.test' }),
    });
    const noZoneJ = await noZone.json();
    check('域名不属于任何站点时给出可照做的提示（而不是裸报上游错误）',
      noZone.status === 400 && /手动选择|所属的站点/.test(noZoneJ.error || ''), noZoneJ.error);

    const off = await fetch(dmUrl, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({ domain: 'assets.example.com', enabled: false }),
    });
    check('停用域名成功', off.status === 200, String(off.status));
    const dm2 = await getDm();
    check('停用状态读得回来',
      dm2.custom.find((d) => d.domain === 'assets.example.com').enabled === false,
      JSON.stringify(dm2.custom.map((d) => `${d.domain}:${d.enabled}`)));

    const delDm = await fetch(`${dmUrl}&domain=assets.example.com`, { method: 'DELETE', headers: H });
    check('解绑成功', delDm.status === 200, String(delDm.status));
    const dm3 = await getDm();
    check('解绑后列表少一个，原有域名仍在',
      dm3.custom.length === 1 && dm3.custom[0].domain === 'cdn.example.com',
      JSON.stringify(dm3.custom.map((d) => d.domain)));

    const del404 = await fetch(`${dmUrl}&domain=none.example.com`, { method: 'DELETE', headers: H });
    check('解绑不存在的域名返回 404（不是静默成功）', del404.status === 404, String(del404.status));

    // ---- 权限：只读角色 + 域名级授权 ----
    const vwName = `r2vw${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345', role: 'viewer' }),
    });
    await settlePassword(base, H, vwName, 'vw-pass-12345');
    const vwH = { Authorization: `Bearer ${(await login(vwName, 'vw-pass-12345')).token}`, 'Content-Type': 'application/json' };
    check('只读角色可以读生命周期规则', (await fetch(lcUrl, { headers: vwH })).status === 200);
    const vwPut = await fetch(lcUrl, { method: 'PUT', headers: vwH, body: JSON.stringify({ rules: [] }) });
    check('只读角色改生命周期被拒（403）', vwPut.status === 403, String(vwPut.status));
    const vwAdd = await fetch(dmUrl, {
      method: 'POST', headers: vwH, body: JSON.stringify({ domain: 'nope.example.com' }),
    });
    check('只读角色绑定域名被拒（403）', vwAdd.status === 403, String(vwAdd.status));
    const vwCors = await fetch(corsUrl, {
      method: 'PUT', headers: vwH,
      body: JSON.stringify({ rules: [{ allowed: { origins: ['*'], methods: ['GET'] } }] }),
    });
    check('只读角色改 CORS 被拒（403）', vwCors.status === 403, String(vwCors.status));

    // 域名范围只约束「域名级」资源；R2 桶是账户级资源（README 边界 #4）。
    // 这条断言把现有语义钉住：admin 即使被设了域名范围，账户级配置照旧可用——
    // 否则有人会误以为域名范围能隔离 R2。服务端对「非 admin 写角色」留有 fail-closed 分支。
    const ZC = 'c'.repeat(32); // example.com
    const ZD = 'd'.repeat(32); // demo.org
    const scName = `r2sc${Date.now().toString(36)}`;
    const scJ = await (await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: scName, password: 'vw-pass-12345', role: 'admin' }),
    })).json();
    const scId = (scJ.user || scJ).id;
    await fetch(`${base}/api/users/${scId}`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({ accountIds: [accId], zoneMode: 'list', zoneIds: [ZD] }),
    });
    await settlePassword(base, H, scName, 'vw-pass-12345');
    const scH = { Authorization: `Bearer ${(await login(scName, 'vw-pass-12345')).token}`, 'Content-Type': 'application/json' };
    const scBad = await fetch(dmUrl, {
      method: 'POST', headers: scH, body: JSON.stringify({ domain: 'secret.example.com', zoneId: ZC }),
    });
    check('admin 被设了域名范围后仍可配置账户级资源（R2 不按域名划分）',
      scBad.status === 200, String(scBad.status));
    await fetch(`${dmUrl}&domain=secret.example.com`, { method: 'DELETE', headers: scH });
    const scOk = await fetch(dmUrl, {
      method: 'POST', headers: scH, body: JSON.stringify({ domain: 'ok.demo.org' }),
    });
    check('手工指定 zoneId 也能绑定（不必依赖自动识别）', scOk.status === 200, String(scOk.status));
    await fetch(`${dmUrl}&domain=ok.demo.org`, { method: 'DELETE', headers: scH });

    // ---- 审计 ----
    const au = await (await fetch(`${base}/api/audit?q=r2-&limit=60`, { headers: H })).json();
    const acts = (au.entries || []).map((e) => e.action);
    check('生命周期与域名的变更都进了审计（通用 /cf/ 代理不会替你记账）',
      ['r2-lifecycle-set', 'r2-cors-set', 'r2-cors-clear', 'r2-domain-add', 'r2-domain-update', 'r2-domain-del'].every((a) => acts.includes(a)),
      JSON.stringify(acts.slice(0, 8)));
  }


  console.log('\n== 35. Worker 异常率告警（账户级数据集 + 样本量保护） ==');
  {
    const stubPort = PORT + 190;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }

    const got = [];
    const hook = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        got.push(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => hook.listen(0, '127.0.0.1', r));
    const hookUrl = `http://127.0.0.1:${hook.address().port}/hook`;

    const boot = async (port, extraEnv = {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wkerr-'));
      extraServers.push(startServer({
        PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000',
        CF_API_PORT: String(stubPort), ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1',
        ...extraEnv,
      }));
      const base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 300; i++) {
        try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      const lg = await (await fetch(`${base}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
      })).json();
      const H = { Authorization: `Bearer ${lg.token}`, 'Content-Type': 'application/json' };
      await fetch(`${base}/api/accounts`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ name: 'Worker 告警', token: 'stub-token-abcdefghijklmnop' }),
      });
      return { base, H };
    };

    const mkRule = async (base, H, threshold, name) => (await (await fetch(`${base}/api/alerts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name, type: 'worker_errors', threshold, webhookUrl: hookUrl }),
    })).json()).rule;
    const test = async (base, H, rule) => (await (await fetch(`${base}/api/alerts/${rule.id}/test`, {
      method: 'POST', headers: H,
    })).json()).evaluated[0];

    const A = await boot(PORT + 191);

    const info = await (await fetch(`${A.base}/api/alerts`, { headers: A.H })).json();
    const wt = (info.engine.types || []).find((t) => t.name === 'worker_errors');
    check('规则类型里出现「Worker 异常率」，单位是 %',
      !!wt && wt.unit === '%' && /Worker/.test(wt.label), JSON.stringify(wt));
    check('引擎元信息暴露最小样本量（排障时能确认默认值真的生效）',
      info.engine.workerMinRequests === 20, String(info.engine.workerMinRequests));

    const r5 = await mkRule(A.base, A.H, 5, 'Worker 5%');
    const ev5 = await test(A.base, A.H, r5);
    const list5 = (ev5.items || []).map((i) => `${i.script}:${i.rate}`);
    check('阈值 5% 命中 2 个脚本（5.1% 与 20%）', ev5.count === 2, JSON.stringify(list5));
    check('命中项按异常率降序（最糟的排最前，Webhook 只带前 20 条）',
      ev5.items && ev5.items[0] && ev5.items[0].script === 'broken-worker',
      JSON.stringify(ev5.items && ev5.items[0]));
    check('样本量不足的脚本（5 次调用 80% 错误）不参与判定',
      !(ev5.items || []).some((i) => i.script === 'tiny-worker'), JSON.stringify(list5));
    check('0 次调用的脚本不出现（没有除零）',
      !(ev5.items || []).some((i) => i.script === 'idle-worker'), JSON.stringify(list5));

    const body5 = JSON.parse(got[got.length - 1] || '{}');
    check('Webhook 载荷里带脚本名与异常率（不是只有域名）',
      (body5.items || []).some((i) => i.script === 'broken-worker' && i.rate === 20),
      JSON.stringify((body5.items || []).map((i) => `${i.script}:${i.rate}`)));

    const r10 = await mkRule(A.base, A.H, 10, 'Worker 10%');
    const ev10 = await test(A.base, A.H, r10);
    check('阈值 10% 时 5.1% 不再命中，只剩 20% 那个',
      ev10.count === 1 && ev10.items[0].script === 'broken-worker',
      JSON.stringify((ev10.items || []).map((i) => `${i.script}:${i.rate}`)));

    const r21 = await mkRule(A.base, A.H, 21, 'Worker 21%');
    const ev21 = await test(A.base, A.H, r21);
    check('阈值高于所有脚本时是 no-items（不发告警、也不留噪声历史）',
      ev21.count === 0 && ev21.status === 'no-items', `${ev21.count}/${ev21.status}`);

    const hist = await (await fetch(`${A.base}/api/alerts/history?limit=20`, { headers: A.H })).json();
    const hrow = (hist.entries || []).find((e) => e.type === 'worker_errors' && e.status === 'ok');
    check('告警历史的「对象」列记的是脚本名（不是空）',
      !!hrow && (hrow.zones || []).includes('broken-worker'),
      JSON.stringify(hrow && hrow.zones));

    // 对比实验：把最小样本量降到 1，之前被跳过的 tiny-worker 必须出现。
    // 只断言"默认不出现"证明不了默认值在起作用——也可能是它压根没被读到。
    const B = await boot(PORT + 193, { ALERT_WORKER_MIN_REQUESTS: '1' });
    const infoB = await (await fetch(`${B.base}/api/alerts`, { headers: B.H })).json();
    check('环境变量确实改了引擎的最小样本量（不是写死的常量）',
      infoB.engine.workerMinRequests === 1, String(infoB.engine.workerMinRequests));
    const rMin = await mkRule(B.base, B.H, 5, 'Worker 阈值放开样本量');
    const evMin = await test(B.base, B.H, rMin);
    check('把 ALERT_WORKER_MIN_REQUESTS 降到 1 后，5 次调用的脚本才参与判定',
      evMin.count === 3 && (evMin.items || []).some((i) => i.script === 'tiny-worker'),
      JSON.stringify((evMin.items || []).map((i) => `${i.script}:${i.rate}`)));

    hook.close();
  }

}
