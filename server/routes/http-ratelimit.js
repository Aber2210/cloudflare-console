// routes/http-ratelimit.js — 写操作令牌桶与登录失败限流（双维度 + 网段兜底 + 纯用户维度 + TTL 清理）
'use strict';
const clock = require('../clock');
const net = require('node:net');

// 写操作限流：登录有自己的双维度限流，但登录之后的写入（代理转发、导出、批量操作、R2 上传）
// 此前完全没有节流——一个被盗会话或写错的脚本就能把上游配额打满。令牌桶，按「IP+用户」计。
const WRITE_RATE_PER_MIN = (() => {
  const n = Number(process.env.WRITE_RATE_PER_MIN);
  if (!Number.isFinite(n) || n <= 0) return 120;
  return Math.min(Math.max(Math.round(n), 1), 10000);
})();
const writeBuckets = new Map(); // `${ip}|${userId}` / `user|${userId}` → { tokens, at }
// 写令牌桶 Map 上限：无上限的 Map 是内存增长的入口。IP 维度在 TRUST_PROXY=1 时可被客户端伪造，
// 因此必须有硬上限：超限按插入序淘汰最旧的一批（与 zoneaccess 的缓存同款写法）。
// 用户维度的键数量天然受用户数限制，真正会膨胀的是 IP 维度。
const WRITE_BUCKET_MAX = 10000;
function evictWriteBuckets() {
  if (writeBuckets.size <= WRITE_BUCKET_MAX) return;
  const drop = Math.max(1, writeBuckets.size - WRITE_BUCKET_MAX);
  let i = 0;
  for (const k of writeBuckets.keys()) {
    writeBuckets.delete(k);
    if (++i >= drop) break;
  }
}
function takeWriteToken(key, now) {
  const cap = WRITE_RATE_PER_MIN;
  const b = writeBuckets.get(key);
  if (!b) {
    writeBuckets.set(key, { tokens: cap - 1, at: now });
    evictWriteBuckets();
    return true;
  }
  const refill = ((now - b.at) / 60000) * cap; // 一分钟补满一整桶
  b.tokens = Math.min(cap, b.tokens + refill);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// XFF/双维限流：双维令牌桶。IP 来自客户端提交的 XFF（可伪造），而「用户」维度伪造不了；
// 两个桶都有 token 才放行，于是换 IP 不能把写限流整体甩掉。
function takeWriteTokens(ip, userId, now) {
  const byIp = takeWriteToken(`${ip}|${userId}`, now);
  const byUser = takeWriteToken(`user|${userId}`, now);
  return byIp && byUser;
}

// ---------- 登录限流（双维度 + 全局兜底 + TTL 清理） ----------
const attempts = new Map(); // `${ip}|${user}` → { fails, lockedUntil, last }
// 全局失败按网段兜底：全局兜底按网段聚合，而不是全体共用一个计数器——否则任何人发 40 次失败就能锁死
// 所有用户（含管理员）的登录入口，且可持续续期。
const globalFails = new Map(); // 网段 → { fails, windowStart }
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;
const GLOBAL_WINDOW_MS = 5 * 60 * 1000;
const GLOBAL_MAX_FAILS = 40;

// R2-9：**纯用户维度**的失败计数，与 (IP, 用户名) 的 5 次锁定并存。
// 为什么需要它：`(IP, 用户名)` 在两种真实部署下会失效——① 反向代理把 XFF 写成透传
// （$http_x_forwarded_for），IP 完全由客户端决定；② IPv6 下按 /64 聚合，攻击者可跨 /64
// 轮换。两种情况下同一账号的可尝试次数从 5 次变成"每个 IP 5 次"。
// 阈值放宽到 20 次 / 5 分钟，且**只作用于失败响应**：正确口令永远能登录——
// 宁可让爆破脚本多刷一些 401，也不能让任何人用失败次数把某个账号锁死（全局失败按网段兜底的教训）。
const userFails = new Map(); // `u|${username}` → { fails, windowStart, last }
const USER_FAILS_MAX = 20;
const USER_WINDOW_MS = 5 * 60 * 1000;

/** IPv6 文本 → 展开为 8 组并取前 4 组（/64）；非法文本返回 null */
function ipv6Prefix64(text) {
  const clean = text.split('%')[0]; // 去掉 zone id（fe80::1%eth0）
  if (!net.isIPv6(clean)) return null;
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const parts = [];
  for (const g of groups.slice(0, 4)) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    parts.push(parseInt(g, 16).toString(16));
  }
  return `${parts.join(':')}::/64`;
}

/**
 * 全局失败兜底的分桶键：IPv4 取 /24、IPv6 取 /64（按 16 字节展开后归一化，零压缩写法不影响结果）；
 * 认不出的文本统一归 unknown——旧实现按字符串前 4 组拼键，`2001:db8::1` 与 `2001:db8:0:0:1::1`
 * 会落入不同桶，同一 /64 内换写法即可绕过全局兜底。
 */
function globalKeyOf(ip) {
  const raw = String(ip || '').trim();
  if (!raw) return 'unknown';
  const s = raw.replace(/^::ffff:/i, '').replace(/^\[|\]$/g, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(s);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (s.includes(':')) return ipv6Prefix64(s) || 'unknown';
  return 'unknown';
}

const cleanupTimer = setInterval(() => {
  const now = clock.now();
  for (const [k, v] of attempts) {
    if ((!v.lockedUntil || v.lockedUntil < now) && now - v.last > 10 * 60 * 1000) attempts.delete(k);
  }
  if (attempts.size > 5000) attempts.clear(); // 极端情况下的内存保护
  for (const [k, v] of userFails) {
    if (now - v.windowStart > USER_WINDOW_MS) userFails.delete(k);
  }
  if (userFails.size > 5000) userFails.clear();
  for (const [k, v] of globalFails) {
    if (now - v.windowStart > GLOBAL_WINDOW_MS) globalFails.delete(k);
  }
  if (globalFails.size > 5000) globalFails.clear();
}, 60 * 1000);
cleanupTimer.unref();

module.exports = {
  WRITE_RATE_PER_MIN, takeWriteTokens,
  attempts, globalFails, userFails, globalKeyOf,
  MAX_FAILS, LOCK_MS, GLOBAL_WINDOW_MS, GLOBAL_MAX_FAILS,
  USER_FAILS_MAX, USER_WINDOW_MS,
};
