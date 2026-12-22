// alerts.js — 告警规则评估与 Webhook 推送（零依赖）
//
// 设计取舍：
// 1. 评估在服务端定时进行，而不是浏览器打开时才算——否则没人看控制台就永远不告警。
// 2. Webhook 目标由管理员填写，属于「服务端向任意 URL 发起请求」，因此默认拒绝
//    私网/回环地址，并在请求时把解析结果钉死（防 DNS rebinding）。
// 3. 冷却窗口只在实际投递成功后生效，避免「一次失败静默半小时」。
'use strict';
const store = require('./store');
// GraphQL 走 cfRequest 而不是 cfCall：它返回 {data:...} 而非 {success:true,result:...}
const { cfCall, cfRequest } = require('./cf');
const { zoneDailyQuery, assertGraphqlOk } = require('./graphql');
const { randomId } = require('./crypto');
const { envInt, monoMs, mapLimitStrict } = require('./util');
const {
  deliver, scheduleRetry, pendingRetryInfo, assertWebhookUrl, ALERT_RETRY_MAX, ALERT_RETRY_BASE_MS,
} = require('./alert-webhook');


const ALERT_TYPES = {
  cert_expiry: {
    label: '证书即将到期',
    unit: '天',
    defaultThreshold: 14,
    min: 1,
    max: 90,
    hint: '距最近一张有效证书过期不足阈值时告警',
  },
  traffic_spike: {
    label: '流量突增',
    unit: '倍',
    defaultThreshold: 3,
    min: 1.2,
    max: 50,
    hint: '当日请求数达到前 7 日均值的倍数时告警',
  },
  http_5xx: {
    label: '5xx 错误率',
    unit: '%',
    defaultThreshold: 5,
    min: 0.1,
    max: 100,
    hint: '当日 5xx 响应占比超过阈值时告警',
  },
  worker_errors: {
    label: 'Worker 异常率',
    unit: '%',
    defaultThreshold: 5,
    min: 0.1,
    max: 100,
    hint: 'Worker 调用中抛错占比超阈值时告警（按脚本分别统计，样本量过小不计）',
  },
};


const MAX_ITEMS = 200;          // 单条规则单次评估最多保留的命中项
const MAX_ITEMS_IN_WEBHOOK = 20;
const ALERT_MAX_ZONES = envInt('ALERT_MAX_ZONES', 30, 1, 200);
// 单账户域名级评估的有界并发：默认 4（D3 第 1 步已先以默认 1 全量验证与旧串行等价）；
// 设 1 可回退为逐域名串行，上限 8（同时受 CF API 限流约束）
const ALERT_CONCURRENCY = envInt('ALERT_CONCURRENCY', 4, 1, 8);
const ALERT_INTERVAL = envInt('ALERT_INTERVAL_MS', 10 * 60 * 1000, 30 * 1000, 24 * 3600 * 1000);
const SERIES_CACHE_TTL = 5 * 60 * 1000;
// Worker 异常率的最小样本量：3 次调用错 2 次 = 66%，那是噪声不是故障。
// 低于这个调用数的脚本一律不参与判定（也给除零兜了底）。
const WORKER_MIN_REQUESTS = envInt('ALERT_WORKER_MIN_REQUESTS', 20, 1, 1000000);

// ---------- Cloudflare 数据获取 ----------
const seriesCache = new Map();   // `${zoneTag}|${days}` → { at, series }
const zonesCache = new Map();    // accId → { at, zones }

async function zonesOf(accId, token) {
  const hit = zonesCache.get(accId);
  if (hit && Date.now() - hit.at < SERIES_CACHE_TTL) return hit.zones;
  const r = await cfCall(token, 'GET', '/zones', { query: { per_page: 50 } });
  const zones = (r.result || []).map((z) => ({ id: z.id, name: z.name, status: z.status }));
  zonesCache.set(accId, { at: Date.now(), zones });
  return zones;
}

