// store/audit.js — 审计日志与告警历史：写入、服务端过滤查询（含短缓存）与 CSV 导出
'use strict';
const clock = require('../clock');
const fs = require('node:fs');
const path = require('node:path');
const { AUDIT_FILE, ALERT_HISTORY_FILE } = require('./fsx');
const { envNum } = require('../util');
const {
  AUDIT_KEEP, AUDIT_MAX_BYTES, AUDIT_MAX_READ, appendJsonl, readJsonlEntries, shardPath,
} = require('./jsonl');

const ALERT_HISTORY_MAX_BYTES = envNum('ALERT_HISTORY_MAX_MB', 2, 0, 512) * 1024 * 1024;
const ALERT_HISTORY_KEEP = Math.round(envNum('ALERT_HISTORY_KEEP', 3, 1, 10));
const HISTORY_MAX_READ = Math.round(envNum('ALERT_HISTORY_MAX_READ', 20000, 100, 200000));

// ---------- 出站外发 sink（由 HTTP 入口注入，持久层不直接依赖 logforward） ----------
// 旧实现由 store/audit.js 直接加载 logforward：持久层反向依赖出站网络模块，
// 独立 require store 的单测/脚本也会附带加载外发队列与 DNS 逻辑。现在由 server/index.js
// 启动时把 logForward.emit 注册进来；未注册（纯存储脚本/单测）时不外发。
let auditSink = null;
function setAuditSink(fn) {
  auditSink = typeof fn === 'function' ? fn : null;
}
function emitAuditSink(kind, rec) {
  if (!auditSink) return;
  try { auditSink(kind, rec); } catch { /* 外发失败不影响审计与告警历史写入 */ }
}

// ---------- 审计日志 ----------
function audit(entry) {
  const rec = { ts: clock.iso(), ...entry };
  appendJsonl(AUDIT_FILE, rec, { maxBytes: AUDIT_MAX_BYTES, keep: AUDIT_KEEP, tag: 'audit' });
  // 外发是尽力而为的旁路：emit 同步入队后立即返回，不抛异常、不阻塞这次请求
  emitAuditSink('audit', rec);
}

/** 审计记录是否算「失败」：显式 ok:false，或代理透传回来的 >=400 状态码 */
function auditFailed(e) {
  return e.ok === false || (typeof e.status === 'number' && e.status >= 400);
}

/** 参与关键词匹配的字段（只取标量，避免把整个对象 JSON 化后误命中） */
function auditHaystack(e) {
  return [e.action, e.accId, e.name, e.user, e.target, e.method, e.path,
    e.bucket, e.key, e.role, e.ip, e.value]
    .filter((v) => typeof v === 'string' || typeof v === 'number')
    .join(' ').toLowerCase();
}

// 拼串也要缓存：5 万行时这一项占 80 ms 量级，而对象来自解析缓存、可以稳定复用
const hayCache = new WeakMap();
function hayOf(e) {
  let h = hayCache.get(e);
  if (h === undefined) {
    h = auditHaystack(e);
    hayCache.set(e, h);
  }
  return h;
}

/** 服务端过滤审计日志（新 → 旧）——带按过滤条件的结果短缓存（D9）。
 * 之所以在服务端过滤而不是把全量丢给前端：日志会持续增长，前端全量拉取既慢又会把
 * 别的凭据的操作记录一次性暴露到浏览器内存里。
 *
 * 缓存只按「过滤条件（不含 limit/offset）」存匹配到的条目引用与 facets：
 *   · 翻页/改 offset 直接切片复用，不再重复线性过滤 5 万行（约 80-120ms/次）；
 *   · 缓存有效性与审计文件指纹绑定（文件名+大小+mtime，追加/轮转/外部改写都变），所以不会读到陈旧结果；
 *   · LRU 上限 4 条，只持有对象引用不复制条目，内存可控。
 */
const AUDIT_QUERY_CACHE_MAX = 4;
const auditQueryCache = new Map();

