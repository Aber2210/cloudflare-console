// scripts/smoke/sections/m16b-wave1-f2-f29.mjs — Wave 1 整改回归（下）：F2/F3/F32/F15/F14/F5/F7/F11/F12/F29
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { S } from '../harness.mjs';
import { makeWaveHelpers } from '../wave-helpers.mjs';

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
    // ---------- F2 / F3 / F32：XFF 取值方向、双维写限流、登录闸门 ----------
    const B = await start(PORT + 402, tmpDir('b'), {
      TRUST_PROXY: '1', WRITE_RATE_PER_MIN: '50', SCRYPT_N: '1024',
    });
    const bH = JH((await login(B.base)).token);
    const bCodes = [];
    for (let i = 0; i < 120; i++) {
      const r = await fetch(`${B.base}/api/w1-nonexistent`, {
        method: 'POST',
        headers: { ...bH, 'X-Forwarded-For': `198.51.100.${(i % 250) + 1}` },
        body: '{}',
      });
      bCodes.push(r.status);
    }
    const b429 = bCodes.filter((s) => s === 429).length;
    check('F2 每次换 XFF 连打 120 次写，仍会出现 429（用户维度桶兜底；旧实现 0 次）',
      b429 >= 1, `429=${b429} 其他=${bCodes.length - b429}`);

    const lock = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${B.base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${i + 1}, 10.0.0.7` },
        body: JSON.stringify({ username: 'tester', password: 'wrong-pass-1234' }),
      });
      lock.push({ status: r.status, ra: r.headers.get('retry-after') });
    }
    check('F2/F3 左侧 XFF 轮换、右侧真实 IP 固定 ⇒ 第 6 次仍锁定（429 + Retry-After）',
      lock[5].status === 429 && !!lock[5].ra, JSON.stringify(lock));

    const gCodes = [];
    let gRetryAfter = null;
    for (let i = 0; i < 100; i++) {
      const r = await fetch(`${B.base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${(i % 200) + 1}, 10.0.0.8` },
        body: JSON.stringify({ username: `ghost${i}`, password: 'wrong-pass-1234' }),
      });
      gCodes.push(r.status);
      if (r.status === 429) gRetryAfter = r.headers.get('retry-after');
    }
    check('F3 全局闸门仍拦"失败"（同网段 100 次后出现 429 + Retry-After）',
      gCodes.includes(429) && !!gRetryAfter,
      `401=${gCodes.filter((s) => s === 401).length} 429=${gCodes.filter((s) => s === 429).length}`);
    const adminAfter = await fetch(`${B.base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9, 10.0.0.8' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    });
    check('F3 100 次失败之后，正确口令登录仍是 200（旧实现会把所有人一起锁死）',
      adminAfter.status === 200, String(adminAfter.status));

    // ---------- F15：并发评估必须 409，不能伪装成"0 条规则" ----------
    const C = await start(PORT + 403, tmpDir('c'));
    const cH = JH((await login(C.base)).token);
    const slowAcc = (await (await fetch(`${C.base}/api/accounts`, {
      method: 'POST', headers: cH,
      body: JSON.stringify({ name: '慢查询', token: 'slow-alert-token-abcdefghij' }),
    })).json()).account;
    const slowRule = await fetch(`${C.base}/api/alerts`, {
      method: 'POST', headers: cH,
      body: JSON.stringify({
        name: '并发评估', type: 'traffic_spike', threshold: 1.5,
        webhookUrl: `http://127.0.0.1:${WEBHOOK_PORT}/w1`, accountIds: [slowAcc.id],
      }),
    });
    check('F15 准备一条会走慢 GraphQL 的规则', slowRule.status === 200, String(slowRule.status));
    const runsBefore = (await (await fetch(`${C.base}/api/audit?action=alert-run&limit=5`, { headers: cH })).json()).matched;
    const runs = await Promise.all([
      fetch(`${C.base}/api/alerts/run`, { method: 'POST', headers: cH }),
      (async () => {
        await new Promise((r) => setTimeout(r, 150));
        return fetch(`${C.base}/api/alerts/run`, { method: 'POST', headers: cH });
      })(),
    ]);
    const runStatus = runs.map((r) => r.status).sort();
    const busyRes = runs.find((r) => r.status === 409);
    const busyBody = busyRes ? await busyRes.json() : {};
    check('F15 并发两次 /alerts/run：一次 200、一次 409（不再 200 + 空结果）',
      runStatus[0] === 200 && runStatus[1] === 409, JSON.stringify(runStatus));
    check('F15 409 的 body 说明上一轮仍在进行', /仍在进行/.test(busyBody.error || ''), JSON.stringify(busyBody));
    const runsAfter = (await (await fetch(`${C.base}/api/audit?action=alert-run&limit=5`, { headers: cH })).json()).matched;
    check('F15 忙碌分支不写 alert-run 审计（本轮只应多 1 条）', runsAfter - runsBefore === 1, `${runsBefore} → ${runsAfter}`);

    // ---------- F14：KV 导出不能把上游错误体写成值 ----------
    const kvStub = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://kvstub');
      const sendJson = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/client/v4/user/tokens/verify') return sendJson(200, { success: true, result: { status: 'active' } });
      if (u.pathname === '/client/v4/accounts') return sendJson(200, { success: true, result: [{ id: ACCOUNT_ID, name: 'kv' }] });
      if (u.pathname === '/client/v4/user') return sendJson(200, { success: true, result: { email: 'kv@example.com' } });
      if (u.pathname === '/client/v4/zones') return sendJson(200, { success: true, result: [], result_info: { page: 1, per_page: 50, total_pages: 0, total_count: 0 } });
      if (/\/storage\/kv\/namespaces\/nsfail\/keys$/.test(u.pathname)) {
        return sendJson(200, { success: true, result: [{ name: 'k1' }, { name: 'k2' }], result_info: { cursor: null } });
      }
      if (/\/storage\/kv\/namespaces\/nsfail\/values\/k1$/.test(u.pathname)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('value-of-k1');
      }
      if (/\/storage\/kv\/namespaces\/nsfail\/values\/k2$/.test(u.pathname)) {
        return sendJson(500, { success: false, errors: [{ code: 1000, message: 'boom' }] });
      }
      return sendJson(404, { success: false, errors: [{ code: 1049, message: 'not found' }] });
    });
    await new Promise((r) => kvStub.listen(PORT + 404, '127.0.0.1', r));
    const D = await start(PORT + 405, tmpDir('d'), { CF_API_PORT: String(PORT + 404) });
    const dH = JH((await login(D.base)).token);
    const dAcc = (await (await fetch(`${D.base}/api/accounts`, {
      method: 'POST', headers: dH,
      body: JSON.stringify({ name: 'KV 故障', token: 'kv-fail-token-abcdefghijkl' }),
    })).json()).account;
    let kvText = '';
    let kvThrew = false;
    try {
      const r = await fetch(`${D.base}/api/kv/${dAcc.id}/nsfail/export`, { headers: dH });
      kvText = await r.text();
    } catch { kvThrew = true; }
    check('F14 上游 500 时导出被中断（错误体没有被当成值写进文件）',
      kvThrew || !/"success":false/.test(kvText), kvText.slice(0, 160));
    check('F14 已写出的部分不含失败 key 的记录', !kvText.includes('"k2"'));
    const kvAudit = await (await fetch(`${D.base}/api/audit?action=kv-export&limit=5`, { headers: dH })).json();
    const kvRow = (kvAudit.entries || [])[0] || {};
    check('F14 审计 ok=false 并写明失败条数（不再把失败记成成功）',
      kvRow.ok === false && /失败 1 条/.test(kvRow.value || ''), JSON.stringify(kvRow));
    await new Promise((r) => kvStub.close(r));

    // ---------- F5 / F7：Host 校验、PUBLIC_ORIGIN、非法百分号编码 ----------
    const rawReq = (port, pathStr, headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: pathStr, headers }, (res) => {
        res.resume();
        resolve({ status: res.statusCode, headers: res.headers });
      });
      req.on('error', reject);
      req.end();
    });
    await start(PORT + 406, tmpDir('e'), { REQUIRE_TLS: '1' });
    const evilHost = await rawReq(PORT + 406, '/api/health', { Host: 'attacker.example/phish', 'X-Forwarded-Proto': 'http' });
    check('F5 非法 Host 不再被拼进 Location（421，或 Location 不含 attacker）',
      evilHost.status === 421 || !String(evilHost.headers.location || '').includes('attacker.example'),
      `${evilHost.status} ${evilHost.headers.location}`);
    const goodHost = await rawReq(PORT + 406, '/api/health', { Host: 'console.example.com', 'X-Forwarded-Proto': 'http' });
    check('F5 合法 Host 仍 308 到同源 https',
      goodHost.status === 308 && goodHost.headers.location === 'https://console.example.com/api/health',
      `${goodHost.status} ${goodHost.headers.location}`);
    const badEnc = await rawReq(PORT + 406, '/%c0%ae%c0%ae/server/index.js', { Host: 'console.example.com' });
    check('F7 静态路径非法百分号编码 → 400（旧实现 500）', badEnc.status === 400, String(badEnc.status));
    await start(PORT + 407, tmpDir('e2'), { REQUIRE_TLS: '1', PUBLIC_ORIGIN: 'https://cf.example.com' });
    const viaOrigin = await rawReq(PORT + 407, '/api/health', { Host: 'attacker.example', 'X-Forwarded-Proto': 'http' });
    check('F5 配了 PUBLIC_ORIGIN 时 308 只用它（Host 完全不起作用）',
      viaOrigin.status === 308 && viaOrigin.headers.location === 'https://cf.example.com/api/health',
      `${viaOrigin.status} ${viaOrigin.headers.location}`);

    // ---------- F11：跨文件事务写，故障注入必须回滚 ----------
    const f11 = runNode(`
      const fs = require('node:fs');
      const path = require('node:path');
      const store = require(process.env.STORE_PATH);
      store.loadConfig();
      const acc = store.addAccount({ name: 'f11', token: 'tok-f11-abcdefghijklmnop', cfAccountId: 'a'.repeat(32) });
      const cfgFile = path.join(process.env.DATA_DIR, 'config.json');
      const enc0 = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).encKey;
      const tok0 = store.getAccountToken(acc.id);
      const snap = store.snapshotState('w1');
      const out = { snapOk0: fs.existsSync(path.join(snap.dir, 'config.json')) };
      const mkState = () => { const s = store.dumpState(); s.config.encKey = 'f'.repeat(64); return s; };
      const realWrite = fs.writeFileSync;
      let n = 0;
      fs.writeFileSync = function (...a) {
        n += 1;
        if (n === 3) { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; }
        return realWrite.apply(fs, a);
      };
      try { store.replaceState(mkState()); } catch (e) { out.e1 = e.message; out.s1 = e.status; }
      fs.writeFileSync = realWrite;
      const realRename = fs.renameSync;
      let m = 0;
      fs.renameSync = function (...a) {
        m += 1;
        if (m === 3) { const e = new Error('EACCES: rename denied'); e.code = 'EACCES'; throw e; }
        return realRename.apply(fs, a);
      };
      try { store.replaceState(mkState()); } catch (e) { out.e2 = e.message; out.s2 = e.status; }
      fs.renameSync = realRename;
      const enc1 = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).encKey;
      store.reloadState();
      let tok1 = null;
      try { tok1 = store.getAccountToken(acc.id); } catch (e) { tok1 = 'ERR:' + e.message; }
      out.encSame = enc1 === enc0;
      out.tokSame = tok1 === tok0;
      out.snapOk = fs.existsSync(path.join(snap.dir, 'accounts.json'));
      console.log('RESULT ' + JSON.stringify(out));
    `, { DATA_DIR: tmpDir('f11'), STORE_PATH: path.join(ROOT, 'server/store.js'), SCRYPT_N: '1024' });
    check('F11 第 3 次写盘失败（ENOSPC）：磁盘 encKey 与恢复前一致', f11.encSame === true, JSON.stringify(f11).slice(0, 300));
    check('F11 第 3 次写盘失败：重新加载后原 Token 仍能解开（不再"新密钥 + 旧密文"）',
      f11.tokSame === true, JSON.stringify(f11).slice(0, 300));
    check('F11 错误明确写"已回滚到操作前状态"且状态码 500',
      f11.s1 === 500 && /已回滚/.test(f11.e1 || ''), JSON.stringify({ e1: f11.e1, s1: f11.s1 }));
    check('F11 rename 中途失败也回滚（encKey 不变、状态码 500）',
      f11.s2 === 500 && f11.encSame === true, JSON.stringify({ e2: f11.e2, s2: f11.s2 }));
    check('F11 恢复前的 pre-restore-* 快照仍在', f11.snapOk === true);

    // ---------- F12：三处手写 HTTP 客户端在响应体超限时必须 settle ----------
    const f12a = runNode(`
      const http = require('node:http');
      const alerts = require(process.env.MOD_PATH);
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('x'.repeat(200 * 1024));
      });
      server.listen(0, '127.0.0.1', async () => {
        const port = server.address().port;
        const t0 = Date.now();
        const r = await alerts.deliver(
          { id: 'r1', name: 'n', type: 'cert_expiry', webhookUrl: 'http://127.0.0.1:' + port + '/hook' },
          { event: 'alert', deliveryId: 'd1' }
        );
        console.log('RESULT ' + JSON.stringify({ ok: r.ok, error: r.error, ms: Date.now() - t0 }));
        server.close();
        process.exit(0);
      });
    `, {
      DATA_DIR: tmpDir('f12a'), MOD_PATH: path.join(ROOT, 'server/alerts.js'),
      ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1', SCRYPT_N: '1024',
    });
    // b05 / N-11：阈值从 1000ms 放宽到 3000ms。实测（同机 5 连测）拒绝耗时 29/31/36/46/482ms，
    // 冷启动 + 机器负载时出现过 1123ms——1s 是紧到会被环境决定的值。
    // 要抓的缺陷是"旧实现永不 settle"（子进程自身超时才收场），3s 仍差一个数量级，不会漏。
    check('F12 Webhook 回 200KB：主动失败而不挂住（旧实现永不 settle）',
      f12a.ok === false && f12a.ms < 3000 && /超过限制/.test(f12a.error || ''), JSON.stringify(f12a));

    const f12b = runNode(`
      const http = require('node:http');
      const webdav = require(process.env.MOD_PATH);
      const server = http.createServer((req, res) => {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end('<x>' + 'y'.repeat(3 * 1024 * 1024) + '</x>');
      });
      server.listen(0, '127.0.0.1', async () => {
        const port = server.address().port;
        const t0 = Date.now();
        let out;
        try {
          await webdav.listCollection('http://127.0.0.1:' + port + '/dav/', {});
          out = { ok: true, ms: Date.now() - t0 };
        } catch (e) {
          out = { ok: false, error: e.message, status: e.status, ms: Date.now() - t0 };
        }
        console.log('RESULT ' + JSON.stringify(out));
        server.close();
        process.exit(0);
      });
    `, { DATA_DIR: tmpDir('f12b'), MOD_PATH: path.join(ROOT, 'server/webdav.js') });
    check('F12 WebDAV 目录回 3MB：1 秒内失败（阈值是 2MB，故用 3MB 触发同一条路径）',
      f12b.ok === false && f12b.ms < 1000 && /超过 2MB/.test(f12b.error || ''), JSON.stringify(f12b));

    const lfPort = PORT + 408;
    const f12c = runNode(`
      const http = require('node:http');
      const port = Number(process.env.LF_PORT);
      let calls = 0;
      const server = http.createServer((req, res) => {
        calls += 1;
        if (calls === 1) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('y'.repeat(200 * 1024));
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('ok');
        }
      });
      server.listen(port, '127.0.0.1', () => {
        const lf = require(process.env.MOD_PATH);
        const out = {};
        lf.emit('audit', { hello: 'w1' });
        setTimeout(() => {
          const a = lf.info();
          out.earlyFailed = a.failed;
          out.earlyError = a.lastError;
        }, 400);
        setTimeout(() => {
          const b = lf.info();
          out.sent = b.sent;
          out.failed = b.failed;
          out.queued = b.queued;
          out.lastError = b.lastError;
          out.calls = calls;
          console.log('RESULT ' + JSON.stringify(out));
          server.close();
          process.exit(0);
        }, 3200);
      });
    `, {
      DATA_DIR: tmpDir('f12c'), MOD_PATH: path.join(ROOT, 'server/logforward.js'),
      LF_PORT: String(lfPort),
      LOG_FORWARD_URL: `http://127.0.0.1:${lfPort}/ingest`,
      ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1',
    });
    check('F12 日志外发 200KB：失败在 1 秒内被记下（lastError 非空）',
      f12c.earlyFailed >= 1 && /超过限制/.test(f12c.earlyError || ''), JSON.stringify(f12c));
    check('F12 日志外发互斥锁已释放：第二轮请求成功发出（sent=1）',
      f12c.sent === 1 && f12c.queued === 0, JSON.stringify(f12c));

    // ---------- F29：证书读取失败必须变成 error，而不是"未命中" ----------
    const F = await start(PORT + 409, tmpDir('f'), { CF_API_PORT: String(PORT + 410) });
    const sslStub = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://sslstub');
      const sendJson = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/client/v4/user/tokens/verify') return sendJson(200, { success: true, result: { status: 'active' } });
      if (u.pathname === '/client/v4/accounts') return sendJson(200, { success: true, result: [{ id: ACCOUNT_ID, name: 'ssl' }] });
      if (u.pathname === '/client/v4/user') return sendJson(200, { success: true, result: { email: 'ssl@example.com' } });
      if (u.pathname === '/client/v4/zones') {
        return sendJson(200, {
          success: true,
          result: [{ id: 'c'.repeat(32), name: 'ssl.example.com', status: 'active', plan: { name: 'Free' } }],
          result_info: { page: 1, per_page: 50, total_pages: 1, total_count: 1 },
        });
      }
      if (/\/ssl\/certificate_packs$/.test(u.pathname)) {
        return sendJson(403, { success: false, errors: [{ code: 9109, message: 'Unauthorized' }] });
      }
      return sendJson(404, { success: false, errors: [{ code: 1049, message: 'not found' }] });
    });
    await new Promise((r) => sslStub.listen(PORT + 410, '127.0.0.1', r));
    const fH = JH((await login(F.base)).token);
    await fetch(`${F.base}/api/accounts`, {
      method: 'POST', headers: fH,
      body: JSON.stringify({ name: 'SSL 403', token: 'ssl-403-token-abcdefghijkl' }),
    });
    const certRule = (await (await fetch(`${F.base}/api/alerts`, {
      method: 'POST', headers: fH,
      body: JSON.stringify({
        name: '证书读取失败', type: 'cert_expiry', threshold: 30,
        webhookUrl: `http://127.0.0.1:${WEBHOOK_PORT}/w1`,
      }),
    })).json()).rule;
    const certEval = (await (await fetch(`${F.base}/api/alerts/${certRule.id}/test`, {
      method: 'POST', headers: fH,
    })).json()).evaluated?.[0] || {};
    check('F29 SSL 包读取 403 ⇒ 规则状态是 error 而不是 no-items（假阴性）',
      certEval.status === 'error' && (certEval.errors || []).some((x) => /证书/.test(x)),
      JSON.stringify(certEval).slice(0, 240));
    await new Promise((r) => sslStub.close(r));
  }
}
