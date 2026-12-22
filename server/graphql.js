// graphql.js — Cloudflare GraphQL 日粒度查询构造与错误校验（overview / analytics / alerts 共用）
//
// 三处此前各拼一遍「until/since 日期窗口 + zoneTag 过滤 + httpRequests1dGroups」查询，
// 并对 GraphQL errors 做各自的错误处理。集中到这里：日期字面量只在服务端生成，
// 上游错误统一抛错（不允许被当作"0 流量/空序列"缓存）。
'use strict';
const clock = require('./clock');

/** 日粒度窗口：until=现在、since=until-(days-1) 天；日期为 UTC YYYY-MM-DD */
function dayWindow(days) {
  const until = new Date(clock.now());
  const since = new Date(until.getTime() - (days - 1) * 86400000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { since, until, fmt, sinceDay: fmt(since), untilDay: fmt(until) };
}

/** 组装按 zoneTag 过滤的 httpRequests1dGroups 日查询；fields 为组内选择集 */
function zoneDailyQuery(zoneTag, days, fields) {
  const w = dayWindow(days);
  const query = `query{viewer{zones(filter:{zoneTag:"${zoneTag}"}){
    httpRequests1dGroups(limit:${days},filter:{date_geq:"${w.sinceDay}",date_leq:"${w.untilDay}"},orderBy:[date_ASC]}{
      ${fields}
    }}}}`;
  return { query, ...w };
}

/** 校验 GraphQL 响应：非 2xx / 非 JSON / errors 非空一律抛错（调用方决定 502 或 error 语义） */
function assertGraphqlOk(r) {
  if (!r || !r.json || r.status >= 400) {
    throw new Error(`分析接口返回异常（HTTP ${r && r.status}）`);
  }
  const errs = r.json.errors;
  if (Array.isArray(errs) && errs.length) {
    throw new Error(`分析查询失败: ${(errs[0] && errs[0].message) || '未知错误'}`);
  }
  return r.json;
}

module.exports = { dayWindow, zoneDailyQuery, assertGraphqlOk };