/** 取最近 days 天的日粒度请求数与状态码分布 */
async function dailySeries(token, zoneTag, days = 8) {
  const key = `${zoneTag}|${days}`;
  const hit = seriesCache.get(key);
  if (hit && Date.now() - hit.at < SERIES_CACHE_TTL) return hit.series;
  if (seriesCache.size > 500) seriesCache.clear();

  const { query } = zoneDailyQuery(zoneTag, days,
    'dimensions{date} sum{requests responseStatusMap{edgeResponseStatus requests}}');

  const r = await cfRequest({
    token, method: 'POST', path: '/graphql',
    body: JSON.stringify({ query }), contentType: 'application/json', timeoutMs: 12000,
  });
  // U10：上游错误/限流不能当成空序列缓存并让规则显示 no-items（告警假阴性）。
  // 抛错让 evaluateRule 记为 error（与 evalCertExpiry 走 cfCall 的口径一致）。
  const j = assertGraphqlOk(r);
  const groups = (j.data?.viewer?.zones?.[0]?.httpRequests1dGroups) || [];
  const series = groups.map((g) => {
    const map = (g.sum && g.sum.responseStatusMap) || [];
    let s5xx = 0;
    map.forEach((s) => { if (Number(s.edgeResponseStatus) >= 500) s5xx += Number(s.requests) || 0; });
    return {
      date: g.dimensions?.date || '',
      requests: Number(g.sum?.requests) || 0,
      s5xx,
    };
  });
  seriesCache.set(key, { at: Date.now(), series });
  return series;
}

// ---------- 四类评估器（证书/流量突增/5xx/Worker 异常率） ----------
// 并发助手：保序、有界、不吞异常（异常让 evaluateRule 记账户错误，见 F29 语义）。
// 旧实现按 zone 逐个 await：单账户 30 个域名 × RTT（或 GraphQL 超时）会串行放大到分钟级。
async function evalCertExpiry(rule, zones, token, acc, errors) {
  const parts = await mapLimitStrict(zones, ALERT_CONCURRENCY, async (z) => {
    let packs;
    try {
      const r = await cfCall(token, 'GET', `/zones/${z.id}/ssl/certificate_packs`, {
        query: { status: 'active', per_page: 50 },
      });
      packs = r.result || [];
    } catch (e) {
      // F29：读不到证书包（多为 Token 缺 SSL:Read）不能静默 continue——
      // 那会让规则永远 no-items、界面显示"一切正常"，典型的假阴性。
      // 收进结果数组后按 zone 原顺序进 errors，让 evaluateRule 走 status='error'。
      return { error: `${z.name}: 读取证书失败：${e.message}` };
    }
    let soonest = null;
    packs.forEach((p) => {
      (p.certificates || []).forEach((c) => {
        const t = Date.parse(c.expires_on);
        if (!Number.isNaN(t) && (soonest === null || t < soonest)) soonest = t;
      });
    });
    if (soonest === null) return {};
    const daysLeft = Math.floor((soonest - Date.now()) / 86400000);
    if (daysLeft <= rule.threshold) {
      return {
        item: {
          zone: z.name, zoneId: z.id, daysLeft,
          expiresAt: new Date(soonest).toISOString().slice(0, 10),
        },
      };
    }
    return {};
  });
  const items = [];
  for (const p of parts) {
    if (p && p.error) (errors || []).push(p.error);
    if (p && p.item) items.push(p.item);
  }
  return items;
}

async function evalTrafficSpike(rule, zones, token) {
  const parts = await mapLimitStrict(zones, ALERT_CONCURRENCY, async (z) => {
    const series = await dailySeries(token, z.id, 8);
    if (series.length < 2) return null;
    const last = series[series.length - 1];
    const prev = series.slice(0, -1);
    const avg = prev.reduce((s, d) => s + d.requests, 0) / prev.length;
    if (!avg) return null;
    const ratio = last.requests / avg;
    if (ratio < rule.threshold) return null;
    return {
      zone: z.name, zoneId: z.id, date: last.date,
      requests: last.requests, baseline: Math.round(avg), ratio: Number(ratio.toFixed(2)),
    };
  });
  return parts.filter(Boolean);
}

