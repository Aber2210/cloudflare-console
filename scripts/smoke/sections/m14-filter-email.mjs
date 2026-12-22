// scripts/smoke/sections/m14-filter-email.mjs — 列表筛选、DNS 批量 TTL、Email Routing 规则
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

  console.log('\n== 47. 列表筛选：查询参数透传 + 服务端过滤（DNS type/name、KV prefix） ==');
  {
    const stubPort = PORT + 310;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-filter-'));
    const port = PORT + 311;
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
      body: JSON.stringify({ name: '筛选测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const Z1 = 'c'.repeat(32);
    const dns = async (q) => {
      const j = await (await fetch(`${base}/api/cf/${accId}/zones/${Z1}/dns_records${q}`, { headers: H })).json();
      return j.result || [];
    };
    const keys = async (q) => {
      const j = await (await fetch(
        `${base}/api/cf/${accId}/accounts/${cfAcc}/storage/kv/namespaces/ns-demo/keys${q}`,
        { headers: H })).json();
      return (j.result || []).map((k) => k.name);
    };

    check('不带筛选时 DNS 返回全部 3 条', (await dns('?per_page=100')).length === 3);
    const byType = await dns('?per_page=100&type=CNAME');
    check('按 type 过滤：只剩 CNAME 那一条',
      byType.length === 1 && byType[0].type === 'CNAME' && byType[0].name === 'www.example.com',
      JSON.stringify(byType.map((r) => `${r.type} ${r.name}`)));
    const byName = await dns('?per_page=100&name=www.example.com');
    check('按名称精确匹配：返回 1 条', byName.length === 1 && byName[0].name === 'www.example.com',
      JSON.stringify(byName.map((r) => r.name)));
    check('名称匹配大小写不敏感（与顺手输入的写法一致）',
      (await dns('?per_page=100&name=WWW.EXAMPLE.COM')).length === 1);
    check('类型 + 名称组合筛选仍然命中', (await dns('?per_page=100&type=CNAME&name=www.example.com')).length === 1);
    check('筛选无结果时返回空数组，而不是把全部记录倒出来',
      (await dns('?per_page=100&type=TXT')).length === 0);

    check('KV 不带前缀时返回全部 2 个键', (await keys('?limit=100')).length === 2);
    const byPrefix = await keys('?limit=100&prefix=config%2F');
    check('KV 按前缀过滤：只剩 config/theme',
      byPrefix.length === 1 && byPrefix[0] === 'config/theme', JSON.stringify(byPrefix));
    check('KV 前缀过滤无结果时返回空数组',
      (await keys('?limit=100&prefix=nope%2F')).length === 0);
  }


  console.log('\n== 48. DNS 批量改 TTL（batch 的 patches） ==');
  {
    const stubPort = PORT + 320;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dnsttl-'));
    const port = PORT + 321;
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
      body: JSON.stringify({ name: 'TTL 批量', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const Z1 = 'c'.repeat(32);
    const dnsUrl = `${base}/api/cf/${accId}/zones/${Z1}/dns_records`;
    const list = async () => {
      const j = await (await fetch(`${dnsUrl}?per_page=100`, { headers: H })).json();
      return j.result || [];
    };
    const batch = (headers, body) => fetch(`${dnsUrl}/batch`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });

    const before = await list();
    const byId = Object.fromEntries(before.map((r) => [r.id, r]));
    check('初始 TTL：r1=1（自动）、r2=300、r3=1',
      byId.r1.ttl === 1 && byId.r2.ttl === 300 && byId.r3.ttl === 1,
      JSON.stringify(before.map((r) => `${r.id}:${r.ttl}`)));

    const patched = await batch(H, { patches: [{ id: 'r1', ttl: 3600 }, { id: 'r2', ttl: 3600 }] });
    const patchedBody = await patched.json();
    check('批量改 TTL 返回被改的那两条',
      patched.status === 200 && patchedBody.result && patchedBody.result.patches.length === 2,
      JSON.stringify(patchedBody).slice(0, 140));

    const after = await list();
    const afterById = Object.fromEntries(after.map((r) => [r.id, r]));
    check('两条 TTL 真的改了，第三条没被波及',
      afterById.r1.ttl === 3600 && afterById.r2.ttl === 3600 && afterById.r3.ttl === 1,
      JSON.stringify(after.map((r) => `${r.id}:${r.ttl}`)));
    check('改 TTL 不动记录本身（类型/名称/内容/id 都在）',
      afterById.r1.type === 'A' && afterById.r1.name === 'example.com'
        && afterById.r1.content === '203.0.113.10' && afterById.r2.type === 'CNAME',
      JSON.stringify(afterById.r1));

    const ghost = await batch(H, { patches: [{ id: 'nope', ttl: 60 }] });
    const ghostBody = await ghost.json();
    check('未知 id 不报错，也不计入结果（前端据此提示"未生效"）',
      ghost.status === 200 && ghostBody.result.patches.length === 0, JSON.stringify(ghostBody).slice(0, 120));

    check('只带空 patches 的请求被上游拒绝（400）',
      (await batch(H, { patches: [] })).status === 400);

    // 写区域：patch 也走 dns_records/batch，属于 dns
    const name = `dnst${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: name, password: 'vw-pass-12345', role: 'editor', scope: { all: true, writeAreas: ['cache'] } }),
    });
    const first = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password: 'vw-pass-12345' }),
    })).json();
    const h1 = { Authorization: `Bearer ${first.token}`, 'Content-Type': 'application/json' };
    await fetch(`${base}/api/password`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ oldPassword: 'vw-pass-12345', newPassword: 'vw-pass-67890' }),
    });
    const again = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password: 'vw-pass-67890' }),
    })).json();
    const edH = { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' };
    const denied = await batch(edH, { patches: [{ id: 'r1', ttl: 60 }] });
    const deniedBody = await denied.json();
    check('只有 cache 权限的 editor 批量改 TTL 被拒（403，属于 dns 区域）',
      denied.status === 403 && /dns/.test(deniedBody.error || ''), `${denied.status} ${deniedBody.error}`);
  }


  console.log('\n== 49. Email Routing：规则就地编辑 / 停用 / 兜底规则 ==');
  {
    const stubPort = PORT + 330;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-email-'));
    const port = PORT + 331;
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
      body: JSON.stringify({ name: '邮件路由', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const Z1 = 'c'.repeat(32);
    const zUrl = `${base}/api/cf/${accId}/zones/${Z1}/email/routing`;
    const routing = async () => (await (await fetch(zUrl, { headers: H })).json()).result;
    const rules = async () => (await (await fetch(`${zUrl}/rules`, { headers: H })).json()).result || [];

    check('Email Routing 初始为已启用', (await routing()).enabled === true, JSON.stringify(await routing()));

    const r0 = await rules();
    check('桩里有 2 条转发规则，优先级 0/1',
      r0.length === 2 && r0[0].id === 'er1' && r0[0].priority === 0 && r0[1].priority === 1,
      JSON.stringify(r0.map((r) => `${r.id}:${r.priority}`)));

    const addrs = await (await fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/email/routing/addresses`,
      { headers: H })).json();
    check('目标地址是数组且带验证状态（以前桩只回一个固定对象，列表根本没渲染过）',
      Array.isArray(addrs.result) && addrs.result.length === 2 && addrs.result[0].verified === true,
      JSON.stringify(addrs.result));

    // 就地把 er2 的目标从 ops@ 改成 ops2@
    const put = await fetch(`${zUrl}/rules/er2`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({
        enabled: true,
        name: 'sales',
        matchers: [{ type: 'literal', field: 'to', value: 'sales@example.com' }],
        actions: [{ type: 'forward', value: ['ops2@example.com'] }],
      }),
    });
    check('转发规则 PUT 成功', put.status === 200, String(put.status));

    const r1 = await rules();
    const er2 = r1.find((r) => r.id === 'er2');
    check('编辑是原地更新：条数与顺序不变、目标真的改了、优先级没变',
      r1.length === 2 && r1[0].id === 'er1' && er2 && er2.priority === 1
        && [].concat(er2.actions[0].value)[0] === 'ops2@example.com',
      JSON.stringify(r1.map((r) => `${r.id}@${r.priority}`)));
    check('另一条规则没有被波及（er1 仍转发到 demo@）',
      [].concat(r1.find((r) => r.id === 'er1').actions[0].value)[0] === 'demo@example.com');

    check('编辑不存在的规则返回 404',
      (await fetch(`${zUrl}/rules/nope`, {
        method: 'PUT', headers: H, body: JSON.stringify({ enabled: true }),
      })).status === 404);

    // 停用 / 重新启用
    check('停用接口可用', (await fetch(`${zUrl}/disable`, { method: 'POST', headers: H })).status === 200);
    const off = await routing();
    check('停用后状态真的变了（enabled=false / status=unconfigured）',
      off.enabled === false && off.status === 'unconfigured', JSON.stringify(off));
    check('重新启用接口可用（且状态回到 ready）',
      (await fetch(`${zUrl}/enable`, { method: 'POST', headers: H })).status === 200
        && (await routing()).enabled === true);

    // 兜底规则
    const ca0 = (await (await fetch(`${zUrl}/rules/catch_all`, { headers: H })).json()).result;
    check('兜底规则初始为未启用', ca0 && ca0.enabled === false, JSON.stringify(ca0));
    await fetch(`${zUrl}/rules/catch_all`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({
        enabled: true, name: 'Catch-all', matchers: [{ type: 'all' }],
        actions: [{ type: 'forward', value: ['demo@example.com'] }],
      }),
    });
    const ca1 = (await (await fetch(`${zUrl}/rules/catch_all`, { headers: H })).json()).result;
    check('兜底规则改完后读回是启用且带转发目标',
      ca1.enabled === true && [].concat(ca1.actions[0].value)[0] === 'demo@example.com',
      JSON.stringify(ca1));
    check('catch_all 不会被当成一条普通规则（规则数仍是 2）', (await rules()).length === 2);

    const au = await (await fetch(`${base}/api/audit?q=email`, { headers: H })).json();
    check('邮件规则的编辑写进审计',
      (au.entries || []).some((e) => /^PUT .*\/email\/routing\/rules\/er2$/.test(`${e.method} ${e.path}`)),
      JSON.stringify((au.entries || []).map((e) => `${e.method} ${e.path}`).slice(0, 5)));
  }


  console.log('\n== 50. Pages 自定义域名（列表 / 添加 / 重新校验 / 解绑） ==');
  {
    const stubPort = PORT + 340;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-pgdom-'));
    const port = PORT + 341;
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
      body: JSON.stringify({ name: 'Pages 域名', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const domUrl = (p) => `${base}/api/cf/${accId}/accounts/${cfAcc}/pages/projects/demo-site/domains${p || ''}`;
    const list = async () => {
      const j = await (await fetch(domUrl(), { headers: H })).json();
      return j.result || [];
    };

    const d0 = await list();
    check('桩里有 2 个自定义域名（1 active / 1 pending）',
      d0.length === 2 && d0[0].status === 'active' && d0[1].status === 'pending',
      JSON.stringify(d0.map((d) => `${d.name}:${d.status}`)));

    const add = await fetch(domUrl(), {
      method: 'POST', headers: H, body: JSON.stringify({ name: 'www.example.com' }),
    });
    const addBody = await add.json();
    check('添加域名成功且初始为 pending',
      add.status === 200 && addBody.result && addBody.result.name === 'www.example.com'
        && addBody.result.status === 'pending', JSON.stringify(addBody).slice(0, 140));
    check('添加后列表变成 3 个（读回才算数）',
      (await list()).length === 3, JSON.stringify((await list()).map((d) => d.name)));

    check('重复添加被拒绝（409）',
      (await fetch(domUrl(), { method: 'POST', headers: H, body: JSON.stringify({ name: 'www.example.com' }) })).status === 409);
    check('非法域名被拒绝（400，不会把 Bad_Name 塞进列表）',
      (await fetch(domUrl(), { method: 'POST', headers: H, body: JSON.stringify({ name: 'Bad_Name' }) })).status === 400);

    const retry = await fetch(domUrl('/preview.example.com'), { method: 'PATCH', headers: H, body: '{}' });
    check('重新校验把 pending 变成 active',
      retry.status === 200 && (await list()).find((d) => d.name === 'preview.example.com').status === 'active',
      String(retry.status));

    const del = await fetch(domUrl('/www.example.com'), { method: 'DELETE', headers: H });
    check('解绑成功且列表回到 2 个',
      del.status === 200 && (await list()).length === 2, String(del.status));
    check('解绑不存在的域名返回 404',
      (await fetch(domUrl('/nope.example.com'), { method: 'DELETE', headers: H })).status === 404);
    check('不存在的项目返回 404（不会凭空造一个）',
      (await fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/pages/projects/nope/domains`, { headers: H })).status === 404);

    // 写区域：pages 区域包含域名绑定
    const name = `pgd${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: name, password: 'vw-pass-12345', role: 'editor', scope: { all: true, writeAreas: ['dns'] } }),
    });
    const first = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password: 'vw-pass-12345' }),
    })).json();
    const h1 = { Authorization: `Bearer ${first.token}`, 'Content-Type': 'application/json' };
    await fetch(`${base}/api/password`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ oldPassword: 'vw-pass-12345', newPassword: 'vw-pass-67890' }),
    });
    const again = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password: 'vw-pass-67890' }),
    })).json();
    const edH = { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' };
    const denied = await fetch(domUrl(), {
      method: 'POST', headers: edH, body: JSON.stringify({ name: 'ed.example.com' }),
    });
    const deniedBody = await denied.json();
    check('域名绑定属于 pages 区域：只有 dns 权限的 editor 被拒（403）',
      denied.status === 403 && /pages/.test(deniedBody.error || ''), `${denied.status} ${deniedBody.error}`);
  }

}
