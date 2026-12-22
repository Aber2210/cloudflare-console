// webdav.js — 极简 WebDAV 客户端（只做备份需要的四件事：列目录 / 创建目录 / 上传 / 删除）
//
// 为什么不用现成库：本项目零依赖，而备份目标只需要 WebDAV 的一个很小的子集。
// 支持 Basic 认证（Nextcloud / ownCloud / Apache mod_dav / nginx-dav 都是这一套；
// 应用专用密码是推荐做法）。**不做 Digest**：它需要多次往返与 MD5，收益不抵复杂度，
// 文档里写清"仅支持 Basic，请用 HTTPS"。
//
// 安全默认：只允许 https（自建内网 NAS 需要 http 时设 WEBDAV_ALLOW_INSECURE=1）。
// 与告警 Webhook 不同，这里**不做私网地址封禁**——备份目标是管理员自己填的基础设施
// （与 S3 端点同一性质），封私网等于把局域网 NAS 排除掉。
'use strict';
const { httpError } = require('./util');
const { boundedRequest } = require('./pinned-post');

const ALLOW_INSECURE = process.env.WEBDAV_ALLOW_INSECURE === '1';
const TIMEOUT_MS = 30000;
const MAX_RESPONSE = 2 * 1024 * 1024;

/** 校验并规范化 WebDAV 根地址：只允许 http(s)，不允许带查询串与凭据 */
function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { throw httpError(400, 'WebDAV 地址不是合法 URL'); }
  if (u.protocol !== 'https:' && !(ALLOW_INSECURE && u.protocol === 'http:')) {
    throw httpError(400, 'WebDAV 地址必须使用 https（自建内网需要 http 时设置 WEBDAV_ALLOW_INSECURE=1）');
  }
  if (u.username || u.password) throw httpError(400, 'WebDAV 地址不能内嵌用户名或密码，请分开填写');
  if (u.search) throw httpError(400, 'WebDAV 地址不要带查询串');
  if (u.href.length > 1000) throw httpError(400, 'WebDAV 地址过长（上限 1000 字符）');
  // 统一成"目录"形式：末尾带 /
  u.pathname = u.pathname.replace(/\/+$/, '') + '/';
  return u.href;
}

/** 逐段编码路径（中文目录名也要能用），保留分隔符与已编码的 %XX */
function encodePath(p) {
  return String(p).split('/').map((seg) => {
    if (!seg) return '';
    try { return encodeURIComponent(decodeURIComponent(seg)); } catch { return encodeURIComponent(seg); }
  }).join('/');
}

function authHeader(username, password) {
  if (!username) return null;
  return `Basic ${Buffer.from(`${username}:${password || ''}`, 'utf8').toString('base64')}`;
}

function request(method, url, { username, password, headers = {}, body = null, timeoutMs = TIMEOUT_MS } = {}) {
  let u;
  try { u = new URL(url); } catch { return Promise.reject(httpError(400, 'WebDAV 地址非法')); }
  const isHttps = u.protocol === 'https:';
  const h = { 'User-Agent': 'cf-console/4.9 (+webdav)', ...headers };
  const auth = authHeader(username, password);
  if (auth) h.Authorization = auth;
  if (body !== null) h['Content-Length'] = Buffer.byteLength(body);
  const opts = {
    method,
    host: u.hostname,
    port: u.port || (isHttps ? 443 : 80),
    path: `${encodePath(u.pathname)}${u.search}`,
    headers: h,
    timeout: timeoutMs,
  };
  // 有界响应体 / 超时 / 错误 / 关闭的 settle-once 兜底与告警、日志外发共用（见 pinned-post.js）。
  // 差异由本层参数与错误映射决定：任意方法、按设计允许私网、响应体上限 2MB（保留正文）。
  return boundedRequest({
    isHttps, options: opts, body, timeoutMessage: 'WebDAV 请求超时',
    maxResponse: MAX_RESPONSE, keepBody: true,
  }).then((r) => {
    if (r.err) {
      if (r.tooLarge) throw httpError(502, 'WebDAV 响应体超过 2MB 限制');
      if (r.source === 'response') throw httpError(502, `WebDAV 读取响应失败：${r.err.message}`);
      throw httpError(502, `WebDAV 连接失败：${r.err.message}`);
    }
    return { status: r.status, headers: r.headers, body: r.body.toString('utf8') };
  });
}