async function evalHttp5xx(rule, zones, token) {
  const parts = await mapLimitStrict(zones, ALERT_CONCURRENCY, async (z) => {
    const series = await dailySeries(token, z.id, 2);
    const last = series[series.length - 1];
    if (!last || !last.requests) return null;
    const rate = (last.s5xx / last.requests) * 100;
    if (rate < rule.threshold) return null;
    return {
      zone: z.name, zoneId: z.id, date: last.date,
      requests: last.requests, errors: last.s5xx, rate: Number(rate.toFixed(2)),
    };
  });
  return parts.filter(Boolean);
}

/**
 * Worker 异常率。Workers 的指标在**账户级**数据集（不是 zone），
 * 所以这个评估器不看 zones 参数，而是用 acc.cfAccountId 查 workersInvocationsAdaptive。
 * 两条硬规则：
 *  - 调用量为 0 的脚本不谈比率（顺带避开除零）；
 *  - 调用量低于 WORKER_MIN_REQUESTS 的脚本直接跳过 —— 3 次错 2 次 = 66% 是噪声。
 */
async function evalWorkerErrors(rule, zones, token, acc) {
  const accountId = acc && acc.cfAccountId;
  if (!/^[a-f0-9]{32}$/i.test(String(accountId || ''))) return [];

  const until = new Date();
  const since = new Date(until.getTime() - 86400000);
  const fmt = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  // accountTag 已按 32 位十六进制校验过才拼进来（与 zoneTag 同样的处理）
  const query = `query{viewer{accounts(filter:{accountTag:"${accountId}"}){
    workersInvocationsAdaptive(limit:100,filter:{datetime_geq:"${fmt(since)}",datetime_leq:"${fmt(until)}"}){
      sum{requests errors}
      dimensions{scriptName}
    }}}}`;

  const r = await cfRequest({
    token, method: 'POST', path: '/graphql',
    body: JSON.stringify({ query }), contentType: 'application/json', timeoutMs: 15000,
  });
  const j = r.json || {};
  if (Array.isArray(j.errors) && j.errors.length) {
    throw new Error(`Workers 数据集查询失败：${j.errors[0].message}`);
  }
  const rows = j.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];

  const items = [];
  for (const row of rows) {
    const requests = Number(row.sum?.requests) || 0;
    const errors = Number(row.sum?.errors) || 0;
    if (!requests || requests < WORKER_MIN_REQUESTS) continue;
    const rate = (errors / requests) * 100;
    if (rate >= rule.threshold) {
      items.push({
        script: row.dimensions?.scriptName || '(未命名脚本)',
        requests, errors, rate: Number(rate.toFixed(2)),
      });
    }
  }
  // 异常率高的排前面：Webhook 只带前 20 条，最糟的那个必须在里面
  return items.sort((a, b) => b.rate - a.rate);
}

const EVALUATORS = {
  cert_expiry: evalCertExpiry,
  traffic_spike: evalTrafficSpike,
  http_5xx: evalHttp5xx,
  worker_errors: evalWorkerErrors,
};

function targetAccounts(rule) {
  const all = store.listAccounts();
  const ids = Array.isArray(rule.accountIds) ? rule.accountIds : null;
  const picked = ids ? all.filter((a) => ids.includes(a.id)) : all;
  return picked.filter((a) => a.verified);
}

const DEFAULT_COOLDOWN = 30 * 60 * 1000;

