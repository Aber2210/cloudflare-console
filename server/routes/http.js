// routes/http.js — 路由层公共 HTTP 助手：请求体/响应、鉴权、写与登录限流、指标与探测
// 由 router.js 拆出；纯路由分发见 router.js，按域路由见 routes/*.js。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');
const net = require('node:net');
const { envInt } = require('../util');
const store = require('../store');
const alertEngine = require('../alerts');
const autobackup = require('../autobackup');
const metrics = require('../metrics');
const { cfRequest } = require('../cf');
const { zoneDailyQuery, assertGraphqlOk } = require('../graphql');
const { verifySession } = require('../crypto');

const SESSION_TTL = 12 * 60 * 60 * 1000;

// 写操作限流：登录有自己的双维度限流，但登录之后的写入（代理转发、导出、批量操作、R2 上传）
// 此前完全没有节流——一个被盗会话或写错的脚本就能把上游配额打满。令牌桶，按「IP+用户」计。
const WRITE_RATE_PER_MIN = (() => {
  const n = Number(process.env.WRITE_RATE_PER_MIN);
  if (!Number.isFinite(n) || n <= 0) return 120;
  return Math.min(Math.max(Math.round(n), 1), 10000);
})();
const writeBuckets = new Map(); // `${ip}|${userId}` / `user|${userId}` → { tokens, at }
// F32：无上限的 Map 是内存增长的入口。IP 维度在 TRUST_PROXY=1 时可被客户端伪造，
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

// F2：双维令牌桶。IP 来自客户端提交的 XFF（可伪造），而「用户」维度伪造不了；
// 两个桶都有 token 才放行，于是换 IP 不能把写限流整体甩掉。
function takeWriteTokens(ip, userId, now) {
  const byIp = takeWriteToken(`${ip}|${userId}`, now);
  const byUser = takeWriteToken(`user|${userId}`, now);
  return byIp && byUser;
}

/** 常量时间比较：避免用 === 比较令牌时泄露前缀匹配长度 */
function safeEqual(a, b) {
  const A = Buffer.from(String(a || ''));
  const B = Buffer.from(String(b || ''));
  return A.length === B.length && nodeCrypto.timingSafeEqual(A, B);
}

/** /metrics 的指标快照（只取聚合规模，不含域名/凭据名） */
function metricsBody() {
  let ready = false;
  try { fs.accessSync(store.DATA_DIR, fs.constants.R_OK | fs.constants.W_OK); ready = probeState.ok; } catch { ready = false; }
  let accounts = 0;
  let users = 0;
  let alertsEnabled = 0;
  let abEnabled = false;
  let abLast = null;
  try { accounts = store.listAccounts().length; } catch { /* 读不到就不报 */ }
  try { users = store.listUsers().filter((u) => !u.disabled).length; } catch { /* ignore */ }
  try { alertsEnabled = store.listAlerts().filter((a) => a.enabled).length; } catch { /* ignore */ }
  let alertRetries = 0;
  try { alertRetries = alertEngine.engineInfo().pendingRetries || 0; } catch { /* ignore */ }
  try {
    const st = autobackup.publicState();
    abEnabled = !!st.enabled;
    if (st.lastRun && st.lastRun.at) abLast = Math.round(Date.parse(st.lastRun.at) / 1000);
  } catch { /* ignore */ }
  return metrics.render({
    ready, accounts, users, alertsEnabled, alertRetries,
    autobackupEnabled: abEnabled, autobackupLastSuccess: abLast,
  });
}

