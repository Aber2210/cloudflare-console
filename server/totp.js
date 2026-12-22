// server/totp.js — RFC 6238 TOTP（6 位 / 30 秒 / HMAC-SHA1）与一次性恢复码（零依赖）
// 纯函数模块：不读写 store、不碰文件，便于单测与运行时自检复算测试向量。
'use strict';
const crypto = require('node:crypto');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// 恢复码字母表刻意去掉 0/O/1/I 等易混字符；长度 12（约 60 bit 熵），展示为 XXXX-XXXX-XXXX
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_LEN = 12;

/** Base32 编码（无 padding，RFC 4648 大写） */
function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** Base32 解码（忽略空白、连字符、padding 与大小写）；非法字符返回 null */
function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[\s=-]/g, '');
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 生成 20 字节随机密钥（160 bit，SHA-1 推荐长度）的 Base32 表示 */
function generateSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

/** HOTP（RFC 4226）：HMAC-SHA1 + 动态截断 */
function hotp(secretBuf, counter, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const off = digest[digest.length - 1] & 0x0f;
  const bin = ((digest[off] & 0x7f) << 24)
    | (digest[off + 1] << 16)
    | (digest[off + 2] << 8)
    | digest[off + 3];
  return String(bin % (10 ** digits)).padStart(digits, '0');
}

/** 指定时刻的动态码（测试/脚本用）；secret 非法时返回 null */
function codeAt(secret, now = Date.now(), { step = 30, digits = 6 } = {}) {
  const buf = base32Decode(secret);
  if (!buf || buf.length === 0) return null;
  const counter = Math.floor(Number(now) / 1000 / step);
  if (!Number.isFinite(counter) || counter < 0) return null;
  return hotp(buf, counter, digits);
}

function safeEqualStr(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/**
 * 校验动态码：允许前后 ±window 个时间步（默认 ±1，即 30 秒时钟偏差）。
 * 返回 { ok, step }，step 供调用方做防重放（必须严格大于上次已用步）。
 */
function verify(secret, code, { now = Date.now(), window = 1, step = 30, digits = 6 } = {}) {
  const c = String(code || '').trim();
  if (!new RegExp(`^\\d{${digits}}$`).test(c)) return { ok: false };
  const buf = base32Decode(secret);
  if (!buf || buf.length === 0) return { ok: false };
  const counter = Math.floor(Number(now) / 1000 / step);
  for (let off = -window; off <= window; off++) {
    const s = counter + off;
    if (s < 0) continue;
    if (safeEqualStr(hotp(buf, s, digits), c)) return { ok: true, step: s };
  }
  return { ok: false };
}

/** otpauth:// URI，供身份验证器扫码/手输 */
function otpauthUri({ username, issuer = 'Cloudflare Console', secret, digits = 6, period = 30 }) {
  const label = encodeURIComponent(`${issuer}:${username}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${iss}`
    + `&algorithm=SHA1&digits=${digits}&period=${period}`;
}

/** 生成一次性恢复码（默认 8 个，形如 ABCD-EFGH-IJKL） */
function generateRecoveryCodes(count = 8) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(RECOVERY_LEN);
    let s = '';
    for (let j = 0; j < RECOVERY_LEN; j++) s += RECOVERY_ALPHABET[raw[j] % RECOVERY_ALPHABET.length];
    out.push(`${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`);
  }
  return out;
}

/** 恢复码规范化（大写、去分隔符）；比对与哈希都用它，避免大小写/空格差异导致误判 */
function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 恢复码哈希（只存哈希；原始恢复码只在启用响应里出现一次） */
function hashRecoveryCode(code) {
  return crypto.createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}

module.exports = {
  base32Encode, base32Decode, generateSecret, hotp, codeAt, verify,
  otpauthUri, generateRecoveryCodes, normalizeRecoveryCode, hashRecoveryCode,
  safeEqualStr,
};