/** 评估单条规则；force=true 时忽略冷却（用于「立即测试」） */
async function evaluateRule(rule, { force = false } = {}) {
  const startedAt = Date.now();
  const meta = ALERT_TYPES[rule.type];
  if (!meta) {
    const result = { at: new Date().toISOString(), status: 'error', error: `未知规则类型 ${rule.type}`, count: 0, items: [] };
    store.recordAlertRun(rule.id, { fired: false, result });
    return { ruleId: rule.id, ...result };
  }

  const accounts = targetAccounts(rule);
  if (!accounts.length) {
    const result = { at: new Date().toISOString(), status: 'no-account', count: 0, items: [], messages: ['没有可用的（已验证）凭据'] };
    store.recordAlertRun(rule.id, { fired: false, result });
    return { ruleId: rule.id, ...result };
  }

  const items = [];
  const errors = [];
  let truncatedZones = 0;

  for (const acc of accounts) {
    let token;
    try {
      token = store.getAccountToken(acc.id);
    } catch (e) {
      errors.push(`${acc.name}: ${e.message}`);
      continue;
    }
    // Worker 异常率走账户级数据集，不需要域名列表——因此也不应该因为
    // «Token 没有 Zone:Read» 而整条规则评估失败（最小权限 Token 往往只给了 Workers）。
    let targets = [];
    if (rule.type !== 'worker_errors') {
      let zones;
      try {
        zones = await zonesOf(acc.id, token);
      } catch (e) {
        errors.push(`${acc.name}: ${e.message}`);
        continue;
      }
      const active = zones.filter((z) => z.status === 'active');
      if (active.length > ALERT_MAX_ZONES) truncatedZones += active.length - ALERT_MAX_ZONES;
      targets = active.slice(0, ALERT_MAX_ZONES);
    }

    try {
      // 第 5 个参数是账户级错误收集器：评估器自己捕获的"读不到"也要能让规则变成 error（F29）
      const part = await EVALUATORS[rule.type](rule, targets, token, acc, errors);
      part.forEach((it) => {
        if (items.length < MAX_ITEMS) items.push({ ...it, account: acc.name, accId: acc.id });
      });
    } catch (e) {
      errors.push(`${acc.name}: ${e.message}`);
    }
  }

  const cooldown = Number.isFinite(rule.cooldownMs) ? rule.cooldownMs : DEFAULT_COOLDOWN;
  const lastFire = rule.lastFiredAt ? Date.parse(rule.lastFiredAt) : 0;
  const inCooldown = !force && lastFire > 0 && (Date.now() - lastFire) < cooldown;

  let delivery = null;
  let fired = false;

  let event = null;
  if (items.length && !inCooldown) {
    event = {
      event: 'alert',
      deliveryId: randomId(8),
      ruleId: rule.id,
      ruleName: rule.name,
      type: rule.type,
      typeLabel: meta.label,
      unit: meta.unit,
      threshold: rule.threshold,
      count: items.length,
      items: items.slice(0, MAX_ITEMS_IN_WEBHOOK),
      at: new Date().toISOString(),
    };
    delivery = await deliver(rule, event);
    fired = delivery.ok === true;
    // 首次失败就排队重试：同一份 payload，不重新评估（否则重试期间数据变化会让告警内容漂移）
    if (!delivery.ok) scheduleRetry(rule, event, 1);
  }

  let status = 'ok';
  if (errors.length && !items.length) status = 'error';
  else if (!items.length) status = 'no-items';
  else if (inCooldown) status = 'cooldown';
  else if (!delivery?.ok) status = 'delivery-failed';

  const result = {
    at: new Date().toISOString(),
    status,
    count: items.length,
    items: items.slice(0, 10),
    errors: errors.slice(0, 5),
    delivery,
    truncatedZones,
    elapsedMs: Date.now() - startedAt,
  };

  store.recordAlertRun(rule.id, { fired, result });
  return { ruleId: rule.id, name: rule.name, fired, ...result };
}