// 运行环境与「实现细节提示」开关：
//   APP_ENV=production（默认）→ 界面上不出现容器命令、内部目录路径、环境变量名这类
//                               "只有部署者才需要知道"的文案；功能语义本身一律保留。
//   APP_ENV=preview|local     → 显示这些提示（自建/联调时更有用）。
//   DEV_HINTS=on|off          → 显式覆盖上面的推断（例如 production 里临时打开排障）。
const APP_ENV = String(process.env.APP_ENV || 'production').trim().toLowerCase() || 'production';
const HINTS_ENABLED = (() => {
  const v = String(process.env.DEV_HINTS || '').trim().toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(v)) return true;
  if (['0', 'off', 'false', 'no'].includes(v)) return false;
  // 认不出的取值当作"没设置"，跟着 APP_ENV 走 —— 可预测比"猜一个"重要
  return APP_ENV !== 'production';
})();
// 恢复事件每次启动只写一条审计（避免每个用户登录都刷一遍）
let recoveriesAudited = false;
function wasRecoveriesAudited() { return recoveriesAudited; }
function markRecoveriesAudited() { recoveriesAudited = true; }
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// F2：XFF 的"最左"不可信——反向代理的常见写法 $proxy_add_x_forwarded_for 会把客户端
// 自带的值原样保留在最左，取首段等于取攻击者填的字符串。改为从右往左数第 HOPS 跳
// （右侧才是代理链真正追加出来的末端），默认 1 = 直连一层代理。
const TRUST_PROXY_HOPS = (() => {
  const n = Number(process.env.TRUST_PROXY_HOPS);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(Math.max(Math.round(n), 1), 8);
})();
const PROXY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_BODY_DEFAULT = 10 * 1024 * 1024;

// ---------- 登录限流（双维度 + 全局兜底 + TTL 清理） ----------
const attempts = new Map(); // `${ip}|${user}` → { fails, lockedUntil, last }
// F3：全局兜底按网段聚合，而不是全体共用一个计数器——否则任何人发 40 次失败就能锁死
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
// 宁可让爆破脚本多刷一些 401，也不能让任何人用失败次数把某个账号锁死（F3 的教训）。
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
  const now = Date.now();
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

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const hops = String(xff).split(',').map((s) => s.trim()).filter(Boolean);
      // F2：从右侧取——左侧可以完全由客户端决定
      const picked = hops[hops.length - TRUST_PROXY_HOPS];
      if (picked) return picked;
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function json(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

// KV 导出的空闲超时：客户端"不读也不关"时，drain/close/error 一个都不会发生
const KV_EXPORT_IDLE_MS = envInt('KV_EXPORT_IDLE_MS', 60000, 1000, 600000);
// 导出总时长上限：慢而持续的客户端每次 drain 都会重置空闲计时，必须有总量兜底
const KV_EXPORT_TOTAL_MS = envInt('KV_EXPORT_TOTAL_MS', 600000, 2000, 3600000);
// 文案单位：不足 1 分钟按秒说，别把 2s 的测试值写成「0 分钟」
const KV_EXPORT_TOTAL_LABEL = KV_EXPORT_TOTAL_MS >= 60000
  ? `${Math.round(KV_EXPORT_TOTAL_MS / 60000)} 分钟`
  : `${Math.round(KV_EXPORT_TOTAL_MS / 1000)} 秒`;

/**
 * R2-11：等一次 drain。
 *
 * 旧写法 `Promise.race([once(res,'drain'), once(res,'close')])` 的问题：race 的**败者**
 * 不会摘掉自己的监听器（`once` 同时挂 drain/close/error + 一个悬挂 Promise）。
 * 慢速客户端导出 2000 个 key 时，每个背压周期泄漏 2 个监听器，最终刷出
 * `MaxListenersExceededWarning: 11 close listeners added to [ServerResponse]`。
 * 这里手写：任一事件发生就把三个监听器全部 off 并 settle（幂等）。
 *
 * F-05：**必须带超时**。半开连接（客户端暂停读取但不断开）既不产生 drain 也不产生
 * close/error，而 `server.timeout` 默认 0——旧实现会在这里永久 pending，handler 不返回、
 * `finally` 里的审计永远不落。返回值说明为什么结束，调用方据此决定是继续还是断开。
 */
function waitDrain(res, timeoutMs = KV_EXPORT_IDLE_MS) {
  return new Promise((resolve) => {
    // R3：事件可能**已经发生过**。客户端在上一轮等待里断开时，`close` 已被消费，
    // 而 `res.write()` 在已销毁的响应上只返回 false、不抛错也不再来 drain——
    // 于是新挂的三个监听器永远等不到事件，handler 卡死、finally 里的审计也不执行。
    // 入口先短接，调用方在 await 之后还要再判一次（见 KV 导出循环）。
    if (res.destroyed || res.writableEnded) return resolve('closed');
    let settled = false;
    let timer = null;
    const finish = (why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      resolve(why);
    };
    const onDrain = () => finish('drain');
    const onClose = () => finish('closed');
    res.on('drain', onDrain);
    res.on('close', onClose);
    res.on('error', onClose);
    timer = setTimeout(() => finish('timeout'), timeoutMs);
    if (timer.unref) timer.unref();
  });
}

function readBody(req, limit = MAX_BODY_DEFAULT) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > limit) {
      const e = new Error(`请求体超过 ${Math.round(limit / 1048576)}MB 限制`);
      e.status = 413;
      return reject(e);
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.pause();
        const e = new Error(`请求体超过 ${Math.round(limit / 1048576)}MB 限制`);
        e.status = 413;
        reject(e);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const e = new Error('请求体不是合法 JSON');
    e.status = 400;
    throw e;
  }
}

