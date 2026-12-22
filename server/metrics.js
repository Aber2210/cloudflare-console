// metrics.js — 极简 Prometheus 指标（零依赖）
//
// 自托管面板最常被问的两个问题：「它现在还活着吗」「为什么慢」。健康检查只回答第一个，
// 第二个需要时间和分位数。这里只暴露**聚合值**：不按域名/凭据/用户打标签，
// 避免把业务信息（以及基数爆炸）带进监控系统。
'use strict';

const START = Date.now();

// 状态只按类聚合（2xx/3xx/4xx/5xx）：逐状态码会随版本增长，且对排障没有更多帮助
const statusCounts = new Map();
const RING = 512; // 最近 512 次请求的耗时，够算 p50/p95，内存固定
const durations = new Float64Array(RING);
let ringLen = 0;
let ringPos = 0;
let total = 0;

function note(status, ms) {
  total += 1;
  const cls = `${Math.floor(status / 100)}xx`;
  statusCounts.set(cls, (statusCounts.get(cls) || 0) + 1);
  durations[ringPos] = ms;
  ringPos = (ringPos + 1) % RING;
  if (ringLen < RING) ringLen += 1;
}

/** 最近 512 次耗时排序一次即可算 p50/p95/p99（旧实现每次 quantile 都复制+排序，抓取一次排 3 次） */
function sortedDurations() {
  if (!ringLen) return [];
  return Array.prototype.slice.call(durations, 0, ringLen).sort((a, b) => a - b);
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Math.round(sorted[pos] * 10) / 10;
}

/**
 * 生成 Prometheus 文本格式。
 * extra 里是调用方（router）能拿到、而这里拿不到的业务规模指标。
 */
function render(extra = {}) {
  const lines = [];
  const add = (name, type, help, value, labels) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    lines.push(labels ? `${name}{${labels}} ${value}` : `${name} ${value}`);
  };

  add('cf_console_uptime_seconds', 'gauge', '进程运行时长（秒）',
    Math.round((Date.now() - START) / 100) / 10);
  add('cf_console_requests_total', 'counter', '本进程处理过的 API 请求总数', total);
  for (const cls of ['2xx', '3xx', '4xx', '5xx']) {
    const n = statusCounts.get(cls);
    if (n) add('cf_console_responses_total', 'counter', '按状态类统计的响应数', n, `class="${cls}"`);
  }
  const sorted = sortedDurations();
  add('cf_console_request_duration_ms', 'gauge', '最近 512 次请求的耗时分位数（毫秒）',
    quantile(sorted, 0.5), 'quantile="0.5"');
  lines.push(`cf_console_request_duration_ms{quantile="0.95"} ${quantile(sorted, 0.95)}`);
  lines.push(`cf_console_request_duration_ms{quantile="0.99"} ${quantile(sorted, 0.99)}`);

  const g = (name, help, v) => {
    if (v === undefined || v === null) return;
    add(name, 'gauge', help, v);
  };
  g('cf_console_ready', '数据目录可用且可写时为 1', extra.ready ? 1 : 0);
  g('cf_console_accounts', '已保存的凭据数', extra.accounts);
  g('cf_console_users', '启用的用户数', extra.users);
  g('cf_console_alert_rules_enabled', '启用中的告警规则数', extra.alertsEnabled);
  g('cf_console_alert_retries_pending', '排队中的告警投递重试数', extra.alertRetries);
  g('cf_console_autobackup_enabled', '自动备份是否启用', extra.autobackupEnabled ? 1 : 0);
  g('cf_console_autobackup_last_success_timestamp_seconds',
    '上次成功的自动备份时间（Unix 秒）', extra.autobackupLastSuccess);

  return `${lines.join('\n')}\n`;
}

module.exports = { note, render };
