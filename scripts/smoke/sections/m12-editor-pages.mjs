// scripts/smoke/sections/m12-editor-pages.mjs — 细粒度写权限 editor、Pages 项目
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

  console.log('\n== 41. 细粒度写权限：editor 按区域授权 ==');
  {
    const stubPort = PORT + 250;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-editor-'));
    const port = PORT + 251;
    extraServers.push(startServer({
      PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', CF_API_PORT: String(stubPort),
    }));
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const login = async (u, pw) => (await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: pw }),
    })).json());
    const lg = await login('tester', 'str0ng-pass-9');
    const H = { Authorization: `Bearer ${lg.token}`, 'Content-Type': 'application/json' };
    const accRes = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: '权限测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const Z1 = 'c'.repeat(32);

    const mkUser = async (name, role, writeAreas) => {
      await fetch(`${base}/api/users`, {
        method: 'POST', headers: H,
        body: JSON.stringify({
          username: name, password: 'vw-pass-12345', role,
          scope: { all: true, writeAreas },
        }),
      });
      // 新用户首次登录必须改密：先改掉，再用新密码登录
      const first = await login(name, 'vw-pass-12345');
      const h1 = { Authorization: `Bearer ${first.token}`, 'Content-Type': 'application/json' };
      await fetch(`${base}/api/password`, {
        method: 'POST', headers: h1,
        body: JSON.stringify({ oldPassword: 'vw-pass-12345', newPassword: 'vw-pass-67890' }),
      });
      const again = await login(name, 'vw-pass-67890');
      return { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' };
    };

    const ed = await mkUser(`ed${Date.now().toString(36)}`, 'editor', ['dns']);

    // 读：随便读
    check('editor 可以读（列表不受影响）',
      (await fetch(`${base}/api/cf/${accId}/zones`, { headers: ed })).status === 200);

    // DNS 写：允许
    const dnsWrite = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/dns_records`, {
      method: 'POST', headers: ed,
      body: JSON.stringify({ type: 'A', name: 'ed.example.com', content: '203.0.113.9', ttl: 1 }),
    });
    check('editor（授权 dns）可以改 DNS 记录', dnsWrite.status === 200, String(dnsWrite.status));

    // 缓存写：未授权 → 403
    const purge = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/purge_cache`, {
      method: 'POST', headers: ed, body: JSON.stringify({ purge_everything: true }),
    });
    const purgeBody = await purge.json();
    check('未授权的区域（cache）被拒绝，且说明只允许哪些区域',
      purge.status === 403 && /只被允许修改 dns/.test(purgeBody.error || ''),
      `${purge.status} ${purgeBody.error}`);

    // 全局资源：一律拒绝
    check('editor 不能建用户',
      (await fetch(`${base}/api/users`, {
        method: 'POST', headers: ed,
        body: JSON.stringify({ username: 'nope', password: 'vw-pass-12345', role: 'viewer' }),
      })).status === 403);
    check('editor 不能改告警规则',
      (await fetch(`${base}/api/alerts`, {
        method: 'POST', headers: ed,
        body: JSON.stringify({ name: 'x', type: 'cert_expiry', threshold: 3, webhookUrl: 'https://example.com/h' }),
      })).status === 403);

    // 未登记写端点 → 明确拒绝（fail-closed）
    const r2creds = await fetch(`${base}/api/r2/${accId}/creds`, {
      method: 'PUT', headers: ed,
      body: JSON.stringify({ accessKeyId: 'AKIA1234567890ABCD', secretAccessKey: 'secret-1234567890' }),
    });
    const r2Body = await r2creds.json();
    check('未登记区域的写端点默认拒绝（fail-closed，不因"忘了登记"而放行）',
      r2creds.status === 403 && /不属于任何已授权区域/.test(r2Body.error || ''),
      `${r2creds.status} ${r2Body.error}`);

    // 管理员把区域改成 dns + cache 后，同一请求就通过了
    const users = await (await fetch(`${base}/api/users`, { headers: H })).json();
    const edUser = users.users.find((u) => u.role === 'editor');
    check('用户列表能看出 editor 的写区域', !!edUser && Array.isArray(edUser.scope.writeAreas),
      JSON.stringify(edUser && edUser.scope.writeAreas));
    await fetch(`${base}/api/users/${edUser.id}`, {
      method: 'PUT', headers: H, body: JSON.stringify({ writeAreas: ['dns', 'cache'] }),
    });
    const purge2 = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/purge_cache`, {
      method: 'POST', headers: ed, body: JSON.stringify({ purge_everything: true }),
    });
    check('管理员放开 cache 后，editor 的缓存清除立刻可用（权限每次请求现读）',
      purge2.status === 200, String(purge2.status));

    // viewer 仍是完全只读
    const vw = await mkUser(`vw${Date.now().toString(36)}`, 'viewer', []);
    const vwWrite = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/dns_records`, {
      method: 'POST', headers: vw,
      body: JSON.stringify({ type: 'A', name: 'v.example.com', content: '203.0.113.10', ttl: 1 }),
    });
    const vwBody = await vwWrite.json();
    check('viewer 依旧完全只读（提示与 editor 区分开）',
      vwWrite.status === 403 && /只读角色/.test(vwBody.error || ''), `${vwWrite.status} ${vwBody.error}`);

    // 空区域 = 一个都不能写（不是"全部"）
    await fetch(`${base}/api/users/${edUser.id}`, {
      method: 'PUT', headers: H, body: JSON.stringify({ writeAreas: [] }),
    });
    const none = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/dns_records`, {
      method: 'POST', headers: ed,
      body: JSON.stringify({ type: 'A', name: 'n.example.com', content: '203.0.113.11', ttl: 1 }),
    });
    check('写区域为空表示"一个都不能写"，不会被当成"全部放开"',
      none.status === 403, String(none.status));

    // ---- 界面置灰的前提：写区域必须能从 /me 读到（否则前端只能猜，又会退化成"点了才 403"）----
    await fetch(`${base}/api/users/${edUser.id}`, {
      method: 'PUT', headers: H, body: JSON.stringify({ writeAreas: ['dns', 'workers'] }),
    });
    const meEd = await (await fetch(`${base}/api/me`, { headers: ed })).json();
    check('/me 下发 editor 的写区域（界面据此置灰）',
      meEd.role === 'editor' && Array.isArray(meEd.writeAreas)
        && meEd.writeAreas.includes('dns') && meEd.writeAreas.includes('workers')
        && !meEd.writeAreas.includes('cache'), JSON.stringify(meEd));

    // 域名级 Worker 路由（/zones/:id/workers/routes）属于 workers 区域：
    // 它不归 accounts 前缀那条规则管，曾经被漏成"未登记端点"→ 只给 Workers 权限的 editor 连路由都改不了
    const routePath = `${base}/api/cf/${accId}/zones/${Z1}/workers/routes`;
    const routeAdd = await fetch(routePath, {
      method: 'POST', headers: ed,
      body: JSON.stringify({ pattern: 'ed.example.com/*', script: 'demo-worker' }),
    });
    check('域名级 Worker 路由归入 workers 区域（有 workers 权限就能添加）',
      routeAdd.status === 200, String(routeAdd.status));
    const routeList = await (await fetch(routePath, { headers: ed })).json();
    check('新增的 Worker 路由能被读回（桩是状态化的，不是只回 200）',
      (routeList.result || []).some((r) => r.pattern === 'ed.example.com/*'),
      JSON.stringify(routeList.result));

    // 去掉 workers 后同一请求被拒：证明是"按区域判定"，不是"editor 一律放行"
    await fetch(`${base}/api/users/${edUser.id}`, {
      method: 'PUT', headers: H, body: JSON.stringify({ writeAreas: ['dns'] }),
    });
    const routeDenied = await fetch(routePath, {
      method: 'POST', headers: ed,
      body: JSON.stringify({ pattern: 'ed2.example.com/*', script: 'demo-worker' }),
    });
    const routeDeniedBody = await routeDenied.json();
    check('去掉 workers 后同一条路由写入被拒，且指明属于哪个区域',
      routeDenied.status === 403 && /workers/.test(routeDeniedBody.error || ''),
      `${routeDenied.status} ${routeDeniedBody.error}`);

    // 管理员永远全放行：/me 也要能看出"不受写区域限制"
    const meAdmin = await (await fetch(`${base}/api/me`, { headers: H })).json();
    check('/me 对管理员同样回写区域（前端据此判断"不用置灰"）',
      meAdmin.role === 'admin' && Array.isArray(meAdmin.writeAreas) && meAdmin.writeAreas.length === 3,
      JSON.stringify(meAdmin.writeAreas));

    // ---- 写区域扩到六块：KV / R2 / D1 也按区域授权 ----
    const setAreas = (areas) => fetch(`${base}/api/users/${edUser.id}`, {
      method: 'PUT', headers: H, body: JSON.stringify({ writeAreas: areas }),
    });
    const kvImport = () => fetch(`${base}/api/kv/${accId}/ns-demo/import`, {
      method: 'POST', headers: { ...ed, 'Content-Type': 'application/x-ndjson' },
      body: '{"key":"ed-key","value":"ed-value"}\n',
    });
    const r2Lifecycle = () => fetch(`${base}/api/r2/${accId}/lifecycle?bucket=demo-bucket`, {
      method: 'PUT', headers: ed,
      body: JSON.stringify({ rules: [{ id: 'ed-rule', enabled: true, conditions: { prefix: 'tmp/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } } }] }),
    });
    const r2Cors = () => fetch(`${base}/api/r2/${accId}/cors?bucket=demo-bucket`, {
      method: 'PUT', headers: ed,
      body: JSON.stringify({ rules: [{ allowed: { origins: ['https://editor.example.com'], methods: ['GET'] } }] }),
    });
    const d1Create = () => fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/d1/database`, {
      method: 'POST', headers: ed, body: JSON.stringify({ name: 'ed-db' }),
    });

    await setAreas(['kv']);
    const kvOk = await kvImport();
    check('KV 导入在授予 kv 区域后可用', kvOk.status === 200, String(kvOk.status));
    await setAreas(['dns']);
    const kvDenied = await kvImport();
    const kvDeniedBody = await kvDenied.json();
    check('未授予 kv 时同一导入被拒（区域是新加的，默认仍然不给）',
      kvDenied.status === 403 && /kv/.test(kvDeniedBody.error || ''), `${kvDenied.status} ${kvDeniedBody.error}`);
    const corsDenied = await r2Cors();
    const corsDeniedBody = await corsDenied.json();
    check('未授予 r2 时 CORS 写入被拒（区域是新加的，默认仍然不给）',
      corsDenied.status === 403 && /r2/.test(corsDeniedBody.error || ''), `${corsDenied.status} ${corsDeniedBody.error}`);

    await setAreas(['r2']);
    const lcOk = await r2Lifecycle();
    check('R2 桶配置（生命周期）在授予 r2 区域后可用', lcOk.status === 200, String(lcOk.status));
    const corsOk = await r2Cors();
    check('R2 桶 CORS 在授予 r2 区域后可用', corsOk.status === 200, String(corsOk.status));
    // 关键边界：r2 区域**不包含** S3 凭据——那把密钥把数据指向哪里，属于账户级信任
    const credsStill = await fetch(`${base}/api/r2/${accId}/creds`, {
      method: 'PUT', headers: ed,
      body: JSON.stringify({ accessKeyId: 'AKIA1234567890ABCD', secretAccessKey: 'secret-1234567890' }),
    });
    const credsStillBody = await credsStill.json();
    check('r2 区域不含 S3 凭据（即便给了 r2 也改不了凭据）',
      credsStill.status === 403 && /不属于任何已授权区域/.test(credsStillBody.error || ''),
      `${credsStill.status} ${credsStillBody.error}`);

    await setAreas(['d1']);
    const d1Ok = await d1Create();
    const d1OkBody = await d1Ok.json();
    check('D1 建库在授予 d1 区域后可用（桩会回显库名）',
      d1Ok.status === 200 && d1OkBody.result && d1OkBody.result.name === 'ed-db',
      `${d1Ok.status} ${JSON.stringify(d1OkBody.result)}`);
    await setAreas(['dns']);
    const d1Denied = await d1Create();
    check('未授予 d1 时建库被拒', d1Denied.status === 403, String(d1Denied.status));

    // 默认区域没被"顺手放大"：新建 editor 仍然只拿到最初的三块
    const defEditor = await mkUser(`ed2${Date.now().toString(36)}`, 'editor', undefined);
    const defMe = await (await fetch(`${base}/api/me`, { headers: defEditor })).json();
    check('新建 editor 的默认写区域仍是 dns/cache/workers（升级不自动加权限）',
      Array.isArray(defMe.writeAreas) && defMe.writeAreas.length === 3
        && ['dns', 'cache', 'workers'].every((a) => defMe.writeAreas.includes(a)),
      JSON.stringify(defMe.writeAreas));

    // pages 是第七块区域：给了才能建项目，不给一律 403
    const pgCreate = () => fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/pages/projects`, {
      method: 'POST', headers: ed, body: JSON.stringify({ name: 'ed-site', production_branch: 'main' }),
    });
    await setAreas(['pages']);
    const pgOk = await pgCreate();
    check('Pages 建项目在授予 pages 区域后可用', pgOk.status === 200, String(pgOk.status));
    await setAreas(['dns']);
    const pgDenied = await pgCreate();
    const pgDeniedBody = await pgDenied.json();
    check('未授予 pages 时建项目被拒，且指明属于哪个区域',
      pgDenied.status === 403 && /pages/.test(pgDeniedBody.error || ''),
      `${pgDenied.status} ${pgDeniedBody.error}`);

    // Pages 部署回滚同属 pages 写区域：未授权 403，授权后通过写区域校验落到上游校验（当前生产回滚 → 400）
    const pgRollback = () => fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/pages/projects/demo-site/deployments/dep-demo-3/rollback`, {
      method: 'POST', headers: ed, body: '{}',
    });
    const pgRbDenied = await pgRollback();
    await setAreas(['pages']);
    const pgRbAllowed = await pgRollback();
    check('Pages 部署回滚未授予 pages 时 403、授予后放行到上游校验（400）',
      pgRbDenied.status === 403 && pgRbAllowed.status === 400,
      `${pgRbDenied.status}/${pgRbAllowed.status}`);

    // Pages 项目设置（PATCH /pages/projects/:name）同属 pages 写区域
    const pgSettings = () => fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/pages/projects/demo-site`, {
      method: 'PATCH', headers: ed, body: JSON.stringify({ production_branch: 'main' }),
    });
    await setAreas(['dns']);
    const pgSettingsDenied = await pgSettings();
    await setAreas(['pages']);
    const pgSettingsAllowed = await pgSettings();
    check('Pages 项目设置未授予 pages 时 403、授予后 200',
      pgSettingsDenied.status === 403 && pgSettingsAllowed.status === 200,
      `${pgSettingsDenied.status}/${pgSettingsAllowed.status}`);

    // DNSSEC 归入 dns 写区域：查看状态、启用/禁用（读回真实状态，不是只回 200）
    const dnssecUrl = `${base}/api/cf/${accId}/zones/${Z1}/dnssec`;
    await setAreas(['dns']);
    const ds0 = await (await fetch(dnssecUrl, { headers: ed })).json();
    check('DNSSEC 初始状态可读（未启用，含 DS 记录）',
      ds0.success === true && ds0.result && ds0.result.status === 'disabled'
        && typeof ds0.result.ds === 'string' && ds0.result.ds.includes('IN DS'),
      JSON.stringify(ds0).slice(0, 160));
    const dsOn = await fetch(dnssecUrl, {
      method: 'PATCH', headers: ed, body: JSON.stringify({ status: 'active' }),
    });
    const dsOnBody = await dsOn.json();
    const ds1 = await (await fetch(dnssecUrl, { headers: ed })).json();
    check('授予 dns 区域后可启用 DNSSEC，且状态真实读回 active',
      dsOn.status === 200 && dsOnBody.result?.status === 'active'
        && ds1.result?.status === 'active' && !!ds1.result.digest_algorithm,
      `${dsOn.status} ${JSON.stringify(ds1.result).slice(0, 120)}`);
    await setAreas(['cache']);
    const dsDenied = await fetch(dnssecUrl, {
      method: 'PATCH', headers: ed, body: JSON.stringify({ status: 'disabled' }),
    });
    check('未授予 dns 区域时 DNSSEC 写入被拒（403）', dsDenied.status === 403, String(dsDenied.status));
    await setAreas(['dns']);
    const dsOff = await fetch(dnssecUrl, {
      method: 'PATCH', headers: ed, body: JSON.stringify({ status: 'disabled' }),
    });
    const ds2 = await (await fetch(dnssecUrl, { headers: ed })).json();
    check('禁用 DNSSEC 后读回 disabled',
      dsOff.status === 200 && ds2.result?.status === 'disabled', `${dsOff.status} ${ds2.result?.status}`);

    // Zone 设置写端点（TLS/HSTS 等）不在任何写区域里（管理员专属）：editor 即便有 dns 也改不了
    await setAreas(['dns']);
    const edSet = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/settings/min_tls_version`, {
      method: 'PATCH', headers: ed, body: JSON.stringify({ value: '1.3' }),
    });
    const edSetBody = await edSet.json();
    check('editor 不能改 Zone 设置（TLS/HSTS 属管理员专属，fail-closed）',
      edSet.status === 403 && /不属于任何已授权区域/.test(edSetBody.error || ''),
      `${edSet.status} ${edSetBody.error}`);

    const edRl = await fetch(`${base}/api/cf/${accId}/zones/${Z1}/rulesets/rs-rl/rules/rl1`, {
      method: 'PATCH', headers: ed,
      body: JSON.stringify({ action: 'block', expression: 'true' }),
    });
    const edRlBody = await edRl.json();
    check('editor 不能改速率限制规则（Rulesets 写端点未登记写区域，fail-closed）',
      edRl.status === 403 && /不属于任何已授权区域/.test(edRlBody.error || ''),
      `${edRl.status} ${edRlBody.error}`);

    const edTr = await fetch(`${base}/api/transform/${accId}/headers/request?zone=${Z1}`, {
      method: 'PUT', headers: ed,
      body: JSON.stringify({ rule: { expression: 'true', action_parameters: { headers: { 'X-Ed': { operation: 'set', value: '1' } } } } }),
    });
    const edTrBody = await edTr.json();
    check('editor 不能改 Transform 请求头规则（专用写端点未登记写区域，fail-closed）',
      edTr.status === 403 && /不属于任何已授权区域/.test(edTrBody.error || ''),
      `${edTr.status} ${edTrBody.error}`);

    const edOr = await fetch(`${base}/api/transform/${accId}/origin?zone=${Z1}`, {
      method: 'PUT', headers: ed,
      body: JSON.stringify({ rule: { expression: 'true', action_parameters: { origin: { host: 'origin.example.net' } } } }),
    });
    const edOrBody = await edOr.json();
    check('editor 不能改 Origin Rules（专用写端点未登记写区域，fail-closed）',
      edOr.status === 403 && /不属于任何已授权区域/.test(edOrBody.error || ''),
      `${edOr.status} ${edOrBody.error}`);

    // ---- 面板 TOTP 两步验证（RFC 4226/6238 + 一次性恢复码 + 登录二次验证 + 管理员重置） ----
    const totp = require('../server/totp.js');
    const vecSecret = totp.base32Encode(Buffer.from('12345678901234567890'));
    check('TOTP：RFC 6238 向量（T=59s → 287082）',
      vecSecret === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' && totp.codeAt(vecSecret, 59000) === '287082');

    const tfName = `tf${Date.now().toString(36)}`;
    const tfH = await mkUser(tfName, 'viewer', []);
    const tfPass = 'vw-pass-67890'; // mkUser 改密后的口令
    const apiReq = async (p, opts = {}) => {
      const r = await fetch(`${base}/api${p}`, {
        method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
        headers: opts.headers || tfH,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      let j = null;
      try { j = await r.json(); } catch { /* ignore */ }
      return { status: r.status, body: j };
    };
    const rgOff = await apiReq('/2fa/recovery-codes', { body: { password: tfPass, code: 'ZZZZ-ZZZZ-ZZZZ' } });
    const setup1 = await apiReq('/2fa/setup', { method: 'POST' });
    const sec1 = setup1.body?.secret || '';
    check('2FA 未启用：不能重置恢复码（400）',
      rgOff.status === 400 && /未启用/.test(rgOff.body?.error || ''),
      `${rgOff.status} ${JSON.stringify(rgOff.body)}`);
    check('2FA setup：返回 Base32 密钥与 otpauth URI（viewer 可自助）',
      setup1.status === 200 && /^[A-Z2-7]{32}$/.test(sec1)
        && String(setup1.body?.otpauth || '').startsWith('otpauth://totp/')
        && String(setup1.body?.otpauth || '').includes(sec1),
      `${setup1.status} ${JSON.stringify(setup1.body).slice(0, 100)}`);
    const meOff = await apiReq('/me');
    const usersList = await apiReq('/users', { headers: H });
    const tfPublic = (usersList.body?.users || []).find((u) => u.username === tfName);
    check('2FA 状态：/me totpEnabled=false；用户列表不泄露密钥/恢复码字段',
      meOff.status === 200 && meOff.body?.totpEnabled === false
        && tfPublic && tfPublic.totpEnabled === false
        && !Object.keys(tfPublic).some((k) => /totp|recovery/i.test(k) && k !== 'totpEnabled')
        && !JSON.stringify(usersList.body || {}).includes(sec1),
      JSON.stringify({ me: meOff.body, tf: tfPublic }));

    const setupCode = totp.codeAt(sec1, Date.now());
    const badEnable = await apiReq('/2fa/enable', { body: { code: setupCode === '000000' ? '111111' : '000000' } });
    check('2FA enable：错误验证码被拒绝且不启用',
      badEnable.status === 400 && (await apiReq('/me')).body?.totpEnabled === false,
      `${badEnable.status} ${JSON.stringify(badEnable.body)}`);

    const en1 = await apiReq('/2fa/enable', { body: { code: setupCode } });
    const meOn = await apiReq('/me');
    const rc1 = Array.isArray(en1.body?.recoveryCodes) ? en1.body.recoveryCodes : [];
    check('2FA enable：正确验证码启用并一次性返回 8 个恢复码',
      en1.status === 200 && rc1.length === 8 && rc1.every((c) => /^[A-Z2-9]{4}(?:-[A-Z2-9]{4}){2}$/.test(c))
        && meOn.body?.totpEnabled === true && meOn.body?.totpRecoveryRemaining === 8,
      `${en1.status} codes=${rc1.length} me=${JSON.stringify(meOn.body)}`);
    const loginTf = async (body) => {
      const r = await fetch(`${base}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: tfName, password: tfPass, ...body }),
      });
      let j = null; try { j = await r.json(); } catch { /* ignore */ }
      return { status: r.status, body: j };
    };
    const lNoCode = await loginTf({});
    check('登录：启用了 2FA 的账号只给密码 → 401 totpRequired 且不签发令牌',
      lNoCode.status === 401 && lNoCode.body?.totpRequired === true && !lNoCode.body?.token,
      `${lNoCode.status} ${JSON.stringify(lNoCode.body)}`);
    const lBad = await loginTf({ totpCode: '000000' === setupCode ? '111111' : '000000' });
    check('登录：2FA 验证码错误 → 401 且不签发令牌',
      lBad.status === 401 && lBad.body?.totpRequired === true && !lBad.body?.token,
      `${lBad.status} ${JSON.stringify(lBad.body)}`);
    const nextCode = totp.codeAt(sec1, Date.now() + 30000);
    const lOk = await loginTf({ totpCode: nextCode });
    check('登录：密码 + 下一步动态码 → 200 签发令牌',
      lOk.status === 200 && typeof lOk.body?.token === 'string' && lOk.body?.totpEnabled === true,
      `${lOk.status} ${JSON.stringify(lOk.body).slice(0, 120)}`);
    const lReplay = await loginTf({ totpCode: nextCode });
    check('登录：同一动态码重放被拒（RFC 6238 防重放）',
      lReplay.status === 401 && lReplay.body?.totpRequired === true && !lReplay.body?.token,
      `${lReplay.status} ${JSON.stringify(lReplay.body)}`);
    const lRec = await loginTf({ totpCode: rc1[0] });
    const lRecAgain = await loginTf({ totpCode: rc1[0] });
    check('登录：恢复码可用一次且消费后不可复用',
      lRec.status === 200 && typeof lRec.body?.token === 'string'
        && lRecAgain.status === 401 && lRecAgain.body?.totpRequired === true
        && (await apiReq('/me')).body?.totpRecoveryRemaining === 7,
      JSON.stringify({ first: lRec.status, again: lRecAgain.status }));

    const disBadPw = await apiReq('/2fa/disable', { body: { password: 'wrong-password-123', code: rc1[1] } });
    check('禁用 2FA：密码错误被拒绝', disBadPw.status === 400, `${disBadPw.status} ${JSON.stringify(disBadPw.body)}`);
    const disOk = await apiReq('/2fa/disable', { body: { password: tfPass, code: rc1[1] } });
    const meAfterDis = await apiReq('/me');
    const lAfterDis = await loginTf({});
    check('禁用 2FA：密码 + 未用恢复码成功；之后仅凭密码可登录',
      disOk.status === 200 && meAfterDis.body?.totpEnabled === false
        && meAfterDis.body?.totpRecoveryRemaining === 0
        && lAfterDis.status === 200 && typeof lAfterDis.body?.token === 'string',
      `${disOk.status} me=${JSON.stringify(meAfterDis.body)} login=${lAfterDis.status}`);

    const setup2 = await apiReq('/2fa/setup', { method: 'POST' });
    const sec2 = setup2.body?.secret || '';
    const en2 = await apiReq('/2fa/enable', { body: { code: totp.codeAt(sec2, Date.now()) } });
    check('2FA 可重新启用（禁用后状态清理干净）',
      setup2.status === 200 && en2.status === 200 && (await apiReq('/me')).body?.totpEnabled === true,
      `${setup2.status}/${en2.status}`);
    const rc2 = Array.isArray(en2.body?.recoveryCodes) ? en2.body.recoveryCodes : [];
    const rgBadPw = await apiReq('/2fa/recovery-codes', { body: { password: 'wrong-password-123', code: rc2[0] } });
    const rgBadCode = await apiReq('/2fa/recovery-codes', { body: { password: tfPass, code: 'ZZZZ-ZZZZ-ZZZZ' } });
    check('重置恢复码：密码或验证码错误被拒绝且剩余数不变',
      rgBadPw.status === 400 && rgBadCode.status === 400
        && (await apiReq('/me')).body?.totpRecoveryRemaining === 8,
      `${rgBadPw.status}/${rgBadCode.status}`);
    const rgCode = totp.codeAt(sec2, Date.now() + 30000);
    const rgOk = await apiReq('/2fa/recovery-codes', { body: { password: tfPass, code: rgCode } });
    const rc3 = Array.isArray(rgOk.body?.recoveryCodes) ? rgOk.body.recoveryCodes : [];
    const rgOldLogin = await loginTf({ totpCode: rc2[0] });
    check('重置恢复码：当前密码 + 下一步动态码成功并一次性返回 8 个新码；旧恢复码立即失效',
      rgOk.status === 200 && rc3.length === 8
        && rc3.every((c) => /^[A-Z2-9]{4}(?:-[A-Z2-9]{4}){2}$/.test(c))
        && !rc3.some((c) => rc2.includes(c))
        && rgOldLogin.status === 401 && rgOldLogin.body?.totpRequired === true
        && (await apiReq('/me')).body?.totpRecoveryRemaining === 8,
      `${rgOk.status} codes=${rc3.length} old=${rgOldLogin.status}`);
    const rgNewLogin = await loginTf({ totpCode: rc3[0] });
    const rgNewAgain = await loginTf({ totpCode: rc3[0] });
    check('重置恢复码：新恢复码可登录一次，用后剩余 7 个',
      rgNewLogin.status === 200 && typeof rgNewLogin.body?.token === 'string'
        && rgNewAgain.status === 401 && rgNewAgain.body?.totpRequired === true
        && (await apiReq('/me')).body?.totpRecoveryRemaining === 7,
      `${rgNewLogin.status}/${rgNewAgain.status}`);
    const rgByRec = await apiReq('/2fa/recovery-codes', { body: { password: tfPass, code: rc3[1] } });
    const rc4 = Array.isArray(rgByRec.body?.recoveryCodes) ? rgByRec.body.recoveryCodes : [];
    check('重置恢复码：也可用未使用的恢复码确认，成功后剩余数恢复为 8',
      rgByRec.status === 200 && rc4.length === 8
        && !rc4.some((c) => rc3.includes(c))
        && (await apiReq('/me')).body?.totpRecoveryRemaining === 8,
      `${rgByRec.status} codes=${rc4.length}`);
    const rgAudit = await (await fetch(`${base}/api/audit?action=2fa-recovery-regenerate&limit=20`, { headers: H })).json();
    check('重置恢复码：写入审计 2fa-recovery-regenerate 且不记录恢复码明文',
      (rgAudit.matched || 0) >= 2 && !JSON.stringify(rgAudit).includes(rc3[0]) && !JSON.stringify(rgAudit).includes(rc4[0]),
      `matched=${rgAudit.matched}`);
    const tfUser = (await apiReq('/users', { headers: H })).body?.users?.find((u) => u.username === tfName);
    const tfId = tfUser?.id || '';
    const selfReset = await apiReq(`/users/${tfId}/reset-2fa`, { method: 'DELETE' });
    check('非管理员不能重置两步验证（403）', selfReset.status === 403, `${selfReset.status} ${JSON.stringify(selfReset.body)}`);
    const adminReset = await apiReq(`/users/${tfId}/reset-2fa`, { method: 'DELETE', headers: H });
    const oldTokenMe = await apiReq('/me');
    const lAfterReset = await loginTf({});
    check('管理员重置 2FA：清除配置、旧会话失效、密码单因子可登录',
      adminReset.status === 200 && oldTokenMe.status === 401
        && lAfterReset.status === 200 && lAfterReset.body?.totpEnabled === false && typeof lAfterReset.body?.token === 'string',
      `${adminReset.status} oldMe=${oldTokenMe.status} login=${lAfterReset.status}`);
  }


  console.log('\n== 42. Pages 项目：创建 / 触发部署 / 删除 ==');
  {
    // 与 30 段同样的理由：这里要的是"增删能反映到后续查询上"的状态化桩
    const stubPort = PORT + 260;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-pages-'));
    const port = PORT + 261;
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
      body: JSON.stringify({ name: 'Pages 测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;

    const projectsUrl = `${base}/api/cf/${accId}/accounts/${cfAcc}/pages/projects`;
    const listNames = async () => {
      const j = await (await fetch(projectsUrl, { headers: H })).json();
      return (j.result || []).map((p) => p.name);
    };
    const depsOf = async (name) => {
      const j = await (await fetch(`${projectsUrl}/${encodeURIComponent(name)}/deployments`, { headers: H })).json();
      return j.result || [];
    };

    const before = await listNames();
    check('创建前列表只有桩里的 1 个项目', before.length === 1 && before[0] === 'demo-site', JSON.stringify(before));

    const created = await fetch(projectsUrl, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'fresh-site', production_branch: 'main' }),
    });
    const createdBody = await created.json();
    check('创建项目成功并返回新项目', created.status === 200
      && createdBody.result && createdBody.result.name === 'fresh-site', JSON.stringify(createdBody).slice(0, 120));

    const afterCreate = await listNames();
    check('新项目立刻出现在列表里', afterCreate.length === 2 && afterCreate.includes('fresh-site'),
      JSON.stringify(afterCreate));

    const dup = await fetch(projectsUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ name: 'fresh-site', production_branch: 'main' }),
    });
    check('重复创建被上游拒绝（409），错误透传到前端', dup.status === 409, String(dup.status));

    const badName = await fetch(projectsUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ name: 'Bad_Name', production_branch: 'main' }),
    });
    check('非法项目名被拒（400）', badName.status === 400, String(badName.status));

    // 触发部署：生产分支 → production，其它分支 → preview
    const depProd = await (await fetch(`${projectsUrl}/fresh-site/deployments`, {
      method: 'POST', headers: H, body: JSON.stringify({ branch: 'main' }),
    })).json();
    check('按生产分支触发部署，环境判定为 production',
      !!depProd.result && depProd.result.environment === 'production', JSON.stringify(depProd).slice(0, 120));

    const depPrev = await (await fetch(`${projectsUrl}/fresh-site/deployments`, {
      method: 'POST', headers: H, body: JSON.stringify({ branch: 'dev' }),
    })).json();
    check('按其它分支触发部署，环境判定为 preview',
      !!depPrev.result && depPrev.result.environment === 'preview', JSON.stringify(depPrev).slice(0, 120));

    const deps = await depsOf('fresh-site');
    check('部署历史读得回这两次部署（桩是状态化的，不是只回 200）',
      deps.length === 2 && deps[0].id === depPrev.result.id && deps[1].id === depProd.result.id,
      JSON.stringify(deps.map((d) => d.id)));

    // 删除
    const del = await fetch(`${projectsUrl}/fresh-site`, { method: 'DELETE', headers: H });
    check('删除项目成功', del.status === 200, String(del.status));
    const afterDelete = await listNames();
    check('删除后列表回到 1 个，且目标已消失',
      afterDelete.length === 1 && !afterDelete.includes('fresh-site'), JSON.stringify(afterDelete));
    const depsGone = await fetch(`${projectsUrl}/fresh-site/deployments`, { headers: H });
    check('项目删除后其部署历史也读不到（404）', depsGone.status === 404, String(depsGone.status));

    // 审计：创建与删除都要留痕
    const au = await (await fetch(`${base}/api/audit?q=pages&limit=50`, { headers: H })).json();
    const paths = (au.entries || []).map((e) => `${e.method} ${e.path}`);
    check('Pages 的创建与删除都写进了审计',
      paths.some((p) => /^POST .*\/pages\/projects$/.test(p))
        && paths.some((p) => /^DELETE .*\/pages\/projects\/fresh-site$/.test(p)),
      JSON.stringify(paths.slice(0, 6)));

    // ===== N94：Pages 部署生命周期（详情/日志 / 重试 / 回滚 / 删除预览）=====
    const demoDepsUrl = `${projectsUrl}/demo-site/deployments`;
    const projList = async () => {
      const j = await (await fetch(projectsUrl, { headers: H })).json();
      return (j.result || []).find((p) => p.name === 'demo-site') || {};
    };
    const demoDeps0 = (await (await fetch(demoDepsUrl, { headers: H })).json()).result || [];
    check('Pages 部署夹具形状（3 条：2 个成功生产 + 1 个失败预览）',
      demoDeps0.length === 3
        && demoDeps0.filter((d) => d.environment === 'production' && d.latest_stage?.status === 'success').length === 2
        && demoDeps0.some((d) => d.environment === 'preview' && d.latest_stage?.status === 'failure')
        && (await projList()).canonical_deployment?.id === 'dep-demo-3',
      JSON.stringify(demoDeps0.map((d) => `${d.id}:${d.environment}:${d.latest_stage?.status}`)));

    const logsRes = await fetch(`${demoDepsUrl}/dep-demo-3/history/logs`, { headers: H });
    const logsBody = await logsRes.json();
    check('Pages 构建日志返回 result.data[line/ts] 与 total',
      logsRes.status === 200 && Array.isArray(logsBody.result?.data)
        && logsBody.result.data.length === 3 && typeof logsBody.result.data[0].line === 'string'
        && typeof logsBody.result.data[0].ts === 'string' && typeof logsBody.result.total === 'number',
      JSON.stringify(logsBody.result?.data?.[0] || logsBody).slice(0, 140));

    const detailRes = await fetch(`${demoDepsUrl}/dep-demo-3`, { headers: H });
    const detailBody = await detailRes.json();
    check('Pages 部署详情返回阶段列表与构建配置',
      detailRes.status === 200 && detailBody.result?.id === 'dep-demo-3'
        && Array.isArray(detailBody.result?.stages) && detailBody.result.stages.length >= 4
        && detailBody.result?.build_config?.build_command === 'npm run build',
      JSON.stringify(detailBody.result?.build_config || detailBody).slice(0, 140));

    const unkLogs = await fetch(`${demoDepsUrl}/dep-nope/history/logs`, { headers: H });
    check('未知部署的日志返回 404', unkLogs.status === 404, String(unkLogs.status));

    // 回滚：当前生产 / 预览失败部署都拒绝；旧的成功生产部署成功并切换 canonical
    const rbCur = await fetch(`${demoDepsUrl}/dep-demo-3/rollback`, { method: 'POST', headers: H, body: '{}' });
    const rbPrev = await fetch(`${demoDepsUrl}/dep-demo-2/rollback`, { method: 'POST', headers: H, body: '{}' });
    const rbOk = await fetch(`${demoDepsUrl}/dep-demo-1/rollback`, { method: 'POST', headers: H, body: '{}' });
    const rbBody = await rbOk.json();
    const projAfterRb = await projList();
    check('回滚只允许切到旧的成功生产部署（当前生产/预览 400，旧成功生产 200 并更新 canonical）',
      rbCur.status === 400 && rbPrev.status === 400 && rbOk.status === 200
        && rbBody.result?.id === 'dep-demo-1' && projAfterRb.canonical_deployment?.id === 'dep-demo-1',
      `${rbCur.status}/${rbPrev.status}/${rbOk.status} canonical=${projAfterRb.canonical_deployment?.id}`);

    // 重试：只有失败部署可重试，新建同一个分支的队列中预览部署
    const retryFailed = await fetch(`${demoDepsUrl}/dep-demo-2/retry`, { method: 'POST', headers: H, body: '{}' });
    const retryBody = await retryFailed.json();
    const retryOkDep = await fetch(`${demoDepsUrl}/dep-demo-1/retry`, { method: 'POST', headers: H, body: '{}' });
    const depsAfterRetry = (await (await fetch(demoDepsUrl, { headers: H })).json()).result || [];
    check('失败部署可重试（新建同分支 queued 预览部署），成功部署重试被拒（400）',
      retryFailed.status === 200 && retryBody.result?.environment === 'preview'
        && retryBody.result?.latest_stage?.status === 'queued'
        && retryBody.result?.deployment_trigger?.metadata?.branch === 'feat-login'
        && retryOkDep.status === 400
        && depsAfterRetry.length === 4 && depsAfterRetry[0].id === retryBody.result.id,
      `${retryFailed.status}/${retryOkDep.status} ${JSON.stringify(depsAfterRetry.map((d) => d.id))}`);

    // 删除：最新分支部署（刚重试出来的那个）400、生产部署 400；旧预览（已有更新重试）200；再删 404
    const delLatest = await fetch(`${demoDepsUrl}/${encodeURIComponent(retryBody.result.id)}?force=true`, { method: 'DELETE', headers: H });
    const delOldPrev = await fetch(`${demoDepsUrl}/dep-demo-2?force=true`, { method: 'DELETE', headers: H });
    const delProd = await fetch(`${demoDepsUrl}/dep-demo-1?force=true`, { method: 'DELETE', headers: H });
    const delGone = await fetch(`${demoDepsUrl}/dep-demo-2?force=true`, { method: 'DELETE', headers: H });
    const depsAfterDel = (await (await fetch(demoDepsUrl, { headers: H })).json()).result || [];
    check('删除部署：最新分支/生产/已删除分别 400/400/404，旧预览 200 且读回消失',
      delLatest.status === 400 && delOldPrev.status === 200 && delProd.status === 400 && delGone.status === 404
        && depsAfterDel.length === 3 && !depsAfterDel.some((d) => d.id === 'dep-demo-2'),
      `${delLatest.status}/${delOldPrev.status}/${delProd.status}/${delGone.status} ${JSON.stringify(depsAfterDel.map((d) => d.id))}`);

    const au2 = await (await fetch(`${base}/api/audit?q=pages&limit=50`, { headers: H })).json();
    const paths2 = (au2.entries || []).map((e) => `${e.method} ${e.path}`);
    check('Pages 回滚 / 重试 / 删除部署都写进了审计',
      paths2.some((p) => /^POST .*\/pages\/projects\/demo-site\/deployments\/dep-demo-1\/rollback$/.test(p))
        && paths2.some((p) => /^POST .*\/pages\/projects\/demo-site\/deployments\/dep-demo-2\/retry$/.test(p))
        && paths2.some((p) => /^DELETE .*\/pages\/projects\/demo-site\/deployments\/dep-demo-2$/.test(p)),
      JSON.stringify(paths2.slice(0, 10)));

    // ===== N95：Pages 项目设置（构建配置 / 环境变量，secret 只写不回显）=====
    const projUrl = `${projectsUrl}/demo-site`;
    const proj0Res = await fetch(projUrl, { headers: H });
    const proj0 = await proj0Res.json();
    const envs0 = proj0.result?.deployment_configs || {};
    check('Pages 项目详情返回 build_config 与 deployment_configs，且 secret 值脱敏',
      proj0Res.status === 200
        && proj0.result?.name === 'demo-site'
        && proj0.result?.build_config?.build_command === 'npm run build'
        && proj0.result?.build_config?.web_analytics_tag === null
        && envs0.production?.env_vars?.SITE_NAME?.value === 'Demo Site'
        && envs0.production?.env_vars?.API_TOKEN?.type === 'secret_text'
        && envs0.production?.env_vars?.API_TOKEN?.value === 'secret_text'
        && envs0.preview?.env_vars?.SITE_NAME?.value === 'Demo Site Preview'
        && !JSON.stringify(proj0).includes('real-secret-value-123'),
      JSON.stringify(envs0.production?.env_vars || {}).slice(0, 180));

    const projBadKey = await fetch(projUrl, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({ deployment_configs: { production: { env_vars: { 'BAD-KEY': { type: 'plain_text', value: 'x' } } } } }),
    });
    const projBadBranch = await fetch(projUrl, {
      method: 'PATCH', headers: H, body: JSON.stringify({ production_branch: '  ' }),
    });
    check('Pages 项目设置非法变量名 / 空生产分支被拒（400）',
      projBadKey.status === 400 && projBadBranch.status === 400, `${projBadKey.status}/${projBadBranch.status}`);

    const patch1 = await fetch(projUrl, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({
        production_branch: 'release',
        build_config: {
          build_command: 'pnpm build', destination_dir: 'public', root_dir: 'site',
          build_caching: false, web_analytics_tag: null, web_analytics_token: null,
        },
        deployment_configs: {
          production: { env_vars: {
            SITE_NAME: { type: 'plain_text', value: 'Demo Site 2' },
            FEATURE_FLAG: { type: 'plain_text', value: 'on' },
            NEW_SECRET: { type: 'secret_text', value: 'brand-new-secret-999' },
          } },
          preview: { env_vars: { SITE_NAME: null } },
        },
      }),
    });
    const patch1Body = await patch1.json();
    const proj1 = (await (await fetch(projUrl, { headers: H })).json()).result || {};
    const env1 = proj1.deployment_configs || {};
    check('Pages 项目设置保存生产分支 / 构建配置 / 变量增改删并读回（secret 脱敏且保留原 secret）',
      patch1.status === 200
        && patch1Body.result?.production_branch === 'release'
        && proj1.production_branch === 'release'
        && proj1.build_config?.build_command === 'pnpm build'
        && proj1.build_config?.destination_dir === 'public'
        && proj1.build_config?.root_dir === 'site'
        && proj1.build_config?.build_caching === false
        && 'web_analytics_tag' in (proj1.build_config || {})
        && env1.production?.env_vars?.SITE_NAME?.value === 'Demo Site 2'
        && env1.production?.env_vars?.FEATURE_FLAG?.value === 'on'
        && env1.production?.env_vars?.NEW_SECRET?.type === 'secret_text'
        && env1.production?.env_vars?.NEW_SECRET?.value === 'secret_text'
        && env1.production?.env_vars?.API_TOKEN?.value === 'secret_text'
        && !('SITE_NAME' in (env1.preview?.env_vars || {}))
        && !JSON.stringify(patch1Body).includes('brand-new-secret-999')
        && !JSON.stringify(proj1).includes('brand-new-secret-999')
        && !JSON.stringify(proj1).includes('real-secret-value-123'),
      `status=${patch1.status} branch=${proj1.production_branch} keys=${Object.keys(env1.production?.env_vars || {}).join(',')}`);

    const patch2 = await fetch(projUrl, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({ deployment_configs: { production: { env_vars: { FEATURE_FLAG: { type: 'plain_text', value: 'off' } } } } }),
    });
    const proj2 = (await (await fetch(projUrl, { headers: H })).json()).result || {};
    check('Pages 项目设置逐键提交：只改一个明文变量，其它变量与 secret 保留',
      patch2.status === 200
        && proj2.deployment_configs?.production?.env_vars?.FEATURE_FLAG?.value === 'off'
        && proj2.deployment_configs?.production?.env_vars?.SITE_NAME?.value === 'Demo Site 2'
        && proj2.deployment_configs?.production?.env_vars?.API_TOKEN?.value === 'secret_text'
        && proj2.deployment_configs?.production?.env_vars?.NEW_SECRET?.value === 'secret_text',
      Object.keys(proj2.deployment_configs?.production?.env_vars || {}).join(','));

    const au3 = await (await fetch(`${base}/api/audit?q=pages&limit=80`, { headers: H })).json();
    check('Pages 项目设置 PATCH 写入审计',
      (au3.entries || []).some((e) => e.method === 'PATCH' && /\/pages\/projects\/demo-site$/.test(e.path || '')),
      JSON.stringify((au3.entries || []).slice(0, 4).map((e) => `${e.method} ${e.path}`)));

    // ===== N96：Workers service / queue 绑定（队列目录形状 + 完整 bindings 提交读回）=====
    const queuesRes = await fetch(`${base}/api/cf/${accId}/accounts/${cfAcc}/queues`, { headers: H });
    const queuesBody = await queuesRes.json();
    check('桩队列目录返回 result[]（queue_id / queue_name）',
      queuesRes.status === 200 && Array.isArray(queuesBody.result)
        && queuesBody.result.some((q) => q.queue_id && q.queue_name === 'demo-queue'),
      JSON.stringify(queuesBody.result || queuesBody).slice(0, 140));

    const wSettingsUrl = `${base}/api/cf/${accId}/accounts/${cfAcc}/workers/scripts/demo-worker/settings`;
    const wSettings0 = await (await fetch(wSettingsUrl, { headers: H })).json();
    const wBase = (wSettings0.result && wSettings0.result.bindings) || [];
    const wPut = await fetch(wSettingsUrl, {
      method: 'PUT', headers: H,
      body: JSON.stringify({ bindings: [
        ...wBase,
        { type: 'service', name: 'AUTH_SERVICE', service: 'demo-worker', environment: 'production' },
        { type: 'queue', name: 'JOBS', queue_name: 'demo-queue' },
      ] }),
    });
    const wSettings1 = await (await fetch(wSettingsUrl, { headers: H })).json();
    const wList = (wSettings1.result && wSettings1.result.bindings) || [];
    const wSvc = wList.find((b) => b.name === 'AUTH_SERVICE');
    const wQueue = wList.find((b) => b.name === 'JOBS');
    check('Worker 绑定提交含 service 与 queue 时完整读回且保留原绑定',
      wPut.status === 200 && wBase.length >= 2 && wList.length === wBase.length + 2
        && !!wSvc && wSvc.type === 'service' && wSvc.service === 'demo-worker' && wSvc.environment === 'production'
        && !!wQueue && wQueue.type === 'queue' && wQueue.queue_name === 'demo-queue'
        && wBase.every((b) => wList.some((x) => x.name === b.name && x.type === b.type)),
      `status=${wPut.status} names=${wList.map((b) => `${b.name}:${b.type}`).join(',')}`);
  }

}