function getAuth(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  const cfg = store.getConfig();
  // 分两步：先只验签与过期，再按用户名取出用户，用该用户自己的 sessionVersion 校验
  // （这样单个用户改密/登出只影响自己，而不是把全员踢下线）
  const payload = verifySession(m[1], cfg.jwtSecret);
  if (!payload || !payload.u) return null;
  const user = store.findUserByName(payload.u);
  if (!user || user.disabled) return null;
  if (payload.sv !== user.sessionVersion) return null;
  return { ...payload, user, role: user.role, username: user.username };
}

function requireAuth(req, res) {
  const auth = getAuth(req);
  if (!auth) {
    json(res, 401, { error: '未登录或会话已失效，请重新登录' });
    return null;
  }
  return auth;
}

// 路径安全策略（写区域划分 writeAreaOf / 令牌端点拦截 blockedPath / 代理路径判定 checkProxyPath）
// 见 ./path-policy.js：纯函数、无 I/O，可独立单测（scripts/path-policy-test.mjs）。

// ---------- 分析结果缓存（避免总览频繁打 GraphQL） ----------
// 两项均可由环境变量调整：TTL（毫秒）与单账户参与汇总的最大域名数
const analyticsCache = new Map(); // `${zoneTag}|${days}` → { at, data }
const ANALYTICS_TTL = envInt('ANALYTICS_TTL_MS', 5 * 60 * 1000, 1000, 60 * 60 * 1000);
const OVERVIEW_TRAFFIC_ZONES = envInt('OVERVIEW_TRAFFIC_ZONES', 20, 1, 100);
const TRAFFIC_CONCURRENCY = envInt('OVERVIEW_CONCURRENCY', 4, 1, 10);

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) || 0 }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      try { out[idx] = await fn(items[idx], idx); }
      catch (e) { out[idx] = { error: e.message }; }
    }
  });
  await Promise.all(workers);
  return out;
}