function auditFilesFingerprint() {
  const parts = [];
  const push = (file) => {
    try {
      const st = fs.statSync(file);
      parts.push(`${path.basename(file)}:${st.size}:${st.mtimeMs}`);
    } catch { /* 文件不存在：不写入指纹 */ }
  };
  push(AUDIT_FILE);
  for (let i = 1; i <= AUDIT_KEEP; i++) {
    const p = shardPath(AUDIT_FILE, i);
    if (!fs.existsSync(p)) break;
    push(p);
  }
  return parts.join('|');
}

function queryAudit(opts = {}) {
  const {
    q = '', action = '', accId = '', user = '', from = '', to = '',
    ok = null, limit = 100, offset = 0,
  } = opts;

  const fromTs = from ? Date.parse(from) : NaN;
  const toTs = to ? Date.parse(to) : NaN;
  // ts 统一是 `toISOString()` 产生的 UTC 串，字典序等于时间序 —— 能用字符串比较就别做
  // 5 万次 Date.parse（实测这一项占 50 ms 量级）。只在参数确实能规范成同一格式时才走这条路。
  const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  // U19：正则只校验形状；`2026-13-45T99:99:99Z` 这类"形状合法但数值非法"的输入
  // Date.parse 得 NaN，直接 toISOString() 会抛 RangeError（500）。非法值按未提供处理。
  const fromISO = ISO_RE.test(from) && Number.isFinite(fromTs) ? new Date(fromTs).toISOString() : null;
  const toISO = ISO_RE.test(to) && Number.isFinite(toTs) ? new Date(toTs).toISOString() : null;
  const needle = String(q || '').trim().toLowerCase();
  const actFilter = String(action || '');

  const cacheKey = JSON.stringify([
    needle, actFilter, String(accId || ''), String(user || ''),
    ok === true ? 1 : (ok === false ? 0 : -1),
    fromISO || (Number.isNaN(fromTs) ? '' : String(fromTs)),
    toISO || (Number.isNaN(toTs) ? '' : String(toTs)),
  ]);
  const fp = auditFilesFingerprint();
  const hit = auditQueryCache.get(cacheKey);
  let scan;
  if (hit && hit.fp === fp) {
    scan = hit.data;
    auditQueryCache.delete(cacheKey); // LRU：命中后移到队尾
    auditQueryCache.set(cacheKey, hit);
  } else {
    const win = readJsonlEntries(AUDIT_FILE, { keep: AUDIT_KEEP, maxLines: AUDIT_MAX_READ });
    const entries = win.entries;
    const totalLines = entries.length;
    const truncated = win.truncated;

    const matched = [];
    const actCount = new Map();
    // 扫描窗口的覆盖范围：比「回溯 N 行」更能说明你到底能查到多久以前
    let winFrom = '';
    let winTo = '';

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.ts) {
        if (!winTo || e.ts > winTo) winTo = e.ts;
        winFrom = e.ts; // lines 是新→旧，最后一条即窗口内最旧的
      }

      // facets 基于整个扫描窗口统计，不随过滤条件收缩，这样筛选后下拉框仍是全量动作
      actCount.set(e.action || '(未知)', (actCount.get(e.action || '(未知)') || 0) + 1);

      if (actFilter && e.action !== actFilter) continue;
      if (accId && e.accId !== accId) continue;
      if (user && e.user !== user) continue;
      if (ok === true && auditFailed(e)) continue;
      if (ok === false && !auditFailed(e)) continue;
      if (fromISO || toISO) {
        if (typeof e.ts !== 'string') continue;
        if (fromISO && e.ts < fromISO) continue;
        if (toISO && e.ts > toISO) continue;
      } else if (!Number.isNaN(fromTs) || !Number.isNaN(toTs)) {
        const t = Date.parse(e.ts);
        if (Number.isNaN(t)) continue;
        if (!Number.isNaN(fromTs) && t < fromTs) continue;
        if (!Number.isNaN(toTs) && t > toTs) continue;
      }
      if (needle && !hayOf(e).includes(needle)) continue;
      matched.push(e);
    }

    const actions = [...actCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([name, count]) => ({ name, count }));

    scan = {
      matched,
      matchedCount: matched.length,
      scanned: entries.length,
      totalLines,
      truncated,
      shards: win.shards,
      bytes: win.bytes,
      window: { from: winFrom, to: winTo },
      facets: { actions },
    };
    auditQueryCache.delete(cacheKey);
    auditQueryCache.set(cacheKey, { fp, data: scan });
    if (auditQueryCache.size > AUDIT_QUERY_CACHE_MAX) {
      auditQueryCache.delete(auditQueryCache.keys().next().value);
    }
  }

  // 单页上限 5000：JSON 接口自行收紧到 500，CSV 导出用满额
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 5000);
  const off = Math.max(Number(offset) || 0, 0);

  // 链字段只服务于校验：下发到前端会让每行多 130 字节，也让"审计条目长什么样"多两个无意义字段
  const page = scan.matched.slice(off, off + lim).map(({ p: _p, h: _h, ...rest }) => rest);
  return {
    entries: page,
    matched: scan.matchedCount,
    scanned: scan.scanned,
    totalLines: scan.totalLines,
    truncated: scan.truncated,
    shards: scan.shards,
    bytes: scan.bytes,
    window: scan.window,
    offset: off,
    limit: lim,
    facets: scan.facets,
  };
}

