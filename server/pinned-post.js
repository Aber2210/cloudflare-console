// pinned-post.js — 出站 HTTP 客户端的「有界请求 / 有界响应」公共骨架（零依赖）
//
// 为什么单独一层：告警 Webhook、日志外发与 WebDAV 备份目标都要在连接后做同一件容易漏的事——
// 只读有界响应体、超限立即销毁响应并结算、请求超时/连接错误/响应流错误/关闭都保证 Promise 只结算一次。
// 历史 P0-2 的防挂死兜底就是多处同漏 settle 兜底：回包超限时 res.destroy() 不产生 end/error，
// 告警的 running、日志外发的 flushing 与自动备份的 running 会永久卡死。
//
// 只收敛「连接建立之后」的公共骨架；连接怎么建、安全边界如何由调用方决定（安全模型不同，不能抹平）：
//   · alerts：传 urlObj + lookup 钩子，保留 hostname（TLS 校验依赖 hostname），8KB 上限，仅要状态
//   · logforward：传直连已钉住 IP 的 options + servername（SNI/证书校验仍按域名），8KB 上限，仅要状态
//   · webdav：任意方法（PROPFIND/MKCOL/PUT/DELETE）、按设计允许私网、保留响应体（上限 2MB）
'use strict';
const http = require('node:http');
const https = require('node:https');

const DEFAULT_MAX_RESPONSE = 8 * 1024;

/**
 * 发起一次有界 HTTP 请求；Promise 永不 reject，且只结算一次。
 *
 * @param {object} p
 * @param {boolean} p.isHttps
 * @param {object} p.options http(s).request 的 options（method/headers/host/port/path/timeout/lookup/servername 由调用方决定）
 * @param {string|Buffer|null} [p.body]
 * @param {string} p.timeoutMessage 请求超时写进 err.message 的文案
 * @param {number} [p.maxResponse] 允许读取的响应体上限（字节，默认 8KB），超出即销毁并标记 tooLarge
 * @param {boolean} [p.keepBody] 是否保留响应体字节（false 时只计数，超限即销毁）
 * @returns {Promise<{ok: boolean, status: number, headers: object, body: Buffer|null, err: Error|null, tooLarge: boolean, source: 'request'|'response'|'close'|null}>}
 */
function boundedRequest({
  isHttps, options, body = null, timeoutMessage,
  maxResponse = DEFAULT_MAX_RESPONSE, keepBody = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const settleResult = (extra) => ({
      ok: false, status: 0, headers: {}, body: null, err: null, tooLarge: false, source: null, ...extra,
    });

    const req = (isHttps ? https : http).request(options, (res) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxResponse) {
          if (!tooLarge) { tooLarge = true; res.destroy(); }
          return;
        }
        if (keepBody) chunks.push(c);
      });
      res.on('end', () => {
        if (settled || tooLarge) return;
        const status = res.statusCode;
        done(settleResult({
          ok: status >= 200 && status < 300,
          status,
          headers: res.headers,
          body: keepBody ? Buffer.concat(chunks) : null,
        }));
      });
      res.on('error', (e) => done(settleResult({
        status: res.statusCode, headers: res.headers || {}, err: e, source: 'response',
      })));
      // 防挂死兜底：res.destroy() 既不产生 'end' 也不产生 'error'，Promise 会永远 pending。
      // 'close' 是唯一能兜底的信号（且 done 幂等）：超限时在这里结算。
      res.on('close', () => {
        if (tooLarge) {
          done(settleResult({
            status: res.statusCode, headers: res.headers || {},
            err: new Error('响应体超过限制'), tooLarge: true, source: 'close',
          }));
        }
      });
    });

    req.on('timeout', () => req.destroy(new Error(timeoutMessage)));
    req.on('error', (e) => done(settleResult({ err: e, source: 'request' })));
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * 发起 POST 并只消费有界响应体（alerts / logforward 的便捷包装）：只关心 ok / status / error。
 * Promise 永不 reject，且只结算一次。
 *
 * @param {object} p
 * @param {boolean} p.isHttps
 * @param {object} p.options http(s).request 的 options
 * @param {string|Buffer} p.body
 * @param {string} p.timeoutMessage 请求超时写进 error 的文案
 * @param {number} [p.maxResponse] 允许读取的响应体上限（字节，默认 8KB），超出即销毁并返回超限错误
 * @param {string} [p.responseErrorMessage] 响应流 error 时的固定文案；缺省用底层 e.message
 * @returns {Promise<{ok: boolean, status: number, error?: string}>}
 */
function postBounded({
  isHttps, options, body, timeoutMessage,
  maxResponse = DEFAULT_MAX_RESPONSE, responseErrorMessage,
}) {
  return boundedRequest({ isHttps, options, body, timeoutMessage, maxResponse }).then((r) => {
    if (!r.err) return { ok: r.ok, status: r.status };
    let error = r.err.message;
    if (r.tooLarge) error = '响应体超过限制';
    else if (r.source === 'response' && responseErrorMessage != null) error = responseErrorMessage;
    return { ok: false, status: r.status, error };
  });
}

module.exports = { postBounded, boundedRequest, DEFAULT_MAX_RESPONSE };
