// scripts/smoke/sections/m08-kv-alerts.mjs — 域名新建删除、Cron、KV 批量导出导入、告警重试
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

  console.log('\n== 31. Worker 定时触发器（Cron）的读取与修改 ==');
  {
    // 同样用仓库桩 + 独立实例：内联桩没有 schedules 语义
    const stubPort = PORT + 150;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-cron-'));
    const port = PORT + 151;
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
      body: JSON.stringify({ name: 'cron 测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const schedUrl = `${base}/api/cf/${accId}/accounts/${cfAcc}/workers/scripts/demo-worker/schedules`;

    const g1 = await (await fetch(schedUrl, { headers: H })).json();
    check('能读到现有的定时触发器（不是永远"未配置"）',
      g1.success === true && (g1.result.schedules || []).length === 1
      && g1.result.schedules[0].cron === '*/5 * * * *', JSON.stringify(g1.result));

    const put = await fetch(schedUrl, {
      method: 'PUT', headers: H,
      body: JSON.stringify({ schedules: [{ cron: '0 * * * *' }, { cron: '30 3 * * 1' }] }),
    });
    check('可以写入多个触发器', put.status === 200, String(put.status));
    const g2 = await (await fetch(schedUrl, { headers: H })).json();
    check('写入后再读回来是新值（不是缓存/假成功）',
      (g2.result.schedules || []).map((x) => x.cron).join(',') === '0 * * * *,30 3 * * 1',
      JSON.stringify(g2.result));

    const badCron = await fetch(schedUrl, {
      method: 'PUT', headers: H, body: JSON.stringify({ schedules: [{ cron: '*/5 * * *' }] }),
    });
    check('段数不对的表达式被上游拒绝（400），错误能透传',
      badCron.status === 400, String(badCron.status));

    const clear = await fetch(schedUrl, {
      method: 'PUT', headers: H, body: JSON.stringify({ schedules: [] }),
    });
    const g3 = await (await fetch(schedUrl, { headers: H })).json();
    check('提交空列表可以清空触发器',
      clear.status === 200 && (g3.result.schedules || []).length === 0, JSON.stringify(g3.result));

    const vwName = `cronvw${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345', role: 'viewer' }),
    });
    await settlePassword(base, H, vwName, 'vw-pass-12345');
    const vwLg = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345' }),
    })).json();
    const vwPut = await fetch(schedUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${vwLg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedules: [{ cron: '0 0 * * *' }] }),
    });
    check('只读角色不能改触发器（403）', vwPut.status === 403, String(vwPut.status));
  }


  console.log('\n== 32. KV 批量导出 / 导入（数据可迁移性） ==');
  {
    const stubPort = PORT + 160;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-kv-'));
    const port = PORT + 161;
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
    const acc = await (await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'kv 测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = acc.account.id;
    const ns = 'ns-demo';
    const expUrl = `${base}/api/kv/${accId}/${ns}/export`;
    const impUrl = `${base}/api/kv/${accId}/${ns}/import`;

    const ex = await fetch(expUrl, { headers: H });
    const exText = await ex.text();
    const rows = exText.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    check('导出返回 NDJSON 并且是附件下载',
      ex.status === 200 && (ex.headers.get('content-type') || '').includes('ndjson')
      && /attachment; filename="kv-/.test(ex.headers.get('content-disposition') || ''),
      String(ex.status));
    check('导出内容包含现有 key 与值',
      rows.length === 2 && rows.some((r) => r.key === 'greeting' && r.value === 'hello from kv'),
      JSON.stringify(rows).slice(0, 160));

    // 导入前先确认 dryRun 不写
    const dry = await (await fetch(`${impUrl}?dryRun=1`, {
      method: 'POST', headers: H,
      body: '{"key":"dry-only","value":"x"}\n',
    })).json();
    check('dryRun 只校验不写入', dry.dryRun === true && dry.imported === 0 && dry.total === 1);
    const afterDry = await fetch(`${base}/api/cf/${accId}/accounts/${acc.cfAccountId}/storage/kv/namespaces/${ns}/values/dry-only`, { headers: H });
    check('dryRun 之后该 key 仍不存在（不是假 dryRun）', afterDry.status === 404, String(afterDry.status));

    const payload = [
      JSON.stringify({ key: 'greeting', value: 'hello again' }),
      JSON.stringify({ key: 'new/key', value: '多行\n值' }),
      '这一行不是 JSON',
      JSON.stringify({ value: '缺少 key' }),
    ].join('\n');
    const imp = await (await fetch(impUrl, { method: 'POST', headers: H, body: payload })).json();
    check('导入统计正确（成功 2、坏行 2）',
      imp.imported === 2 && imp.total === 2 && imp.failed.length === 2, JSON.stringify(imp).slice(0, 200));

    const v1 = await (await fetch(`${base}/api/cf/${accId}/accounts/${acc.cfAccountId}/storage/kv/namespaces/${ns}/values/greeting`, { headers: H })).text();
    const v2 = await (await fetch(`${base}/api/cf/${accId}/accounts/${acc.cfAccountId}/storage/kv/namespaces/${ns}/values/new%2Fkey`, { headers: H })).text();
    check('同名 key 被覆盖、新 key 写入、值里带换行也原样保留',
      v1 === 'hello again' && v2 === '多行\n值', JSON.stringify([v1, v2]));

    const ex2 = await (await fetch(expUrl, { headers: H })).text();
    const rows2 = ex2.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    check('再导出能读到刚导入的数据（往返一致）',
      rows2.length === 3 && rows2.some((r) => r.key === 'new/key'),
      JSON.stringify(rows2.map((r) => r.key)));

    // 只读角色：可以导出（读），不能导入（写）
    const vwName = `kvvw${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345', role: 'viewer' }),
    });
    await settlePassword(base, H, vwName, 'vw-pass-12345');
    const vwLg = await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345' }),
    })).json();
    const vwH = { Authorization: `Bearer ${vwLg.token}`, 'Content-Type': 'application/json' };
    const vwExp = await fetch(expUrl, { headers: vwH });
    check('只读角色可以导出（只读操作）', vwExp.status === 200, String(vwExp.status));
    const vwImp = await fetch(impUrl, { method: 'POST', headers: vwH, body: '{"key":"nope","value":"1"}\n' });
    check('只读角色不能导入（403）', vwImp.status === 403, String(vwImp.status));

    const au = await (await fetch(`${base}/api/audit?limit=50`, { headers: H })).json();
    const acts = (au.entries || []).map((e) => e.action);
    check('导出与导入都写入审计',
      acts.includes('kv-export') && acts.includes('kv-import'), JSON.stringify(acts.slice(0, 6)));
  }


  console.log('\n== 33. 告警投递失败的重试（有限次 + 退避 + 每次留痕） ==');
  {
    // 一个"先失败 N 次再成功"的 Webhook，用来自证重试真的发生了、且会停
    const mkHook = async (failTimes) => {
      const state = { calls: 0, failTimes };
      const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          state.calls += 1;
          if (state.calls <= state.failTimes) { res.writeHead(500); res.end('boom'); }
          else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      return { srv, state, port: srv.address().port };
    };

    const boot = async (tag) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cf-retry-${tag}-`));
      const port = PORT + 170 + (boot.seq = (boot.seq || 0) + 1);
      extraServers.push(startServer({
        PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000',
        ALERT_RETRY_BASE_MS: '150', ALERT_RETRY_MAX: '2',
        ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1',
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
        body: JSON.stringify({ name: '重试测试', token: 'stub-token-abcdefghijklmnop' }),
      });
      return { base, H };
    };

    // ---- A. 失败两次后成功：最终应投递成功，且历史里能看到中间失败 ----
    const hook = await mkHook(2);
    const A = await boot('ok');
    const mkRule = async (name, url) => (await (await fetch(`${A.base}/api/alerts`, {
      method: 'POST', headers: A.H,
      body: JSON.stringify({ name, type: 'cert_expiry', threshold: 90, webhookUrl: url }),
    })).json()).rule;

    const r1 = await mkRule('会重试的规则', `http://127.0.0.1:${hook.port}/hook`);
    const t1 = await (await fetch(`${A.base}/api/alerts/${r1.id}/test`, { method: 'POST', headers: A.H })).json();
    check('首次投递失败（Webhook 返回 500）',
      t1.evaluated[0].status === 'delivery-failed', t1.evaluated[0].status);

    // pendingRetries 在「正在投递」的那几毫秒里是 0（重试执行时会先从队列移除），
    // 所以不能只取一次快照——机器慢一点就会偶发 0。这里轮询一小段窗口。
    let pending1 = 0;
    for (let i = 0; i < 60; i++) {
      const info = await (await fetch(`${A.base}/api/alerts`, { headers: A.H })).json();
      pending1 = info.engine.pendingRetries;
      if (pending1 >= 1) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    check('失败后进入重试队列（待重试数 > 0）', pending1 >= 1, String(pending1));

    let hist = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      hist = await (await fetch(`${A.base}/api/alerts/history?limit=20`, { headers: A.H })).json();
      if ((hist.entries || []).some((e) => e.status === 'ok' && e.retry)) break;
    }
    check('重试后投递成功（历史里出现 retry=true 的成功记录）',
      (hist.entries || []).some((e) => e.status === 'ok' && e.retry === true),
      JSON.stringify((hist.entries || []).map((e) => `${e.status}${e.retry ? `/r${e.attempt}` : ''}`)));
    check('Webhook 一共收到 3 次（1 次首发 + 2 次重试）', hook.state.calls === 3, String(hook.state.calls));

    const infoAfter = await (await fetch(`${A.base}/api/alerts`, { headers: A.H })).json();
    check('成功后队列清空', infoAfter.engine.pendingRetries === 0, String(infoAfter.engine.pendingRetries));

    // ---- B. 一直失败：重试用尽必须停，不能变成无限重试 ----
    const badHook = await mkHook(999);
    const B = await (await fetch(`${A.base}/api/alerts`, {
      method: 'POST', headers: A.H,
      body: JSON.stringify({ name: '永不成功的规则', type: 'cert_expiry', threshold: 90, webhookUrl: `http://127.0.0.1:${badHook.port}/hook` }),
    })).json();
    await fetch(`${A.base}/api/alerts/${B.rule.id}/test`, { method: 'POST', headers: A.H });
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (badHook.state.calls >= 3) break;
    }
    const callsAfterRetries = badHook.state.calls;
    check('重试次数按上限执行（首次 + 2 次重试 = 3 次）', callsAfterRetries === 3, String(callsAfterRetries));

    await new Promise((r) => setTimeout(r, 1200)); // 再等一轮，确认不会无限重试
    check('用尽后不再继续重试（不是无限循环）', badHook.state.calls === callsAfterRetries, String(badHook.state.calls));

    const infoB = await (await fetch(`${A.base}/api/alerts`, { headers: A.H })).json();
    check('用尽后队列清空（不残留）', infoB.engine.pendingRetries === 0, String(infoB.engine.pendingRetries));

    const histB = await (await fetch(`${A.base}/api/alerts/history?limit=30`, { headers: A.H })).json();
    const lastAttempts = (histB.entries || []).filter((e) => e.retry).map((e) => e.attempt);
    check('每次重试都留痕（attempt 依次递增）',
      lastAttempts.includes(1) && lastAttempts.includes(2), JSON.stringify(lastAttempts));

    hook.srv.close();
    badHook.srv.close();
  }

}
