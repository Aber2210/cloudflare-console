// scripts/smoke/sections/m16a-wave1-f1-f13.mjs — Wave 1 整改回归（上）：F1/F33 路径策略、F8/F6/F10/F16/F13/F4
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { S } from '../harness.mjs';
import { makeWaveHelpers } from '../wave-helpers.mjs';
import { runPolicyTests } from '../../path-policy-test.mjs';
import { runPinnedPostTests } from '../../pinned-post-test.mjs';
import { runZoneScanTests } from '../../zone-scan-test.mjs';

export async function run() {
  const {
    BASE, DATA, ENV, ROOT, PORT, STUB_PORT, S3_PORT, WEBHOOK_PORT, ACCOUNT_ID, PNG,
    check, startServer, waitReady, settlePassword,
    stub, s3Stub, hookServer, seen, s3Seen, s3Store, mpuStore, hookSeen, extraServers,
    require, DNSTools, s3mod, cryptoMod, server,
    R2A, Z1, ZID, accId, actions, addBody, audit, authH, before, bin, certEval, certRule, content, created, exText, exitCode, health, hook, hookUrl, list, me, missing, mkRule, pkg, rs, storeMod, zones,
  } = S;
  const { tmpDir, start, login, JH, runNode } = makeWaveHelpers(S);

  {
    // ---------- F1：通用代理的路径归一化 / 百分号编码 ----------
    const aDir = tmpDir('a');
    const A = await start(PORT + 400, aDir);
    const aH = JH((await login(A.base)).token);
    const aAcc = (await (await fetch(`${A.base}/api/accounts`, {
      method: 'POST', headers: aH,
      body: JSON.stringify({ name: 'F1 凭据', token: 'pct-token-abcdefghijklmnop' }),
    })).json()).account;
    const ai = aAcc.id;

    const seenBeforeF1 = seen.length;
    const encZone = await fetch(`${A.base}/api/cf/${ai}/zones%2F${'b'.repeat(32)}%2Fdns_records`, { headers: aH });
    check('F1 编码的 zone 路径被拒（400，不再 200 透出未授权域名）', encZone.status === 400, String(encZone.status));
    const encTokens = await fetch(`${A.base}/api/cf/${ai}/x%2F%2e%2e%2Fuser%2Ftokens`, {
      method: 'POST', headers: aH, body: '{}',
    });
    check('F1 编码的令牌管理路径被拒（400，不再 200 打到 /user/tokens）', encTokens.status === 400, String(encTokens.status));
    check('F1 对照：字面 /user/tokens 仍 403（阻塞规则没被削弱）',
      (await fetch(`${A.base}/api/cf/${ai}/user/tokens`, { headers: aH })).status === 403);
    check('F1 对照：正常 /zones?page=1 仍 200',
      (await fetch(`${A.base}/api/cf/${ai}/zones?page=1`, { headers: aH })).status === 200);
    const leaked = seen.slice(seenBeforeF1).filter((s) => /%2f|%2e/i.test(s.path));
    check('F1 被拒的请求一条都没转发到上游（桩日志里没有 %2F/%2e）',
      leaked.length === 0, JSON.stringify(leaked.map((s) => s.path)));
    // F33（第 1 轮复核补）：连续斜杠在守卫里是另一条路径，在 nginx（merge_slashes）眼里却是同一条。
    // 实测 //user/tokens 曾返回 200 且真的打到令牌铸造端点——必须与 %2F 同等对待。
    const dblSlash = await fetch(`${A.base}/api/cf/${ai}//user/tokens`, {
      method: 'POST', headers: aH, body: '{}',
    });
    check('F33 连续斜杠被拒（//user/tokens 不能绕过令牌管理阻断）',
      dblSlash.status === 400, String(dblSlash.status));
    const slashLeak = seen.slice(seenBeforeF1);
    check('F33 连续斜杠请求没有转发到上游 /user/tokens',
      !slashLeak.some((s) => s.method === 'POST' && s.path === '/user/tokens'),
      JSON.stringify(slashLeak.filter((s) => s.method === 'POST').map((s) => s.path)));
    check('F1 只拒绝结构性编码：%40 这类标识符仍会转发（404 而不是 400）',
      (await fetch(`${A.base}/api/cf/${ai}/accounts/${ACCOUNT_ID}/email/routing/addresses/ops%40example.com`,
        { headers: aH })).status === 404);
    const badKey = await fetch(`${A.base}/api/r2/${ai}/object?bucket=mybucket&key=${encodeURIComponent('a/../b')}`,
      { method: 'DELETE', headers: aH });
    check('F1 validObjectKey 拒绝恰为 .. 的路径段（不是拒绝含 .. 的普通文件名）', badKey.status === 400, String(badKey.status));
    const okKey = await fetch(`${A.base}/api/r2/${ai}/object?bucket=mybucket&key=${encodeURIComponent('release..notes.txt')}`,
      { method: 'DELETE', headers: aH });
    check('F1 对照：release..notes.txt 这类键名仍通过格式校验（错误来自未配 R2 凭据）',
      okKey.status !== 400 || !/对象键非法/.test(await okKey.text()));

    // N13：路径策略已抽为 server/path-policy.js 纯函数，下面直接跑其枚举单测
    // （与上面的端到端 F1/F33 互补：编码、连续斜杠、点段、写区域映射、令牌端点拦截逐项可定位）
    {
      const pol = runPolicyTests((line) => console.log(line));
      check('N13 path-policy 纯函数枚举单测全部通过', pol.fail === 0 && pol.pass >= 60,
        `pass=${pol.pass} fail=${pol.fail}`);
      // N16：alerts / logforward 共用的「POST + 有界响应」骨架（超限/超时/连接失败/正常）
      const pp = await runPinnedPostTests((line) => console.log(line));
      check('N16 pinned-post 公共出站骨架单测全部通过', pp.fail === 0 && pp.pass >= 11,
        `pass=${pp.pass} fail=${pp.fail}`);
      // N19：受限账号域名列表翻页编排（首页探 total_pages，余页有界并行）
      const zs = await runZoneScanTests((line) => console.log(line));
      check('N19 zone-scan 翻页编排单测全部通过', zs.fail === 0 && zs.pass >= 16,
        `pass=${zs.pass} fail=${zs.fail}`);
    }

    // ---------- F8：恢复明细只对管理员可见（先制造一次真实的 .bak 恢复） ----------
    const w1Viewer = `w1viewer${Date.now().toString(36)}`;
    await fetch(`${A.base}/api/users`, {
      method: 'POST', headers: aH,
      body: JSON.stringify({ username: w1Viewer, password: 'w1-viewer-pass1', role: 'viewer' }),
    });
    await settlePassword(A.base, aH, w1Viewer, 'w1-viewer-pass1');
    const usersFile = path.join(aDir, 'users.json');
    const usersRaw = fs.readFileSync(usersFile, 'utf8');
    fs.writeFileSync(`${usersFile}.bak`, usersRaw);
    fs.writeFileSync(usersFile, '{ 这不是合法 JSON');
    A.proc.kill(); // 同一数据目录只能有一个实例
    await new Promise((r) => setTimeout(r, 800));
    const A2 = await start(PORT + 401, aDir);
    const a2 = await login(A2.base);
    const a2H = JH(a2.token);
    check('F8 管理员仍能看到恢复明细（文件名 + 损坏副本）',
      Array.isArray(a2.recoveries) && a2.recoveries.some((r) => r.file === 'users.json' && /corrupt/.test(r.corrupt || '')),
      JSON.stringify(a2.recoveries));
    const v8 = await login(A2.base, w1Viewer, 'w1-viewer-pass1');
    check('F8 只读账号的登录响应不含任何内部文件名',
      typeof v8.recoveries === 'undefined' && !/\.json|corrupt/.test(JSON.stringify(v8)),
      JSON.stringify(v8).slice(0, 200));
    check('F8 只读账号只拿到 recovered 布尔', v8.recovered === true);

    // ---------- F6：deep=1 只对已鉴权管理员生效 ----------
    const anonDeep = await (await fetch(`${A2.base}/api/ready?deep=1`)).json();
    check('F6 匿名 deep=1 只读缓存（不再驱动落盘）', anonDeep.dataDir?.mode === 'cached', JSON.stringify(anonDeep.dataDir));
    const admDeep = await (await fetch(`${A2.base}/api/ready?deep=1`, { headers: a2H })).json();
    check('F6 管理员 deep=1 仍走真实探测', admDeep.dataDir?.mode === 'probe', JSON.stringify(admDeep.dataDir));

    // ---------- F10：首登强制改密 ----------
    const w1First = `w1first${Date.now().toString(36)}`;
    await fetch(`${A2.base}/api/users`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({ username: w1First, password: 'w1-init-pass-9', role: 'viewer' }),
    });
    const f1Login = await login(A2.base, w1First, 'w1-init-pass-9');
    const f1H = JH(f1Login.token);
    const f1Blocked = await fetch(`${A2.base}/api/cf/${ai}/zones`, { headers: f1H });
    const f1BlockedBody = await f1Blocked.json();
    check('F10 首登未改密：功能端点 409 且带 MUST_CHANGE_PASSWORD',
      f1Blocked.status === 409 && f1BlockedBody.code === 'MUST_CHANGE_PASSWORD',
      `${f1Blocked.status} ${JSON.stringify(f1BlockedBody)}`);
    check('F10 首登未改密：/me 仍可用', (await fetch(`${A2.base}/api/me`, { headers: f1H })).status === 200);
    const f1Pw = await fetch(`${A2.base}/api/password`, {
      method: 'POST', headers: f1H,
      body: JSON.stringify({ oldPassword: 'w1-init-pass-9', newPassword: 'w1-next-pass-9' }),
    });
    const f1PwBody = await f1Pw.json();
    check('F10 改密成功并换发新令牌', f1Pw.status === 200 && typeof f1PwBody.token === 'string', String(f1Pw.status));
    check('F10 改密后功能端点恢复 200',
      (await fetch(`${A2.base}/api/cf/${ai}/zones`, { headers: JH(f1PwBody.token) })).status === 200);

    // ---------- F16：角色更新不再忽略 editor ----------
    const w1Role = `w1role${Date.now().toString(36)}`;
    const w1RoleUser = (await (await fetch(`${A2.base}/api/users`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({ username: w1Role, password: 'w1-role-pass-9', role: 'viewer' }),
    })).json()).user;
    const roleUp = await fetch(`${A2.base}/api/users/${w1RoleUser.id}`, {
      method: 'PUT', headers: a2H, body: JSON.stringify({ role: 'editor' }),
    });
    const roleUpBody = await roleUp.json();
    check('F16 admin→editor 真正生效（不再 200 + 旧角色）',
      roleUp.status === 200 && roleUpBody.user?.role === 'editor', JSON.stringify(roleUpBody));
    const roleUsers = (await (await fetch(`${A2.base}/api/users`, { headers: a2H })).json()).users;
    check('F16 读回也是 editor', roleUsers.find((u) => u.id === w1RoleUser.id)?.role === 'editor');
    const roleAudit = await (await fetch(`${A2.base}/api/audit?action=user-update&limit=30`, { headers: a2H })).json();
    const roleRow = (roleAudit.entries || []).find((e) => e.target === w1Role);
    check('F16 user-update 审计记录的是新角色 editor', roleRow?.role === 'editor', JSON.stringify(roleRow));
    check('F16 非法角色显式 400（不再静默 200）',
      (await fetch(`${A2.base}/api/users/${w1RoleUser.id}`, {
        method: 'PUT', headers: a2H, body: JSON.stringify({ role: 'root' }),
      })).status === 400);

    // ---------- F13 / F4：受限账号的域名列表要真分页、且非 JSON 时 fail-closed ----------
    const zid = (i) => (i + 1).toString(16).padStart(32, '0'); // 与桩里的 120 个域名一一对应
    const pagedId = (await (await fetch(`${A2.base}/api/accounts`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({ name: '分页凭据', token: 'paged-token-abcdefghijklmnop' }),
    })).json()).account.id;
    const pv1 = `w1paged${Date.now().toString(36)}`;
    await fetch(`${A2.base}/api/users`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({
        username: pv1, password: 'w1-paged-pass1', role: 'viewer',
        accountIds: [pagedId], zoneMode: 'list', zoneIds: [zid(60)],
      }),
    });
    await settlePassword(A2.base, a2H, pv1, 'w1-paged-pass1');
    const pv1H = JH((await login(A2.base, pv1, 'w1-paged-pass1')).token);
    const pg1 = await (await fetch(`${A2.base}/api/cf/${pagedId}/zones?page=1&per_page=50`, { headers: pv1H })).json();
    check('F13 只授权第 61 个域名时第 1 页就能看到它（旧实现返回 0 条 + total_pages=1）',
      pg1.result?.length === 1 && pg1.result[0].id === zid(60), JSON.stringify((pg1.result || []).map((z) => z.id)));
    check('F13 分页元数据反映过滤后的真实总数（filtered=true / total_count=1）',
      pg1.result_info?.total_count === 1 && pg1.result_info?.filtered === true, JSON.stringify(pg1.result_info));

    const manyIds = Array.from({ length: 60 }, (_, i) => zid(i));
    const pv2 = `w1paged2${Date.now().toString(36)}`;
    await fetch(`${A2.base}/api/users`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({
        username: pv2, password: 'w1-paged-pass2', role: 'viewer',
        accountIds: [pagedId], zoneMode: 'list', zoneIds: manyIds,
      }),
    });
    await settlePassword(A2.base, a2H, pv2, 'w1-paged-pass2');
    const pv2H = JH((await login(A2.base, pv2, 'w1-paged-pass2')).token);
    const pgA = await (await fetch(`${A2.base}/api/cf/${pagedId}/zones?page=1&per_page=50`, { headers: pv2H })).json();
    check('F13 60 个授权域名 ⇒ total_pages=2、每页 50（旧实现 total_pages 恒为 1）',
      pgA.result_info?.total_count === 60 && pgA.result_info?.total_pages === 2 && pgA.result?.length === 50,
      JSON.stringify(pgA.result_info));
    const pgB = await (await fetch(`${A2.base}/api/cf/${pagedId}/zones?page=2&per_page=50`, { headers: pv2H })).json();
    check('F13 第 2 页能取到剩余 10 条（第 2 页起的域名不再"不存在"）',
      pgB.result?.length === 10 && pgB.result_info?.page === 2, JSON.stringify(pgB.result_info));

    const htmlId = (await (await fetch(`${A2.base}/api/accounts`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({ name: 'HTML 上游', token: 'html-zones-token-abcdefghij' }),
    })).json()).account.id;
    const hv = `w1html${Date.now().toString(36)}`;
    await fetch(`${A2.base}/api/users`, {
      method: 'POST', headers: a2H,
      body: JSON.stringify({
        username: hv, password: 'w1-html-pass-1', role: 'viewer',
        accountIds: [htmlId], zoneMode: 'list', zoneIds: [zid(0)],
      }),
    });
    await settlePassword(A2.base, a2H, hv, 'w1-html-pass-1');
    const hvH = JH((await login(A2.base, hv, 'w1-html-pass-1')).token);
    const f4 = await fetch(`${A2.base}/api/cf/${htmlId}/zones`, { headers: hvH });
    const f4Text = await f4.text();
    check('F4 上游非 JSON ⇒ 受限账号收到 502，且响应体不含任何域名/原始 HTML',
      f4.status === 502 && !/example\.com|<html/i.test(f4Text), `${f4.status} ${f4Text.slice(0, 120)}`);
  }
}