/** 把响应状态翻译成人话（401/403/404 的原因差别很大，别让用户猜） */
function explain(r, what) {
  if (r.status === 401) throw httpError(502, `${what}：认证失败（401），请检查用户名与应用密码`);
  if (r.status === 403) throw httpError(502, `${what}：没有权限（403）`);
  if (r.status === 404) throw httpError(502, `${what}：路径不存在（404）`);
  if (r.status === 405) throw httpError(502, `${what}：服务器不允许该操作（405）`);
  if (r.status >= 400) throw httpError(502, `${what}：HTTP ${r.status}`);
}

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>'
  + '<d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

/** PROPFIND depth=0，验证地址与凭据可用 */
async function testCollection(baseUrl, creds) {
  const r = await request('PROPFIND', baseUrl, {
    ...creds, headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND_BODY,
  });
  // 207 = Multistatus（标准应答）；部分简化实现回 200
  if (r.status !== 207 && r.status !== 200) explain(r, '访问 WebDAV 目录失败');
  return { status: r.status };
}

/** 解析 207 响应里的 href 列表（不带命名空间假设：有没有 d: 前缀都认） */
function parseHrefs(xml) {
  const out = [];
  const re = /<(?:[A-Za-z0-9]+:)?href>([^<]+)<\/(?:[A-Za-z0-9]+:)?href>/gi;
  let m;
  while ((m = re.exec(String(xml || '')))) out.push(m[1]);
  return out;
}

function decodeHref(href) {
  // href 是 XML 文本，先还原实体（&amp; 等），再做百分号解码
  const raw = String(href || '').trim()
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  if (!raw) return '';
  try {
    const u = new URL(raw, 'http://placeholder');
    return decodeURIComponent(u.pathname);
  } catch {
    try { return decodeURIComponent(raw.split('?')[0]); } catch { return raw.split('?')[0]; }
  }
}

/**
 * 列出某个集合下的直接子项（depth=1）。
 * 返回 [{ name, size, lastmod }]，name 是**解码后的文件名**（不含目录）。
 */
async function listCollection(baseUrl, creds) {
  const r = await request('PROPFIND', baseUrl, {
    ...creds, headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND_BODY,
  });
  if (r.status !== 207 && r.status !== 200) explain(r, '列出 WebDAV 目录失败');
  const basePath = decodeHref(baseUrl).replace(/\/+$/, '');
  const files = [];
  const blocks = String(r.body).split(/<\/(?:[A-Za-z0-9]+:)?response>/i);
  for (const block of blocks) {
    const href = parseHrefs(block)[0];
    if (!href) continue;
    const path = decodeHref(href);
    if (path.replace(/\/+$/, '') === basePath) continue; // 目录自身
    const name = path.split('/').filter(Boolean).pop() || '';
    if (!name) continue;
    if (/\/$/.test(href)) continue; // 子目录，不参与淘汰
    const size = /<(?:[A-Za-z0-9]+:)?getcontentlength>(\d+)</i.exec(block);
    const lm = /<(?:[A-Za-z0-9]+:)?getlastmodified>([^<]+)</i.exec(block);
    files.push({
      name,
      size: size ? Number(size[1]) : null,
      lastmod: lm ? lm[1] : null,
    });
  }
  return files;
}

/** MKCOL：目录已存在（405）视为成功——这是 WebDAV 的标准行为 */
async function makeCollection(url, creds) {
  const r = await request('MKCOL', url, creds);
  if (r.status === 201 || r.status === 200 || r.status === 405) return;
  explain(r, '创建 WebDAV 目录失败');
}

/** 逐级创建 path 下的目录（已存在就跳过） */
async function ensureCollection(baseUrl, relDir, creds) {
  const segs = String(relDir || '').split('/').filter(Boolean);
  let url = baseUrl;
  for (const seg of segs) {
    url = `${url}${encodeURIComponent(seg)}/`;
    await makeCollection(url, creds);
  }
  return url;
}

/** PUT 一个文件（覆盖同名） */
async function putFile(url, body, creds, contentType = 'application/json') {
  const r = await request('PUT', url, {
    ...creds, body, headers: { 'Content-Type': contentType },
  });
  if (r.status < 200 || r.status >= 300) explain(r, '上传失败');
  return { status: r.status };
}

async function deleteFile(url, creds) {
  const r = await request('DELETE', url, creds);
  if (r.status === 404) return; // 已经没了，视为成功
  if (r.status < 200 || r.status >= 300) explain(r, '删除失败');
}

module.exports = {
  normalizeBaseUrl, testCollection, listCollection, ensureCollection, putFile, deleteFile,
  parseHrefs, decodeHref, authHeader,
};
