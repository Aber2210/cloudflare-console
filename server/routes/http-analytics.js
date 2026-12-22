// routes/http-analytics.js — 总览分析结果缓存、有界并发映射与日流量聚合
'use strict';
const clock = require('../clock');
const { envInt } = require('../util');
const { cfRequest } = require('../cf');
const { zoneDailyQuery, assertGraphqlOk } = require('../graphql');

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
  if (hit && clock.now() - hit.at < ANALYTICS_TTL) return hit.data;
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
  analyticsCache.set(key, { at: clock.now(), data: acc });
  return acc;
}

module.exports = { mapLimit, zoneTraffic, ANALYTICS_TTL, OVERVIEW_TRAFFIC_ZONES, TRAFFIC_CONCURRENCY };
