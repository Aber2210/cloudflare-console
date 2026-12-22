// alert-webhook.js — 告警 Webhook 地址校验 / 投递 / 失败重试（从 alerts.js 拆出）
//
// 独立成模块的边界：这里只关心"把一条事件安全地 POST 出去并有限重试"。
// 评估器（证书/流量/5xx/Worker）仍留在 alerts.js，避免投递细节与规则逻辑互相牵扯。
// 安全模型：默认拒绝私网/回环目标，解析结果钉住（防 DNS rebinding）；见 assertWebhookUrl。
'use strict';
const clock = require('./clock');
const nodeCrypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns');
const store = require('./store');
const { envInt, isPrivateAddress } = require('./util');
const { postBounded } = require('./pinned-post');

const ALLOW_HTTP = process.env.ALERT_ALLOW_HTTP === '1';
const ALLOW_PRIVATE = process.env.ALERT_ALLOW_PRIVATE === '1';
const WEBHOOK_TIMEOUT = 8000;
const WEBHOOK_MAX_BODY = 8 * 1024;

// 投递失败的重试：默认再试 3 次（15s → 60s → 240s）。0 表示不重试。
// 只放在内存里——重启就丢，这一点写进 README，别让人以为它是可靠队列。
const ALERT_RETRY_MAX = (() => {
  const n = Number(process.env.ALERT_RETRY_MAX);
  if (!Number.isFinite(n) || n < 0) return 3;
  return Math.min(Math.floor(n), 10);
})();
const ALERT_RETRY_BASE_MS = envInt('ALERT_RETRY_BASE_MS', 15000, 100, 10 * 60 * 1000);
const RETRY_BACKOFF = 4;

// ---------- Webhook 地址校验 ----------
function badUrl(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

/**
 * 校验 Webhook 地址并返回 { href, pinned }。
 * pinned 为已验证的解析结果；投递时通过 `lookup` 钩子钉住它，
 * 否则校验与请求之间的第二次 DNS 解析可能被换成内网地址（DNS rebinding）。
 */
async function assertWebhookUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw badUrl('Webhook URL 不是合法 URL');
  }
  if (u.protocol !== 'https:' && !(ALLOW_HTTP && u.protocol === 'http:')) {
    throw badUrl('Webhook 必须使用 https（如需 http 请设置 ALERT_ALLOW_HTTP=1）');
  }
  if (u.username || u.password) throw badUrl('Webhook URL 不能内嵌用户名或密码');
  if (!u.hostname) throw badUrl('Webhook URL 缺少主机名');
  if (u.href.length > 1024) throw badUrl('Webhook URL 过长（上限 1024 字符）');

  if (ALLOW_PRIVATE) return { href: u.href, pinned: null };

  const host = u.hostname.replace(/^\[/, '').replace(/\]$/, '');
  let addrs;
  if (net.isIP(host)) {
    addrs = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
    } catch {
      throw badUrl(`无法解析 Webhook 域名：${host}`);
    }
  }
  if (!addrs.length) throw badUrl(`无法解析 Webhook 域名：${host}`);
  const hit = addrs.find((a) => isPrivateAddress(a.address));
  if (hit) {
    throw badUrl(
      `Webhook 指向内网地址（${hit.address}），已拒绝：服务端不应被用来探测内网。` +
      '如确实需要向内网推送，请设置 ALERT_ALLOW_PRIVATE=1 后重启。'
    );
  }
  return { href: u.href, pinned: addrs.map((a) => ({ address: a.address, family: a.family })) };
}

