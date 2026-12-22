// crypto.js — 密码哈希 / 令牌加密 / 会话签名（零依赖，node:crypto）
'use strict';
const clock = require('./clock');
const crypto = require('node:crypto');

// scrypt 参数：OWASP 建议 N>=2^15；此处默认 2^16（约 300-400ms/次），可用 SCRYPT_N 覆盖
const SCRYPT_OPTS = {
  N: Number(process.env.SCRYPT_N || 65536),
  r: 8,
  p: 1,
  maxmem: 256 * 1024 * 1024,
};

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64, SCRYPT_OPTS).toString('hex');
  return { salt, hash };
}

// scrypt 运行在 libuv 线程池（Node 默认 4 线程，与 dns.lookup 等共享）。异步化后若请求并发无上限，
// 多个登录/改密/备份同时派生会占满线程池，拖慢 DNS 解析与其它异步任务。这里做进程内小并发闸门，
// 默认 2（可用 SCRYPT_CONCURRENCY 调为 1-8）。
const SCRYPT_CONCURRENCY = (() => {
  const n = Number(process.env.SCRYPT_CONCURRENCY);
  if (!Number.isFinite(n) || n <= 0) return 2;
  return Math.min(Math.max(Math.round(n), 1), 8);
})();
// 等待队列上限（默认 64，0 表示不允许排队）：未认证请求轮换用户名即可不断堆积等待中的
// scrypt 任务（每次 ~0.3s），无界队列会把内存与延迟一起拖垮。超限直接拒绝（503 语义，
// 由调用方决定如何呈现），不再把请求挂起。
const SCRYPT_MAX_QUEUE = (() => {
  const n = Number(process.env.SCRYPT_MAX_QUEUE);
  if (!Number.isFinite(n) || n < 0) return 64;
  return Math.min(Math.round(n), 10000);
})();
let scryptRunning = 0;
const scryptWaiters = [];
function runScryptQueued(job) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      scryptRunning -= 1;
      const next = scryptWaiters.shift();
      if (next) next();
    };
    const start = () => {
      scryptRunning += 1;
      job().then(
        (v) => { finish(); resolve(v); },
        (e) => { finish(); reject(e); }
      );
    };
    if (scryptRunning < SCRYPT_CONCURRENCY) start();
    else if (scryptWaiters.length >= SCRYPT_MAX_QUEUE) {
      const e = new Error('密码校验任务繁忙，请稍后重试');
      e.code = 'SCRYPT_BUSY';
      e.status = 503;
      reject(e);
    } else scryptWaiters.push(start);
  });
}

/**
 * 异步 scrypt：异步版。scryptSync 在请求线程里跑 0.33 秒 = 全进程停摆（含健康检查与代理），
 * 而建用户 / 改密是**任何已登录用户**都能触发的动作。启动路径仍用同步版（一次性、无并发）。
 */
async function hashPasswordAsync(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const dk = await scryptAsync(password, salt);
  return { salt, hash: dk.toString('hex') };
}

function scryptAsync(password, salt, keylen = 64, opts = SCRYPT_OPTS) {
  return runScryptQueued(() => new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, keylen, opts, (err, dk) => {
      if (err) reject(err); else resolve(dk);
    });
  }));
}

/** 取 scrypt 选项：调用方给了合法的 N（power of 2，1024..2^20）就按它算，否则回落当前默认 */
function scryptOptsFor(n) {
  if (Number.isInteger(n) && n >= 1024 && n <= 1048576 && (n & (n - 1)) === 0) {
    return {
      ...SCRYPT_OPTS,
      N: n,
      maxmem: Math.max(SCRYPT_OPTS.maxmem, 256 * n * (SCRYPT_OPTS.r || 8)),
    };
  }
  return SCRYPT_OPTS;
}

/**
 * U11：第四个参数 n 是记录里保存的 passN（可选，缺省用当前默认）。
 * 校验必须按**记录里保存的 passN** 派生：否则运维调整 SCRYPT_N 或把数据卷迁到不同配置的实例后，
 * 所有存量账号（含管理员）都会"用户名或密码错误"，等于锁死实例。
 */
async function verifyPasswordAsync(password, salt, expectedHash, n) {
  try {
    const dk = await scryptAsync(password, salt, 64, scryptOptsFor(n));
    const expected = Buffer.from(expectedHash, 'hex');
    return dk.length === expected.length && crypto.timingSafeEqual(dk, expected);
  } catch {
    return false;
  }
}

// 用于用户名不存在时消耗等量计算，消除时序侧信道。
// 异步 scrypt：改为惰性生成——模块加载期跑一次 scrypt 会拖慢启动，且它对任何请求都没有价值。
// 生成也走异步（并复用并发闸门）：首次失败登录不再同步阻塞事件循环约 433ms。
let DUMMY = null;
let dummyPromise = null;
async function dummyCredentialsAsync() {
  if (DUMMY) return DUMMY;
  if (!dummyPromise) {
    dummyPromise = hashPasswordAsync(crypto.randomBytes(24).toString('hex'))
      .then((d) => { DUMMY = d; return d; })
      .finally(() => { dummyPromise = null; });
  }
  return dummyPromise;
}

async function burnPasswordCheck(password) {
  const d = await dummyCredentialsAsync();
  await verifyPasswordAsync(password, d.salt, d.hash);
  return false;
}

// ---------- AES-256-GCM（AAD 绑定账户 id，防密文跨记录搬运） ----------
// HKDF 派生：无需慢哈希（输入本身是高熵密钥），且对人为口令也有域分离
function deriveKey(secret) {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(String(secret)), 'cf-console-enc-v2', 'aes-256-gcm-token-key', 32)
  );
}

