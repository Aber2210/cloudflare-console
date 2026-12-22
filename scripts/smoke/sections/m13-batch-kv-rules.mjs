// scripts/smoke/sections/m13-batch-kv-rules.mjs — DNS 批量删除、KV 键批量删除、规则编辑（缓存/页面/防火墙）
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

  console.log('\n== 43. DNS 记录批量删除（dns_records/batch） ==');
  {
    const stubPort = PORT + 270;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dnsbatch-'));
    const port = PORT + 271;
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
      body: JSON.stringify({ name: 'DNS 批量', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const Z1 = 'c'.repeat(32);
    const dnsUrl = `${base}/api/cf/${accId}/zones/${Z1}/dns_records`;
    const listIds = async () => {
      const j = await (await fetch(`${dnsUrl}?per_page=100`, { headers: H })).json();
      return (j.result || []).map((r) => r.id);
    };
    const batch = (headers, body) => fetch(`${dnsUrl}/batch`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });

    const before = await listIds();
    check('批量删除前有 3 条记录', before.length === 3, JSON.stringify(before));

    const del = await batch(H, { deletes: [{ id: 'r1' }, { id: 'r2' }] });
    const delBody = await del.json();
    check('批量删除返回被删掉的那两条',
      del.status === 200 && delBody.result && delBody.result.deletes.length === 2
        && delBody.result.deletes.map((r) => r.id).join(',') === 'r1,r2',
      JSON.stringify(delBody).slice(0, 160));

    const after = await listIds();
    check('删除后重新读取确实只剩 1 条（不是只回 200）',
      after.length === 1 && after[0] === 'r3', JSON.stringify(after));

    // 未知 id：与 CF 一致——不报错，只是不在结果里（前端据此提示"实际删除了几条"）
    const ghost = await batch(H, { deletes: [{ id: 'nope-1' }] });
    const ghostBody = await ghost.json();
    check('未知 id 不报错，返回空 deletes（前端不会谎报删除数）',
      ghost.status === 200 && ghostBody.result && ghostBody.result.deletes.length === 0,
      JSON.stringify(ghostBody).slice(0, 120));

    check('空操作被上游拒绝（400）',
      (await batch(H, { deletes: [] })).status === 400);

    // 单条删除仍然可用（批量不影响原有路径）
    const single = await fetch(`${dnsUrl}/r3`, { method: 'DELETE', headers: H });
    check('单条删除仍然可用', single.status === 200 && (await listIds()).length === 0,
      String(single.status));

    // 审计：批量走 batch 端点，且**没有**为每条记录额外产生一条 DELETE 明细。
    // 这里断言性质而不是次数：中间还有别的 batch 请求（未知 id、空操作），数死会跟着用例顺序一起漂。
    const au = await (await fetch(`${base}/api/audit?q=dns_records&limit=50`, { headers: H })).json();
    const paths = (au.entries || []).map((e) => `${e.method} ${e.path}`);
    const batchPosts = paths.filter((p) => p === `POST /zones/${Z1}/dns_records/batch`);
    check('批量删除走 batch 端点，且没有为每条记录各留一条审计',
      batchPosts.length >= 1
        && !paths.some((p) => /^DELETE .*\/dns_records\/r[12]$/.test(p)),
      JSON.stringify(paths.slice(0, 6)));

    // 写区域：batch 属于 dns 区域，未授权时 403
    const mkEditor = async (areas) => {
      const name = `dnse${Date.now().toString(36)}${areas.join('')}`;
      await fetch(`${base}/api/users`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: name, password: 'vw-pass-12345', role: 'editor', scope: { all: true, writeAreas: areas } }),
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
      return { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' };
    };

    const edCache = await mkEditor(['cache']);
    const denied = await batch(edCache, { deletes: [{ id: 'x1' }] });
    const deniedBody = await denied.json();
    check('批量删除属于 dns 区域：只有 cache 权限的 editor 被拒（403）',
      denied.status === 403 && /dns/.test(deniedBody.error || ''), `${denied.status} ${deniedBody.error}`);

    const edDns = await mkEditor(['dns']);
    const allowed = await batch(edDns, { deletes: [{ id: 'x2' }] });
    check('授予 dns 后同一 editor 可以批量删除', allowed.status === 200, String(allowed.status));
  }


  console.log('\n== 44. KV 键批量删除（CF 只有单条删除，并发与审计放在服务端） ==');
  {
    const stubPort = PORT + 280;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-kvbatch-'));
    const port = PORT + 281;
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
      body: JSON.stringify({ name: 'KV 批量', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const keysUrl = `${base}/api/cf/${accId}/accounts/${cfAcc}/storage/kv/namespaces/ns-demo/keys`;
    const listKeys = async () => {
      const j = await (await fetch(keysUrl, { headers: H })).json();
      return (j.result || []).map((k) => k.name).sort();
    };
    const delBatch = (headers, keys) => fetch(`${base}/api/kv/${accId}/ns-demo/delete-batch`, {
      method: 'POST', headers, body: JSON.stringify({ keys }),
    });

    const seeded = await listKeys();
    check('批量删除前桩里有 2 个键（greeting / config/theme）',
      seeded.length === 2 && seeded.includes('greeting'), JSON.stringify(seeded));

    const all = await delBatch(H, ['greeting', 'config/theme']);
    const allBody = await all.json();
    check('批量删除两个键：一次请求删完，全部成功',
      all.status === 200 && allBody.deleted === 2 && allBody.failed.length === 0,
      JSON.stringify(allBody));
    check('删除后重新列键确实为空（不是只回 200）',
      (await listKeys()).length === 0, JSON.stringify(await listKeys()));

    // 部分失败：先写回一个键，再连同不存在的键一起删
    await fetch(`${base}/api/kv/${accId}/ns-demo/import`, {
      method: 'POST', headers: { ...H, 'Content-Type': 'application/x-ndjson' },
      body: '{"key":"keep-me","value":"v"}\n',
    });
    const part = await delBatch(H, ['keep-me', 'never-existed']);
    const partBody = await part.json();
    check('部分失败逐条返回，成功的不被回滚',
      part.status === 200 && partBody.deleted === 1 && partBody.failed.length === 1
        && partBody.failed[0].key === 'never-existed', JSON.stringify(partBody));

    check('空 keys 被拒绝（400）', (await delBatch(H, [])).status === 400);
    check('超过单次上限被拒绝（400）',
      (await delBatch(H, Array.from({ length: 201 }, (_, i) => `k${i}`))).status === 400);
    check('空字节键名被拒绝（400）', (await delBatch(H, ['   '])).status === 400);

    const au = await (await fetch(`${base}/api/audit?q=kv-delete&limit=50`, { headers: H })).json();
    check('批量删除写进审计（一条请求一条记录）',
      (au.entries || []).some((e) => e.action === 'kv-delete-batch'),
      JSON.stringify((au.entries || []).map((e) => e.action).slice(0, 5)));

    // 写区域：delete-batch 属于 kv，未授权 403
    const mkEditor = async (areas) => {
      const name = `kve${Date.now().toString(36)}${areas.join('')}`;
      await fetch(`${base}/api/users`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: name, password: 'vw-pass-12345', role: 'editor', scope: { all: true, writeAreas: areas } }),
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
      return { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' };
    };

    const edDns = await mkEditor(['dns']);
    const denied = await delBatch(edDns, ['x']);
    const deniedBody = await denied.json();
    check('批量删键属于 kv 区域：只有 dns 权限的 editor 被拒（403）',
      denied.status === 403 && /kv/.test(deniedBody.error || ''), `${denied.status} ${deniedBody.error}`);

    const edKv = await mkEditor(['kv']);
    check('授予 kv 后同一 editor 可以批量删键',
      (await delBatch(edKv, ['y'])).status === 200);
  }


  console.log('\n== 45. 规则编辑：缓存规则 PATCH / 页面规则 PUT（原地更新，不动顺序） ==');
  {
    const stubPort = PORT + 290;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ruleedit-'));
    const port = PORT + 291;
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
      body: JSON.stringify({ name: '规则编辑', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const Z1 = 'c'.repeat(32);
    const cfBase = `${base}/api/cf/${accId}/zones/${Z1}`;
    const cacheRules = async () => {
      const j = await (await fetch(`${cfBase}/rulesets/phases/http_request_cache_settings/entrypoint`,
        { headers: H })).json();
      return (j.result && j.result.rules) || [];
    };
    const pageRules = async () => {
      const j = await (await fetch(`${cfBase}/pagerules?order=priority&direction=asc`, { headers: H })).json();
      return j.result || [];
    };

    const before = await cacheRules();
    check('编辑前缓存规则只有 1 条（cr1 / expression=true）',
      before.length === 1 && before[0].id === 'cr1' && before[0].expression === 'true',
      JSON.stringify(before).slice(0, 140));

    const patched = await fetch(`${cfBase}/rulesets/rs-cache/rules/cr1`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({
        action: 'set_cache_settings',
        action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 7200 } },
        expression: 'http.request.uri.path eq "/edited"',
        description: '改过的描述',
        enabled: true,
      }),
    });
    check('缓存规则 PATCH 成功', patched.status === 200, String(patched.status));

    const after = await cacheRules();
    check('编辑是原地更新：id 不变、条数不变、字段真的变了',
      after.length === 1 && after[0].id === 'cr1'
        && after[0].expression === 'http.request.uri.path eq "/edited"'
        && after[0].description === '改过的描述'
        && after[0].action_parameters.edge_ttl.default === 7200,
      JSON.stringify(after).slice(0, 200));

    check('编辑不存在的缓存规则返回 404（不会凭空创建一条）',
      (await fetch(`${cfBase}/rulesets/rs-cache/rules/nope`, {
        method: 'PATCH', headers: H, body: JSON.stringify({ expression: 'x' }),
      })).status === 404);

    // ---- 页面规则：编辑必须保住 priority（删了重建会顶到最前面，这正是加编辑入口的原因）----
    const prBefore = await pageRules();
    const pr2 = prBefore.find((r) => r.id === 'pr2');
    check('页面规则初始状态：pr2 优先级 2 且已停用',
      !!pr2 && pr2.priority === 2 && pr2.status === 'disabled', JSON.stringify(pr2));

    const put = await fetch(`${cfBase}/pagerules/pr2`, {
      method: 'PUT', headers: H,
      body: JSON.stringify({
        targets: [{ target: 'url', constraint: { operator: 'matches', value: '*example.com/newer/*' } }],
        actions: [{ id: 'forwarding_url', value: { url: 'https://example.com/v2/$1', status_code: 302 } }],
        status: 'disabled',
        priority: 2,
      }),
    });
    check('页面规则 PUT 成功', put.status === 200, String(put.status));

    const prAfter = await pageRules();
    const pr2After = prAfter.find((r) => r.id === 'pr2');
    check('页面规则编辑后：URL 变了、优先级仍是 2、启用状态没被顺手改掉',
      !!pr2After && pr2After.priority === 2 && pr2After.status === 'disabled'
        && pr2After.targets[0].constraint.value === '*example.com/newer/*'
        && pr2After.actions[0].value.status_code === 302,
      JSON.stringify(pr2After));
    check('页面规则条数没变（编辑不是"删了再建"）', prAfter.length === prBefore.length,
      `${prBefore.length} → ${prAfter.length}`);

    check('编辑不存在的页面规则返回 404',
      (await fetch(`${cfBase}/pagerules/nope`, {
        method: 'PUT', headers: H, body: JSON.stringify({ targets: [] }),
      })).status === 404);

    const au = await (await fetch(`${base}/api/audit?q=rules&limit=60`, { headers: H })).json();
    const paths = (au.entries || []).map((e) => `${e.method} ${e.path}`);
    check('两处编辑都写进审计（PATCH 缓存规则 / PUT 页面规则）',
      paths.some((p) => /^PATCH .*\/rulesets\/rs-cache\/rules\/cr1$/.test(p))
        && paths.some((p) => /^PUT .*\/pagerules\/pr2$/.test(p)),
      JSON.stringify(paths.slice(0, 6)));
  }


  console.log('\n== 46. 防火墙规则编辑（PATCH 单条，顺序与另一规则集都不受影响） ==');
  {
    const stubPort = PORT + 300;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-fwedit-'));
    const port = PORT + 301;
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
      body: JSON.stringify({ name: '防火墙编辑', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const Z1 = 'c'.repeat(32);
    const cfBase = `${base}/api/cf/${accId}/zones/${Z1}`;
    const fwRules = async () => {
      const j = await (await fetch(`${cfBase}/rulesets/phases/http_request_firewall_custom/entrypoint`,
        { headers: H })).json();
      return (j.result && j.result.rules) || [];
    };
    const cacheRules = async () => {
      const j = await (await fetch(`${cfBase}/rulesets/phases/http_request_cache_settings/entrypoint`,
        { headers: H })).json();
      return (j.result && j.result.rules) || [];
    };

    const before = await fwRules();
    check('编辑前防火墙有 2 条规则且顺序为 fw1 / fw2',
      before.length === 2 && before[0].id === 'fw1' && before[1].id === 'fw2',
      JSON.stringify(before.map((r) => r.id)));

    const patched = await fetch(`${cfBase}/rulesets/rs-fw/rules/fw1`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({
        action: 'managed_challenge',
        expression: 'ip.src eq 203.0.113.9',
        description: '改过的防火墙规则',
        enabled: true,
      }),
    });
    check('防火墙规则 PATCH 成功', patched.status === 200, String(patched.status));

    const after = await fwRules();
    check('原地更新：id 与顺序不变、字段真的变了',
      after.length === 2 && after[0].id === 'fw1' && after[1].id === 'fw2'
        && after[0].expression === 'ip.src eq 203.0.113.9'
        && after[0].action === 'managed_challenge'
        && after[0].description === '改过的防火墙规则',
      JSON.stringify(after).slice(0, 200));
    check('同一规则集里的另一条规则没有被波及',
      after[1].id === 'fw2' && after[1].description === '质询爬虫', JSON.stringify(after[1]));

    // 跨规则集隔离：编辑防火墙规则绝不能改到缓存规则（两个规则集共用 zone，很容易串）
    const cacheAfter = await cacheRules();
    check('编辑防火墙规则不影响缓存规则集',
      cacheAfter.length === 1 && cacheAfter[0].id === 'cr1' && cacheAfter[0].description === '静态资源长缓存',
      JSON.stringify(cacheAfter).slice(0, 160));

    check('编辑不存在的防火墙规则返回 404',
      (await fetch(`${cfBase}/rulesets/rs-fw/rules/nope`, {
        method: 'PATCH', headers: H, body: JSON.stringify({ expression: 'x' }),
      })).status === 404);

    const au = await (await fetch(`${base}/api/audit?q=rs-fw&limit=40`, { headers: H })).json();
    check('防火墙规则编辑写进审计',
      (au.entries || []).some((e) => /^PATCH .*\/rulesets\/rs-fw\/rules\/fw1$/.test(`${e.method} ${e.path}`)),
      JSON.stringify((au.entries || []).map((e) => `${e.method} ${e.path}`).slice(0, 5)));

    // ---- WAF 速率限制规则（http_ratelimit phase）：读取 / 就地编辑 / 新增 / 启停 / 删除 ----
    const rlUrl = `${cfBase}/rulesets/phases/http_ratelimit/entrypoint`;
    const rlList = async () => {
      const j = await (await fetch(rlUrl, { headers: H })).json();
      return (j.result && j.result.rules) || [];
    };
    const rlBefore = await rlList();
    const rl0 = rlBefore[0] || {};
    check('读取速率限制规则集（含 ratelimit 阈值/周期/缓解/特征）',
      rlBefore.length === 1 && rl0.id === 'rl1'
        && rl0.ratelimit && rl0.ratelimit.period === 60 && rl0.ratelimit.requests_per_period === 30
        && rl0.ratelimit.mitigation_timeout === 60
        && Array.isArray(rl0.ratelimit.characteristics) && rl0.ratelimit.characteristics.includes('ip.src'),
      JSON.stringify(rlBefore).slice(0, 200));

    const rlPatch = await fetch(`${cfBase}/rulesets/rs-rl/rules/rl1`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({
        action: 'block',
        expression: '(http.request.uri.path eq "/api/login")',
        description: '改过的限流规则',
        enabled: true,
        ratelimit: { characteristics: ['ip.src'], period: 120, requests_per_period: 45, mitigation_timeout: 120 },
      }),
    });
    const rlAfterPatch = await rlList();
    check('速率限制规则原地更新：顺序/id 不变且 ratelimit 整体提交生效',
      rlPatch.status === 200 && rlAfterPatch.length === 1 && rlAfterPatch[0].id === 'rl1'
        && rlAfterPatch[0].description === '改过的限流规则' && rlAfterPatch[0].action === 'block'
        && rlAfterPatch[0].ratelimit.period === 120
        && rlAfterPatch[0].ratelimit.requests_per_period === 45
        && rlAfterPatch[0].ratelimit.mitigation_timeout === 120,
      JSON.stringify(rlAfterPatch).slice(0, 220));

    const rlCreate = await fetch(`${cfBase}/rulesets/rs-rl/rules`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        action: 'managed_challenge',
        expression: '(http.request.uri.path eq "/search")',
        description: '新增限流规则',
        enabled: true,
        ratelimit: { characteristics: ['ip.src'], period: 10, requests_per_period: 15, mitigation_timeout: 30 },
      }),
    });
    const rlAfterCreate = await rlList();
    const rlNew = rlAfterCreate.find((r) => r.description === '新增限流规则');
    check('新增速率限制规则追加到末尾并保留完整 ratelimit 载荷',
      rlCreate.status === 200 && rlAfterCreate.length === 2
        && rlAfterCreate[0].id === 'rl1' && rlNew && rlNew.id !== 'rl1'
        && rlNew.ratelimit.period === 10 && rlNew.ratelimit.requests_per_period === 15
        && rlNew.ratelimit.mitigation_timeout === 30,
      JSON.stringify(rlAfterCreate).slice(0, 240));

    const rlToggleOff = await fetch(`${cfBase}/rulesets/rs-rl/rules/${encodeURIComponent(rlNew.id)}`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({
        action: rlNew.action, expression: rlNew.expression, description: rlNew.description,
        enabled: false, ratelimit: rlNew.ratelimit,
      }),
    });
    const rlAfterToggle = await (await fetch(rlUrl, { headers: H })).json();
    const rlToggled = (rlAfterToggle.result?.rules || []).find((r) => r.id === rlNew.id);
    check('停用速率限制规则后 enabled=false 读回且阈值字段仍在',
      rlToggleOff.status === 200 && rlToggled && rlToggled.enabled === false
        && rlToggled.ratelimit.period === 10,
      JSON.stringify(rlToggled).slice(0, 160));

    const rlDel = await fetch(`${cfBase}/rulesets/rs-rl/rules/${encodeURIComponent(rlNew.id)}`, {
      method: 'DELETE', headers: H,
    });
    const rlAfterDel = await rlList();
    check('删除速率限制规则后列表只剩原有 rl1',
      rlDel.status === 200 && rlAfterDel.length === 1 && rlAfterDel[0].id === 'rl1',
      JSON.stringify(rlAfterDel.map((r) => r.id)));

    // ---- Redirect / URL Rewrite（http_request_dynamic_redirect / http_request_transform）----
    const rdUrl = `${cfBase}/rulesets/phases/http_request_dynamic_redirect/entrypoint`;
    const tfUrl = `${cfBase}/rulesets/phases/http_request_transform/entrypoint`;
    const rulesAt = async (u) => {
      const j = await (await fetch(u, { headers: H })).json();
      return (j.result && j.result.rules) || [];
    };
    const rd0 = await rulesAt(rdUrl);
    const rdR0 = rd0[0] || {};
    const rdFv0 = (rdR0.action_parameters && rdR0.action_parameters.from_value) || {};
    check('读取动态重定向规则集（redirect + from_value 状态码/目标/保留查询串）',
      rd0.length === 1 && rdR0.id === 'rd1' && rdR0.action === 'redirect'
        && rdFv0.status_code === 301 && rdFv0.target_url && rdFv0.target_url.value === 'https://example.com/legacy'
        && rdFv0.preserve_query_string === true,
      JSON.stringify(rd0).slice(0, 220));

    const rdPayload = {
      action: 'redirect',
      expression: '(http.host eq "legacy.example.com")',
      description: '改过的重定向',
      enabled: true,
      action_parameters: {
        from_value: { status_code: 302, target_url: { value: 'https://example.com/new-home' }, preserve_query_string: false },
      },
    };
    const rdPatch = await fetch(`${cfBase}/rulesets/rs-rd/rules/rd1`, {
      method: 'PATCH', headers: H, body: JSON.stringify(rdPayload),
    });
    const rdAfterPatch = await rulesAt(rdUrl);
    const rd1p = rdAfterPatch[0] || {};
    const fv1 = (rd1p.action_parameters && rd1p.action_parameters.from_value) || {};
    check('重定向规则原地更新：id 不变且 from_value 整体替换生效',
      rdPatch.status === 200 && rdAfterPatch.length === 1 && rd1p.id === 'rd1'
        && rd1p.description === '改过的重定向' && rd1p.expression === rdPayload.expression
        && fv1.status_code === 302 && fv1.target_url && fv1.target_url.value === 'https://example.com/new-home'
        && fv1.preserve_query_string === false,
      JSON.stringify(rdAfterPatch).slice(0, 260));

    const rdNew = await fetch(`${cfBase}/rulesets/rs-rd/rules`, {
      method: 'POST', headers: H, body: JSON.stringify({
        action: 'redirect', expression: '(http.request.uri.path eq "/old")', description: '新增重定向', enabled: true,
        action_parameters: { from_value: { status_code: 307, target_url: { value: 'https://example.com/moved' }, preserve_query_string: true } },
      }),
    });
    const rdAfterAdd = await rulesAt(rdUrl);
    const rdAdd2 = rdAfterAdd.find((r) => r.description === '新增重定向');
    check('新增重定向规则追加到末尾且保留状态码/目标/查询串',
      rdNew.status === 200 && rdAfterAdd.length === 2 && rdAfterAdd[0].id === 'rd1' && !!rdAdd2
        && rdAdd2.action_parameters.from_value.status_code === 307
        && rdAdd2.action_parameters.from_value.target_url.value === 'https://example.com/moved'
        && rdAdd2.action_parameters.from_value.preserve_query_string === true,
      JSON.stringify(rdAfterAdd).slice(0, 260));

    const rdToggleId = rdAdd2 ? rdAdd2.id : 'missing';
    const rdOff = await fetch(`${cfBase}/rulesets/rs-rd/rules/${encodeURIComponent(rdToggleId)}`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({
        action: 'redirect', expression: rdAdd2 && rdAdd2.expression, description: rdAdd2 && rdAdd2.description,
        enabled: false, action_parameters: rdAdd2 && rdAdd2.action_parameters,
      }),
    });
    const rdAfterOff = (await rulesAt(rdUrl)).find((r) => r.id === rdToggleId);
    check('停用重定向规则后 enabled=false 读回且 action_parameters 保留',
      rdOff.status === 200 && !!rdAfterOff && rdAfterOff.enabled === false
        && rdAfterOff.action_parameters.from_value.status_code === 307,
      JSON.stringify(rdAfterOff).slice(0, 220));

    const rdDel = await fetch(`${cfBase}/rulesets/rs-rd/rules/${encodeURIComponent(rdToggleId)}`, {
      method: 'DELETE', headers: H,
    });
    const rdAfterDel = await rulesAt(rdUrl);
    check('删除重定向规则后只剩原有 rd1',
      rdDel.status === 200 && rdAfterDel.length === 1 && rdAfterDel[0].id === 'rd1',
      JSON.stringify(rdAfterDel.map((r) => r.id)));

    const tf0 = await rulesAt(tfUrl);
    const tfR0 = tf0[0] || {};
    const tfUri0 = (tfR0.action_parameters && tfR0.action_parameters.uri) || {};
    check('读取 URL 重写规则集（rewrite + uri.path.value）',
      tf0.length === 1 && tfR0.id === 'tf1' && tfR0.action === 'rewrite'
        && tfUri0.path && tfUri0.path.value === '/marketing/',
      JSON.stringify(tf0).slice(0, 220));

    const tfPatch = await fetch(`${cfBase}/rulesets/rs-tf/rules/tf1`, {
      method: 'PATCH', headers: H, body: JSON.stringify({
        action: 'rewrite', expression: '(starts_with(http.request.uri.path, "/news/"))', description: '改过的重写', enabled: true,
        action_parameters: { uri: { path: { value: '/press/' } } },
      }),
    });
    const tfAfterPatch = await rulesAt(tfUrl);
    const tf1p = tfAfterPatch[0] || {};
    check('URL 重写规则原地更新：id 不变且 uri.path.value 更新',
      tfPatch.status === 200 && tfAfterPatch.length === 1 && tf1p.id === 'tf1' && tf1p.description === '改过的重写'
        && tf1p.action_parameters.uri.path.value === '/press/',
      JSON.stringify(tfAfterPatch).slice(0, 220));

    // 尚无规则集的 zone：面板走 POST /zones/:zid/rulesets 创建入口规则集并带首条规则
    const rdCreate = await fetch(`${cfBase}/rulesets`, {
      method: 'POST', headers: H, body: JSON.stringify({
        name: 'Dynamic redirect rules', kind: 'zone', phase: 'http_request_dynamic_redirect',
        rules: [{
          action: 'redirect', expression: 'true', description: '新建规则集首条', enabled: true,
          action_parameters: { from_value: { status_code: 308, target_url: { value: 'https://example.com/all' }, preserve_query_string: false } },
        }],
      }),
    });
    const rdAfterCreate = await rulesAt(rdUrl);
    check('POST /rulesets 为 phase 创建入口规则集并带首条规则',
      rdCreate.status === 200 && rdAfterCreate.length === 1 && rdAfterCreate[0].description === '新建规则集首条'
        && rdAfterCreate[0].action_parameters.from_value.status_code === 308,
      JSON.stringify(rdAfterCreate).slice(0, 220));

    const auRd = await (await fetch(`${base}/api/audit?q=rs-rd&limit=40`, { headers: H })).json();
    const auTf = await (await fetch(`${base}/api/audit?q=rs-tf&limit=40`, { headers: H })).json();
    check('重定向 / 重写规则写操作写进审计',
      (auRd.entries || []).some((e) => /^PATCH .*\/rulesets\/rs-rd\/rules\/rd1$/.test(`${e.method} ${e.path}`))
        && (auTf.entries || []).some((e) => /^PATCH .*\/rulesets\/rs-tf\/rules\/tf1$/.test(`${e.method} ${e.path}`)),
      JSON.stringify({
        rd: (auRd.entries || []).map((e) => `${e.method} ${e.path}`).slice(0, 3),
        tf: (auTf.entries || []).map((e) => `${e.method} ${e.path}`).slice(0, 3),
      }));

    // ---- WAF 托管规则集（http_request_firewall_managed）：账户目录 + zone execute 规则 ----
    const CF_MANAGED = 'efb7b8c949ac4650a09736fc376e9aee';
    const OWASP_MANAGED = '4814384a9e5d4991b9815dcfc25d2f1f';
    const accBase = `${base}/api/cf/${accId}`;
    const catalogRes = await fetch(`${accBase}/accounts/${'a'.repeat(32)}/rulesets`, { headers: H });
    const catalogJson = await catalogRes.json();
    const catalog = Array.isArray(catalogJson.result) ? catalogJson.result : [];
    check('账户托管规则集列表可读（kind=managed，含 Cloudflare Managed 与 OWASP）',
      catalogRes.status === 200 && catalog.length === 2
        && catalog.some((rs) => rs.id === CF_MANAGED && rs.name === 'Cloudflare Managed Ruleset' && rs.kind === 'managed')
        && catalog.some((rs) => rs.id === OWASP_MANAGED && rs.name === 'Cloudflare OWASP Core Ruleset' && rs.kind === 'managed'),
      JSON.stringify(catalog).slice(0, 260));

    const mgUrl = `${cfBase}/rulesets/phases/http_request_firewall_managed/entrypoint`;
    const mgRules = async () => {
      const j = await (await fetch(mgUrl, { headers: H })).json();
      return (j.result && j.result.rules) || [];
    };
    const mg0List = await mgRules();
    const mg0 = mg0List[0] || {};
    check('读取 zone 托管规则入口（execute 规则含 action_parameters.id/version）',
      mg0List.length === 1 && mg0.id === 'mg1' && mg0.action === 'execute'
        && mg0.action_parameters && mg0.action_parameters.id === CF_MANAGED
        && mg0.action_parameters.version === 'latest'
        && typeof mg0.expression === 'string' && mg0.enabled === true,
      JSON.stringify(mg0List).slice(0, 240));

    const mgPatch = await fetch(`${cfBase}/rulesets/rs-mg/rules/mg1`, {
      method: 'PATCH', headers: H, body: JSON.stringify({
        action: 'execute',
        action_parameters: mg0.action_parameters,
        expression: '(http.request.uri.path contains "/console")',
        description: '改过的托管规则',
        enabled: true,
      }),
    });
    const mgAfterPatch = await mgRules();
    const mg1p = mgAfterPatch[0] || {};
    check('托管规则编辑：id 不变、action_parameters 保留、表达式/描述就地更新',
      mgPatch.status === 200 && mgAfterPatch.length === 1 && mg1p.id === 'mg1'
        && mg1p.description === '改过的托管规则'
        && mg1p.expression === '(http.request.uri.path contains "/console")'
        && mg1p.action_parameters && mg1p.action_parameters.id === CF_MANAGED
        && mg1p.action_parameters.version === 'latest',
      JSON.stringify(mgAfterPatch).slice(0, 240));

    const mgDeploy = await fetch(`${cfBase}/rulesets/rs-mg/rules`, {
      method: 'POST', headers: H, body: JSON.stringify({
        action: 'execute',
        action_parameters: { id: OWASP_MANAGED, version: 'latest' },
        expression: '(http.request.uri.path contains "/shop")',
        description: '部署 OWASP 规则',
        enabled: true,
      }),
    });
    const mgAfterDeploy = await mgRules();
    const mgNew = mgAfterDeploy.find((r) => r.description === '部署 OWASP 规则');
    check('部署托管规则集：POST 追加 execute 规则并保留 action_parameters.id',
      mgDeploy.status === 200 && mgAfterDeploy.length === 2 && mgAfterDeploy[0].id === 'mg1' && !!mgNew
        && mgNew.action === 'execute' && mgNew.action_parameters.id === OWASP_MANAGED
        && mgNew.action_parameters.version === 'latest',
      JSON.stringify(mgAfterDeploy).slice(0, 260));

    const mgNewId = mgNew ? mgNew.id : 'missing';
    const mgOff = await fetch(`${cfBase}/rulesets/rs-mg/rules/${encodeURIComponent(mgNewId)}`, {
      method: 'PATCH', headers: H, body: JSON.stringify({
        action: 'execute',
        action_parameters: mgNew && mgNew.action_parameters,
        expression: mgNew && mgNew.expression,
        description: mgNew && mgNew.description,
        enabled: false,
      }),
    });
    const mgAfterOff = (await mgRules()).find((r) => r.id === mgNewId);
    check('停用托管规则：读回 enabled=false 且 action_parameters.id/version 仍在',
      mgOff.status === 200 && !!mgAfterOff && mgAfterOff.enabled === false
        && mgAfterOff.action_parameters && mgAfterOff.action_parameters.id === OWASP_MANAGED
        && mgAfterOff.action_parameters.version === 'latest',
      JSON.stringify(mgAfterOff).slice(0, 240));

    const mgDel = await fetch(`${cfBase}/rulesets/rs-mg/rules/${encodeURIComponent(mgNewId)}`, {
      method: 'DELETE', headers: H,
    });
    const mgAfterDel = await mgRules();
    check('移除托管规则后只剩原有 mg1',
      mgDel.status === 200 && mgAfterDel.length === 1 && mgAfterDel[0].id === 'mg1',
      JSON.stringify(mgAfterDel.map((r) => r.id)));

    const mgCreate = await fetch(`${cfBase}/rulesets`, {
      method: 'POST', headers: H, body: JSON.stringify({
        name: 'WAF managed rules', kind: 'zone', phase: 'http_request_firewall_managed',
        rules: [{
          action: 'execute', action_parameters: { id: CF_MANAGED, version: 'latest' },
          expression: 'true', description: '新建托管入口首条', enabled: true,
        }],
      }),
    });
    const mgAfterCreate = await mgRules();
    check('POST /rulesets 为 http_request_firewall_managed 创建入口并带首条 execute 规则',
      mgCreate.status === 200 && mgAfterCreate.length === 1
        && mgAfterCreate[0].description === '新建托管入口首条'
        && mgAfterCreate[0].action === 'execute'
        && mgAfterCreate[0].action_parameters.id === CF_MANAGED,
      JSON.stringify(mgAfterCreate).slice(0, 240));

    const auMg = await (await fetch(`${base}/api/audit?q=rs-mg&limit=40`, { headers: H })).json();
    check('托管规则集写操作写进审计（PATCH/DELETE）',
      (auMg.entries || []).some((e) => /^PATCH .*\/rulesets\/rs-mg\/rules\/mg1$/.test(`${e.method} ${e.path}`))
        && (auMg.entries || []).some((e) => /^DELETE .*\/rulesets\/rs-mg\/rules\/mg2$/.test(`${e.method} ${e.path}`)),
      JSON.stringify((auMg.entries || []).map((e) => `${e.method} ${e.path}`).slice(0, 5)));

    // ---- Transform 请求/响应头修改（http_request_late_transform / http_response_headers_transform）----
    const rqUrl = `${base}/api/transform/${accId}/headers/request?zone=${Z1}`;
    const rsUrl = `${base}/api/transform/${accId}/headers/response?zone=${Z1}`;
    const putHeaderRule = (u, body) => fetch(u, { method: 'PUT', headers: H, body: JSON.stringify(body) });

    const rq0 = await (await fetch(rqUrl, { headers: H })).json();
    const rq0Rule = (rq0.ruleset && rq0.ruleset.rules && rq0.ruleset.rules[0]) || {};
    const rq0Cfg = (rq0Rule.action_parameters && rq0Rule.action_parameters.headers && rq0Rule.action_parameters.headers['X-Request-Context']) || {};
    check('读取请求头修改规则集（action rewrite + headers 的 set/value）',
      rq0.ruleset && rq0.ruleset.id === 'rs-rq' && rq0.ruleset.rules.length === 1
        && rq0Rule.id === 'rq1' && rq0Rule.action === 'rewrite'
        && rq0Cfg.operation === 'set' && rq0Cfg.value === 'cf-console',
      JSON.stringify(rq0).slice(0, 260));

    const rsCreate = await putHeaderRule(rsUrl, {
      rulesetId: 'rs-rs',
      rule: {
        expression: '(starts_with(http.request.uri.path, "/assets/"))',
        description: '给静态资源加响应头',
        enabled: true,
        action_parameters: {
          headers: {
            'X-Frame-Options': { operation: 'set', value: 'DENY' },
            'X-Trace': { operation: 'add', expression: 'cf.ray_id' },
          },
        },
      },
    });
    const rsAfterCreate = await (await fetch(rsUrl, { headers: H })).json();
    const rsList = (rsAfterCreate.ruleset && rsAfterCreate.ruleset.rules) || [];
    const rsNew = rsList.find((r) => r.description === '给静态资源加响应头');
    const rsNewHdrs = (rsNew && rsNew.action_parameters && rsNew.action_parameters.headers) || {};
    check('响应头修改：新增规则保留多条 headers（set 静态值 + add 表达式）并追加到末尾',
      rsCreate.status === 200 && rsList.length === 2 && rsList[0].id === 'rs1' && !!rsNew
        && rsNew.action === 'rewrite' && rsNewHdrs['X-Frame-Options'] && rsNewHdrs['X-Frame-Options'].value === 'DENY'
        && rsNewHdrs['X-Trace'] && rsNewHdrs['X-Trace'].operation === 'add'
        && rsNewHdrs['X-Trace'].expression === 'cf.ray_id',
      `${rsCreate.status} ${JSON.stringify(rsList).slice(0, 300)}`);

    const rsEdit = await putHeaderRule(rsUrl, {
      rulesetId: 'rs-rs', ruleId: 'rs1',
      rule: {
        expression: 'true', description: '改过的 nosniff', enabled: false,
        action_parameters: {
          headers: {
            'X-Content-Type-Options': { operation: 'set', value: 'nosniff' },
            'X-Debug': { operation: 'remove' },
          },
        },
      },
    });
    const rsAfterEdit = await (await fetch(rsUrl, { headers: H })).json();
    const rs1Edited = ((rsAfterEdit.ruleset && rsAfterEdit.ruleset.rules) || []).find((r) => r.id === 'rs1');
    const rs1Hdrs = (rs1Edited && rs1Edited.action_parameters && rs1Edited.action_parameters.headers) || {};
    check('请求/响应头修改：PATCH 原地更新保留 id 与 enabled=false，headers 支持 remove',
      rsEdit.status === 200 && !!rs1Edited && rs1Edited.description === '改过的 nosniff'
        && rs1Edited.enabled === false && rs1Hdrs['X-Debug'] && rs1Hdrs['X-Debug'].operation === 'remove'
        && rs1Hdrs['X-Content-Type-Options'] && rs1Hdrs['X-Content-Type-Options'].value === 'nosniff',
      `${rsEdit.status} ${JSON.stringify(rs1Edited).slice(0, 260)}`);

    const badHdrName = await putHeaderRule(rqUrl, {
      rulesetId: 'rs-rq',
      rule: { expression: 'true', action_parameters: { headers: { 'Bad Header': { operation: 'set', value: 'x' } } } },
    });
    const badHdrNameBody = await badHdrName.json();
    check('请求头修改：header 名含空格被服务端 400 拒绝',
      badHdrName.status === 400 && /header 名非法/.test(badHdrNameBody.error || ''),
      `${badHdrName.status} ${badHdrNameBody.error}`);

    const badCfHdr = await putHeaderRule(rsUrl, {
      rulesetId: 'rs-rs',
      rule: { expression: 'true', action_parameters: { headers: { 'cf-test': { operation: 'set', value: 'x' } } } },
    });
    check('响应头修改：cf- 前缀 header 被 400 拒绝', badCfHdr.status === 400, String(badCfHdr.status));

    const badCookieSet = await putHeaderRule(rsUrl, {
      rulesetId: 'rs-rs',
      rule: { expression: 'true', action_parameters: { headers: { 'set-cookie': { operation: 'set', value: 'a=1' } } } },
    });
    check('响应头修改：set-cookie 使用 set 被 400 拒绝（应改用 add）',
      badCookieSet.status === 400, String(badCookieSet.status));

    const badReqCookie = await putHeaderRule(rqUrl, {
      rulesetId: 'rs-rq',
      rule: { expression: 'true', action_parameters: { headers: { cookie: { operation: 'set', value: 'a=1' } } } },
    });
    check('请求头修改：cookie 使用 set/add 被 400 拒绝（仅允许 remove）',
      badReqCookie.status === 400, String(badReqCookie.status));

    const badNoHeaders = await putHeaderRule(rqUrl, {
      rulesetId: 'rs-rq',
      rule: { expression: 'true', action_parameters: { headers: {} } },
    });
    check('Header 修改规则：headers 为空对象被 400 拒绝', badNoHeaders.status === 400, String(badNoHeaders.status));

    const rsNewId = rsNew ? rsNew.id : 'missing';
    const rsDel = await fetch(`${rsUrl}&rulesetId=rs-rs&ruleId=${encodeURIComponent(rsNewId)}`, {
      method: 'DELETE', headers: H,
    });
    const rsAfterDel = await (await fetch(rsUrl, { headers: H })).json();
    const rsLeft = (rsAfterDel.ruleset && rsAfterDel.ruleset.rules) || [];
    check('删除响应头修改规则后只剩原有 rs1（编辑过的规则仍在）',
      rsDel.status === 200 && rsLeft.length === 1 && rsLeft[0].id === 'rs1' && rsLeft[0].description === '改过的 nosniff',
      JSON.stringify(rsLeft.map((r) => r.id)));

    const rqCreatePhase = await putHeaderRule(rqUrl, {
      rulesetId: null,
      rule: {
        expression: 'true', description: '新建请求头规则', enabled: true,
        action_parameters: { headers: { 'X-New-Request': { operation: 'add', value: '1' } } },
      },
    });
    const rqAfterPhase = await (await fetch(rqUrl, { headers: H })).json();
    const rqPhaseRule = (rqAfterPhase.ruleset && rqAfterPhase.ruleset.rules && rqAfterPhase.ruleset.rules[0]) || {};
    check('无 rulesetId 时由 phase 创建入口规则集并带首条规则（POST /rulesets）',
      rqCreatePhase.status === 200 && rqAfterPhase.ruleset && rqAfterPhase.ruleset.id === 'rs-rq'
        && rqPhaseRule.description === '新建请求头规则'
        && rqPhaseRule.action_parameters && rqPhaseRule.action_parameters.headers
        && rqPhaseRule.action_parameters.headers['X-New-Request']
        && rqPhaseRule.action_parameters.headers['X-New-Request'].value === '1',
      `${rqCreatePhase.status} ${JSON.stringify(rqAfterPhase).slice(0, 240)}`);

    const auTr = await (await fetch(`${base}/api/audit?q=transform-header&limit=40`, { headers: H })).json();
    const trActs = (auTr.entries || []).map((e) => e.action);
    check('请求/响应头修改写操作写进审计（set / update / del）',
      ['transform-header-set', 'transform-header-update', 'transform-header-del'].every((a) => trActs.includes(a)),
      JSON.stringify(trActs.slice(0, 6)));

    // ---- Origin Rules 源站覆盖（http_request_origin / action route）----
    const orUrl = `${base}/api/transform/${accId}/origin?zone=${Z1}`;
    const putOrigin = (body) => fetch(orUrl, { method: 'PUT', headers: H, body: JSON.stringify(body) });

    const or0 = await (await fetch(orUrl, { headers: H })).json();
    const or0List = (or0.ruleset && or0.ruleset.rules) || [];
    const or0Rule = or0List[0] || {};
    const or0Ap = or0Rule.action_parameters || {};
    check('读取源站覆盖规则集（action route + origin.host/port + host_header + sni）',
      or0.ruleset && or0.ruleset.id === 'rs-or' && or0List.length === 1 && or0Rule.id === 'or1'
        && or0Rule.action === 'route'
        && or0Ap.origin && or0Ap.origin.host === 'origin.example.net' && or0Ap.origin.port === 8443
        && or0Ap.host_header === 'origin.example.net'
        && or0Ap.sni && or0Ap.sni.value === 'origin.example.net',
      JSON.stringify(or0).slice(0, 280));

    const orCreate = await putOrigin({
      rulesetId: 'rs-or',
      rule: {
        expression: '(http.host eq "app.example.com")',
        description: '新增源站覆盖',
        enabled: true,
        action_parameters: {
          origin: { host: 'eu.example.net', port: 443 },
          host_header: 'eu.example.net',
          sni: { value: 'eu.example.net' },
        },
      },
    });
    const orAfterCreate = await (await fetch(orUrl, { headers: H })).json();
    const orList1 = (orAfterCreate.ruleset && orAfterCreate.ruleset.rules) || [];
    const orNew = orList1.find((r) => r.description === '新增源站覆盖');
    check('新增源站覆盖规则：追加到末尾并保留 origin/host_header/sni 三项',
      orCreate.status === 200 && orList1.length === 2 && orList1[0].id === 'or1' && !!orNew
        && orNew.action === 'route'
        && orNew.action_parameters.origin.host === 'eu.example.net' && orNew.action_parameters.origin.port === 443
        && orNew.action_parameters.host_header === 'eu.example.net'
        && orNew.action_parameters.sni.value === 'eu.example.net',
      `${orCreate.status} ${JSON.stringify(orList1).slice(0, 280)}`);

    const orEdit = await putOrigin({
      rulesetId: 'rs-or', ruleId: 'or1',
      rule: {
        expression: 'true', description: '改过的源站规则', enabled: false,
        action_parameters: { origin: { host: 'origin2.example.net' } },
      },
    });
    const orAfterEdit = await (await fetch(orUrl, { headers: H })).json();
    const or1Edited = ((orAfterEdit.ruleset && orAfterEdit.ruleset.rules) || []).find((r) => r.id === 'or1');
    const or1Ap = (or1Edited && or1Edited.action_parameters) || {};
    check('源站覆盖 PATCH：保留 id 与 enabled=false，action_parameters 整体替换（port/host_header/sni 被清掉）',
      orEdit.status === 200 && !!or1Edited && or1Edited.description === '改过的源站规则'
        && or1Edited.enabled === false
        && or1Ap.origin && or1Ap.origin.host === 'origin2.example.net'
        && or1Ap.origin.port === undefined && or1Ap.host_header === undefined && or1Ap.sni === undefined,
      `${orEdit.status} ${JSON.stringify(or1Edited).slice(0, 260)}`);

    const orBadPort = await putOrigin({
      rulesetId: 'rs-or',
      rule: { expression: 'true', action_parameters: { origin: { host: 'origin.example.net', port: 70000 } } },
    });
    const orBadPortBody = await orBadPort.json();
    check('源站端口超出 1–65535 被 400 拒绝',
      orBadPort.status === 400 && /port/.test(orBadPortBody.error || ''),
      `${orBadPort.status} ${orBadPortBody.error}`);

    const orNoOverride = await putOrigin({
      rulesetId: 'rs-or',
      rule: { expression: 'true', action_parameters: {} },
    });
    check('源站覆盖至少需要 origin/host_header/sni 之一（空覆盖被 400 拒绝）',
      orNoOverride.status === 400, String(orNoOverride.status));

    const orBadHost = await putOrigin({
      rulesetId: 'rs-or',
      rule: { expression: 'true', action_parameters: { origin: { host: 'bad host' } } },
    });
    check('源站主机含非法字符被 400 拒绝', orBadHost.status === 400, String(orBadHost.status));

    const orBadSni = await putOrigin({
      rulesetId: 'rs-or',
      rule: { expression: 'true', action_parameters: { sni: { value: '' } } },
    });
    check('SNI 为空被 400 拒绝', orBadSni.status === 400, String(orBadSni.status));

    const orNewId = orNew ? orNew.id : 'missing';
    const orDel = await fetch(`${orUrl}&rulesetId=rs-or&ruleId=${encodeURIComponent(orNewId)}`, {
      method: 'DELETE', headers: H,
    });
    const orAfterDel = await (await fetch(orUrl, { headers: H })).json();
    const orLeft = (orAfterDel.ruleset && orAfterDel.ruleset.rules) || [];
    check('删除源站覆盖规则后只剩原有 or1（编辑过的规则仍在）',
      orDel.status === 200 && orLeft.length === 1 && orLeft[0].id === 'or1' && orLeft[0].description === '改过的源站规则',
      JSON.stringify(orLeft.map((r) => r.id)));

    const auOr = await (await fetch(`${base}/api/audit?q=origin-rule&limit=40`, { headers: H })).json();
    const orActs = (auOr.entries || []).map((e) => e.action);
    check('源站覆盖写操作写进审计（set / update / del）',
      ['origin-rule-set', 'origin-rule-update', 'origin-rule-del'].every((a) => orActs.includes(a)),
      JSON.stringify(orActs.slice(0, 6)));
  }

}
