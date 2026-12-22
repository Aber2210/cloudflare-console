// scripts/smoke/sections/m07-observability-audit.mjs — 审计查询缓存、metrics 与写限流、审计防篡改链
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

  console.log('\n== 27. 审计查询：解析缓存 / 增量读取（性能 + 正确性） ==');
  {
    // 一次查询要扫最多 5 万行，成本几乎全在 JSON.parse（实测 5 万行 / 8.1MB：解析 128ms）。
    // 翻页、改筛选都会重扫，等于把最贵的一步重复做。这里同时验证"变快了"和"结果没变"。
    // 用子进程跑：store 是模块单例，DATA_DIR 在 require 时就固定了，改不了。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-audit-perf-'));
    const N = 50000;
    const t0 = Date.parse('2026-11-01T00:00:00.000Z');
    const rows = [];
    for (let i = 0; i < N; i++) {
      rows.push(JSON.stringify({
        ts: new Date(t0 - i * 1000).toISOString(),
        action: 'proxy', user: 'admin', accId: `acc${i % 5}`,
        method: 'GET', path: `/zones/z${i}/dns_records`, status: 200, ok: true, ip: '127.0.0.1',
      }));
    }
    fs.writeFileSync(path.join(dir, 'audit.jsonl'), `${rows.join('\n')}\n`);

    const script = `
      const fs = require('fs');
      const store = require(${JSON.stringify(path.join(ROOT, 'server', 'store.js'))});
      const time = (f) => { const a = Date.now(); const v = f(); return { ms: Date.now() - a, v }; };
      const cold = time(() => store.queryAudit({ limit: 100 }));
      const page2 = time(() => store.queryAudit({ limit: 100, offset: 100 }));
      const filtered = time(() => store.queryAudit({ action: 'proxy', ok: true, from: '2026-10-31T00:00:00Z', limit: 100 }));
      // D9：同条件重复查询应命中结果缓存且输出完全一致
      const repeat = time(() => store.queryAudit({ action: 'proxy', ok: true, from: '2026-10-31T00:00:00Z', limit: 100 }));
      // 增量：文件只是变长时不能重扫全表，也不能漏掉新记录
      fs.appendFileSync(${JSON.stringify(path.join(dir, 'audit.jsonl'))},
        JSON.stringify({ ts: new Date().toISOString(), action: 'probe-append', user: 'admin', ok: true }) + '\\n');
      const afterAppend = time(() => store.queryAudit({ action: 'probe-append', limit: 5 }));
      // 边界：毫秒级相邻的三条，用精确到毫秒的 from 过滤，字符串比较必须与 Date 比较一致
      const base = '2026-10-30T12:00:00.000Z';
      const around = [
        '2026-10-30T11:59:59.999Z', base, '2026-10-30T12:00:00.001Z',
      ];
      fs.appendFileSync(${JSON.stringify(path.join(dir, 'audit.jsonl'))},
        around.map((ts) => JSON.stringify({ ts, action: 'edge', ok: true })).join('\\n') + '\\n');
      const edge = store.queryAudit({ action: 'edge', from: base, limit: 10 });
      const edgeTo = store.queryAudit({ action: 'edge', to: base, limit: 10 });
      console.log(JSON.stringify({
        total: cold.v.scanned,
        coldMs: cold.ms,
        page2Ms: page2.ms,
        filterMs: filtered.ms,
        repeatMs: repeat.ms,
        repeatSame: JSON.stringify(repeat.v) === JSON.stringify(filtered.v),
        matched: filtered.v.matched,
        appendMatched: afterAppend.v.matched,
        appendAction: afterAppend.v.entries[0] && afterAppend.v.entries[0].action,
        edgeFrom: edge.entries.map((e) => e.ts),
        edgeTo: edgeTo.entries.map((e) => e.ts),
      }));
    `;
    const out = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8',
    });
    let r = null;
    try { r = JSON.parse((out.stdout || '').trim().split('\n').pop()); } catch { /* 下面报错 */ }
    check('5 万行审计的性能基准可运行', !!r, (out.stderr || '').slice(0, 200));
    if (r) {
      // AUDIT_MAX_READ 默认 50000，写入 N+4 行时会正好被上限截住——这里只要求窗口被填满
      check('扫描窗口被填满（受 AUDIT_MAX_READ 上限约束）', r.total >= N, `${r.total} 行`);
      // 相对比较而不是绝对阈值：结论要在慢机器上同样成立
      check('翻页不再重扫全表（第二页显著快于首查）',
        r.page2Ms <= Math.max(40, Math.round(r.coldMs / 3)),
        `首查 ${r.coldMs}ms / 翻页 ${r.page2Ms}ms`);
      check('带筛选的查询也在缓存上完成', r.filterMs <= Math.max(120, r.coldMs), `${r.filterMs}ms`);
      check('同条件重复查询命中结果缓存且输出完全一致',
        r.repeatSame === true && r.repeatMs <= Math.max(60, Math.round(r.filterMs / 2)),
        `filter ${r.filterMs}ms / repeat ${r.repeatMs}ms same=${r.repeatSame}`);
      check('增量读取：追加的记录立刻可见（不是陈旧缓存）',
        r.appendMatched === 1 && r.appendAction === 'probe-append', JSON.stringify(r.appendMatched));
      check('毫秒级时间窗边界精确（字符串比较与 Date 比较等价）',
        r.edgeFrom.length === 2 && r.edgeTo.length === 2,
        `from→${JSON.stringify(r.edgeFrom)} to→${JSON.stringify(r.edgeTo)}`);
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }


  console.log('\n== 28. 可观测性（/api/metrics）与写操作限流 ==');
  {
    // 自带实例：第 21 段为了验证"损坏时拒绝启动"已经把主服务杀掉，这里的 BASE 不再可用
    const Mdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-metrics-'));
    const Mport = PORT + 79;
    extraServers.push(startServer({ PORT: String(Mport), DATA_DIR: Mdir, WRITE_RATE_PER_MIN: '100000' }));
    const Mbase = `http://127.0.0.1:${Mport}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${Mbase}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const Mlogin = await (await fetch(`${Mbase}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    })).json();
    const MH = { Authorization: `Bearer ${Mlogin.token}`, 'Content-Type': 'application/json' };

    // ---- 指标端点 ----
    const anon = await fetch(`${Mbase}/api/metrics`);
    check('未登录不能读指标', anon.status === 401, String(anon.status));

    const mres = await fetch(`${Mbase}/api/metrics`, { headers: MH });
    const mtext = await mres.text();
    check('/api/metrics 返回 Prometheus 文本格式',
      mres.status === 200 && (mres.headers.get('content-type') || '').includes('text/plain'),
      String(mres.status));
    check('指标含运行时长与请求计数',
      /^cf_console_uptime_seconds /m.test(mtext) && /^cf_console_requests_total /m.test(mtext));
    check('指标含就绪状态与耗时百分位数（不是只有计数器）',
      /^cf_console_ready 1$/m.test(mtext) && /cf_console_request_duration_ms\{quantile="0.95"\}/.test(mtext));
    check('指标不含域名/凭据名等业务标识（只有聚合值）',
      !/example\.com/.test(mtext) && !/AKID/.test(mtext));

    // 只读账号不能读指标
    const mkViewer = async (name) => {
      const r = await fetch(`${Mbase}/api/users`, {
        method: 'POST', headers: MH,
        body: JSON.stringify({ username: name, password: 'vw-pass-12345', role: 'viewer' }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(`建只读账号失败: ${JSON.stringify(j)}`);
      await settlePassword(Mbase, MH, name, 'vw-pass-12345');
      const lg = await (await fetch(`${Mbase}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: name, password: 'vw-pass-12345' }),
      })).json();
      return lg.token;
    };
    const vwToken = await mkViewer(`metricvw${Date.now().toString(36)}`);
    const vwRes = await fetch(`${Mbase}/api/metrics`, { headers: { Authorization: `Bearer ${vwToken}` } });
    check('只读账号读指标被拒（403）', vwRes.status === 403, String(vwRes.status));

    // ---- 指标随请求增长 ----
    const before = Number((/^cf_console_requests_total (\d+)$/m.exec(mtext) || [])[1] || 0);
    await fetch(`${Mbase}/api/me`, { headers: MH });
    const after = Number((/^cf_console_requests_total (\d+)$/m.exec(
      await (await fetch(`${Mbase}/api/metrics`, { headers: MH })).text(),
    ) || [])[1] || 0);
    check('请求计数会增长（不是写死的常量）', after > before, `${before} → ${after}`);

    // ---- METRICS_TOKEN ----
    const mi = await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-metrics-token-'));
      const port = PORT + 80;
      const proc = startServer({ PORT: String(port), DATA_DIR: dir, METRICS_TOKEN: 'scrape-token-xyz' });
      extraServers.push(proc);
      const base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 300; i++) {
        try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      return { base };
    })();
    const okScrape = await fetch(`${mi.base}/api/metrics`, { headers: { Authorization: 'Bearer scrape-token-xyz' } });
    check('设了 METRICS_TOKEN 后可用它匿名抓取',
      okScrape.status === 200 && (await okScrape.text()).includes('cf_console_uptime_seconds'));
    const badScrape = await fetch(`${mi.base}/api/metrics`, { headers: { Authorization: 'Bearer wrong' } });
    check('错误 token 被拒（401）', badScrape.status === 401, String(badScrape.status));
    const noScrape = await fetch(`${mi.base}/api/metrics`);
    check('不提供 token 也被拒（401）', noScrape.status === 401, String(noScrape.status));
    const mLogin = await (await fetch(`${mi.base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    })).json();
    const adminScrape = await fetch(`${mi.base}/api/metrics`, {
      headers: { Authorization: `Bearer ${mLogin.token}` },
    });
    check('设了 METRICS_TOKEN 后管理员会话仍可抓取（Bearer 不匹配落回会话鉴权）',
      adminScrape.status === 200 && (await adminScrape.text()).includes('cf_console_uptime_seconds'),
      String(adminScrape.status));

    // ---- 全局失败兜底分桶：IPv6 按 16 字节展开归一化（同一 /64 的不同写法必须同桶）----
    const { globalKeyOf } = require('../server/routes/http.js');
    const k1 = globalKeyOf('2001:db8::1');
    const k2 = globalKeyOf('2001:db8:0:0:1::1');
    const k3 = globalKeyOf('2001:db8:0:0:2::9');
    check('IPv6 /64 桶按展开归一化（零压缩写法不影响）',
      k1 === '2001:db8:0:0::/64' && k1 === k2 && k2 === k3, `${k1} | ${k2}`);
    check('IPv4 仍按 /24；非 IP 统一归 unknown',
      globalKeyOf('203.0.113.7') === '203.0.113.0/24' && globalKeyOf('not-an-ip') === 'unknown');
    check('IPv6 不同 /64 不混桶', globalKeyOf('2001:db8:1::1') !== k1);

    // ---- scrypt 等待队列上限：超出直接拒绝而不是无限堆积 ----
    const qRes = spawnSync(process.execPath, ['-e', `
      const c = require('./server/crypto');
      Promise.allSettled(Array.from({ length: 4 }, (_, i) => c.hashPasswordAsync('pw-' + i)))
        .then((rs) => {
          const busy = rs.filter((r) => r.status === 'rejected' && r.reason && r.reason.code === 'SCRYPT_BUSY').length;
          const ok = rs.filter((r) => r.status === 'fulfilled').length;
          console.log(JSON.stringify({ ok, busy }));
        });
    `], { cwd: ROOT, env: { ...process.env, SCRYPT_N: '1024', SCRYPT_CONCURRENCY: '1', SCRYPT_MAX_QUEUE: '1' }, encoding: 'utf8', timeout: 30000 });
    let qOut = {};
    try { qOut = JSON.parse((qRes.stdout || '').trim().split('\n').pop()); } catch { /* 下面报失败 */ }
    check('scrypt 等待队列超限直接拒绝（不无限堆积）', qOut.ok === 2 && qOut.busy === 2,
      `${qRes.stdout || ''}${qRes.stderr || ''}`.slice(0, 160));

    // ---- U11：verifyPasswordAsync 支持按记录里保存的 passN 校验（默认 SCRYPT_N 不同也能验过）----
    const nRes = spawnSync(process.execPath, ['-e', `
      const nodeCrypto = require('node:crypto');
      const c = require('./server/crypto');
      const salt = 'ab'.repeat(8);
      const expected = nodeCrypto.scryptSync('pw', salt, 64, { N: 16384, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }).toString('hex');
      Promise.all([
        c.verifyPasswordAsync('pw', salt, expected, 16384),
        c.verifyPasswordAsync('pw', salt, expected),
      ]).then(([withN, withoutN]) => console.log(JSON.stringify({ withN, withoutN })));
    `], { cwd: ROOT, env: { ...process.env, SCRYPT_N: '1024', SCRYPT_CONCURRENCY: '2' }, encoding: 'utf8', timeout: 30000 });
    let nOut = {};
    try { nOut = JSON.parse((nRes.stdout || '').trim().split('\n').pop()); } catch { /* 下面报失败 */ }
    check('verifyPasswordAsync 按记录 passN 校验（默认 SCRYPT_N 不同也能验过）',
      nOut.withN === true && nOut.withoutN === false,
      `${nRes.stdout || ''}${nRes.stderr || ''}`.slice(0, 160));

    // ---- U21：单条审计 > 8KB 时，重启后的链尾仍能找到（旧实现只读末尾 8KB → prev 为空 → 误报断链）----
    {
      const cdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-long-audit-'));
      const cenv = { ...process.env, DATA_DIR: cdir };
      const w1 = spawnSync(process.execPath, ['-e', `
        const store = require('./server/store');
        store.audit({ action: 'long-entry', user: 'tester', value: 'x'.repeat(12000) });
      `], { cwd: ROOT, env: cenv, encoding: 'utf8', timeout: 30000 });
      const w2 = spawnSync(process.execPath, ['-e', `
        const store = require('./server/store');
        store.audit({ action: 'after-restart', user: 'tester' });
        const r = store.verifyAuditChain();
        console.log(JSON.stringify({ ok: r.ok, broken: r.shards.map((x) => x.brokenAt) }));
      `], { cwd: ROOT, env: cenv, encoding: 'utf8', timeout: 30000 });
      let cOut = {};
      try { cOut = JSON.parse((w2.stdout || '').trim().split('\n').pop()); } catch { /* 下面报失败 */ }
      check('超长审计行（>8KB）后重启继续写，审计链仍校验通过（不误报断链）',
        w1.status === 0 && cOut.ok === true && cOut.broken.every((b) => b === null),
        `${w2.stdout || ''}${w2.stderr || ''}`.slice(0, 160));
    }

    // ---- 写操作限流 ----
    const rlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-write-rl-'));
    const rlPort = PORT + 81;
    const rlProc = startServer({ PORT: String(rlPort), DATA_DIR: rlDir, WRITE_RATE_PER_MIN: '3' });
    extraServers.push(rlProc);
    const rlBase = `http://127.0.0.1:${rlPort}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${rlBase}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const rlLogin = await (await fetch(`${rlBase}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    })).json();
    const rlH = { Authorization: `Bearer ${rlLogin.token}`, 'Content-Type': 'application/json' };
    const codes = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${rlBase}/api/__nonexistent`, { method: 'POST', headers: rlH, body: '{}' });
      codes.push(r.status);
      if (i === 4) {
        check('超限后返回 429 且带 Retry-After',
          r.status === 429 && !!r.headers.get('retry-after'), `codes=${codes.join(',')}`);
      }
    }
    check('令牌桶按分钟限流：前 3 次放行、之后拒绝',
      codes.slice(0, 3).every((c) => c !== 429) && codes.slice(3).every((c) => c === 429),
      `codes=${codes.join(',')}`);
    const readAfter = await fetch(`${rlBase}/api/accounts`, { headers: rlH });
    check('读请求不受写限流影响', readAfter.status === 200, String(readAfter.status));
  }


  console.log('\n== 29. 审计日志的防篡改链（改一行 / 删一行都要能发现） ==');
  {
    const mkAuditInst = async (tag, env = {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cf-chain-${tag}-`));
      const port = PORT + 120 + (mkAuditInst.seq = (mkAuditInst.seq || 0) + 1); // 避开 +70..+81 与外部桩端口
      extraServers.push(startServer({ PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', ...env }));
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
      // 多写几条，才有"中间一行"可删
      for (let i = 0; i < 3; i++) {
        const name = `chainu${tag}${i}`;
        await fetch(`${base}/api/users`, {
          method: 'POST', headers: H,
          body: JSON.stringify({ username: name, password: 'chain-pass-123', role: 'viewer' }),
        });
        await settlePassword(base, H, name, 'chain-pass-123');
      }
      return { base, dir, H, file: path.join(dir, 'audit.jsonl') };
    };

    const A = await mkAuditInst('a');
    const v1 = await (await fetch(`${A.base}/api/audit/verify`, { headers: A.H })).json();
    check('完整链校验通过', v1.ok === true && v1.shards[0].brokenAt === null, JSON.stringify(v1.shards[0]));
    check('每条记录都带链字段（chained 覆盖全部）',
      v1.shards[0].chained === v1.shards[0].entries && v1.shards[0].entries >= 4,
      JSON.stringify(v1.shards[0]));

    // 链字段只用于校验：不应污染接口返回（每行多 130 字节，且是纯实现细节）
    const oneRow = await (await fetch(`${A.base}/api/audit?limit=1`, { headers: A.H })).json();
    check('接口返回里剥离链字段（h/p 不下发）',
      oneRow.entries.length === 1 && !('h' in oneRow.entries[0]) && !('p' in oneRow.entries[0]),
      JSON.stringify(Object.keys(oneRow.entries[0] || {})));

    // 改一行：把第 2 条的动作改掉
    const lines = fs.readFileSync(A.file, 'utf8').split('\n').filter(Boolean);
    const second = JSON.parse(lines[1]);
    second.action = 'logout';
    lines[1] = JSON.stringify(second);
    fs.writeFileSync(A.file, `${lines.join('\n')}\n`);
    const v2 = await (await fetch(`${A.base}/api/audit/verify`, { headers: A.H })).json();
    check('改动一条内容会被发现（并定位到第几行）',
      v2.ok === false && v2.shards[0].brokenAt === 2, JSON.stringify(v2.shards[0]));

    // 删中间一行
    const B = await mkAuditInst('b');
    const bl = fs.readFileSync(B.file, 'utf8').split('\n').filter(Boolean);
    bl.splice(1, 1);
    fs.writeFileSync(B.file, `${bl.join('\n')}\n`);
    const v3 = await (await fetch(`${B.base}/api/audit/verify`, { headers: B.H })).json();
    check('删掉中间一条也会被发现（链断了）',
      v3.ok === false && v3.shards[0].brokenAt === 2, JSON.stringify(v3.shards[0]));

    // 老格式（没有 h 字段）：不可校验，但在结果里如实标出，而不是谎报通过
    const C = await mkAuditInst('c');
    fs.appendFileSync(C.file, `${JSON.stringify({ ts: new Date().toISOString(), action: 'legacy-row', ok: true })}\n`);
    const v4 = await (await fetch(`${C.base}/api/audit/verify`, { headers: C.H })).json();
    check('老记录被标为 legacy（不冒充已验证，也不算失败）',
      v4.shards[0].legacy >= 1 && v4.shards[0].chained === v4.shards[0].entries - v4.shards[0].legacy,
      JSON.stringify(v4.shards[0]));

    const vw = await fetch(`${A.base}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${(await (await fetch(`${A.base}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'chainua0', password: 'chain-pass-123' }),
      })).json()).token}` },
    });
    check('只读账号不能校验审计链（403）', vw.status === 403, String(vw.status));
  }


  console.log('\n== 30. 域名的新建与删除（面板不能只会"列出"） ==');
  {
    // 这一段要用「真正的仓库桩」（scripts/cf-stub.mjs）而不是文件内的内联桩：
    // 内联桩只为断言若干固定 fixture 而生，没有域名的增删语义。
    // 独立端口 + 独立实例，改动（+1 / -1）不会污染前面任何断言。
    const stubPort = PORT + 140;
    extraServers.push(spawn(process.execPath, [path.join(ROOT, 'scripts/cf-stub.mjs')], {
      env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    for (let i = 0; i < 60; i++) {
      try { await fetch(`http://127.0.0.1:${stubPort}/client/v4/zones`); break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-zone-crud-'));
    const port = PORT + 141;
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
      body: JSON.stringify({ name: '建站测试', token: 'stub-token-abcdefghijklmnop' }),
    })).json();
    const accId = accRes.account.id;
    const cfAcc = accRes.account.cfAccountId;

    const zonesUrl = (q = '') => `${base}/api/cf/${accId}/zones${q}`;
    const listNames = async () => {
      const j = await (await fetch(zonesUrl('?per_page=50'), { headers: H })).json();
      return (j.result || []).map((z) => z.name);
    };

    const before = await listNames();
    check('创建前列表有 3 个域名', before.length === 3, JSON.stringify(before));

    const created = await fetch(zonesUrl(), {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'fresh.example', account: { id: cfAcc }, jump_start: true }),
    });
    const createdBody = await created.json();
    check('创建域名成功并返回新域名', created.status === 200
      && createdBody.result && createdBody.result.name === 'fresh.example', JSON.stringify(createdBody).slice(0, 120));

    const afterCreate = await listNames();
    check('新域名立刻出现在列表里', afterCreate.includes('fresh.example') && afterCreate.length === 4,
      JSON.stringify(afterCreate));

    const dup = await fetch(zonesUrl(), {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'fresh.example', account: { id: cfAcc } }),
    });
    check('重复创建被上游拒绝（409），且错误能透传到前端',
      dup.status === 409, String(dup.status));

    const badName = await fetch(zonesUrl(), {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: '不是域名', account: { id: cfAcc } }),
    });
    check('非法域名被拒（400）', badName.status === 400, String(badName.status));

    // 只读角色不能建/删（写操作在服务端就该被拦，不只靠界面置灰）
    const vwName = `zonevw${Date.now().toString(36)}`;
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
    const vwCreate = await fetch(zonesUrl(), {
      method: 'POST', headers: vwH,
      body: JSON.stringify({ name: 'nope.example', account: { id: cfAcc } }),
    });
    check('只读角色创建域名被拒（403）', vwCreate.status === 403, String(vwCreate.status));

    // 删除
    const zonesNow = await (await fetch(zonesUrl('?per_page=50'), { headers: H })).json();
    const target = (zonesNow.result || []).find((z) => z.name === 'fresh.example');
    const del = await fetch(`${base}/api/cf/${accId}/zones/${target.id}`, { method: 'DELETE', headers: H });
    check('删除域名成功', del.status === 200, String(del.status));
    const afterDelete = await listNames();
    check('删除后列表回到 3 个，且目标已消失',
      afterDelete.length === 3 && !afterDelete.includes('fresh.example'), JSON.stringify(afterDelete));

    const vwDel = await fetch(`${base}/api/cf/${accId}/zones/${target.id}`, { method: 'DELETE', headers: vwH });
    check('只读角色删除域名被拒（403）', vwDel.status === 403, String(vwDel.status));

    // 审计：这两次写操作都要留痕（proxy 动作里带 method/path）
    const au = await (await fetch(`${base}/api/audit?q=zones&limit=50`, { headers: H })).json();
    const paths = (au.entries || []).map((e) => `${e.method} ${e.path}`);
    check('创建与删除都写进了审计',
      paths.some((p) => p === 'POST /zones') && paths.some((p) => p.startsWith('DELETE /zones/')),
      JSON.stringify(paths.slice(0, 4)));
  }

}