const AUDIT_CSV_COLUMNS = [
  'ts', 'action', 'user', 'accId', 'name', 'target', 'method', 'path',
  'bucket', 'key', 'size', 'parts', 'role', 'disabled',
  'scopeAll', 'scopeCount', 'zoneMode', 'zoneCount', 'zonePatternCount',
  'value', 'okCount', 'failCount',
  'status', 'ok', 'ip',
];

/**
 * 表头可以与字段名不同。CSV 一旦导出就离开了浏览器，没人能替它做时区转换，
 * 所以时间列保留 UTC 原文（ISO 8601，机器可解析）并在列名上把这一点写明。
 */
const AUDIT_CSV_HEADERS = { ts: 'ts_utc' };

/** CSV 单元格：引号转义 + 公式注入防护（Excel 会执行 =、+、-、@ 开头的单元格） */
function csvCell(v) {
  if (v === undefined || v === null) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function auditToCsv(entries) {
  const head = AUDIT_CSV_COLUMNS.map((k) => AUDIT_CSV_HEADERS[k] || k).join(',');
  const rows = entries.map((e) => AUDIT_CSV_COLUMNS.map((k) => csvCell(e[k])).join(','));
  // BOM 让 Excel 直接按 UTF-8 打开，否则中文动作名会变成乱码
  return '\uFEFF' + [head, ...rows].join('\r\n') + '\r\n';
}

// ---------- 告警历史（时间线）----------
/**
 * 只记录「值得回看」的轮次：命中并投递成功、投递失败、评估失败、没有可用凭据。
 * 每 10 分钟把 30 个域名的「未命中」也写进去，历史会迅速退化成噪声。
 */
const ALERT_HISTORY_STATUSES = ['ok', 'delivery-failed', 'error', 'no-account'];

function webhookHost(u) {
  try { return new URL(u).host; } catch { return ''; }
}

function appendAlertEvent(rec, result) {
  const d = result.delivery || null;
  // 同一条规则可能命中多个凭据下的同名域名，展示时去重（否则「4 项」配两个域名的列表很费解）。
  // 字段名沿用 zones（历史文件里已是这个名字，改写会让旧记录读不出来），
  // 但内容其实是「命中对象」：域名告警是域名，Worker 告警是脚本名。
  const zoneNames = [...new Set((result.items || []).map((i) => i.zone || i.script).filter(Boolean))];
  const ev = {
    ts: clock.iso(),
    ruleId: rec.id,
    ruleName: rec.name,
    type: rec.type,
    status: result.status,
    count: result.count || 0,
    threshold: rec.threshold,
    zones: zoneNames.slice(0, 5),
    zoneMore: zoneNames.length > 5,
    deliveryOk: d ? d.ok === true : null,
    deliveryStatus: d ? d.status || 0 : null,
    error: (result.errors && result.errors[0]) || result.error || '',
    elapsedMs: result.elapsedMs || 0,
    target: webhookHost(rec.webhookUrl),
    // 重试产生的记录要能一眼看出来：否则时间线上会出现两三条"投递失败"，看不出是同一条告警在重试
    ...(result.retry ? { retry: true, attempt: result.attempt || 0 } : {}),
  };
  appendJsonl(ALERT_HISTORY_FILE, ev, {
    maxBytes: ALERT_HISTORY_MAX_BYTES, keep: ALERT_HISTORY_KEEP, tag: 'alert-history',
  });
  emitAuditSink('alert', ev);
}

/**
 * 服务端过滤告警历史（新 → 旧），语义与 queryAudit 一致。
 */
function queryAlertHistory(opts = {}) {
  const { ruleId = '', status = '', limit = 50, offset = 0 } = opts;
  const win = readJsonlEntries(ALERT_HISTORY_FILE, { keep: ALERT_HISTORY_KEEP, maxLines: HISTORY_MAX_READ });
  const entries = win.entries;

  const matched = [];
  const rules = new Map();
  const statuses = new Map();
  let winFrom = '';
  let winTo = '';

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.ts) {
      if (!winTo || e.ts > winTo) winTo = e.ts;
      winFrom = e.ts;
    }
    const key = e.ruleId || '(已删除)';
    rules.set(key, { id: key, name: e.ruleName || '(已删除的规则)', count: (rules.get(key)?.count || 0) + 1 });
    statuses.set(e.status, (statuses.get(e.status) || 0) + 1);

    if (ruleId && e.ruleId !== ruleId) continue;
    if (status && e.status !== status) continue;
    matched.push(e);
  }

  const lim = Math.min(Math.max(Number(limit) || 50, 1), 5000);
  const off = Math.max(Number(offset) || 0, 0);

  return {
    entries: matched.slice(off, off + lim),
    matched: matched.length,
    scanned: entries.length,
    shards: win.shards,
    bytes: win.bytes,
    truncated: win.truncated,
    window: { from: winFrom, to: winTo },
    offset: off,
    limit: lim,
    facets: {
      rules: [...rules.values()].sort((a, b) => b.count - a.count).slice(0, 40),
      statuses: [...statuses.entries()].map(([name, count]) => ({ name, count })),
    },
  };
}

const ALERT_HISTORY_CSV_COLUMNS = [
  'ts', 'ruleName', 'type', 'status', 'count', 'threshold', 'zones',
  'deliveryOk', 'deliveryStatus', 'elapsedMs', 'target', 'error', 'attempt',
];
const ALERT_HISTORY_CSV_HEADERS = { ts: 'ts_utc' };
function alertHistoryToCsv(entries) {
  const head = ALERT_HISTORY_CSV_COLUMNS.map((k) => ALERT_HISTORY_CSV_HEADERS[k] || k).join(',');
  const rows = entries.map((e) => ALERT_HISTORY_CSV_COLUMNS.map((k) => csvCell(
    Array.isArray(e[k]) ? e[k].join(' ') : e[k],
  )).join(','));
  return '\uFEFF' + [head, ...rows].join('\r\n') + '\r\n';
}

module.exports = {
  setAuditSink, audit, auditFailed, queryAudit, auditToCsv, AUDIT_CSV_COLUMNS,
  ALERT_HISTORY_STATUSES, appendAlertEvent, queryAlertHistory, alertHistoryToCsv,
  ALERT_HISTORY_CSV_COLUMNS,
};
