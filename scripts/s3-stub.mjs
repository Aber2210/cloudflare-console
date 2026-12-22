// s3-stub.mjs — 本地 S3 兼容桩（开发/UI 验证用，模拟 R2 的 S3 API）
// 用法: S3_STUB_PORT=18992 node scripts/s3-stub.mjs
// 配合: server 需设置 R2_ALLOW_INSECURE=1，并在界面把端点填成 http://127.0.0.1:18992
import http from 'node:http';

const PORT = Number(process.env.S3_STUB_PORT || 18992);

const OBJECTS = new Map([
  ['index.html', Buffer.from('<!doctype html><h1>demo</h1>')],
  ['assets/app.css', Buffer.from('body{color:#fff}')],
  ['assets/app.js', Buffer.from('console.log("hi")')],
  ['images/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
]);

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://s3stub');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const parts = url.pathname.split('/').filter(Boolean);
    const bucket = parts[0] || '';
    const key = parts.slice(1).map(decodeURIComponent).join('/');

    const xml = (status, s) => {
      res.writeHead(status, { 'Content-Type': 'application/xml' });
      res.end(s);
    };
    const errXml = (status, code, msg) =>
      xml(status, `<Error><Code>${code}</Code><Message>${msg}</Message></Error>`);

    if (req.method === 'GET' && !key) {
      if (url.searchParams.get('list-type') !== '2') {
        return errXml(400, 'InvalidArgument', 'list-type must be 2');
      }
      const prefix = url.searchParams.get('prefix') || '';
      const delim = url.searchParams.get('delimiter') || '';
      const all = [...OBJECTS.keys()].filter((k) => k.startsWith(prefix)).sort();

      const dirs = delim
        ? [...new Set(all
          .map((k) => k.slice(prefix.length))
          .filter((r) => r.includes(delim))
          .map((r) => prefix + r.slice(0, r.indexOf(delim) + 1)))]
        : [];
      const files = all.filter((k) => !delim || !k.slice(prefix.length).includes(delim));

      const contents = files.map((k) => `<Contents><Key>${escXml(k)}</Key>` +
        '<LastModified>2026-10-20T08:00:00.000Z</LastModified>' +
        `<ETag>&quot;etag-${escXml(k.length)}&quot;</ETag>` +
        `<Size>${OBJECTS.get(k).length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      const common = dirs.map((d) => `<CommonPrefixes><Prefix>${escXml(d)}</Prefix></CommonPrefixes>`).join('');

      return xml(200, '<ListBucketResult>' +
        `<Name>${escXml(bucket)}</Name><Prefix>${escXml(prefix)}</Prefix>` +
        `<KeyCount>${files.length}</KeyCount><MaxKeys>200</MaxKeys>` +
        `<IsTruncated>false</IsTruncated>${contents}${common}</ListBucketResult>`);
    }

    if (req.method === 'PUT' && key) {
      // CopyObject：源在 x-amz-copy-source（/bucket/key），复制的是现有内容而不是请求体
      const copySrc = req.headers['x-amz-copy-source'];
      if (copySrc) {
        const srcKey = String(copySrc).replace(/^\/+/, '').split('/').slice(1).join('/');
        const src = OBJECTS.get(srcKey);
        if (!src) return errXml(404, 'NoSuchKey', 'The specified key does not exist.');
        OBJECTS.set(key, src);
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end('<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>');
      }
      OBJECTS.set(key, body);
      res.writeHead(200, { ETag: `"${body.length}"` });
      return res.end();
    }

    if (req.method === 'DELETE' && key) {
      if (!OBJECTS.delete(key)) return errXml(404, 'NoSuchKey', 'not found');
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && key) {
      const buf = OBJECTS.get(key);
      if (!buf) return errXml(404, 'NoSuchKey', 'not found');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) });
      return res.end(buf);
    }

    return errXml(400, 'InvalidRequest', 'unsupported');
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[s3-stub] listening on http://127.0.0.1:${PORT}`);
});
