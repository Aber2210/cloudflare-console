// scripts/smoke/sections/m10-logforward-webdav.mjs — 日志外发、WebDAV 自动备份目标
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

  console.log('\n== 36. 日志外发（审计/告警历史的长期归档） ==');
  {
    const waitFor = async (fn, ms = 20000, step = 200) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (await fn()) return true;
        await new Promise((r) => setTimeout(r, step));
      }
      return false;
    };

    // 接收端：可配置「前 N 次返回 500」，用来验短时故障不丢事件
    const mkReceiver = async ({ failTimes = 0, port = 0 } = {}) => {
      const state = { got: [], failTimes, calls: 0, port: 0 };
      const make = () => http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          state.calls += 1;
          if (state.calls <= state.failTimes) {
            res.writeHead(500); res.end('nope');
            return;
          }
          state.got.push({ raw, headers: req.headers, url: req.url });
          res.writeHead(204); res.end();
        });
      });
      let srv = make();
      await new Promise((r) => srv.listen(port, '127.0.0.1', r));
      state.port = srv.address().port;
      state.close = () => new Promise((r) => srv.close(r));
      state.reopen = async () => {
        srv = make();
        await new Promise((r) => srv.listen(state.port, '127.0.0.1', r));
      };
      return { state };
    };

    const mkInstance = async (port, extraEnv) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-logfwd-'));
      extraServers.push(startServer({ PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', ...extraEnv }));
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
      const status = async () => (await fetch(`${base}/api/log-forward`, { headers: H })).json();
      return { base, H, status };
    };

    // ---- A. 未配置：完全关闭，接口如实说"未配置" ----
    const A = await mkInstance(PORT + 200, { LOG_FORWARD_URL: '' });
    const sA = await A.status();
    check('未配置时状态是「未启用」且没有错误原因',
      sA.configured === false && !sA.disabledReason && sA.sent === 0, JSON.stringify(sA));

    // ---- B. 安全默认值：http 端点 / 私网地址默认拒绝（fail-closed，且要说清原因） ----
    const B1 = await mkInstance(PORT + 201, { LOG_FORWARD_URL: 'http://127.0.0.1:9/logs', ALERT_ALLOW_HTTP: '' });
    const sB1 = await B1.status();
    check('默认拒绝 http 端点（要求 https），并给出可照做的原因',
      sB1.configured === false && /https/.test(sB1.disabledReason || ''), sB1.disabledReason);

    const B2 = await mkInstance(PORT + 203, { LOG_FORWARD_URL: 'http://127.0.0.1:9/logs', ALERT_ALLOW_PRIVATE: '' });
    const sB2 = await B2.status();
    check('默认拒绝私网/回环地址（防把审计日志指向内网）',
      sB2.configured === false && /私网|回环/.test(sB2.disabledReason || ''), sB2.disabledReason);

    // ---- C. 正常投递 + 签名 + 队列上限 + 不影响主流程 ----
    const SECRET = 'logfwd-secret-123456';
    const R = await mkReceiver();
    const C = await mkInstance(PORT + 202, {
      LOG_FORWARD_URL: `http://127.0.0.1:${R.state.port}/logs`,
      LOG_FORWARD_SECRET: SECRET,
      LOG_FORWARD_QUEUE_MAX: '5',
      ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1',
      CF_API_PORT: String(STUB_PORT),
    });

    const loginEv = await waitFor(async () => R.state.got.some((g) => {
      try { return JSON.parse(g.raw).data.action === 'login'; } catch { return false; }
    }));
    check('登录这样的事件会被实时外发（kind=audit）', loginEv,
      JSON.stringify(R.state.got.map((g) => g.raw.slice(0, 60))));

    const parsed = R.state.got.map((g) => ({ ev: JSON.parse(g.raw), headers: g.headers }));
    const loginEntry = parsed.find((p) => p.ev.data.action === 'login');
    const body = JSON.stringify(loginEntry.ev) + '\n';
    const expectSig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
    check('载荷带 HMAC 签名，接收方可用密钥独立验真',
      loginEntry.headers['x-cfconsole-signature'] === expectSig,
      `${loginEntry.headers['x-cfconsole-signature']} vs ${expectSig}`);
    check('以 NDJSON 单行推送（Content-Type 与单条事件一一对应）',
      /ndjson/.test(loginEntry.headers['content-type'] || '')
      && /^application\/x-ndjson/.test(loginEntry.headers['content-type'] || ''),
      loginEntry.headers['content-type']);
    check('事件里带序号与时间（接收端能判断漏没漏）',
      Number.isInteger(loginEntry.ev.seq) && typeof loginEntry.ev.at === 'string');

    // 告警历史也外发
    await fetch(`${C.base}/api/alerts`, {
      method: 'POST', headers: C.H,
      body: JSON.stringify({
        name: '外发测试', type: 'cert_expiry', threshold: 90,
        webhookUrl: `http://127.0.0.1:${R.state.port}/hook`,
      }),
    }).then((r) => r.json());
    const rules = await (await fetch(`${C.base}/api/alerts`, { headers: C.H })).json();
    await fetch(`${C.base}/api/alerts/${rules.rules[0].id}/test`, { method: 'POST', headers: C.H });
    const alertEv = await waitFor(async () => R.state.got.some((g) => {
      try { return JSON.parse(g.raw).kind === 'alert'; } catch { return false; }
    }));
    check('告警历史也会外发（kind=alert，带 status/ruleName）', alertEv);
    const alertEntry = R.state.got.map((g) => JSON.parse(g.raw)).find((e) => e.kind === 'alert');
    check('告警事件里能直接看出是哪条规则、结果如何',
      !!alertEntry && !!alertEntry.data.ruleName && typeof alertEntry.data.status === 'string',
      JSON.stringify(alertEntry && alertEntry.data));

    const vwName = `lfvw${Date.now().toString(36)}`;
    await fetch(`${C.base}/api/users`, {
      method: 'POST', headers: C.H,
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345', role: 'viewer' }),
    });
    await settlePassword(C.base, C.H, vwName, 'vw-pass-12345');
    const vwLg = await (await fetch(`${C.base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345' }),
    })).json();
    const vwView = await fetch(`${C.base}/api/log-forward`, { headers: { Authorization: `Bearer ${vwLg.token}` } });
    check('只读角色看不到外发配置（会暴露内网接收端地址）', vwView.status === 403, String(vwView.status));

    // 端点挂掉：写操作必须照常成功（日志外发不能把面板拖垮），队列有上限
    await R.state.close();
    let allOk = true;
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${C.base}/api/users`, {
        method: 'POST', headers: C.H,
        body: JSON.stringify({ username: `lf${Date.now().toString(36)}${i}`, password: 'vw-pass-12345', role: 'viewer' }),
      });
      if (r.status !== 200) allOk = false;
    }
    check('接收端不可达时写操作照常成功（外发是旁路，不能影响请求）', allOk);

    // 注意 waitFor 只回 boolean（它不转发回调的返回值），状态要另外取
    await waitFor(async () => (await C.status()).dropped >= 3, 8000);
    const sC = await C.status();
    check('队列有上限，超出部分被丢弃并计数（不是无界内存增长）',
      sC.queued <= 5 && sC.dropped >= 3, JSON.stringify(sC));

    // 端点恢复：队列继续排空，丢弃的之外的事件仍在
    await R.state.reopen();
    const drained = await waitFor(async () => (await C.status()).queued === 0, 30000);
    const sAfter = await C.status();
    check('接收端恢复后队列自动排空（不是一次失败就永久罢工）',
      drained && sAfter.sent > 0, `queued=${sAfter.queued} sent=${sAfter.sent} failed=${sAfter.failed}`);
    await R.state.close();

    // ---- D. 短时故障（500 两次）：事件不丢，退避重试 ----
    const R2 = await mkReceiver({ failTimes: 2 });
    const D = await mkInstance(PORT + 204, {
      LOG_FORWARD_URL: `http://127.0.0.1:${R2.state.port}/logs`,
      ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1',
    });
    const delivered = await waitFor(async () => R2.state.got.length > 0, 20000);
    const sD = await D.status();
    check('接收端先返回 500 两次，事件仍在重试后被送达（不静默丢）',
      delivered && sD.sent >= 1 && sD.failed >= 2,
      `got=${R2.state.got.length} sent=${sD.sent} failed=${sD.failed}`);
    await R2.state.close();
  }


  console.log('\n== 37. 自动备份目标：WebDAV（Nextcloud / NAS 一类） ==');
  {
    const spawnStub = async (port, env = {}) => {
      extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/webdav-stub.mjs')], {
        env: { ...process.env, STUB_PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      }));
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/dav/`, { method: 'PROPFIND', headers: { Depth: '0' } });
          if (r.status === 401) break; // 桩活着（未认证回 401 即为正常）
        } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
    };

    const bootInstance = async (port, extraEnv = {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dav-'));
      extraServers.push(startServer({ PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', ...extraEnv }));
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
      const put = (patch) => fetch(`${base}/api/autobackup`, {
        method: 'PUT', headers: H, body: JSON.stringify(patch),
      });
      const state = async () => (await fetch(`${base}/api/autobackup`, { headers: H })).json();
      const act = async (what) => fetch(`${base}/api/autobackup/${what}`, { method: 'POST', headers: H });
      return { base, H, put, state, act };
    };

    const DAV_PORT = PORT + 210;
    await spawnStub(DAV_PORT);
    const DAV = `http://127.0.0.1:${DAV_PORT}/dav/`;
    const PASS = 'backup-pass-123';

    // ---- 默认必须拒绝 http（备份包=全部凭据，明文传输等于泄密） ----
    const B = await bootInstance(PORT + 211, { WEBDAV_ALLOW_INSECURE: '' });
    const rejHttp = await B.put({
      target: 'webdav', passphrase: PASS,
      webdav: { url: DAV, username: 'davuser', password: 'dav-pass-1' },
    });
    const rejBody = await rejHttp.json();
    check('默认拒绝 http 的 WebDAV 地址，并提示需要 WEBDAV_ALLOW_INSECURE',
      rejHttp.status === 400 && /https/.test(rejBody.error || ''), `${rejHttp.status} ${rejBody.error}`);

    // ---- 正常路径 ----
    const A = await bootInstance(PORT + 212, { WEBDAV_ALLOW_INSECURE: '1' });

    // 先把 S3 配好，最后用来验证「切目标不丢另一套配置」
    const s3Saved = await A.put({
      intervalHours: 24, retain: 3, prefix: 'cf-console/', passphrase: PASS,
      target: 's3',
      s3: {
        endpoint: 'https://s3.example.com', region: 'auto', bucket: 'keep-me',
        accessKeyId: 'AKIAKEEPME1234', secret: 'secret-keep-me-1',
      },
    });
    check('先保存一份 S3 配置作为对照组', s3Saved.status === 200, String(s3Saved.status));

    const wrongPass = await A.put({
      target: 'webdav',
      webdav: { url: DAV, username: 'davuser', password: 'wrong-pass' },
    });
    check('切到 WebDAV 目标成功（URL 规范化、密码加密落盘）', wrongPass.status === 200, String(wrongPass.status));

    const t401 = await A.act('test');
    const t401Body = await t401.json();
    check('密码错误时「测试连接」报 502 并说清是认证失败（不是一句 500）',
      t401.status === 502 && /认证失败/.test(t401Body.error || ''), `${t401.status} ${t401Body.error}`);

    await A.put({ webdav: { url: DAV, username: 'davuser', password: 'dav-pass-1' } });
    const tOk = await A.act('test');
    const tOkBody = await tOk.json();
    check('凭据正确时「测试连接」通过，并报告该前缀下已有 0 份',
      tOk.status === 200 && tOkBody.ok === true && tOkBody.existing === 0 && tOkBody.target === 'webdav',
      JSON.stringify(tOkBody));

    const run1 = await A.act('run');
    const run1Body = await run1.json();
    check('立即备份成功，对象键落在配置的前缀下',
      run1.status === 200 && run1Body.ok === true
      && /^cf-console\/cf-console-backup-[0-9-]+\.cfbackup$/.test(run1Body.key || ''),
      JSON.stringify(run1Body).slice(0, 160));

    const tAfter = await (await A.act('test')).json();
    check('备份包确实写到了 WebDAV 上（测试连接能看到 1 份）', tAfter.existing === 1, String(tAfter.existing));

    // 换一个多级前缀：目录不存在时必须逐级 MKCOL，否则 PUT 会 409
    await A.put({ prefix: 'nested/dir/', retain: 2, webdav: { url: DAV, username: 'davuser' } });
    const r2 = await A.act('run');
    check('前缀目录不存在时自动逐级创建（MKCOL），上传成功', r2.status === 200, String(r2.status));
    const r3 = await A.act('run');
    check('第二次备份同样成功', r3.status === 200, String(r3.status));
    // 必须跑到第 3 次才能证明「淘汰」真的发生：只跑满 retain 份时，
    // 「不删也不会超」——那种断言在淘汰逻辑被删掉后依然会绿。
    const r4 = await A.act('run');
    check('第三次备份同样成功（触发淘汰）', r4.status === 200, String(r4.status));
    const tPrune = await (await A.act('test')).json();
    check('保留份数生效：retain=2 且已备份 3 次，目录里只剩 2 份（旧的被删掉）',
      tPrune.existing === 2, String(tPrune.existing));

    // 配置不全时不允许启用（否则会出现"看起来在备份，其实一直失败"）
    await A.put({ webdav: { username: '' } });
    const enableIncomplete = await A.put({ enabled: true });
    const eiBody = await enableIncomplete.json();
    check('目标配置不全时拒绝启用，并列出缺什么',
      enableIncomplete.status === 400 && /用户名/.test(eiBody.error || ''), `${enableIncomplete.status} ${eiBody.error}`);

    // 切回 S3：另一套配置必须还在
    const backToS3 = await A.put({ target: 's3', enabled: false });
    check('切回 S3 目标成功', backToS3.status === 200, String(backToS3.status));
    const st = await A.state();
    check('切目标不会清掉另一套配置（S3 的桶名/密钥仍在）',
      st.target === 's3' && st.s3.bucket === 'keep-me' && st.s3.hasSecret === true,
      JSON.stringify({ target: st.target, bucket: st.s3.bucket, hasSecret: st.s3.hasSecret }));
    check('WebDAV 密码同样只回「有没有」，不回显任何形式',
      st.webdav.hasPassword === true && !JSON.stringify(st).includes('dav-pass-1'), JSON.stringify(st.webdav));

    const au = await (await fetch(`${A.base}/api/audit?q=autobackup&limit=20`, { headers: A.H })).json();
    const runs = (au.entries || []).filter((e) => e.action === 'autobackup-run' && e.ok === true);
    check('每次备份都在审计里留痕（含对象键）',
      runs.length >= 3 && /\.cfbackup$/.test(runs[0].key || ''), JSON.stringify(runs.slice(0, 2)));

    // ---- 上传失败：只影响 lastRun，不影响主服务 ----
    const DAV2 = PORT + 213;
    await spawnStub(DAV2, { DAV_FAIL_PUT: '1' });
    const C = await bootInstance(PORT + 214, { WEBDAV_ALLOW_INSECURE: '1' });
    await C.put({
      target: 'webdav', passphrase: PASS, prefix: 'cf-console/',
      webdav: { url: `http://127.0.0.1:${DAV2}/dav/`, username: 'davuser', password: 'dav-pass-1' },
    });
    const failedRun = await C.act('run');
    check('上传失败时返回 502（不是 200 + 假装成功）', failedRun.status === 502, String(failedRun.status));
    const cState = await C.state();
    check('失败原因写进 lastRun，界面能直接看到',
      cState.lastRun && cState.lastRun.ok === false && /500/.test(cState.lastRun.error || ''),
      JSON.stringify(cState.lastRun));
    check('备份失败不影响主服务（健康检查照常）',
      (await fetch(`${C.base}/api/health`)).status === 200);
  }

}