// ---------- 调度 ----------
// F12：互斥用"带租约"的标志，而不是纯布尔。任何未预见的 stall（旧版 postJson 就会）
// 都会让 running 永久为真，此后所有评估都返回 busy —— 只能重启容器。
//
// R2-5：
//  1. 租约带**所有者令牌**（leaseSeq）。一轮评估被判 stale 之后接管者会上台，
//     被接管的那轮结束时**不得**清掉新持有者的锁——旧实现无条件 `running = false`，
//     于是接管者与"死而复生"的旧任务同时评估，同一条规则投递两次 Webhook。
//  2. 计时改用**单调时钟**（process.hrtime.bigint）。用 Date.now() 差值判定时，
//     墙钟一旦回拨（挂起恢复 / NTP 校时），"20 分钟前启动"的差值会变成负数，
//     永远小于租约 → "永久锁"原样回归。
//  3. 租约时长与评估间隔挂钩：max(30min, 3×间隔)。单轮最坏耗时（域名数 × 上游
//     超时 + Webhook 超时）应当明显小于租约，否则健康但慢的运行会被判死。
const ALERT_LEASE_MS = Math.max(30 * 60 * 1000, 3 * ALERT_INTERVAL);
const LEASE_MS = ALERT_LEASE_MS;
let running = false;
let runningSince = 0;      // 单调毫秒（只用于租约判定）
let runningStartedAt = 0;  // 墙钟毫秒（只用于告诉用户"已经等了多久"）
let leaseSeq = 0;
let lastRunAt = null;
let timer = null;

async function runOnce({ ruleId = null, force = false } = {}) {
  if (running) {
    const age = monoMs() - runningSince;
    if (age < LEASE_MS) {
      // F15：把开始时间带出去，路由层据此回 409 并告诉用户已经等了多久
      return { busy: true, startedAt: runningStartedAt, rules: [] };
    }
    console.error(
      `[alerts] stale lease released (owner=${leaseSeq}, age=${Math.round(age / 1000)}s)，强制释放互斥锁`
    );
  }
  const mine = ++leaseSeq;
  running = true;
  runningSince = monoMs();
  runningStartedAt = Date.now();
  lastRunAt = new Date().toISOString();
  const results = [];
  try {
    const rules = ruleId
      ? [store.findAlert(ruleId)].filter(Boolean)
      : store.listAlerts().filter((r) => r.enabled !== false);
    for (const rule of rules) {
      try {
        results.push(await evaluateRule(rule, { force }));
      } catch (e) {
        console.error(`[alerts] 规则 ${rule.name} 评估异常:`, e.message);
        results.push({ ruleId: rule.id, name: rule.name, status: 'error', error: e.message });
      }
    }
  } finally {
    // R2-5：只有当前持有者才能解锁。被接管的旧任务走到这里时 leaseSeq 已经是别人的号。
    if (leaseSeq === mine) {
      running = false;
      runningSince = 0;
      runningStartedAt = 0;
    }
  }
  return { busy: false, at: lastRunAt, rules: results };
}

function start() {
  if (timer) return;
  timer = setInterval(() => {
    runOnce().catch((e) => console.error('[alerts] 定时评估异常:', e.message));
  }, ALERT_INTERVAL);
  timer.unref();
  console.log(`[cf-console] 告警评估已启动：间隔 ${Math.round(ALERT_INTERVAL / 1000)}s`);
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

function engineInfo() {
  const retries = pendingRetryInfo();
  return {
    intervalMs: ALERT_INTERVAL,
    lastRunAt,
    running,
    active: !!timer,
    maxZones: ALERT_MAX_ZONES,
    concurrency: ALERT_CONCURRENCY,
    workerMinRequests: WORKER_MIN_REQUESTS,
    retryMax: ALERT_RETRY_MAX,
    retryBaseMs: ALERT_RETRY_BASE_MS,
    pendingRetries: retries.length,
    retries,
    types: Object.entries(ALERT_TYPES).map(([name, m]) => ({ name, ...m })),
  };
}

module.exports = {
  ALERT_TYPES, assertWebhookUrl, deliver,
  evaluateRule, runOnce, start, stop, engineInfo,
};

