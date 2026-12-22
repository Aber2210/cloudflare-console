// scripts/smoke/s3-stub.mjs — S3 兼容本地桩（模拟 R2 S3 API；由 smoke.mjs 拆出）
import http from 'node:http';

// ---------------- S3 兼容桩（模拟 R2 的 S3 API） ----------------
const S3_PORT = 18902;
const s3Seen = [];
const s3Store = new Map();
const mpuStore = new Map();
const S3_SEED = new Map([
  ['a.txt', Buffer.from('hello world')],
  ['dir/b.txt', Buffer.from('b-content')],
  ['dir/c&d.txt', Buffer.from('ampersand')],
]);

function escXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const s3Stub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://s3stub');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const parts = url.pathname.split('/').filter(Boolean);
    const bucket = parts[0] || '';
    const key = parts.slice(1).map(decodeURIComponent).join('/');
    s3Seen.push({
      method: req.method, path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers, body, bucket, key,
    });

    const xml = (status, s) => {
      res.writeHead(status, { 'Content-Type': 'application/xml' });
      res.end(s);
    };
    const errXml = (status, code, msg) =>
      xml(status, `<Error><Code>${code}</Code><Message>${msg}</Message></Error>`);

    if (!url.searchParams.has('list-type') && req.method === 'GET' && !key) {
      return errXml(400, 'InvalidArgument', 'missing list-type');
    }

    // ---- 分片上传（Multipart）----
    const hasUploads = url.searchParams.has('uploads');
    const uploadId = url.searchParams.get('uploadId');
    const partNumber = url.searchParams.get('partNumber');

    if (hasUploads && req.method === 'POST') {
      s3Seen.push({ method: 'MPU-INIT', path: url.pathname, key, query: Object.fromEntries(url.searchParams) });
      return xml(200, '<InitiateMultipartUploadResult><Bucket>' + escXml(bucket) +
        '</Bucket><Key>' + escXml(key) + '</Key><UploadId>up-1234567890abcdef</UploadId></InitiateMultipartUploadResult>');
    }
    if (uploadId && partNumber && req.method === 'PUT') {
      s3Seen.push({ method: 'MPU-PART', path: url.pathname, key, partNumber, len: body.length });
      mpuStore.set(Number(partNumber), body);
      res.writeHead(200, { ETag: `"part-${partNumber}"` });
      return res.end();
    }
    if (uploadId && !partNumber && req.method === 'POST') {
      s3Seen.push({ method: 'MPU-COMPLETE', path: url.pathname, key, body });
      s3Store.set(key, Buffer.concat([...mpuStore.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1])));
      return xml(200, '<CompleteMultipartUploadResult><Key>' + escXml(key) +
        '</Key><ETag>&quot;final-etag&quot;</ETag></CompleteMultipartUploadResult>');
    }
    if (uploadId && !partNumber && req.method === 'DELETE') {
      s3Seen.push({ method: 'MPU-ABORT', path: url.pathname, key });
      res.writeHead(204);
      return res.end();
    }

    // ListObjectsV2
    if (req.method === 'GET' && !key) {
      if (url.searchParams.get('list-type') !== '2') {
        return errXml(400, 'InvalidArgument', 'list-type must be 2');
      }
      // 带前缀查询时按真实存储回（自动备份的按份数淘汰依赖这个行为，写死夹具会让它永远取不到对象）
      const pf = url.searchParams.get('prefix') || '';
      if (pf) {
        const keys = [...s3Store.keys()].filter((k) => k.startsWith(pf)).sort();
        const max = Number(url.searchParams.get('max-keys')) || 1000;
        const page = keys.slice(0, Math.min(max, 1000));
        return xml(200, `<ListBucketResult><Name>${escXml(bucket)}</Name>` +
          `<KeyCount>${page.length}</KeyCount><IsTruncated>false</IsTruncated>` +
          page.map((k) => `<Contents><Key>${escXml(k)}</Key>` +
            '<LastModified>2026-10-02T00:00:00.000Z</LastModified>' +
            `<ETag>&quot;etag-${escXml(k)}&quot;</ETag>` +
            `<Size>${s3Store.get(k).length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('') +
          '</ListBucketResult>');
      }
      const cursor = url.searchParams.get('continuation-token');
      if (!cursor) {
        return xml(200, `<ListBucketResult><Name>${escXml(bucket)}</Name>
          <KeyCount>1</KeyCount><IsTruncated>true</IsTruncated>
          <Contents><Key>a.txt</Key><LastModified>2026-10-01T00:00:00.000Z</LastModified>
          <ETag>&quot;etag-a&quot;</ETag><Size>11</Size><StorageClass>STANDARD</StorageClass></Contents>
          <CommonPrefixes><Prefix>dir/</Prefix></CommonPrefixes>
          <NextContinuationToken>p2</NextContinuationToken></ListBucketResult>`);
      }
      return xml(200, `<ListBucketResult><Name>${escXml(bucket)}</Name>
        <KeyCount>2</KeyCount><IsTruncated>false</IsTruncated>
        <Contents><Key>dir/b.txt</Key><LastModified>2026-10-02T00:00:00.000Z</LastModified>
        <ETag>&quot;etag-b&quot;</ETag><Size>9</Size><StorageClass>STANDARD</StorageClass></Contents>
        <Contents><Key>dir/c&amp;d.txt</Key><LastModified>2026-10-03T00:00:00.000Z</LastModified>
        <ETag>&quot;etag-c&quot;</ETag><Size>9</Size><StorageClass>STANDARD</StorageClass></Contents>
        </ListBucketResult>`);
    }

    if (req.method === 'PUT' && key) {
      // CopyObject：PUT + x-amz-copy-source，源对象按路径解出（/bucket/key）
      const copySrc = req.headers['x-amz-copy-source'];
      if (copySrc) {
        const srcKey = String(copySrc).replace(/^\/+/, '').split('/').slice(1).join('/');
        const src = s3Store.get(srcKey) || S3_SEED.get(srcKey);
        if (!src) return errXml(404, 'NoSuchKey', 'The specified key does not exist.');
        s3Store.set(key, src);
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end('<CopyObjectResult><ETag>"copy-etag"</ETag></CopyObjectResult>');
      }
      s3Store.set(key, body);
      res.writeHead(200, { ETag: '"put-etag"' });
      return res.end();
    }

    if (req.method === 'DELETE' && key) {
      const existed = s3Store.delete(key);
      if (!existed) return errXml(404, 'NoSuchKey', 'The specified key does not exist.');
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && key) {
      const buf = s3Store.get(key) || S3_SEED.get(key);
      if (!buf) return errXml(404, 'NoSuchKey', 'The specified key does not exist.');
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(buf.length) });
      return res.end(buf);
    }

    return errXml(400, 'InvalidRequest', 'unsupported');
  });
});

export { s3Stub, s3Seen, s3Store, mpuStore, S3_PORT };