function encryptText(plain, key, aad = '') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return {
    v: 2,
    data: enc.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

function decryptText(payload, key, aad = '') {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------- 口令包裹（用于备份包） ----------
// 和 Token 加密的区别：这里的输入是**人给的口令**（低熵），所以必须走慢哈希 scrypt；
// KDF 参数随包一起保存（换台机器、改过 SCRYPT_N 也能解开），但反解时一律**钳制**——
// 否则一个恶意备份包可以声明 N=2^30 把进程内存打爆。
const WRAP = { N: SCRYPT_OPTS.N, r: 8, p: 1 };
const WRAP_LIMIT = 2 ** 21; // N*r 上限：128*2^21 ≈ 256 MB 内存
const wrapMaxmem = (N, r) => Math.max(64 * 1024 * 1024, 256 * N * r);

function encryptEnvelope(plaintext, kdf, salt, key, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return {
    kdf: { algo: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: enc.toString('base64'),
  };
}

function wrapWithPassphrase(plaintext, passphrase, aad = '') {
  const salt = crypto.randomBytes(16);
  const kdf = { ...WRAP };
  const key = crypto.scryptSync(String(passphrase), salt, 32, {
    N: kdf.N, r: kdf.r, p: kdf.p, maxmem: wrapMaxmem(kdf.N, kdf.r),
  });
  return encryptEnvelope(plaintext, kdf, salt, key, aad);
}

/** 请求路径专用异步版：与同步版共用信封构造与参数校验，避免两份实现漂移 */
async function wrapWithPassphraseAsync(plaintext, passphrase, aad = '') {
  const salt = crypto.randomBytes(16);
  const kdf = { ...WRAP };
  const key = await scryptAsync(passphrase, salt, 32, {
    N: kdf.N, r: kdf.r, p: kdf.p, maxmem: wrapMaxmem(kdf.N, kdf.r),
  });
  return encryptEnvelope(plaintext, kdf, salt, key, aad);
}

function parseEnvelope(wrapped) {
  const w = wrapped || {};
  const k = w.kdf || {};
  if (k.algo !== 'scrypt' || w.cipher !== 'aes-256-gcm') {
    throw new Error('备份包的加密参数无法识别');
  }
  const N = Math.round(Number(k.N));
  const r = Math.round(Number(k.r));
  const p = Math.round(Number(k.p));
  if (![N, r, p].every((x) => Number.isFinite(x) && x > 0)) throw new Error('备份包的 KDF 参数异常');
  if (N < 1024 || N > 262144 || r > 16 || p > 4 || N * r > WRAP_LIMIT) {
    throw new Error('备份包的 KDF 参数超出允许范围');
  }
  const salt = Buffer.from(String(k.salt || ''), 'base64');
  if (salt.length < 8 || salt.length > 64) throw new Error('备份包的 salt 异常');
  const iv = Buffer.from(String(w.iv || ''), 'base64');
  const tag = Buffer.from(String(w.tag || ''), 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('备份包的密文结构异常');
  return { w, N, r, p, salt, iv, tag };
}

function decryptEnvelope(env, key, aad) {
  const { w, iv, tag } = env;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(tag);
  let out;
  try {
    out = Buffer.concat([decipher.update(Buffer.from(String(w.data || ''), 'base64')), decipher.final()]);
  } catch {
    // GCM 校验失败既可能是口令错，也可能是包被改过——对外不区分（避免成为口令探测的预言机）
    throw new Error('口令错误或备份包已损坏');
  }
  return out.toString('utf8');
}

function unwrapWithPassphrase(wrapped, passphrase, aad = '') {
  const env = parseEnvelope(wrapped);
  const key = crypto.scryptSync(String(passphrase), env.salt, 32, {
    N: env.N, r: env.r, p: env.p, maxmem: wrapMaxmem(env.N, env.r),
  });
  return decryptEnvelope(env, key, aad);
}

/** 请求路径专用异步版 */
async function unwrapWithPassphraseAsync(wrapped, passphrase, aad = '') {
  const env = parseEnvelope(wrapped);
  const key = await scryptAsync(passphrase, env.salt, 32, {
    N: env.N, r: env.r, p: env.p, maxmem: wrapMaxmem(env.N, env.r),
  });
  return decryptEnvelope(env, key, aad);
}

// ---------- 会话令牌（HMAC-SHA256 签名） ----------
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

function signSession(payload, secret, ttlMs) {
  const body = { ...payload, iat: clock.now(), exp: clock.now() + ttlMs };
  const data = b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

/**
 * 校验会话签名与过期时间（只验 HMAC 与 exp；会话版本与用户状态的比对由调用方 getAuth 负责）。
 * @param {string} token
 * @param {string} secret
 */
function verifySession(token, secret) {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot < 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(b64urlDecode(data).toString('utf8'));
    if (!payload.exp || payload.exp < clock.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function randomId(bytes = 8) {
  return crypto.randomBytes(bytes).toString('hex');
}

module.exports = {
  hashPassword, hashPasswordAsync, verifyPasswordAsync, burnPasswordCheck,
  deriveKey, encryptText, decryptText,
  wrapWithPassphrase, wrapWithPassphraseAsync,
  unwrapWithPassphrase, unwrapWithPassphraseAsync,
  signSession, verifySession, randomId,
  SCRYPT_N: SCRYPT_OPTS.N,
};
