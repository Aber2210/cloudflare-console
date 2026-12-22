// routes/http-io.js — HTTP 请求体读取、JSON 响应与背压等待（KV 导出等流式响应共用）
'use strict';
const { envInt } = require('../util');

const MAX_BODY_DEFAULT = 10 * 1024 * 1024;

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

module.exports = {
  MAX_BODY_DEFAULT, json,
  KV_EXPORT_IDLE_MS, KV_EXPORT_TOTAL_MS, KV_EXPORT_TOTAL_LABEL,
  waitDrain, readBody, readJsonBody,
};