async function zoneTraffic(token, zoneTag, days) {
  const key = `${zoneTag}|${days}`;
  const hit = analyticsCache.get(key);
  if (hit && Date.now() - hit.at < ANALYTICS_TTL) return hit.data;
  if (analyticsCache.size > 500) analyticsCache.clear();

  const { query } = zoneDailyQuery(zoneTag, days,
    'dimensions{date} sum{requests pageViews cachedRequests bytes cachedBytes threats} uniq{uniques}');

  const r = await cfRequest({
    token, method: 'POST', path: '/graphql',
    body: JSON.stringify({ query }), contentType: 'application/json', timeoutMs: 12000,
  });
  // U09：上游错误/限流（GraphQL errors 或非 2xx/非 JSON）不能当成"0 流量"缓存下来，
  // 否则 5 分钟内总览都显示 0 且没有任何错误提示。抛错交给上层 mapLimit 记为 { error }。
  const j = assertGraphqlOk(r);
  const groups = (j.data && j.data.viewer && j.data.viewer.zones
    && j.data.viewer.zones[0] && j.data.viewer.zones[0].httpRequests1dGroups) || [];
  const acc = { requests: 0, pageViews: 0, cachedRequests: 0, bytes: 0, cachedBytes: 0, threats: 0, uniques: 0 };
  groups.forEach((g) => {
    acc.requests += g.sum?.requests || 0;
    acc.pageViews += g.sum?.pageViews || 0;
    acc.cachedRequests += g.sum?.cachedRequests || 0;
    acc.bytes += g.sum?.bytes || 0;
    acc.cachedBytes += g.sum?.cachedBytes || 0;
    acc.threats += g.sum?.threats || 0;
    acc.uniques += g.uniq?.uniques || 0;
  });
  analyticsCache.set(key, { at: Date.now(), data: acc });
  return acc;
}

// ---------- 数据目录"真能写"探测（供 /ready 用） ----------
// 权限位检查发现不了「磁盘满」和「只读挂载」，所以需要一次真实写入；
// 但真实写入在慢盘上要秒级（实测 2.5s），绝不能放在被高频轮询的请求路径上。
// 因此：后台每 60s 测一次，结果进缓存；/ready 只读缓存（恒毫秒级）；?deep=1 才同步测。
const PROBE_INTERVAL = 60 * 1000;
let probeState = { at: 0, ok: true, error: null };
let probeInflight = null;

function runProbe() {
  if (probeInflight) return probeInflight; // 并发调用复用同一次探测，不重复落盘
  probeInflight = (async () => {
    const file = path.join(store.DATA_DIR, '.ready-probe');
    try {
      // 只覆盖写、不删除。探测要回答的是"这个目录现在能不能写"，
      // 而 unlink 失败与写权限无关——曾经"写完就删"，结果在带 safe-delete 钩子/杀毒扫描的
      // 环境里删除报错，结论就被判成"不可写"，反而比不检查更误导。
      // 固定文件名 + 覆盖写还有个好处：不会每次探测都制造一个新文件。
      await fs.promises.writeFile(file, String(Date.now()), { mode: 0o600 });
      probeState = { at: Date.now(), ok: true, error: null };
    } catch (e) {
      probeState = { at: Date.now(), ok: false, error: String(e.code || e.message) };
    }
    return probeState;
  })();
  return probeInflight.finally(() => { probeInflight = null; });
}

const probeTimer = setInterval(() => { runProbe().catch(() => {}); }, PROBE_INTERVAL);
probeTimer.unref();
runProbe().catch(() => {}); // 启动即测一次（不阻塞监听）

/** 当前缓存的写盘探测结果（副本由调用方读取；后台每 60s 刷新） */
function probeSnapshot() { return probeState; }

module.exports = {
  SESSION_TTL, WRITE_RATE_PER_MIN, takeWriteTokens, safeEqual, metricsBody,
  APP_ENV, HINTS_ENABLED, PROXY_METHODS, MAX_BODY_DEFAULT,
  attempts, globalFails, userFails, globalKeyOf,
  MAX_FAILS, LOCK_MS, GLOBAL_WINDOW_MS, GLOBAL_MAX_FAILS,
  USER_FAILS_MAX, USER_WINDOW_MS,
  clientIp, json, KV_EXPORT_IDLE_MS, KV_EXPORT_TOTAL_MS, KV_EXPORT_TOTAL_LABEL,
  waitDrain, readBody, readJsonBody, getAuth, requireAuth,
  mapLimit, zoneTraffic, ANALYTICS_TTL, OVERVIEW_TRAFFIC_ZONES, TRAFFIC_CONCURRENCY,
  runProbe, probeSnapshot, wasRecoveriesAudited, markRecoveriesAudited,
};
