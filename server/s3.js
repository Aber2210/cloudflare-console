// s3.js — S3 兼容 API 客户端（Cloudflare R2），手写 AWS Signature V4
// 零第三方依赖：仅使用 node:crypto / node:http(s)
// 参考：AWS S3「Signature Calculations for the Authorization Header」规范
'use strict';
const clock = require('./clock');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const ALGORITHM = 'AWS4-HMAC-SHA256';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const DEFAULT_REGION = 'auto'; // R2 固定使用 auto
const SERVICE = 's3';
const MAX_RESP_BYTES = 8 * 1024 * 1024; // 列表/错误响应上限（对象下载走流式，不受此限）

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** RFC 3986 编码：AWS 要求除 A-Za-z0-9-_.~ 之外全部百分号编码 */
function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** 对象键按段编码，保留 / 作为分隔符 */
function encodeKey(key) {
  return String(key).split('/').map(encodeRfc3986).join('/');
}

/**
 * 构造规范查询串（按编码后的键、值排序）
 * 约定：undefined / null 表示「不发送该参数」；空字符串 '' 会保留为 `key=`（S3 的 ?uploads 需要）
 */
function buildQuery(params = {}) {
  const pairs = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function signingKey(secretAccessKey, dateStamp, region = DEFAULT_REGION, service = SERVICE) {
  const kDate = hmac('AWS4' + secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/**
 * 计算签名（纯函数，便于用 AWS 官方测试向量校验）
 * @returns {{authorization:string, canonicalRequest:string, stringToSign:string, signature:string, signedHeaders:string, amzDate:string}}
 */
function sign(opts) {
  const {
    method, host, canonicalUri, queryString = '', extraHeaders = {},
    payloadHash = EMPTY_SHA256, accessKeyId, secretAccessKey,
    region = DEFAULT_REGION, service = SERVICE, amzDate,
  } = opts;

  const ts = amzDate || clock.iso().replace(/[-:]|\.\d{3}/g, '');
  const dateStamp = ts.slice(0, 8);

  const allHeaders = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': ts,
    ...extraHeaders,
  };
  const lower = {};
  for (const [k, v] of Object.entries(allHeaders)) {
    if (v === undefined || v === null) continue;
    lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  }
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [
    method, canonicalUri, queryString, canonicalHeaders, signedHeaders, payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [ALGORITHM, ts, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = crypto.createHmac('sha256', signingKey(secretAccessKey, dateStamp, region, service))
    .update(stringToSign).digest('hex');

  return {
    authorization: `${ALGORITHM} Credential=${accessKeyId}/${scope},` +
      `SignedHeaders=${signedHeaders},Signature=${signature}`,
    canonicalRequest, stringToSign, signature, signedHeaders, amzDate: ts, scope,
  };
}

// ---------- 端点 ----------
/** 默认端点：https://<account_id>.r2.cloudflarestorage.com */
function defaultEndpoint(accountId) {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

const ALLOW_INSECURE = process.env.R2_ALLOW_INSECURE === '1';

/**
 * 校验端点：仅允许 https（测试时可用 R2_ALLOW_INSECURE=1 放开 http），
 * 且不得携带用户名/密码、查询串或路径，避免 SSRF 到任意带凭据的内部地址。
 */
function normalizeEndpoint(raw, accountId) {
  const s = String(raw || '').trim();
  if (!s && !accountId) {
    throw Object.assign(
      new Error('缺少 Cloudflare Account ID，无法推导 R2 端点；请先同步账户或手动填写端点'),
      { status: 400 },
    );
  }
  let u;
  try { u = new URL(s || defaultEndpoint(accountId)); } catch { throw Object.assign(new Error('R2 端点格式非法'), { status: 400 }); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw Object.assign(new Error('R2 端点仅支持 http/https'), { status: 400 });
  }
  if (u.protocol === 'http:' && !ALLOW_INSECURE) {
    throw Object.assign(new Error('R2 端点必须使用 https（如为本地调试，设置 R2_ALLOW_INSECURE=1）'), { status: 400 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error('R2 端点不得包含用户名或密码'), { status: 400 });
  }
  if (u.search || (u.pathname && u.pathname !== '/')) {
    throw Object.assign(new Error('R2 端点不应包含路径或查询参数'), { status: 400 });
  }
  return `${u.protocol}//${u.host}`;
}

// ---------- HTTP 传输 ----------
function rawRequest(opts) {
  const {
    creds, method, bucket, key, query = {}, body = null,
    contentType, timeoutMs = 20000, extraHeaders = {},
  } = opts;

  const endpoint = normalizeEndpoint(creds.endpoint, creds.accountId);
  const u = new URL(endpoint);

  let canonicalUri = '';
  if (bucket) canonicalUri += '/' + encodeRfc3986(bucket);
  if (key !== undefined && key !== null && key !== '') canonicalUri += '/' + encodeKey(key);
  if (!canonicalUri) canonicalUri = '/';

  const queryString = buildQuery(query);

  const headers = {};
  if (contentType) headers['content-type'] = contentType;
  Object.assign(headers, extraHeaders);

  const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;

  const signed = sign({
    method, host: u.host, canonicalUri, queryString, extraHeaders: headers,
    payloadHash, accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey,
    // R2 用 auto；对接 AWS S3 / MinIO 等真实 S3 服务时需要各自的 region 才能通过签名校验
    region: creds.region || DEFAULT_REGION,
  });

  const sendHeaders = {
    Host: u.host,
    'x-amz-date': signed.amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: signed.authorization,
    ...headers,
  };
  if (body) sendHeaders['Content-Length'] = String(body.length);

  const lib = u.protocol === 'https:' ? https : http;
  const path = queryString ? `${canonicalUri}?${queryString}` : canonicalUri;

  const req = lib.request({
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    method,
    path,
    headers: sendHeaders,
    timeout: timeoutMs,
  });

  return { req, path, signed };
}

function readResponse(res, limit = MAX_RESP_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        res.destroy();
        reject(new Error(`响应体超过 ${Math.round(limit / 1048576)}MB 上限`));
        return;
      }
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

/** 缓冲式请求：用于列表/上传/删除等小响应 */
async function request(opts) {
  const { req } = rawRequest(opts);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    req.on('error', fail);
    req.on('timeout', () => { req.destroy(new Error('R2 请求超时')); });
    req.on('response', async (res) => {
      let buf;
      try { buf = await readResponse(res); } catch (e) { return fail(e); }
      if (settled) return;
      settled = true;
      resolve({ status: res.statusCode, headers: res.headers, body: buf, text: buf.toString('utf8') });
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** 流式请求：用于对象下载，不缓冲整个对象 */
async function streamRequest(opts) {
  const { req } = rawRequest(opts);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    req.on('error', fail);
    req.on('timeout', () => { req.destroy(new Error('R2 请求超时')); });
    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      resolve({ status: res.statusCode, headers: res.headers, stream: res });
    });
    req.end();
  });
}

// ---------- XML 解析（仅覆盖 S3 返回的固定结构） ----------
function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}
function tagText(xml, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlUnescape(m[1]) : null;
}
function tagBlocks(xml, name) {
  const out = [];
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

function parseError(text, status) {
  const code = tagText(text, 'Code');
  const message = tagText(text, 'Message');
  return { code: code || `HTTP ${status}`, message: message || (status === 403 ? '签名或权限校验失败' : 'R2 请求失败') };
}

function parseListObjects(text) {
  const contents = tagBlocks(text, 'Contents').map((b) => ({
    key: tagText(b, 'Key') || '',
    size: Number(tagText(b, 'Size') || 0),
    lastModified: tagText(b, 'LastModified') || null,
    etag: (tagText(b, 'ETag') || '').replace(/^"|"$/g, ''),
    storageClass: tagText(b, 'StorageClass') || 'STANDARD',
  }));
  const prefixes = tagBlocks(text, 'CommonPrefixes')
    .map((b) => tagText(b, 'Prefix')).filter(Boolean);
  return {
    objects: contents,
    prefixes,
    isTruncated: tagText(text, 'IsTruncated') === 'true',
    nextToken: tagText(text, 'NextContinuationToken') || null,
    keyCount: Number(tagText(text, 'KeyCount') || contents.length),
  };
}

// ---------- 业务操作 ----------
async function listObjects({ creds, bucket, prefix = '', delimiter = '', cursor = null, maxKeys = 200 }) {
  const query = {
    'list-type': '2',
    prefix: prefix || null,
    delimiter: delimiter || null,
    'max-keys': String(Math.min(Math.max(Number(maxKeys) || 200, 1), 1000)),
    'continuation-token': cursor || null,
  };
  const r = await request({ creds, method: 'GET', bucket, query });
  if (r.status >= 400) throw s3Error(r);
  return parseListObjects(r.text);
}

async function putObject({ creds, bucket, key, body, contentType }) {
  const r = await request({
    creds, method: 'PUT', bucket, key, body,
    contentType: contentType || 'application/octet-stream',
  });
  if (r.status >= 400) throw s3Error(r);
  return { ok: true, etag: (r.headers.etag || '').replace(/^"|"$/g, '') };
}

async function deleteObject({ creds, bucket, key }) {
  const r = await request({ creds, method: 'DELETE', bucket, key });
  if (r.status >= 400) throw s3Error(r);
  return { ok: true };
}

/**
 * 服务端 CopyObject：复制既不经过浏览器，也不占用服务端内存。
 * 头里必须带 `x-amz-copy-source`，且它**参与签名**（rawRequest 的 extraHeaders 已覆盖）。
 */
async function copyObject({ creds, bucket, from, to }) {
  const r = await request({
    creds, method: 'PUT', bucket, key: to,
    extraHeaders: { 'x-amz-copy-source': `/${bucket}/${encodeKey(from)}` },
  });
  if (r.status >= 400) throw s3Error(r);
  return { ok: true };
}

// ---------- 分片上传（S3 Multipart，用于突破单次请求的体积上限） ----------
function s3Error(r) {
  const e = parseError(r.text, r.status);
  return Object.assign(new Error(`[${e.code}] ${e.message}`), { status: 502, s3Code: e.code });
}

async function createMultipart({ creds, bucket, key, contentType }) {
  const r = await request({
    creds, method: 'POST', bucket, key, query: { uploads: '' },
    contentType: contentType || 'application/octet-stream',
  });
  if (r.status >= 400) throw s3Error(r);
  const uploadId = tagText(r.text, 'UploadId');
  if (!uploadId) throw Object.assign(new Error('R2 未返回 UploadId'), { status: 502 });
  return { uploadId };
}

async function uploadPart({ creds, bucket, key, uploadId, partNumber, body }) {
  const r = await request({
    creds, method: 'PUT', bucket, key,
    query: { partNumber: String(partNumber), uploadId },
    body, contentType: 'application/octet-stream',
  });
  if (r.status >= 400) throw s3Error(r);
  const etag = (r.headers.etag || '').replace(/^"|"$/g, '');
  if (!etag) throw Object.assign(new Error('R2 未返回分片 ETag'), { status: 502 });
  return { partNumber, etag, size: body.length };
}

async function completeMultipart({ creds, bucket, key, uploadId, parts }) {
  const xml = '<CompleteMultipartUpload>'
    + parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag}"</ETag></Part>`).join('')
    + '</CompleteMultipartUpload>';
  const r = await request({
    creds, method: 'POST', bucket, key, query: { uploadId },
    body: Buffer.from(xml, 'utf8'), contentType: 'application/xml',
  });
  if (r.status >= 400) throw s3Error(r);
  return { ok: true, etag: (tagText(r.text, 'ETag') || '').replace(/&quot;/g, '').replace(/^"|"$/g, '') };
}

async function abortMultipart({ creds, bucket, key, uploadId }) {
  const r = await request({ creds, method: 'DELETE', bucket, key, query: { uploadId } });
  if (r.status >= 400 && r.status !== 404) throw s3Error(r);
  return { ok: true };
}

function getObjectStream({ creds, bucket, key, timeoutMs }) {
  return streamRequest({ creds, method: 'GET', bucket, key, timeoutMs });
}

module.exports = {
  ALGORITHM, EMPTY_SHA256,
  sign, defaultEndpoint, normalizeEndpoint,
  listObjects, putObject, deleteObject, getObjectStream,
  createMultipart, uploadPart, completeMultipart, abortMultipart,
  parseListObjects, sha256Hex, encodeRfc3986, buildQuery,
  copyObject,
};
