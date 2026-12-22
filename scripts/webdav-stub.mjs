// webdav-stub.mjs — 本地 WebDAV 桩（开发/测试用）
// 用法: STUB_PORT=18999 DAV_USER=u DAV_PASS=p node scripts/webdav-stub.mjs
// 实现备份需要的子集：PROPFIND(depth 0/1) · MKCOL · PUT · DELETE，Basic 认证。
// 刻意保留真实服务器的两种"坑"：
//   · PUT 到不存在的集合回 409（所以客户端必须先 MKCOL）
//   · MKCOL 已存在回 405（不是错误）
import http from 'node:http';

const PORT = Number(process.env.STUB_PORT || 18999);
const USER = process.env.DAV_USER || 'davuser';
const PASS = process.env.DAV_PASS || 'dav-pass-1';
const FAIL_PUT = Number(process.env.DAV_FAIL_PUT || 0);

const files = new Map();  // path -> { body, mtime }
// 桩的「挂载根」：真实服务器上这个目录是管理员预先建好的（Nextcloud 的 files/<user>/），
// 它必须存在，否则测不出「前缀子目录要自己 MKCOL」这件事
const ROOT = `/${String(process.env.DAV_ROOT || 'dav').replace(/^\/+|\/+$/g, '')}/`;
const dirs = new Set(['/', ROOT]);

function send(res, status, body = '', headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/xml; charset=utf-8', ...headers });
  res.end(body);
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function hrefOf(p) {
  return p.split('/').map((seg) => encodeURIComponent(seg)).join('/').replace(/%2F/g, '/');
}

function entry(p, isDir) {
  const f = files.get(p);
  const size = isDir ? 0 : (f ? f.body.length : 0);
  const mtime = isDir ? new Date(0) : new Date(f ? f.mtime : Date.now());
  return `<d:response><d:href>${xmlEscape(hrefOf(p))}</d:href><d:propstat><d:prop>`
    + `<d:getcontentlength>${size}</d:getcontentlength>`
    + `<d:getlastmodified>${mtime.toUTCString()}</d:getlastmodified>`
    + `<d:resourcetype>${isDir ? '<d:collection/>' : ''}</d:resourcetype>`
    + '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
}

const parentOf = (p) => p.replace(/\/[^/]+\/?$/, '/') || '/';

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  const path = decodeURIComponent(url.pathname).replace(/\/{2,}/g, '/');
  const isDirPath = path.endsWith('/');
  const norm = isDirPath ? path : path;

  const auth = req.headers.authorization || '';
  const expect = `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`;
  if (auth !== expect) {
    return send(res, 401, 'unauthorized', { 'WWW-Authenticate': 'Basic realm="stub"' });
  }

  if (req.method === 'PROPFIND') {
    if (isDirPath && !dirs.has(norm)) return send(res, 404, 'not found');
    const depth = req.headers.depth === '0' ? 0 : 1;
    const out = ['<?xml version="1.0" encoding="utf-8"?>', '<d:multistatus xmlns:d="DAV:">'];
    if (isDirPath) {
      out.push(entry(norm, true));
      if (depth === 1) {
        for (const d of dirs) {
          if (d !== norm && parentOf(d) === norm) out.push(entry(d, true));
        }
        for (const f of files.keys()) {
          if (parentOf(f) === norm) out.push(entry(f, false));
        }
      }
    } else {
      if (!files.has(norm)) return send(res, 404, 'not found');
      out.push(entry(norm, false));
    }
    out.push('</d:multistatus>');
    return send(res, 207, out.join(''));
  }

  if (req.method === 'MKCOL') {
    if (dirs.has(norm)) return send(res, 405, 'already exists');
    if (!dirs.has(parentOf(norm))) return send(res, 409, 'parent missing');
    dirs.add(norm);
    return send(res, 201);
  }

  if (req.method === 'PUT') {
    // 失败注入：用来验"备份失败只影响 lastRun、不影响主服务"
    if (FAIL_PUT > 0 && files.size < FAIL_PUT) return send(res, 500, 'boom');
    if (isDirPath) return send(res, 405, 'cannot put collection');
    if (!dirs.has(parentOf(norm))) return send(res, 409, 'parent missing');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      files.set(norm, { body, mtime: Date.now() });
      send(res, 201, '');
      if (process.env.DAV_LOG === '1') console.log(`[dav-stub] PUT ${norm} (${body.length}B)`);
    });
    return;
  }

  if (req.method === 'GET') {
    const f = files.get(norm);
    if (!f) return send(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': f.body.length });
    return res.end(f.body);
  }

  if (req.method === 'DELETE') {
    if (files.delete(norm)) return send(res, 204, '');
    if (dirs.delete(norm) && norm !== '/') return send(res, 204, '');
    return send(res, 404, 'not found');
  }

  return send(res, 405, 'method not allowed');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[dav-stub] http://127.0.0.1:${PORT} user=${USER}`);
});
