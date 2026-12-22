// scripts/smoke/harness.mjs — 冒烟测试共享夹具：端口/数据目录、桩服务、check 计数与 --grep 断言过滤
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { stub, seen, ACCOUNT_ID, PNG } from './cf-stub.mjs';
import { s3Stub, s3Seen, s3Store, mpuStore, S3_PORT } from './s3-stub.mjs';
import { hookServer, hookSeen, WEBHOOK_PORT } from './webhook-receiver.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// 锚定在 scripts/smoke.mjs 的位置解析 require：测试代码里的 require('../server/...') 语义保持不变
const require = createRequire(path.join(ROOT, 'scripts', 'smoke.mjs'));
const DNSTools = require('../public/js/dns-tools.js');
const s3mod = require('../server/s3.js');
const cryptoMod = require('../server/crypto.js');

const PORT = 18900;
const STUB_PORT = 18901;

const stats = { passed: 0, failed: 0, total: 0, matched: 0, skipped: 0 };
let grepRe = null;
let grepText = '';

/** --grep：按断言名（正则、忽略大小写）过滤统计；未匹配断言仍随夹具求值但不计数/不输出 */
export function setGrep(pattern) {
  grepRe = pattern ? new RegExp(pattern, 'i') : null;
  grepText = pattern || '';
}
export function grepInfo() { return { text: grepText, active: !!grepRe }; }
export function grepMatcher() { return grepRe; }

function check(name, cond, extra = '') {
  stats.total += 1;
  if (grepRe) {
    grepRe.lastIndex = 0;
    if (!grepRe.test(name)) { stats.skipped += 1; return; }
  }
  stats.matched += 1;
  if (cond) { stats.passed++; console.log(`  ok  ${name}`); }
  else { stats.failed++; console.log(`  FAIL ${name} ${extra}`); }
}

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-test-'));
const ENV = {
  ...process.env,
  PORT: String(PORT),
  DATA_DIR: DATA,
  ADMIN_USER: 'tester',
  ADMIN_PASSWORD: 'str0ng-pass-9',
  SCRYPT_N: '16384',
  CF_API_HOST: '127.0.0.1',
  CF_API_PORT: String(STUB_PORT),
  CF_API_PROTO: 'http',
  R2_ALLOW_INSECURE: '1', // 仅测试：允许指向本地 http 端点
  ALERT_ALLOW_HTTP: '1',  // 仅测试：Webhook 接收端是本地 http
  ALERT_ALLOW_PRIVATE: '1',
  ALERT_INTERVAL_MS: String(3600 * 1000), // 测试期间不让定时器插一脚
  WRITE_RATE_PER_MIN: '100000',           // 主实例不做限流；限流逻辑在专门的实例上验
};

function startServer(extraEnv = {}) {
  const s = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...ENV, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  s.stdout.on('data', (d) => process.stdout.write(`    [srv] ${d}`));
  s.stderr.on('data', (d) => process.stderr.write(`    [srv:err] ${d}`));
  return s;
}

// 「搬机器」测试要额外起一个实例，异常退出时也要收尸
const extraServers = [];

// F10 落地后，新建账号首登会被服务端强制改密（mustChangePassword）。
// 绝大多数分节验证的不是这件事，所以这里用一次**管理员显式重置口令**把口令"落定"
// （与用户自己在设置页改密等价：mustChangePassword=false，会话版本轮换）。
// 强制改密本身由末尾 == 55 == 的专门断言覆盖；这里不改变任何既有断言的语义。
async function settlePassword(base, adminHeaders, username, password) {
  const us = await (await fetch(`${base}/api/users`, { headers: adminHeaders })).json();
  const u = (us.users || []).find((x) => x.username === username);
  if (!u) throw new Error(`settlePassword: 找不到用户 ${username}`);
  const r = await fetch(`${base}/api/users/${u.id}`, {
    method: 'PUT', headers: adminHeaders, body: JSON.stringify({ password }),
  });
  if (!r.ok) throw new Error(`settlePassword: 重置 ${username} 失败 HTTP ${r.status}`);
}

const BASE = `http://127.0.0.1:${PORT}`;

async function waitReady(timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 分域模块共享的可变上下文：夹具 + 跨段复用的状态（由各模块末尾写回 S）
const S = {
  ROOT, PORT, STUB_PORT, S3_PORT, WEBHOOK_PORT, ACCOUNT_ID, PNG,
  BASE, DATA, ENV,
  stub, s3Stub, hookServer, seen, s3Seen, s3Store, mpuStore, hookSeen,
  startServer, waitReady, settlePassword, check, extraServers,
  require, DNSTools, s3mod, cryptoMod,
  server: null,
};

export { S, stats, check, BASE, DATA, ENV, PORT, STUB_PORT, ROOT };
