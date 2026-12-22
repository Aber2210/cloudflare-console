// cf.js — Cloudflare API 客户端（node:https / http，零依赖）
'use strict';
const https = require('node:https');
const http = require('node:http');
const { URLSearchParams } = require('node:url');

// 可通过环境变量指向本地 stub，便于离线测试
const CF_HOST = process.env.CF_API_HOST || 'api.cloudflare.com';
const CF_PORT = Number(process.env.CF_API_PORT || 0);
const CF_PROTO = (process.env.CF_API_PROTO || 'https').toLowerCase();
const CF_BASE = process.env.CF_API_BASE || '/client/v4';

// 上游响应体上限。必须钳制：写成 CF_MAX_BYTES=32MB 会让 Number() 得到 NaN，
// 而 `size > NaN` 恒为 false —— 大小保护会**静默失效**（护栏悄悄消失比报错危险得多）。
// 非法值一律回退默认；取值范围 1MB–1GB（低于 1MB 会把正常的 R2 元数据响应也切了）。
const MAX_BYTES = (() => {
  const n = Number(process.env.CF_MAX_BYTES);
  if (!Number.isFinite(n) || n <= 0) return 32 * 1024 * 1024;
  return Math.min(Math.max(Math.round(n), 1024 * 1024), 1024 * 1024 * 1024);
})();

// 回传给客户端的响应头
const FORWARD_RES_HEADERS = ['content-type', 'content-disposition', 'etag', 'cf-ray', 'last-modified'];

/**
 * 请求 Cloudflare API。
 * 返回原始 Buffer，不按 JSON 嗅探——否则二进制/纯文本会被破坏。
 * @returns {Promise<{status:number, headers:object, body:Buffer, json:object|null, contentType:string}>}
 */
function cfRequest(opts) {
  const {
    token, method = 'GET', path,
    query = null, body = null,
    contentType = 'application/json',
    headers: extraHeaders = {},
    timeoutMs = 25000,
  } = opts;

  return new Promise((resolve, reject) => {
    let qs = '';
    if (query) {
      const p = query instanceof URLSearchParams
        ? query
        : new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ''));
      const s = p.toString();
      if (s) qs = `?${s}`;
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'cf-console/2.0 (+self-hosted)',
    };
    if (body) headers['Content-Type'] = contentType;
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null && v !== '') headers[k] = v;
    }

    const payload = body ? (Buffer.isBuffer(body) ? body : Buffer.from(String(body))) : null;
    if (payload) headers['Content-Length'] = payload.length;

    const transport = CF_PROTO === 'http' ? http : https;
    const req = transport.request({
      hostname: CF_HOST,
      port: CF_PORT || (CF_PROTO === 'http' ? 80 : 443),
      path: CF_BASE + path + qs,
      method: method.toUpperCase(),
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      let aborted = false;

      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) {
          aborted = true;
          res.destroy();
          const e = new Error(`上游响应超过 ${Math.round(MAX_BYTES / 1048576)}MB 上限`);
          e.code = 'E_TOO_LARGE';
          e.status = 502;
          reject(e);
          return;
        }
        chunks.push(c);
      });

      res.on('end', () => {
        if (aborted) return;
        const buf = Buffer.concat(chunks);
        const ct = String(res.headers['content-type'] || '');
        let json = null;
        if (ct.includes('json')) {
          try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
        }
        const outHeaders = {};
        for (const k of FORWARD_RES_HEADERS) if (res.headers[k]) outHeaders[k] = res.headers[k];
        resolve({ status: res.statusCode, headers: outHeaders, body: buf, json, contentType: ct });
      });

      res.on('error', (e) => { if (!aborted) reject(e); });
    });

    req.on('timeout', () => req.destroy(new Error('Cloudflare API 请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 期望 CF 标准成功响应；失败抛出带 cfCode 的错误（不携带原始响应体，避免信息泄露）
 */
async function cfCall(token, method, path, { query, body, contentType, headers, timeoutMs } = {}) {
  const r = await cfRequest({ token, method, path, query, body, contentType, headers, timeoutMs });
  const j = r.json;
  if (j && j.success === true) return j;
  const first = j && Array.isArray(j.errors) && j.errors[0];
  const err = new Error(first ? `${first.message}` : `Cloudflare API 返回 HTTP ${r.status}`);
  err.status = r.status === 200 ? 502 : r.status;
  err.cfCode = first ? first.code : undefined;
  err.cfStatus = r.status;
  throw err;
}

/** 从 CF 账户列表推断账户 id（Token 可访问多个账户时返回数组） */
async function listCfAccounts(token) {
  const r = await cfCall(token, 'GET', '/accounts', { query: { per_page: 50 } });
  return (r.result || []).map((a) => ({ id: a.id, name: a.name }));
}

module.exports = { cfRequest, cfCall, listCfAccounts, MAX_BYTES };