function pinnedLookup(addrs) {
  return (hostname, options, cb) => {
    if (options && options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  };
}

/** 发起一次 JSON POST，只消费不超过 8KB 的响应体（我们不需要 Webhook 的正文） */
function postJson(urlObj, { headers, body, pinned }) {
  const isHttps = urlObj.protocol !== 'http:';
  return postBounded({
    isHttps,
    options: {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || undefined,
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers,
      timeout: WEBHOOK_TIMEOUT,
      lookup: pinned && pinned.length ? pinnedLookup(pinned) : undefined,
    },
    body,
    timeoutMessage: 'Webhook 请求超时',
    maxResponse: WEBHOOK_MAX_BODY,
    responseErrorMessage: '读取响应失败',
  });
}

// D2/D5：Webhook 签名密钥域分离。
// 旧头 X-CFConsole-Signature 仍用 jwtSecret（兼容既有接收方，至少保留一个 minor）；
// 新头 X-CFConsole-Signature-V2 用 HKDF-SHA256 派生的独立 32 字节密钥（info 带用途标签，
// 与 JWT 会话签名不再共享同一把 HMAC key）。接收方按同一派生方式验签即可，旧接收方忽略新头。
const WEBHOOK_SIG_V2_INFO = 'cf-console:webhook-signature:v2';
function deriveWebhookSigningKey(jwtSecret) {
  return Buffer.from(nodeCrypto.hkdfSync(
    'sha256',
    Buffer.from(String(jwtSecret || ''), 'utf8'),
    Buffer.alloc(0),
    Buffer.from(WEBHOOK_SIG_V2_INFO, 'utf8'),
    32
  ));
}

/** 投递一条告警事件；旧头用 jwtSecret、V2 头用 HKDF 派生密钥（双发便于接收方迁移） */
async function deliver(rule, event) {
  let target;
  try {
    target = await assertWebhookUrl(rule.webhookUrl);
  } catch (e) {
    return { ok: false, status: 0, error: e.message };
  }
  const body = JSON.stringify(event);
  const jwtSecret = store.getConfig().jwtSecret;
  const sig = nodeCrypto.createHmac('sha256', jwtSecret).update(body).digest('hex');
  const sigV2 = nodeCrypto.createHmac('sha256', deriveWebhookSigningKey(jwtSecret)).update(body).digest('hex');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'User-Agent': 'cf-console/2.7 (+alerts)',
    'X-CFConsole-Event': event.event,
    'X-CFConsole-Delivery': event.deliveryId,
    'X-CFConsole-Signature': `sha256=${sig}`,
    'X-CFConsole-Signature-V2': `sha256=${sigV2}`,
  };
  const r = await postJson(new URL(target.href), { headers, body, pinned: target.pinned });
  if (r.ok) {
    store.audit({ action: 'alert-delivered', user: 'system', alertId: rule.id, name: rule.name, type: rule.type, ok: true });
  } else {
    // ok:false 让审计列表把它标成「失败」，否则投递失败会显示成绿色成功
    store.audit({
      action: 'alert-delivery-failed', user: 'system', alertId: rule.id, name: rule.name,
      type: rule.type, ok: false, status: r.status, error: r.error || '',
    });
  }
  return r;
}

// ---------- 投递失败的重试 ----------
//
// 此前投递失败只记一条历史，等下个评估周期（默认 10 分钟）自然重来。问题是：
//   · 一次网络抖动就要等 10 分钟，且下个周期条件若已不满足，这条告警就永久丢了；
//   · 用户看到的"投递失败"其实是"这一轮失败了"，不是"告警没了"。
// 现在对同一份 payload 做有限次重试（指数退避），每次尝试都留痕。
const pendingRetries = new Map(); // deliveryId → { ruleId, attempt, nextAt, timer }

function retryDelay(attempt) {
  return Math.min(ALERT_RETRY_BASE_MS * Math.pow(RETRY_BACKOFF, attempt - 1), 10 * 60 * 1000);
}

async function runRetry(snapshot, event, attempt) {
  let d;
  try {
    d = await deliver(snapshot, { ...event, attempt, retriedAt: clock.iso() });
  } catch (e) {
    d = { ok: false, status: 0, error: e.message };
  }
  const result = {
    at: clock.iso(),
    status: d.ok ? 'ok' : 'delivery-failed',
    count: event.count,
    items: (event.items || []).slice(0, 10),
    delivery: d,
    attempt,
    retry: true,
  };
  const rec = store.recordAlertRun(snapshot.id, { fired: d.ok === true, result });
  if (!rec) return; // 规则已被删除：没有地方记录，也没必要继续重试
  if (d.ok) {
    console.log(`[alerts] ${snapshot.name} 第 ${attempt} 次重试投递成功`);
    return;
  }
  if (attempt < ALERT_RETRY_MAX) scheduleRetry(snapshot, event, attempt + 1);
  else console.error(`[alerts] ${snapshot.name} 重试 ${ALERT_RETRY_MAX} 次仍失败，放弃`);
}

function scheduleRetry(rule, event, attempt) {
  if (ALERT_RETRY_MAX <= 0) return;
  const delay = retryDelay(attempt);
  // 只带投递需要的字段：规则可能在重试期间被改名/删除
  const snapshot = { id: rule.id, name: rule.name, type: rule.type, webhookUrl: rule.webhookUrl };
  const id = event.deliveryId;
  const timer = setTimeout(() => {
    pendingRetries.delete(id);
    runRetry(snapshot, event, attempt).catch((e) => console.error('[alerts] 重试异常:', e.message));
  }, delay);
  if (timer.unref) timer.unref();
  pendingRetries.set(id, { ruleId: rule.id, attempt, nextAt: clock.now() + delay, timer });
}

/** 测试与运维用：当前排队中的重试 */
function pendingRetryInfo() {
  return [...pendingRetries.entries()].map(([id, v]) => ({
    deliveryId: id, ruleId: v.ruleId, attempt: v.attempt,
    inMs: Math.max(0, v.nextAt - clock.now()),
  }));
}

module.exports = {
  deliver,
  scheduleRetry,
  pendingRetryInfo,
  assertWebhookUrl,
  ALERT_RETRY_MAX,
  ALERT_RETRY_BASE_MS,
};
