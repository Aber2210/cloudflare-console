// scripts/smoke/sections/m18-wave3-kv-abort.mjs — 第 3 轮整改回归（KV 导出断连）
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

  console.log('\n== 57. 第 3 轮整改回归（KV 导出断连：handler 不得挂起、审计不得缺失） ==');
  {
    // P1-1：res.write() 在已销毁的响应上只返回 false、不抛错，也不会再来 drain。
    // 旧实现会在第二次 await waitDrain 上永不 settle → res.end() 与 finally 的审计都不执行。
    // 用例口径与 ENGINEER 报告一致：40 个 200KB 值、客户端读到 2MB 就断，重复 5 轮，
    // 每轮都必须落一条 ok:false / "客户端已断开" 的审计；随后一次完整导出必须仍是 ok:true。
    const KV_VAL = 200 * 1024;
    const KV_KEYS = 40;
    const KV_ROUNDS = 5;
    const KV_ABORT_AT = 2 * 1024 * 1024;
    const kvStub57 = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://kv57');
      const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/client/v4/user/tokens/verify') return send(200, { success: true, result: { status: 'active' } });
      if (u.pathname === '/client/v4/accounts') return send(200, { success: true, result: [{ id: ACCOUNT_ID, name: 'kv57' }] });
      if (u.pathname === '/client/v4/user') return send(200, { success: true, result: { email: 'kv57@example.com' } });
      if (/\/storage\/kv\/namespaces\/nabort\/keys$/.test(u.pathname)) {
        return send(200, {
          success: true,
          result: Array.from({ length: KV_KEYS }, (_, i) => ({ name: `k${i}` })),
          result_info: { cursor: null },
        });
      }
      if (/\/storage\/kv\/namespaces\/nabort\/values\/k\d+$/.test(u.pathname)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('v'.repeat(KV_VAL));
      }
      return send(404, { success: false, errors: [{ code: 1049, message: 'not found' }] });
    });
    await new Promise((r) => kvStub57.listen(PORT + 530, '127.0.0.1', r));
    const dir57 = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r3-kvabort-'));
    const srv57 = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      env: { ...ENV, PORT: String(PORT + 531), DATA_DIR: dir57, CF_API_PORT: String(PORT + 530), WRITE_RATE_PER_MIN: '100000' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    extraServers.push(srv57);
    const err57 = [];
    srv57.stderr.on('data', (d) => err57.push(String(d)));
    srv57.stdout.on('data', (d) => { if (/Unhandled|Uncaught|MaxListeners/.test(String(d))) err57.push(String(d)); });
    const base57 = `http://127.0.0.1:${PORT + 531}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${base57}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const H57 = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });
    const login57 = async (base, username = 'tester', password = 'str0ng-pass-9') => (
      await (await fetch(`${base}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })).json()
    );
    const hdr57 = H57((await login57(base57)).token);
    const acc57 = (await (await fetch(`${base57}/api/accounts`, {
      method: 'POST', headers: hdr57,
      body: JSON.stringify({ name: 'KV 断连', token: 'kvabort-token-abcdefghijklmn' }),
    })).json()).account;
    const auditFile57 = path.join(dir57, 'audit.jsonl');
    const kvAudits57 = () => {
      if (!fs.existsSync(auditFile57)) return [];
      return fs.readFileSync(auditFile57, 'utf8').split(/\r?\n/).filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return {}; } })
        .filter((r) => r.action === 'kv-export');
    };
    // 读到 2MB 就销毁底层 socket（等价于浏览器关标签页），不读取剩余的 6MB
    const abortAt2MB = (url, headers) => new Promise((resolve) => {
      const u = new URL(url);
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers }, (rs) => {
        let bytes = 0;
        rs.on('data', (c) => {
          bytes += c.length;
          if (bytes >= KV_ABORT_AT) { req.destroy(); rs.destroy(); resolve(); }
        });
        rs.on('end', () => resolve());
        rs.on('error', () => resolve());
      });
      req.on('error', () => resolve());
      req.end();
    });
    const hung57 = [];
    for (let i = 0; i < KV_ROUNDS; i++) {
      const before = kvAudits57().length;
      await abortAt2MB(`${base57}/api/kv/${acc57.id}/nabort/export`, hdr57);
      // 断开后 handler 必须很快返回并落审计；等不到就是又挂住了
      const t0 = Date.now();
      while (kvAudits57().length === before && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50));
      if (kvAudits57().length === before) hung57.push(i + 1);
    }
    const abortRows = kvAudits57();
    const badRows = abortRows.filter((r) => r.ok !== false || !/客户端已断开/.test(r.error || ''));
    const uncaught57 = err57.filter((l) => /UnhandledPromiseRejection|Uncaught|MaxListenersExceededWarning/.test(l));
    check(`R3 客户端在 2MB 处断开 ×${KV_ROUNDS}：每轮都写 kv-export 审计（ok=false 且写明"客户端已断开"），handler 不挂起`,
      hung57.length === 0 && abortRows.length === KV_ROUNDS && badRows.length === 0 && uncaught57.length === 0,
      JSON.stringify({
        hung: hung57, audits: abortRows.length, bad: badRows.map((r) => ({ ok: r.ok, error: r.error })),
        uncaught: uncaught57.join(' | ').slice(0, 200),
      }).slice(0, 400));

    // 对照组：同一实例、同一命名空间的完整导出必须仍然成功（断开处理不能把后续请求也弄坏）
    const okRes57 = await fetch(`${base57}/api/kv/${acc57.id}/nabort/export`, { headers: hdr57 });
    const okText57 = await okRes57.text();
    const okLines57 = okText57.split('\n').filter(Boolean).length;
    // b03 / N-10 夹具修正（断言不变）：审计在服务端 finally 里写，可能晚于响应落盘，
    // 直接取最后一条会读到上一次请求的记录（实测 1/4 运行命中）。这里短轮询等目标记录出现。
    let okRow57 = {};
    for (let i = 0; i < 20; i++) {
      okRow57 = kvAudits57().slice(-1)[0] || {};
      if (okRow57.ok === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    check('R3 对照组：正常完整导出仍为 200 + 40 条，审计 ok=true（断连路径没有污染成功路径）',
      okRes57.status === 200 && okLines57 === KV_KEYS && okRow57.ok === true,
      JSON.stringify({ status: okRes57.status, lines: okLines57, ok: okRow57.ok, value: okRow57.value }).slice(0, 300));
    await new Promise((r) => kvStub57.close(r));
  }
}
