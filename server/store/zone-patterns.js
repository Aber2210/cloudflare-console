// store/zone-patterns.js — 域名级通配授权模式（纯函数，供用户范围与访问判定共用）
'use strict';

// 域名/子域通配：`example.com`（精确）或 `*.example.com`（所有子域，不含 apex）
const ZONE_PATTERN_RE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_ZONE_PATTERNS = 50;

function normalizeZonePatterns(list, zoneMode) {
  if (zoneMode !== 'list' || !Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!ZONE_PATTERN_RE.test(p)) continue; // 非法模式静默丢弃，由前端先做提示
    if (!out.includes(p)) out.push(p);
    if (out.length >= MAX_ZONE_PATTERNS) break;
  }
  return out;
}

/**
 * 域名是否命中通配模式。
 * `*.example.com` 匹配 a.example.com 与 a.b.example.com，但**不**匹配 example.com 本身
 * （与 DNS 通配的习惯一致）；要连 apex 一起授权就再加一条精确模式。
 */
function matchZonePattern(patterns, name) {
  const n = String(name || '').toLowerCase();
  if (!n || !Array.isArray(patterns)) return false;
  for (const p of patterns) {
    if (typeof p !== 'string') continue;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1);
      if (n.length > suffix.length && n.endsWith(suffix)) return true;
    } else if (n === p) return true;
  }
  return false;
}

module.exports = {
  ZONE_PATTERN_RE, MAX_ZONE_PATTERNS, normalizeZonePatterns, matchZonePattern,
};
