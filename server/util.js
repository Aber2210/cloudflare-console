// util.js — 跨模块共用的小工具（单一实现，避免逐字复制后各自漂移）
'use strict';
const net = require('node:net');
const clock = require('./clock');

// 应用版本号的唯一来源：package.json。服务端经 /login 与 /me 下发给前端渲染，
// 避免页脚/设置卡片再各自写一份字面量（改版本时总会漏掉一处）。
const APP_VERSION = (() => {
  try { return require('../package.json').version; } catch { return 'unknown'; }
})();

/** 带 HTTP 状态码的错误（路由/备份/WebDAV/自动备份与告警共用） */
function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** 读正整数环境变量：非数字/<=0 回落默认，结果钳制在 [min, max] */
function envInt(name, def, min, max) {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(Math.max(Math.floor(n), min), max);
}

/** 读数字环境变量：非数字回落默认，结果钳制在 [min, max]（允许 0 与小数，调用方按需 Math.round） */
function envNum(name, def, min, max) {
  const n = Number(process.env[name]);
  return Math.min(Math.max(Number.isFinite(n) ? n : def, min), max);
}

/** 取整并钳制到 [min, max]；非数字回落默认（用于读配置字段/enum 数值） */
function clampInt(v, min, max, def) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
}

/** 单调毫秒：墙钟回拨不会让"卡住的运行"误判租约或永远释放不掉（委托 clock.monoMs，可注入） */
function monoMs() {
  return clock.monoMs();
}

/**
 * 私网/回环/保留地址判定（SSRF 防护共用）。
 * 认不出的地址一律按内网处理（fail-closed）：宁可误拒一个奇怪字面量，也不能放行。
 */
function isPrivateAddress(ip) {
  const s = String(ip || '').toLowerCase();
  if (net.isIPv4(s)) {
    const [a, b] = s.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;         // link-local / 云元数据
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;                        // 组播/保留
    return false;
  }
  if (net.isIPv6(s)) {
    if (s === '::' || s === '::1') return true;
    if (/^fe80:/.test(s)) return true;                 // link-local
    if (/^f[cd]/.test(s)) return true;                 // unique local
    if (/^::ffff:/.test(s)) return isPrivateAddress(s.slice(7));
    return false;
  }
  return true;
}

/**
 * 保序、有界并发的映射；不吞异常（与 routes/http.js 的 mapLimit 不同：那个把异常转成 {error}）。
 * 任一任务失败后不再领取新任务，等在途任务结束再把首个错误抛出——避免"已 reject 但后台继续发请求"。
 */
async function mapLimitStrict(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  if (!list.length) return out;
  const width = Math.min(Math.max(Number(limit) || 1, 1), list.length);
  let next = 0;
  let firstErr = null;
  const worker = async () => {
    while (firstErr === null) {
      const idx = next;
      if (idx >= list.length) return;
      next += 1;
      try {
        out[idx] = await fn(list[idx], idx);
      } catch (e) {
        if (firstErr === null) firstErr = e;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  if (firstErr !== null) throw firstErr;
  return out;
}

/**
 * 有界并发批处理：逐项 try/catch 收集失败，不因单项失败中断。
 * shouldStop 在领取每一项之前检查（客户端断开/请求销毁时返回 true）→ 停止领取新项并标记 aborted。
 * 返回 { results, failed:[{ item, error }], aborted }；results 与输入同下标（未执行/失败处为空洞）。
 */
async function runBatched(items, limit, fn, shouldStop) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  const failed = [];
  let aborted = false;
  const width = list.length ? Math.min(Math.max(Number(limit) || 1, 1), list.length) : 0;
  if (!width) return { results, failed, aborted };
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (aborted || (shouldStop && shouldStop())) { aborted = true; return; }
      const idx = next;
      if (idx >= list.length) return;
      next += 1;
      try {
        results[idx] = await fn(list[idx], idx);
      } catch (e) {
        failed.push({ item: list[idx], error: e });
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return { results, failed, aborted };
}

module.exports = { httpError, envInt, envNum, clampInt, monoMs, isPrivateAddress, mapLimitStrict, runBatched, APP_VERSION };
