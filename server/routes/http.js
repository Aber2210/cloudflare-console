// routes/http.js — 路由层 HTTP 公共入口：环境/提示开关、指标快照，并转出各分模块
// 实现在 http-io / http-auth / http-ratelimit / http-probe / http-analytics（原单文件按职责拆出）；
// 调用方继续从 './http' 取符号，导入路径不变。
'use strict';
const fs = require('node:fs');
const store = require('../store');
const alertEngine = require('../alerts');
const autobackup = require('../autobackup');
const metrics = require('../metrics');
const io = require('./http-io');
const auth = require('./http-auth');
const ratelimit = require('./http-ratelimit');
const probe = require('./http-probe');
const analytics = require('./http-analytics');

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

const PROXY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** /metrics 的指标快照（只取聚合规模，不含域名/凭据名） */
function metricsBody() {
  let ready = false;
  try { fs.accessSync(store.DATA_DIR, fs.constants.R_OK | fs.constants.W_OK); ready = probe.probeSnapshot().ok; } catch { ready = false; }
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

// 路径安全策略（写区域划分 writeAreaOf / 令牌端点拦截 blockedPath / 代理路径判定 checkProxyPath）
// 见 ./path-policy.js：纯函数、无 I/O，可独立单测（scripts/path-policy-test.mjs）。

module.exports = {
  // 鉴权 / 客户端地址
  SESSION_TTL: auth.SESSION_TTL, safeEqual: auth.safeEqual, clientIp: auth.clientIp,
  getAuth: auth.getAuth, requireAuth: auth.requireAuth,
  // 限流状态与参数（登录限流由 /api/public 与 /api/login 共享内存态）
  WRITE_RATE_PER_MIN: ratelimit.WRITE_RATE_PER_MIN, takeWriteTokens: ratelimit.takeWriteTokens,
  attempts: ratelimit.attempts, globalFails: ratelimit.globalFails, userFails: ratelimit.userFails,
  globalKeyOf: ratelimit.globalKeyOf,
  MAX_FAILS: ratelimit.MAX_FAILS, LOCK_MS: ratelimit.LOCK_MS,
  GLOBAL_WINDOW_MS: ratelimit.GLOBAL_WINDOW_MS, GLOBAL_MAX_FAILS: ratelimit.GLOBAL_MAX_FAILS,
  USER_FAILS_MAX: ratelimit.USER_FAILS_MAX, USER_WINDOW_MS: ratelimit.USER_WINDOW_MS,
  // IO / 响应
  json: io.json, MAX_BODY_DEFAULT: io.MAX_BODY_DEFAULT,
  KV_EXPORT_IDLE_MS: io.KV_EXPORT_IDLE_MS, KV_EXPORT_TOTAL_MS: io.KV_EXPORT_TOTAL_MS,
  KV_EXPORT_TOTAL_LABEL: io.KV_EXPORT_TOTAL_LABEL,
  waitDrain: io.waitDrain, readBody: io.readBody, readJsonBody: io.readJsonBody,
  // 分析聚合
  mapLimit: analytics.mapLimit, zoneTraffic: analytics.zoneTraffic,
  ANALYTICS_TTL: analytics.ANALYTICS_TTL, OVERVIEW_TRAFFIC_ZONES: analytics.OVERVIEW_TRAFFIC_ZONES,
  TRAFFIC_CONCURRENCY: analytics.TRAFFIC_CONCURRENCY,
  // 环境 / 指标 / 探测
  APP_ENV, HINTS_ENABLED, PROXY_METHODS, metricsBody,
  runProbe: probe.runProbe, probeSnapshot: probe.probeSnapshot,
  wasRecoveriesAudited, markRecoveriesAudited,
};
