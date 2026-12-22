// scripts/smoke/sections/m15-pages-r2copy.mjs — Pages 自定义域、DNS 分页、R2 复制移动、桩诚实性、Email 地址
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

  console.log('\n== 51. DNS 记录分页（只拉第一页却写"共 N 条"是错的） ==');
  {
    const stubPort = PORT + 350;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dnspage-'));
    const port = PORT + 351;
    extraServers.push(startServer({
      PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', CF_API_PORT: String(stubPort),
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
    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: '分页测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const Z1 = 'c'.repeat(32);
    const dnsUrl = `${base}/api/cf/${accId}/zones/${Z1}/dns_records`;

    // 补到 120 条：分页必须真的能翻到"第 101 条之后"
    const seed = [];
    for (let i = 0; i < 117; i++) {
      seed.push(fetch(dnsUrl, {
        method: 'POST', headers: H,
        body: JSON.stringify({ type: i % 2 ? 'A' : 'TXT', name: `r${i}.example.com`, content: 'x', ttl: 1 }),
      }));
    }
    await Promise.all(seed);

    const page = async (qs) => {
      const j = await (await fetch(`${dnsUrl}${qs}`, { headers: H })).json();
      return { list: j.result || [], info: j.result_info || {} };
    };

    const p1 = await page('?page=1&per_page=50');
    check('第 1 页返回 50 条，并给出总条数与总页数',
      p1.list.length === 50 && p1.info.total_count === 120 && p1.info.total_pages === 3
        && p1.info.page === 1, JSON.stringify(p1.info));

    const p3 = await page('?page=3&per_page=50');
    check('第 3 页返回剩下的 20 条（不是又给一遍前 50 条）',
      p3.list.length === 20 && p3.info.page === 3, `${p3.list.length} / page=${p3.info.page}`);

    const p1ids = new Set(p1.list.map((r) => r.id));
    const p2 = await page('?page=2&per_page=50');
    check('页与页之间不重叠（翻页真的换了数据）',
      p2.list.length === 50 && p2.list.every((r) => !p1ids.has(r.id)));

    const far = await page('?page=9&per_page=50');
    check('超出范围的页码返回空数组，而不是回退成第一页',
      far.list.length === 0 && far.info.page === 9, JSON.stringify(far.info));

    // 期望值从全量列表算出来，不硬编码（种子的奇偶分布 + 桩预置的 3 条，手算很容易差一）
    const all120 = await page('?page=1&per_page=1000');
    const aCount = all120.list.filter((r) => r.type === 'A').length;
    const byType = await page('?page=1&per_page=50&type=A');
    check('筛选与分页同时生效：总数按筛选后算',
      byType.info.total_count === aCount && aCount > 0
        && byType.list.every((r) => r.type === 'A')
        && byType.info.total_pages === Math.ceil(aCount / 50),
      `A=${aCount} info=${JSON.stringify(byType.info)}`);

    check('per_page 被限制在上限内（传 5000 也只有 1000）',
      (await page('?page=1&per_page=5000')).info.per_page === 1000);
  }


  console.log('\n== 52. R2 对象复制 / 移动（服务端 CopyObject） ==');
  {
    const stubPort = PORT + 360;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r2copy-'));
    const port = PORT + 361;
    extraServers.push(startServer({
      PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000',
      CF_API_PORT: String(stubPort), R2_ALLOW_INSECURE: '1',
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
    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'R2 复制', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const R2A = `${base}/api/r2/${accId}`;
    await fetch(`${R2A}/creds`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({
        accessKeyId: 'AKIDR2COPY0000000001',
        secretAccessKey: 'r2secretkey000000000000000000000000000000000000000000000000000000',
        endpoint: `http://127.0.0.1:${S3_PORT}`,
      }),
    });

    const putKey = (k, v) => fetch(`${R2A}/object?bucket=copybucket&key=${encodeURIComponent(k)}`, {
      method: 'PUT', headers: { ...H, 'Content-Type': 'text/plain' }, body: v,
    });
    const getKey = async (k) => {
      const r = await fetch(`${R2A}/object?bucket=copybucket&key=${encodeURIComponent(k)}`, { headers: H });
      return { status: r.status, text: r.ok ? await r.text() : '' };
    };
    const copy = (body) => fetch(`${R2A}/object/copy`, {
      method: 'POST', headers: H, body: JSON.stringify({ bucket: 'copybucket', ...body }),
    });

    await putKey('copy/src.txt', 'hello-copy');
    const c1 = await copy({ from: 'copy/src.txt', to: 'copy/dst.txt' });
    const c1Body = await c1.json();
    check('复制成功且返回 from/to/moved=false',
      c1.status === 200 && c1Body.moved === false && c1Body.to === 'copy/dst.txt', JSON.stringify(c1Body));
    check('复制后源对象还在、目标内容一致',
      (await getKey('copy/src.txt')).text === 'hello-copy'
        && (await getKey('copy/dst.txt')).text === 'hello-copy');

    const c2 = await copy({ from: 'copy/dst.txt', to: 'copy/moved.txt', move: true });
    const c2Body = await c2.json();
    check('移动成功且 moved=true', c2.status === 200 && c2Body.moved === true, JSON.stringify(c2Body));
    check('移动后源消失、目标存在',
      (await getKey('copy/dst.txt')).status === 404
        && (await getKey('copy/moved.txt')).text === 'hello-copy',
      `dst=${(await getKey('copy/dst.txt')).status}`);

    check('源与目标相同被拒绝（400）',
      (await copy({ from: 'copy/src.txt', to: 'copy/src.txt' })).status === 400);
    const badKey = await copy({ from: 'copy/src.txt', to: 'bad\nkey' });
    check('目标键含控制字符被拒绝（400，不会拼进签名路径）', badKey.status === 400);
    check('非法桶名被拒绝（400）',
      (await fetch(`${R2A}/object/copy`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ bucket: 'Bad_Bucket', from: 'a', to: 'b' }),
      })).status === 400);

    const missing = await copy({ from: 'copy/nope.txt', to: 'copy/x.txt' });
    const missingBody = await missing.json();
    check('源不存在时返回 502 且错误里带 NoSuchKey（不是静默成功）',
      missing.status === 502 && /NoSuchKey/.test(missingBody.error || ''), `${missing.status} ${missingBody.error}`);

    const au = await (await fetch(`${base}/api/audit?q=r2-&limit=40`, { headers: H })).json();
    const acts = (au.entries || []).map((e) => e.action);
    check('复制与移动各留一条审计',
      acts.includes('r2-copy') && acts.includes('r2-move'), JSON.stringify(acts.slice(0, 6)));

    // 写区域
    const uName = `r2c${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: uName, password: 'vw-pass-12345', role: 'editor', scope: { all: true, writeAreas: ['dns'] } }),
    });
    const first = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: uName, password: 'vw-pass-12345' }),
    })).json();
    const h1 = { Authorization: `Bearer ${first.token}`, 'Content-Type': 'application/json' };
    await fetch(`${base}/api/password`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ oldPassword: 'vw-pass-12345', newPassword: 'vw-pass-67890' }),
    });
    const again = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: uName, password: 'vw-pass-67890' }),
    })).json();
    const edH = { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' };
    const denied = await fetch(`${R2A}/object/copy`, {
      method: 'POST', headers: edH,
      body: JSON.stringify({ bucket: 'copybucket', from: 'copy/src.txt', to: 'copy/ed.txt' }),
    });
    const deniedBody = await denied.json();
    check('复制属于 r2 区域：只有 dns 权限的 editor 被拒（403）',
      denied.status === 403 && /r2/.test(deniedBody.error || ''), `${denied.status} ${deniedBody.error}`);
  }


  console.log('\n== 53. 桩的诚实性：错误方法必须 405，而不是"什么都能成功" ==');
  {
    const stubPort = PORT + 370;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-method-'));
    const port = PORT + 371;
    extraServers.push(startServer({
      PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', CF_API_PORT: String(stubPort),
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
    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: '方法白名单', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const Z = 'c'.repeat(32);
    const cf = (p) => `${base}/api/cf/${accId}${p}`;

    // 这些组合都是"面板不可能真的这么发"的调用：真实 API 一律 405。
    // 之前桩对它们全部回 200，等于给"用错方法"的 bug 发了通行证。
    const wrong = [
      ['PUT', `/zones/${Z}/dns_records`],
      ['DELETE', `/zones/${Z}/dns_records`],
      ['PUT', `/zones/${Z}/pagerules`],
      ['POST', `/zones/${Z}/pagerules/pr1`],
      ['PUT', `/zones/${Z}/email/routing/rules`],
      ['POST', `/zones/${Z}/email/routing/rules/catch_all`],
      ['POST', `/zones/${Z}/settings`],
      ['DELETE', `/accounts/${cfAcc}/storage/kv/namespaces`],
      ['DELETE', `/accounts/${cfAcc}/pages/projects`],
      ['DELETE', `/accounts/${cfAcc}/pages/projects/demo-site/domains`],
    ];
    const wrongCodes = [];
    for (const [m, p] of wrong) {
      const r = await fetch(cf(p), {
        method: m, headers: H, body: (m === 'GET' || m === 'DELETE') ? undefined : '{}',
      });
      wrongCodes.push(`${m} ${p.split('/').slice(-1)[0]}:${r.status}`);
    }
    check('错误方法一律 405（10 组探测）',
      wrongCodes.every((x) => x.endsWith(':405')), JSON.stringify(wrongCodes));

    const withBody = await fetch(cf(`/zones/${Z}/dns_records`), { method: 'PUT', headers: H, body: '{}' });
    const wb = await withBody.json();
    check('405 的响应体带 Cloudflare 风格的错误码（前端能把原因显示出来）',
      wb.success === false && wb.errors && wb.errors[0].code === 1040, JSON.stringify(wb).slice(0, 120));

    // 正对照：正确的方法必须照常工作，否则"全 405"也能骗过上面那条
    check('正对照：GET 集合仍然 200',
      (await fetch(cf(`/zones/${Z}/dns_records`), { headers: H })).status === 200);
    check('正对照：POST 集合仍然 200',
      (await fetch(cf(`/zones/${Z}/dns_records`), {
        method: 'POST', headers: H,
        body: JSON.stringify({ type: 'A', name: 'ok.example.com', content: '1.2.3.4' }),
      })).status === 200);
    check('正对照：PUT 单条页面规则仍然 200',
      (await fetch(cf(`/zones/${Z}/pagerules/pr1`), {
        method: 'PUT', headers: H, body: JSON.stringify({ status: 'active' }),
      })).status === 200);

    const unknown = await fetch(cf(`/zones/${Z}/not/a/real/path`), { headers: H });
    check('不存在的路径仍是 404（没有被白名单改成 405）', unknown.status === 404, String(unknown.status));
  }


  console.log('\n== 54. Email 目标地址删除 / 规则启停 ==');
  {
    const stubPort = PORT + 380;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-email2-'));
    const port = PORT + 381;
    extraServers.push(startServer({
      PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', CF_API_PORT: String(stubPort),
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
    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: '邮件二', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const Z = 'c'.repeat(32);
    const addrUrl = `${base}/api/cf/${accId}/accounts/${cfAcc}/email/routing/addresses`;
    const rulesUrl = `${base}/api/cf/${accId}/zones/${Z}/email/routing/rules`;
    const addrs = async () => (await (await fetch(addrUrl, { headers: H })).json()).result || [];
    const rules = async () => (await (await fetch(rulesUrl, { headers: H })).json()).result || [];

    check('初始 2 个目标地址', (await addrs()).length === 2, JSON.stringify(await addrs()));

    const del = await fetch(`${addrUrl}/${encodeURIComponent('ops@example.com')}`, { method: 'DELETE', headers: H });
    const after = await addrs();
    check('删除目标地址成功且列表变成 1（读回才算数）',
      del.status === 200 && after.length === 1 && after[0].email === 'demo@example.com',
      JSON.stringify(after.map((a) => a.email)));
    check('删除不存在的地址返回 404（不是静默成功）',
      (await fetch(`${addrUrl}/${encodeURIComponent('nope@example.com')}`, { method: 'DELETE', headers: H })).status === 404);
    check('对单个地址用 POST 被方法白名单拦下（405）',
      (await fetch(`${addrUrl}/${encodeURIComponent('demo@example.com')}`, { method: 'POST', headers: H, body: '{}' })).status === 405);

    // 规则启停：PUT 整条（保留 priority / matchers / actions）
    const before = await rules();
    const er1 = before.find((r) => r.id === 'er1');
    check('er1 初始为启用', er1 && er1.enabled === true, JSON.stringify(er1));

    const put = await fetch(`${rulesUrl}/er1`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({ ...er1, enabled: false }),
    });
    check('停用规则的 PUT 成功', put.status === 200, String(put.status));
    const afterToggle = await rules();
    check('规则停用后读回是 disabled，且顺序与其余字段不变',
      afterToggle[0].id === 'er1' && afterToggle[0].enabled === false
        && afterToggle[0].priority === er1.priority
        && [].concat(afterToggle[0].actions[0].value)[0] === [].concat(er1.actions[0].value)[0],
      JSON.stringify(afterToggle[0]));

    const au = await (await fetch(`${base}/api/audit?q=email&limit=40`, { headers: H })).json();
    const paths = (au.entries || []).map((e) => `${e.method} ${e.path}`);
    // 审计里存的是**编码后**的路径（@ 变成 %40），所以这里两种写法都要认
    check('删除地址与启停规则都写进审计',
      paths.some((p) => /^DELETE .*\/email\/routing\/addresses\/.*ops(%40|@)example\.com$/.test(p))
        && paths.some((p) => /^PUT .*\/email\/routing\/rules\/er1$/.test(p)),
      JSON.stringify(paths.slice(0, 6)));
  }

}
