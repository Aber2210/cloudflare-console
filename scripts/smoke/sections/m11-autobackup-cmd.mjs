// scripts/smoke/sections/m11-autobackup-cmd.mjs — 备份口令外部命令、Workers 版本回滚、日志外发批量模式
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

  console.log('\n== 38. 备份口令来自外部命令（AUTOBACKUP_PASSPHRASE_CMD） ==');
  {
    // 一个可复用的"口令命令"：把 argv 原样打到 stdout。真实部署里它会是
    // `aws kms decrypt … | jq -r .Plaintext` 或 `vault kv get -field=pass …`。
    const cmdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-passcmd-'));
    const passScript = path.join(cmdDir, 'pass.js');
    fs.writeFileSync(passScript, 'process.stdout.write(process.argv[2] ?? "");', 'utf8');
    const cmdOf = (arg) => `"${process.execPath}" "${passScript}" ${arg === undefined ? '' : `"${arg}"`}`;

    const spawnDav = async (port) => {
      extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/webdav-stub.mjs')], {
        env: { ...process.env, STUB_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
      }));
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/dav/`, { method: 'PROPFIND', headers: { Depth: '0' } });
          if (r.status === 401) break;
        } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
    };

    const boot = async (port, extraEnv) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-passcmd-inst-'));
      extraServers.push(startServer({
        PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000',
        WEBDAV_ALLOW_INSECURE: '1', ...extraEnv,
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
      const state = async () => (await fetch(`${base}/api/autobackup`, { headers: H })).json();
      // 口令命令是异步解析的，等它落地再断言（否则会看到 pending）
      // 余量 45s（略大于 CMD_TIMEOUT_MS=30s）：Windows 上 exec 子进程在多实例并行/CI 慢机偶发 >10s
      let st = await state();
      for (let i = 0; i < 450 && st.passphrasePending; i++) {
        await new Promise((r) => setTimeout(r, 100));
        st = await state();
      }
      return { base, H, dir, state: async () => (await fetch(`${base}/api/autobackup`, { headers: H })).json(), first: st };
    };

    const DAV_PORT = PORT + 220;
    await spawnDav(DAV_PORT);
    const DAV = `http://127.0.0.1:${DAV_PORT}/dav/`;
    const GOOD = 'cmd-pass-1234567';

    // ---- A. 正常：命令给出合格口令，卷里不落任何口令 ----
    const A = await boot(PORT + 221, { AUTOBACKUP_PASSPHRASE_CMD: cmdOf(GOOD) });
    check('口令来源被识别为「命令」，且界面不允许再设口令',
      A.first.passphraseSource === 'cmd' && A.first.passphraseManaged === true
      && A.first.hasPassphrase === true && !A.first.passphraseError,
      JSON.stringify({ source: A.first.passphraseSource, managed: A.first.passphraseManaged }));

    const forbid = await fetch(`${A.base}/api/autobackup`, {
      method: 'PUT', headers: A.H, body: JSON.stringify({ passphrase: 'another-pass-123' }),
    });
    check('命令提供口令时，界面也不能再写一份（否则两处不一致）',
      forbid.status === 400 && /命令/.test((await forbid.json()).error || ''), String(forbid.status));

    // 用这条命令给的口令真的完成一次备份
    await fetch(`${A.base}/api/autobackup`, {
      method: 'PUT', headers: A.H,
      body: JSON.stringify({
        target: 'webdav', intervalHours: 24, retain: 3, prefix: 'cmdtest/',
        webdav: { url: DAV, username: 'davuser', password: 'dav-pass-1' },
      }),
    });
    // 配置落盘之后再读文件：文件不存在时断言"没有口令"是假绿
    const cfgPath = path.join(A.dir, 'autobackup.json');
    const rawCfg = fs.readFileSync(cfgPath, 'utf8');
    check('数据卷里不保存口令（既无明文也无密文）',
      rawCfg.includes('cmdtest/') && !rawCfg.includes(GOOD) && !/"passphrase"\s*:\s*"/.test(rawCfg),
      rawCfg.slice(0, 200));

    const run = await fetch(`${A.base}/api/autobackup/run`, { method: 'POST', headers: A.H });
    const runBody = await run.json();
    check('用命令解析出的口令完成备份', run.status === 200 && runBody.ok === true,
      JSON.stringify(runBody).slice(0, 140));

    // 把包取回来，用同一个口令做一次 inspect：证明"命令给的口令"就是"包的钥匙"
    const pkgUrl = `${DAV}cmdtest/${encodeURIComponent(runBody.key.split('/').pop())}`;
    const gotPkg = await (await fetch(pkgUrl, {
      headers: { Authorization: `Basic ${Buffer.from('davuser:dav-pass-1').toString('base64')}` },
    })).json();
    const inspect = await fetch(`${A.base}/api/backup/inspect`, {
      method: 'POST', headers: A.H,
      body: JSON.stringify({ package: gotPkg, passphrase: GOOD }),
    });
    check('命令给的口令确实能解开刚上传的备份包（不是"恰好跑通"）',
      inspect.status === 200, `${inspect.status} ${JSON.stringify(await inspect.json()).slice(0, 120)}`);

    // ---- B. 命令没有输出 ----
    const B = await boot(PORT + 222, { AUTOBACKUP_PASSPHRASE_CMD: cmdOf(undefined) });
    check('命令无输出时状态里给出明确原因',
      /没有输出/.test(B.first.passphraseError || ''), B.first.passphraseError);
    const bRun = await fetch(`${B.base}/api/autobackup/run`, { method: 'POST', headers: B.H });
    check('口令取不到时备份直接报错（不会用空口令加密）', bRun.status === 400, String(bRun.status));

    // ---- C. 命令返回的口令不合格（太短/纯数字） ----
    const C = await boot(PORT + 223, { AUTOBACKUP_PASSPHRASE_CMD: cmdOf('123456') });
    check('命令返回的口令同样要过口令策略（不能借命令绕过）',
      /不合格/.test(C.first.passphraseError || ''), C.first.passphraseError);

    // ---- D. 命令非零退出 ----
    const D = await boot(PORT + 224, {
      AUTOBACKUP_PASSPHRASE_CMD: `"${process.execPath}" -e "process.exit(3)"`,
    });
    check('命令失败时错误里带退出码（排障不用猜）',
      /执行失败（3）/.test(D.first.passphraseError || ''), D.first.passphraseError);

    // ---- E. 与其它来源同时设置：必须拒绝，而不是"猜哪个对" ----
    const E = await boot(PORT + 225, {
      AUTOBACKUP_PASSPHRASE_CMD: cmdOf(GOOD), AUTOBACKUP_PASSPHRASE: 'from-env-pass-123',
    });
    check('命令与 AUTOBACKUP_PASSPHRASE 同时设置会报错（两把钥匙=备份可能解不开）',
      /只能设置一个/.test(E.first.passphraseError || ''), E.first.passphraseError);
  }


  console.log('\n== 39. Workers 版本历史与回滚 ==');
  {
    const stubPort = PORT + 230;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wver-'));
    const port = PORT + 231;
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
      body: JSON.stringify({ name: '版本测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;
    const apiPath = (p) => `${base}/api/cf/${accId}/accounts/${cfAcc}${p}`;
    const rollbackUrl = `${base}/api/workers/${accId}/demo-worker/rollback`;

    const vers = await (await fetch(apiPath('/workers/scripts/demo-worker/versions'), { headers: H })).json();
    const items = (vers.result && vers.result.items) || [];
    check('读到 Worker 的版本历史（3 个版本）', items.length === 3 && items.some((v) => v.id === 'ver-00000003'),
      JSON.stringify(items.map((v) => v.id)));

    const dep0 = await (await fetch(apiPath('/workers/scripts/demo-worker/deployments'), { headers: H })).json();
    const cur0 = dep0.result.versions.find((v) => v.percentage === 100);
    check('读到当前部署指向哪个版本', !!cur0 && cur0.version_id === 'ver-00000003', JSON.stringify(cur0));

    const rb = await fetch(rollbackUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ versionId: 'ver-00000001' }),
    });
    check('回滚到旧版本成功（200）', rb.status === 200, String(rb.status));

    const dep1 = await (await fetch(apiPath('/workers/scripts/demo-worker/deployments'), { headers: H })).json();
    const cur1 = dep1.result.versions.find((v) => v.percentage === 100);
    check('回滚真的改变了当前部署（不是只返回 200）', cur1 && cur1.version_id === 'ver-00000001', JSON.stringify(cur1));

    const au = await (await fetch(`${base}/api/audit?q=worker-rollback&limit=20`, { headers: H })).json();
    const hit = (au.entries || []).find((e) => e.action === 'worker-rollback');
    check('回滚写进审计（含版本 id，事后能查"谁切回去了"）',
      !!hit && hit.versionId === 'ver-00000001' && hit.name === 'demo-worker', JSON.stringify(hit && {
        name: hit.name, versionId: hit.versionId,
      }));

    const badFmt = await fetch(rollbackUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ versionId: 'bad id!' }),
    });
    check('versionId 格式非法在本地就被拒（400，不打上游）', badFmt.status === 400, String(badFmt.status));

    const unknown = await fetch(rollbackUrl, {
      method: 'POST', headers: H, body: JSON.stringify({ versionId: 'ver-99999999' }),
    });
    const unknownBody = await unknown.json();
    check('不存在的版本被上游拒绝，错误透传（400）',
      unknown.status === 400 && /回滚失败/.test(unknownBody.error || ''), `${unknown.status} ${unknownBody.error}`);

    const vwName = `wver${Date.now().toString(36)}`;
    await fetch(`${base}/api/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ username: vwName, password: 'vw-pass-12345', role: 'viewer' }),
    });
    await settlePassword(base, H, vwName, 'vw-pass-12345');
    const vwH = { Authorization: `Bearer ${(await login(vwName, 'vw-pass-12345')).token}`, 'Content-Type': 'application/json' };
    const vwRb = await fetch(rollbackUrl, {
      method: 'POST', headers: vwH, body: JSON.stringify({ versionId: 'ver-00000001' }),
    });
    check('只读角色不能回滚（403）', vwRb.status === 403, String(vwRb.status));
  }


  console.log('\n== 40. 日志外发批量模式（LOG_FORWARD_BATCH） ==');
  {
    const mkReceiver = async ({ failTimes = 0 } = {}) => {
      const state = { got: [], failTimes, calls: 0 };
      const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          state.calls += 1;
          if (state.calls <= state.failTimes) { res.writeHead(500); res.end('boom'); return; }
          state.got.push({ raw, headers: req.headers });
          res.writeHead(204); res.end();
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      state.port = srv.address().port;
      state.close = () => new Promise((r) => srv.close(r));
      return state;
    };

    const boot = async (port, extraEnv) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-lfbatch-'));
      extraServers.push(startServer({
        PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000',
        ALERT_ALLOW_HTTP: '1', ALERT_ALLOW_PRIVATE: '1', ...extraEnv,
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
      const addUser = (n) => fetch(`${base}/api/users`, {
        method: 'POST', headers: H,
        body: JSON.stringify({ username: `b${Date.now().toString(36)}${n}`, password: 'vw-pass-12345', role: 'viewer' }),
      });
      const status = async () => (await fetch(`${base}/api/log-forward`, { headers: H })).json();
      return { base, H, addUser, status };
    };

    // ---- A. 满批即发：3 条 → 1 个请求 3 行 ----
    const RA = await mkReceiver();
    const A = await boot(PORT + 241, {
      LOG_FORWARD_URL: `http://127.0.0.1:${RA.port}/logs`,
      LOG_FORWARD_BATCH: '3',
      // 本段验证「满批合并」：flush 窗口设 5s，让批次只按"满 3 条"触发（不靠计时器）；
      // 400ms 窗口下机器慢一点就会先冲出一个 2 条的部分批（部分批兜底由 B 段单独验证）。
      LOG_FORWARD_FLUSH_MS: '5000',
      SCRYPT_N: '1024',
    });
    // 三个建用户请求并发发出：本段测的是"满批合并"，不是"3 个请求在窗口内串行跑完"
    await Promise.all([A.addUser(1), A.addUser(2), A.addUser(3)]);
    for (let i = 0; i < 40 && RA.got.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const first = RA.got[0];
    const lines = first ? first.raw.trim().split('\n') : [];
    // 注意：登录本身也会写一条审计，所以事件数不是 3 而是 4。
    // 断言用「有没有合并」这个性质，而不是精确的请求数——否则时序一抖就红。
    const maxLines = Math.max(...RA.got.map((g) => g.raw.trim().split('\n').length), 0);
    check('满批会合并成一个请求（请求数少于事件数）',
      RA.calls < 4 && maxLines === 3, `calls=${RA.calls} maxLines=${maxLines}`);
    check('批量请求用 X-CFConsole-Count 标明条数，X-CFConsole-Log 标为 batch',
      first && first.headers['x-cfconsole-count'] === '3' && first.headers['x-cfconsole-log'] === 'batch',
      first && `${first.headers['x-cfconsole-count']}/${first.headers['x-cfconsole-log']}`);
    check('每一行仍然是独立可解析的事件（NDJSON）',
      lines.length === 3 && lines.every((l) => { try { return !!JSON.parse(l).kind; } catch { return false; } }),
      lines[0] && lines[0].slice(0, 60));

    // ---- B. 不够一批：等 FLUSH_MS 到点自动发 ----
    // 独立实例 + 短 flush 窗口（1.5s）：先等 boot 的登录审计单独冲掉，再并发写入 2 条 < batch=3，
    // 只能靠计时器兜底发出 2 行。与 A 分开实例后，A 残留的第 4 条事件不会混进 B 的批次。
    const RB = await mkReceiver();
    const B = await boot(PORT + 244, {
      LOG_FORWARD_URL: `http://127.0.0.1:${RB.port}/logs`,
      LOG_FORWARD_BATCH: '3', LOG_FORWARD_FLUSH_MS: '1500',
      SCRYPT_N: '1024',
    });
    for (let i = 0; i < 60 && RB.got.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const before = RB.got.length;
    await Promise.all([B.addUser(4), B.addUser(5)]);
    for (let i = 0; i < 60 && RB.got.length === before; i++) await new Promise((r) => setTimeout(r, 100));
    const second = RB.got[before];
    check('不足一批时由计时器兜底发出（不会一直滞留）',
      !!second && second.raw.trim().split('\n').length === 2,
      second ? `${second.raw.trim().split('\n').length} 行` : '没有发出');

    // ---- C. 整批失败要整批重试，不能丢 ----
    const RC = await mkReceiver({ failTimes: 1 });
    const C = await boot(PORT + 242, {
      LOG_FORWARD_URL: `http://127.0.0.1:${RC.port}/logs`,
      LOG_FORWARD_BATCH: '3',
      // 这里测的是"整批失败后整批重试"，要求第一批必须是满批 3 条：
      // flush 窗口设 5s，让批次只按"满 3 条"触发（200ms 时机器慢一点就会先冲出一个 2 条的部分批，
      // 首条 got 就只有 2 行——那是计时器兜底路径，B 段已单独测过）。
      LOG_FORWARD_FLUSH_MS: '5000',
      SCRYPT_N: '1024',
    });
    // 同 A 段：并发发出 3 次建用户，保证 3 条审计事件落在同一批（不测跨请求延迟）
    await Promise.all([C.addUser(1), C.addUser(2), C.addUser(3)]);
    for (let i = 0; i < 60 && RC.got.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const cLines = RC.got[0] ? RC.got[0].raw.trim().split('\n') : [];
    check('首批发失败后整批重试（一个都没丢）',
      cLines.length === 3 && RC.calls > RC.got.length,
      `got=${RC.got.length} calls=${RC.calls} lines=${cLines.length}`);
    const cs = await C.status();
    check('统计区分「事件数」与「请求数」（batches 少于 sent）',
      cs.sent >= 3 && cs.batches >= 1 && cs.batches < cs.sent,
      `sent=${cs.sent} batches=${cs.batches}`);

    // ---- D. 永久 4xx：整批丢弃并释放 worker，后续事件继续送达（N7 / D1） ----
    {
      const st = { got: [], calls: 0 };
      const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          st.calls += 1;
          if (st.calls === 1) { res.writeHead(400); res.end('bad request'); return; }
          st.got.push(raw);
          res.writeHead(204); res.end();
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const D = await boot(PORT + 243, {
        LOG_FORWARD_URL: `http://127.0.0.1:${srv.address().port}/logs`,
        LOG_FORWARD_BATCH: '1', LOG_FORWARD_FLUSH_MS: '100',
      });
      let sd = await D.status();
      for (let i = 0; i < 40 && !(sd.dropped >= 1); i++) {
        await new Promise((r) => setTimeout(r, 100));
        sd = await D.status();
      }
      check('永久 4xx 整批丢弃并计数（不再无限重试同一批）',
        sd.dropped >= 1 && sd.failed >= 1, JSON.stringify({ dropped: sd.dropped, failed: sd.failed, lastError: sd.lastError }));
      check('状态暴露重试上限且 lastError 说明丢弃原因',
        sd.retryMax === 3 && /已丢弃（不可重试）/.test(sd.lastError || ''),
        JSON.stringify({ retryMax: sd.retryMax, lastError: sd.lastError }));
      await D.addUser(9);
      let forwarded = false;
      for (let i = 0; i < 50 && !forwarded; i++) {
        forwarded = st.got.some((raw) => raw.includes('"action":"user-add"'));
        if (!forwarded) await new Promise((r) => setTimeout(r, 100));
      }
      check('毒丸批次丢弃后后续事件继续送达（worker 未被卡死）', forwarded, JSON.stringify(st.got).slice(0, 120));
      check('首个 400 没有被反复重试（后续请求来自新事件）', st.calls <= 3, `calls=${st.calls}`);
      await new Promise((r) => srv.close(r));
    }

    await RA.close(); await RB.close(); await RC.close();
  }

}
