// scripts/smoke/sections/m17-wave2.mjs — 第 2 轮整改回归（R2-4/5/6/7/8/9/10/11）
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

  console.log('\n== 56. 第 2 轮整改回归（R2-4/5/6/7/8/9/10/11） ==');
  {
    const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `cf-r2-${tag}-`));
    const JH2 = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });
    const start2 = async (port, dir, env = {}) => {
      const proc = startServer({ PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', ...env });
      extraServers.push(proc);
      const base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 300; i++) {
        try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      return { base, proc };
    };
    const login2 = async (base, username = 'tester', password = 'str0ng-pass-9', extra = {}) => (
      await (await fetch(`${base}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify({ username, password }),
      })).json()
    );
    const runNode = (code, env = {}) => {
      const r = spawnSync(process.execPath, ['-e', code], {
        env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000,
      });
      const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT ')) || '';
      try { return JSON.parse(line.slice(7)); } catch {
        return { parseError: `${r.stdout}\n--- stderr ---\n${r.stderr}`.slice(-1500) };
      }
    };

    // ---------- R2-6：回滚**自身**失败时，文案不能再说"已回滚到操作前状态" ----------
    const f26 = runNode(`
      const fs = require('node:fs');
      const path = require('node:path');
      const store = require(process.env.STORE_PATH);
      store.loadConfig();
      const acc = store.addAccount({ name: 'r26', token: 'tok-r26-abcdefghijklmnop', cfAccountId: 'a'.repeat(32) });
      // 造一份"操作前快照"目录：回滚失败时必须把它指名道姓地说出来
      fs.mkdirSync(path.join(process.env.DATA_DIR, 'pre-restore-20260101010101'), { recursive: true });
      const mkState = () => { const s = store.dumpState(); s.config.encKey = 'e'.repeat(64); return s; };
      const realRename = fs.renameSync;
      let n = 0;
      // 第 3 次 rename 起全部失败：既能制造"换了部分文件"，也能让回滚的 rename 一起失败
      fs.renameSync = function (...a) {
        n += 1;
        if (n >= 3) { const e = new Error('EACCES: injected rename'); e.code = 'EACCES'; throw e; }
        return realRename.apply(fs, a);
      };
      const out = { tok0: !!store.getAccountToken(acc.id) };
      try { store.replaceState(mkState()); } catch (e) {
        out.msg = e.message; out.status = e.status; out.rb = e.rollbackFailed;
      }
      fs.renameSync = realRename;
      console.log('RESULT ' + JSON.stringify(out));
    `, { DATA_DIR: tmpDir('f26'), STORE_PATH: path.join(ROOT, 'server/store.js'), SCRYPT_N: '1024' });
    check('R2-6 回滚失败时响应体不含"已回滚到操作前状态"（诚信：不能先给一个错误结论）',
      !!f26.msg && !/已回滚到操作前状态/.test(f26.msg), JSON.stringify(f26).slice(0, 300));
    check('R2-6 回滚失败时说明"混合状态"并指名 pre-restore-<tag> 快照',
      /混合状态/.test(f26.msg || '') && /pre-restore-20260101010101/.test(f26.msg || '')
        && f26.status === 500 && f26.rb >= 1,
      JSON.stringify({ msg: f26.msg, rb: f26.rb }).slice(0, 320));

    // ---------- R2-7：第 1 个 tmp 写失败不能残留临时文件 ----------
    const f27 = runNode(`
      const fs = require('node:fs');
      const store = require(process.env.STORE_PATH);
      store.loadConfig();
      store.addAccount({ name: 'r27', token: 'tok-r27-abcdefghijklmnop', cfAccountId: 'a'.repeat(32) });
      // 先取状态再装桩：dumpState() 第一次调用会顺带做一次"管理员迁移"写盘，
      // 那次写不属于事务路径，若被计入就会把"第 1 个 tmp 失败"打在错误的位置上。
      const snap = store.dumpState();
      snap.config.encKey = 'd'.repeat(64);
      const realWrite = fs.writeFileSync;
      let n = 0;
      const out = {};
      fs.writeFileSync = function (...a) {
        n += 1;
        if (n === 1) { const e = new Error('ENOSPC: no space left'); e.code = 'ENOSPC'; throw e; }
        return realWrite.apply(fs, a);
      };
      try { store.replaceState(snap); } catch (e) { out.msg = e.message; }
      fs.writeFileSync = realWrite;
      out.left = fs.readdirSync(process.env.DATA_DIR).filter((x) => /^\\..*\\.tmp$/.test(x));
      console.log('RESULT ' + JSON.stringify(out));
    `, { DATA_DIR: tmpDir('f27'), STORE_PATH: path.join(ROOT, 'server/store.js'), SCRYPT_N: '1024' });
    check('R2-7 第 1 个 tmp 写失败后数据目录无 .tmp 残留',
      Array.isArray(f27.left) && f27.left.length === 0, JSON.stringify(f27).slice(0, 300));

    // ---------- R2-8：.bak 同步失败必须留日志（但仍算成功） ----------
    const f28 = runNode(`
      const fs = require('node:fs');
      const store = require(process.env.STORE_PATH);
      store.loadConfig();
      store.addAccount({ name: 'r28', token: 'tok-r28-abcdefghijklmnop', cfAccountId: 'a'.repeat(32) });
      const mkState = () => { const s = store.dumpState(); s.config.encKey = 'c'.repeat(64); return s; };
      const realCopy = fs.copyFileSync;
      const logs = [];
      const realErr = console.error;
      console.error = function (...a) { logs.push(a.map(String).join(' ')); };
      fs.copyFileSync = function () { const e = new Error('ENOSPC: injected copy'); e.code = 'ENOSPC'; throw e; };
      const out = { threw: null };
      try { store.replaceState(mkState()); } catch (e) { out.threw = e.message; }
      fs.copyFileSync = realCopy;
      console.error = realErr;
      out.logs = logs.filter((l) => /\\.bak/.test(l)).slice(0, 2);
      console.log('RESULT ' + JSON.stringify(out));
    `, { DATA_DIR: tmpDir('f28'), STORE_PATH: path.join(ROOT, 'server/store.js'), SCRYPT_N: '1024' });
    check('R2-8 .bak 拷贝失败不 throw（主流程已成功），但 stderr 有一条带文件名的日志',
      f28.threw === null && (f28.logs || []).length > 0 && /json\.bak/.test((f28.logs || [])[0] || ''),
      JSON.stringify(f28).slice(0, 320));

    // ---------- R2-9：登录限流的"纯用户维度"（换 XFF 也甩不掉） ----------
    const S9 = await start2(PORT + 500, tmpDir('r29'), { TRUST_PROXY: '1', SCRYPT_N: '1024' });
    const codes9 = [];
    let last429 = null;
    for (let i = 0; i < 21; i++) {
      const r = await fetch(`${S9.base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.${i}.7` },
        body: JSON.stringify({ username: 'tester', password: 'definitely-wrong-1' }),
      });
      codes9.push(r.status);
      if (i === 20) {
        last429 = { retry: r.headers.get('retry-after'), body: await r.json() };
      } else { try { await r.text(); } catch { /* ignore */ } }
    }
    check('R2-9 每次换 XFF（不追加真实 IP）时，同一用户名第 21 次失败 429',
      codes9.slice(0, 20).every((s) => s === 401) && codes9[20] === 429,
      JSON.stringify(codes9));
    check('R2-9 用户维度 429 带 Retry-After，且文案点明"换 IP 不会解除"',
      Number(last429 && last429.retry) > 0 && /换 IP/.test((last429 && last429.body.error) || ''),
      JSON.stringify(last429));
    const okAfterLock = await fetch(`${S9.base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.90.7' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    });
    check('R2-9 阈值只作用于失败响应：维度超限后正确口令仍能登录（不会锁死账号）',
      okAfterLock.status === 200, String(okAfterLock.status));
    const afterOk = await fetch(`${S9.base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.91.7' },
      body: JSON.stringify({ username: 'tester', password: 'definitely-wrong-1' }),
    });
    check('R2-9 成功登录清空用户维度：紧接着的失败重新从 401 开始',
      afterOk.status === 401, String(afterOk.status));

    // ---------- R2-10：受限 /zones 的 30 秒缓存（含规范化 query） ----------
    const Z10 = await start2(PORT + 501, tmpDir('r210'), { WRITE_RATE_PER_MIN: '100000' });
    const z10H = JH2((await login2(Z10.base)).token);
    const zid10 = (i) => (i + 1).toString(16).padStart(32, '0');
    const pagedAcc = (await (await fetch(`${Z10.base}/api/accounts`, {
      method: 'POST', headers: z10H,
      body: JSON.stringify({ name: '分页凭据 R2', token: 'paged-token-abcdefghijklmnop' }),
    })).json()).account;
    const z10Viewer = `r210v${Date.now().toString(36)}`;
    await fetch(`${Z10.base}/api/users`, {
      method: 'POST', headers: z10H,
      body: JSON.stringify({
        username: z10Viewer, password: 'r210-viewer-pass1', role: 'viewer',
        accountIds: [pagedAcc.id], zoneMode: 'list', zoneIds: [zid10(60)],
      }),
    });
    await settlePassword(Z10.base, z10H, z10Viewer, 'r210-viewer-pass1');
    const z10VH = JH2((await login2(Z10.base, z10Viewer, 'r210-viewer-pass1')).token);

    const seenBefore10 = seen.length;
    const qs = [];
    for (let i = 0; i < 20; i++) {
      // 交替 page=1 / page=02：02 与 2 是同一个请求，必须命中同一格缓存
      qs.push(i % 2 === 0 ? 'page=1&per_page=50' : 'page=02&per_page=050');
    }
    let page2Info = null;
    for (const q of qs) {
      const r = await (await fetch(`${Z10.base}/api/cf/${pagedAcc.id}/zones?${q}`, { headers: z10VH })).json();
      if (q.startsWith('page=02')) page2Info = page2Info || r.result_info;
    }
    const up10 = seen.slice(seenBefore10)
      .filter((s) => s.path === '/client/v4/zones' && String(s.headers.authorization || '').includes('paged-token'))
      .length;
    check('R2-10 同一 viewer 60 秒内 20 次 GET /zones ⇒ 上游调用 ≤ 25 次（旧实现 60 次）',
      up10 <= 25 && up10 >= 1, `upstream=${up10} keys=${qs.length}`);
    check('R2-10 规范化后的 query 进缓存键：page=02 仍按第 2 页返回（没有被折叠成第 1 页）',
      page2Info && page2Info.page === 2, JSON.stringify(page2Info));

    // 360 个域名 + 授权第 301 个：扫描被 250 截断时必须如实标注（而不是"没有域名"）
    const cappedAcc = (await (await fetch(`${Z10.base}/api/accounts`, {
      method: 'POST', headers: z10H,
      body: JSON.stringify({ name: '360 域名', token: 'capped-token-abcdefghijklmnop' }),
    })).json()).account;
    const z10CapUser = `r210c${Date.now().toString(36)}`;
    await fetch(`${Z10.base}/api/users`, {
      method: 'POST', headers: z10H,
      body: JSON.stringify({
        username: z10CapUser, password: 'r210-capped-pass1', role: 'viewer',
        accountIds: [cappedAcc.id], zoneMode: 'list', zoneIds: [zid10(300)],
      }),
    });
    await settlePassword(Z10.base, z10H, z10CapUser, 'r210-capped-pass1');
    const z10CH = JH2((await login2(Z10.base, z10CapUser, 'r210-capped-pass1')).token);
    const capRes = await (await fetch(`${Z10.base}/api/cf/${cappedAcc.id}/zones`, { headers: z10CH })).json();
    check('R2-10 360 域名且只授权第 301 个 ⇒ result_info.scan_capped=true（不假装"该账户没有域名"）',
      capRes.result_info && capRes.result_info.scan_capped === true
        && (capRes.result || []).length === 0 && capRes.result_info.total_count === 0,
      JSON.stringify(capRes.result_info));

    // ---------- R2-5：租约带所有者令牌 + 单调时钟 ----------
    const hookPort = PORT + 521;
    const leaseStub = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://lease');
      const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/client/v4/user/tokens/verify') return send(200, { success: true, result: { status: 'active' } });
      if (u.pathname === '/client/v4/accounts') return send(200, { success: true, result: [{ id: ACCOUNT_ID, name: 'lease' }] });
      if (u.pathname === '/client/v4/user') return send(200, { success: true, result: { email: 'lease@example.com' } });
      if (u.pathname === '/client/v4/zones') {
        return send(200, {
          success: true,
          result: [{ id: 'c'.repeat(32), name: 'lease.example.com', status: 'active', plan: { name: 'Free' } }],
          result_info: { page: 1, per_page: 50, total_pages: 1, total_count: 1 },
        });
      }
      if (/\/ssl\/certificate_packs$/.test(u.pathname)) {
        return send(200, {
          success: true,
          result: [{
            certificates: [{ expires_on: new Date(Date.now() + 3 * 86400000).toISOString() }],
          }],
        });
      }
      return send(404, { success: false, errors: [{ code: 1049, message: 'not found' }] });
    });
    await new Promise((r) => leaseStub.listen(PORT + 520, '127.0.0.1', r));
    const f25 = runNode(`
      const http = require('node:http');
      // 可控单调时钟：模块内每次判定都重新读 process.hrtime.bigint()，因此这里替换后即时生效
      const realBig = process.hrtime.bigint.bind(process.hrtime);
      let monoOffset = 0n;
      process.hrtime.bigint = () => realBig() + monoOffset;
      // 可控墙钟：用来证明租约判定**不看** Date.now()
      const realNow = Date.now;
      let wallOffset = 0;
      Date.now = () => realNow() + wallOffset;

      const store = require(process.env.STORE_PATH);
      store.loadConfig();
      const acc = store.addAccount({ name: 'r25', token: 'tok-r25-abcdefghijklmnop', cfAccountId: 'a'.repeat(32) });
      store.setVerified(acc.id, true);
      store.addAlert({ name: 'r25', type: 'cert_expiry', threshold: 30, webhookUrl: process.env.HOOK_URL });

      const alerts = require(process.env.ALERTS_PATH);
      let inflight = 0; let maxInflight = 0;
      const hook = http.createServer((req, res) => {
        inflight += 1; if (inflight > maxInflight) maxInflight = inflight;
        setTimeout(() => {
          inflight -= 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }, 800);
      });
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      hook.listen(Number(process.env.HOOK_PORT), '127.0.0.1', async () => {
        const out = {};
        try {
          // 场景 1：A 运行中，单调时钟前跳 31 分钟 → B 接管；A 结束后不得清掉 B 的锁
          const pA = alerts.runOnce();
          await sleep(200);
          out.runningA = alerts.engineInfo().running;
          monoOffset += 31n * 60n * 1000000000n;
          const pB = alerts.runOnce();
          await pA;                                   // A 结束的那一刻立刻观察
          out.afterA = alerts.engineInfo().running;    // 期望 true（B 仍持有）
          const third = await alerts.runOnce();        // 期望 busy
          out.thirdBusy = third.busy === true;
          await pB;
          out.afterAll = alerts.engineInfo().running;  // 期望 false
          out.maxInflight1 = maxInflight;

          // 场景 2：墙钟回拨 1 小时，租约仍按单调时钟判 stale（旧实现会永远 busy）
          wallOffset = -3600 * 1000;
          const pC = alerts.runOnce();
          await sleep(200);
          monoOffset += 31n * 60n * 1000000000n;
          const d = await alerts.runOnce();            // 期望接管（busy=false）
          out.rollbackTakeover = d.busy === false;
          await pC;
        } catch (e) {
          out.error = e.message;
        }
        out.maxInflight = maxInflight;
        console.log('RESULT ' + JSON.stringify(out));
        hook.close();
        process.exit(0);
      });
    `, {
      DATA_DIR: tmpDir('f25'), STORE_PATH: path.join(ROOT, 'server/store.js'),
      ALERTS_PATH: path.join(ROOT, 'server/alerts.js'), SCRYPT_N: '1024',
      CF_API_HOST: '127.0.0.1', CF_API_PORT: String(PORT + 520), CF_API_PROTO: 'http',
      ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1', ALERT_RETRY_MAX: '0',
      HOOK_PORT: String(hookPort), HOOK_URL: `http://127.0.0.1:${hookPort}/hook`,
    });
    await new Promise((r) => leaseStub.close(r));
    check('R2-5 被接管的旧任务结束后不得清锁：A 结束瞬间 engineInfo().running 仍为 true',
      f25.afterA === true, JSON.stringify(f25).slice(0, 300));
    check('R2-5 接管后第三次 runOnce 返回 busy（并发峰值不会被放开）',
      f25.thirdBusy === true && f25.afterAll === false, JSON.stringify(f25).slice(0, 300));
    check('R2-5 租约走单调时钟：墙钟回拨 1 小时后仍能判 stale 并接管（旧实现永远 busy）',
      f25.rollbackTakeover === true, JSON.stringify(f25).slice(0, 300));

    // ---------- R2-11：KV 导出的背压等待不能泄漏监听器 ----------
    const kvSlow = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://kvslow');
      const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/client/v4/user/tokens/verify') return send(200, { success: true, result: { status: 'active' } });
      if (u.pathname === '/client/v4/accounts') return send(200, { success: true, result: [{ id: ACCOUNT_ID, name: 'kvslow' }] });
      if (u.pathname === '/client/v4/user') return send(200, { success: true, result: { email: 'kvslow@example.com' } });
      if (/\/storage\/kv\/namespaces\/nslow\/keys$/.test(u.pathname)) {
        return send(200, {
          success: true,
          result: Array.from({ length: 40 }, (_, i) => ({ name: `k${i}` })),
          result_info: { cursor: null },
        });
      }
      if (/\/storage\/kv\/namespaces\/nslow\/values\/k\d+$/.test(u.pathname)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('v'.repeat(200 * 1024));
      }
      return send(404, { success: false, errors: [{ code: 1049, message: 'not found' }] });
    });
    await new Promise((r) => kvSlow.listen(PORT + 522, '127.0.0.1', r));
    const kvDir = tmpDir('kvsl');
    const kvSrv = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
      env: { ...ENV, PORT: String(PORT + 523), DATA_DIR: kvDir, CF_API_PORT: String(PORT + 522), WRITE_RATE_PER_MIN: '100000' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    extraServers.push(kvSrv);
    const kvErr = [];
    kvSrv.stderr.on('data', (d) => kvErr.push(String(d)));
    kvSrv.stdout.on('data', (d) => { if (/Warning/.test(String(d))) kvErr.push(String(d)); });
    const kvBase = `http://127.0.0.1:${PORT + 523}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${kvBase}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const kvH = JH2((await login2(kvBase)).token);
    const kvAcc = (await (await fetch(`${kvBase}/api/accounts`, {
      method: 'POST', headers: kvH,
      body: JSON.stringify({ name: 'KV 慢客户端', token: 'kvslow-token-abcdefghijklmnop' }),
    })).json()).account;
    const slowGet = (url, headers) => new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers }, (rs) => {
        let bytes = 0;
        rs.on('data', (c) => {
          bytes += c.length;
          rs.pause();
          setTimeout(() => rs.resume(), 12);
        });
        rs.on('end', () => resolve({ bytes, status: rs.statusCode }));
        rs.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    let kvOut = {};
    try {
      kvOut = await slowGet(`${kvBase}/api/kv/${kvAcc.id}/nslow/export`, kvH);
    } catch (e) { kvOut = { error: e.message }; }
    await new Promise((r) => setTimeout(r, 400));
    const kvWarn = kvErr.filter((l) => /MaxListenersExceededWarning|listeners added to/.test(l));
    check('R2-11 慢速客户端导出 40 个 200KB 值：stderr 无 MaxListenersExceededWarning',
      kvWarn.length === 0, kvWarn.join(' | ').slice(0, 200));
    check('R2-11 同一次导出仍然完整（8MB 全部到达客户端，不是靠"少写"躲过告警）',
      kvOut.bytes > 7 * 1024 * 1024 && kvOut.status === 200, JSON.stringify(kvOut));
    await new Promise((r) => kvSlow.close(r));

    // ---------- R2-4：KV 键名里的 `..` 不再被误伤，`%25` 仍拒绝且文案可执行 ----------
    const P4 = await start2(PORT + 524, tmpDir('r24'), { WRITE_RATE_PER_MIN: '100000' });
    const p4H = JH2((await login2(P4.base)).token);
    const p4Acc = (await (await fetch(`${P4.base}/api/accounts`, {
      method: 'POST', headers: p4H,
      body: JSON.stringify({ name: 'KV 键名', token: 'paged-token-abcdefghijklmnop' }),
    })).json()).account;
    const kvBase4 = `${P4.base}/api/cf/${p4Acc.id}/accounts/${ACCOUNT_ID}/storage/kv/namespaces/ns1/values`;
    const dotted = await fetch(`${kvBase4}/config..bak`, { headers: p4H });
    check('R2-4 values/config..bak 不再 400（键名里的 .. 是合法字符）',
      dotted.status === 404, String(dotted.status));
    const doubleDot = await fetch(`${kvBase4}/release..notes`, { headers: p4H });
    check('R2-4 values/release..notes 同样放行（段级判定，不是子串判定）',
      doubleDot.status === 404, String(doubleDot.status));
    const encEscape = await fetch(`${kvBase4}/a%2F..%2Fuser%2Ftokens`, { headers: p4H });
    check('R2-4 values/a%2F..%2Fuser%2Ftokens 仍 400（编码后的 .. 段必须挡住）',
      encEscape.status === 400, String(encEscape.status));
    const pct = await fetch(`${kvBase4}/a%25b`, { headers: p4H });
    const pctBody = await pct.json().catch(() => ({}));
    check('R2-4 values/a%25b 仍 400，且文案给出可执行方案（wrangler / 不含 % 的键名）',
      pct.status === 400 && /wrangler/.test(pctBody.error || ''), `${pct.status} ${JSON.stringify(pctBody)}`);
  }

}
