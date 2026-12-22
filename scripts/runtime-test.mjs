// scripts/runtime-test.mjs — 运行时自检（零依赖、不需要外部桩）：
// 验证 server/index.js 可导入（导入不自动监听/不退出进程）、port:0 随机端口启动返回实际端口、
// /api/health 可访问、close() 可重复调用并释放；由 npm run check 在每个 Node 版本上运行。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-rt-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
process.env.ADMIN_USER = 'runtime';
process.env.ADMIN_PASSWORD = 'Runtime-test-pass-123';
process.env.WRITE_RATE_PER_MIN = '120';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : `  ${extra}`}`);
  if (!ok) failed += 1;
};

let mod = null;
let importErr = '';
try { mod = require('../server/index.js'); } catch (e) { importErr = e.message; }
check('导入 server/index.js 成功且提供 start()', !!mod && typeof mod.start === 'function', importErr);
if (!mod) {
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}

let inst = null;
try {
  inst = await mod.start({ port: 0, host: '127.0.0.1' });
  check('port:0 启动返回实际绑定端口（>0）', Number.isInteger(inst.port) && inst.port > 0, String(inst.port));
  const r = await fetch(`http://127.0.0.1:${inst.port}/api/health`);
  const j = await r.json();
  check('随机端口上 /api/health 返回 ok:true', r.status === 200 && j.ok === true && j.version === 2, JSON.stringify(j));
  const page = await fetch(`http://127.0.0.1:${inst.port}/`);
  check('随机端口上静态首页可访问（text/html）', page.status === 200 && /text\/html/.test(page.headers.get('content-type') || ''));
} catch (e) {
  check('随机端口启动与访问', false, (e && e.stack) || String(e));
} finally {
  if (inst) {
    try { await inst.close(); } catch { /* 下面再次 close 验证幂等 */ }
  }
}
if (inst) {
  let second = true;
  try { await inst.close(); } catch { second = false; }
  check('close() 可重复调用（幂等）', second);
}

// ===== 时钟可注入：固定/推进时间控制租约、会话过期与写令牌桶 =====
{
  const clock = require('../server/clock.js');
  const { createLease } = require('../server/lease.js');
  const cryptoMod = require('../server/crypto.js');
  const ratelimit = require('../server/routes/http-ratelimit.js');
  let fakeNow = 1700000000000;
  let fakeMono = 1000;
  clock.setClock({ now: () => fakeNow, monoMs: () => fakeMono });
  try {
    check('注入时钟：now()/monoMs()/iso() 返回注入值',
      clock.now() === fakeNow && clock.monoMs() === fakeMono && clock.iso() === new Date(fakeNow).toISOString());

    const lease = createLease('runtime-test');
    const a = lease.tryAcquire(1000);
    check('注入时钟：首次获取租约成功', !a.busy && lease.held && a.startedAt === fakeNow);
    fakeNow += 500; fakeMono += 500;
    const busy = lease.tryAcquire(1000);
    check('注入时钟：租约未过期时返回 busy 且带 startedAt', busy.busy === true && busy.startedAt === a.startedAt);
    fakeNow += 600; fakeMono += 600;
    const b = lease.tryAcquire(1000);
    check('注入时钟：推进单调时钟超过租约后可接管（新令牌）', !b.busy && b.token !== a.token);
    check('注入时钟：被接管的旧令牌释放不生效', lease.release(a.token) === false && lease.held === true);
    check('注入时钟：当前持有者释放后解锁', lease.release(b.token) === true && lease.held === false);

    const tok = cryptoMod.signSession({ u: 'rt-user', sv: 'sv1' }, 'rt-secret', 1000);
    check('注入时钟：会话在有效期内通过', !!cryptoMod.verifySession(tok, 'rt-secret'));
    fakeNow += 1001;
    check('注入时钟：推进超过 TTL 后会话语义过期', cryptoMod.verifySession(tok, 'rt-secret') === null);

    fakeNow = 1700000000000;
    let okCount = 0;
    for (let i = 0; i < 120; i++) {
      if (ratelimit.takeWriteTokens('198.51.100.7', 'rt-token-user', fakeNow)) okCount += 1;
    }
    const over = ratelimit.takeWriteTokens('198.51.100.7', 'rt-token-user', fakeNow);
    check('注入时钟：写令牌桶用尽后拒绝（120 次后）', okCount === 120 && over === false, `ok=${okCount} over=${over}`);
    fakeNow += 60000;
    check('注入时钟：注入时钟前进 60s 后令牌桶回填',
      ratelimit.takeWriteTokens('198.51.100.7', 'rt-token-user', fakeNow) === true);
  } finally {
    clock.resetClock();
  }
  check('resetClock 后恢复系统时钟', Math.abs(clock.now() - Date.now()) < 5000 && clock.monoMs() > 0);
}

// ===== TOTP（RFC 4226/6238）与一次性恢复码 =====
{
  const totp = require('../server/totp.js');
  const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
  check('TOTP：RFC 4648 测试密钥编码 = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    secret === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', secret);
  check('TOTP：RFC 6238 向量（T=59s 的 6 位码 = 287082）',
    totp.codeAt(secret, 59000) === '287082', String(totp.codeAt(secret, 59000)));
  const at59 = totp.verify(secret, '287082', { now: 59000 });
  check('TOTP：verify 命中当前步并返回步号（防重放依据）',
    at59.ok === true && at59.step === 1, JSON.stringify(at59));
  const prev = totp.codeAt(secret, 29000);
  const next = totp.codeAt(secret, 89000);
  check('TOTP：±1 步窗口接受相邻步、window=0 与窗口外/非法格式拒绝',
    totp.verify(secret, prev, { now: 59000 }).ok === true
      && totp.verify(secret, next, { now: 59000 }).ok === true
      && totp.verify(secret, prev, { now: 59000, window: 0 }).ok === false
      && totp.verify(secret, totp.codeAt(secret, 149000), { now: 59000 }).ok === false
      && totp.verify(secret, '12ab56', { now: 59000 }).ok === false);
  check('TOTP 密钥解码：小写/带空格与连字符都接受，非法字符返回 null',
    totp.base32Decode('gezd gnbv-gy3t qojq') !== null && totp.base32Decode('INVALID!1') === null);
  const codes = totp.generateRecoveryCodes();
  check('恢复码：8 个 XXXX-XXXX-XXXX 格式且互不相同',
    codes.length === 8 && codes.every((c) => /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c))
      && new Set(codes).size === 8, JSON.stringify(codes.slice(0, 2)));
  check('恢复码哈希：规范化大小写/分隔符后一致，且哈希不等于明文',
    totp.hashRecoveryCode(codes[0]) === totp.hashRecoveryCode(codes[0].toLowerCase().replace(/-/g, ' '))
      && !totp.hashRecoveryCode(codes[0]).includes(codes[0].replace(/-/g, '')));
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`RUNTIME CHECK: FAIL (${failed})`);
  process.exit(1);
}
console.log('RUNTIME CHECK: PASS');
