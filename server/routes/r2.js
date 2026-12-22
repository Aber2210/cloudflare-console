// routes/r2.js — R2 凭据/桶配置/对象/批量删除/复制移动/分片上传/下载票据
'use strict';
const {
  clientIp, json, readBody, readJsonBody,
} = require('./http');
const {
  BUCKET_RE, R2_DELETE_MAX, R2_MAX_UPLOAD, R2_TICKET_TTL, handleR2Cors, handleR2Domains, handleR2Lifecycle, makeTicket, streamR2Object, validObjectKey,
} = require('./r2-shared');
const store = require('../store');
const s3 = require('../s3');
const { envInt, runBatched } = require('../util');

const UPLOAD_ID_RE = /^[A-Za-z0-9._~+/=-]{8,512}$/;

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  let m;

    // ===== R2（S3 兼容 API）：独立凭据 / 列对象 / 上传 / 删除 / 下载 =====
    m = /^\/r2\/([\w-]+)\/creds$/.exec(p);
    if (m) {
      const accId = m[1];
      const raw = store.findRaw(accId);
      if (!raw) return json(res, 404, { error: '账户不存在' });

      if (method === 'GET') {
        return json(res, 200, { r2: store.publicAccount(raw).r2 });
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req, 16 * 1024);
        const ak = String(body.accessKeyId || '').trim();
        const sk = String(body.secretAccessKey || '').trim();
        if (!/^[A-Za-z0-9]{16,64}$/.test(ak)) {
          return json(res, 400, { error: 'Access Key ID 格式非法（16-64 位字母或数字）' });
        }
        if (!/^[A-Za-z0-9+/=_-]{20,128}$/.test(sk)) {
          return json(res, 400, { error: 'Secret Access Key 格式非法（20-128 位）' });
        }
        let endpoint = null;
        if (body.endpoint) {
          try { endpoint = s3.normalizeEndpoint(body.endpoint, raw.cfAccountId); }
          catch (e) { return json(res, e.status || 400, { error: e.message }); }
        }
        const updated = store.setR2Creds(accId, {
          accessKeyId: ak, secretAccessKey: sk, endpoint,
        });
        store.audit({ action: 'r2-creds-set', ip: clientIp(req), user: auth.user.username, accId });
        return json(res, 200, { ok: true, account: updated });
      }
      if (method === 'DELETE') {
        store.clearR2Creds(accId);
        store.audit({ action: 'r2-creds-clear', ip: clientIp(req), user: auth.user.username, accId });
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: '不支持的方法' }, { Allow: 'GET, PUT, DELETE' });
    }

    // 桶配置：生命周期规则（读 / 整体替换）与自定义域（读 / 加 / 改 / 删）
    m = /^\/r2\/([\w-]+)\/lifecycle$/.exec(p);
    if (m) return handleR2Lifecycle(req, res, m[1], method, url, auth.user);

    m = /^\/r2\/([\w-]+)\/cors$/.exec(p);
    if (m) return handleR2Cors(req, res, m[1], method, url, auth.user);

    m = /^\/r2\/([\w-]+)\/domains$/.exec(p);
    if (m) return handleR2Domains(req, res, m[1], method, url, auth.user);

    // 列出对象（ListObjectsV2）
    m = /^\/r2\/([\w-]+)\/objects$/.exec(p);
    if (m && method === 'GET') {
      const accId = m[1];
      const bucket = String(url.searchParams.get('bucket') || '');
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      const prefix = String(url.searchParams.get('prefix') || '');
      if (prefix && Buffer.byteLength(prefix) > 1024) {
        return json(res, 400, { error: '前缀过长' });
      }
      try {
        const creds = store.getR2Creds(accId);
        const data = await s3.listObjects({
          creds,
          bucket,
          prefix,
          delimiter: url.searchParams.get('flat') === '1' ? '' : '/',
          cursor: url.searchParams.get('cursor') || null,
          maxKeys: Number(url.searchParams.get('limit')) || 200,
        });
        return json(res, 200, { bucket, prefix, ...data });
      } catch (e) {
        return json(res, e.status || 502, { error: e.message });
      }
    }

    // 批量删除对象：一次请求处理多个 key。
    // 为什么不让前端循环调用单对象接口：删一个"目录"（几百个 key）会变成几百次带鉴权与限流的往返，
    // 用户看到的是一串接连弹出的提示；这里逐条删除、逐条回报，失败不会掩盖已成功的部分。
    m = /^\/r2\/([\w-]+)\/objects\/batch-delete$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const body = await readJsonBody(req, 1024 * 1024);
      const bucket = String(body.bucket || '');
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      const keys = Array.isArray(body.keys) ? body.keys.map((k) => String(k)) : null;
      if (!keys || !keys.length) return json(res, 400, { error: '没有要删除的对象' });
      if (keys.length > R2_DELETE_MAX) {
        return json(res, 400, {
          error: `单次最多删除 ${R2_DELETE_MAX} 个对象（本次 ${keys.length} 个），请分批`,
        });
      }
      const bad = keys.find((k) => !validObjectKey(k));
      if (bad !== undefined) {
        return json(res, 400, {
          error: `对象键非法：${String(bad).slice(0, 64)}（1-1024 字节，不含控制字符）`,
        });
      }
      let creds;
      try { creds = store.getR2Creds(accId); } catch (e) { return json(res, e.status || 500, { error: e.message }); }
      // U17：有界并发（4）替代逐个串行 await（200 个对象 × RTT 容易触发反代超时）；
      // 每项前检查客户端是否已断开，断开则停止领取新项（避免白打上游写请求）。
      const batched = await runBatched(keys, 4, async (key) => {
        await s3.deleteObject({ creds, bucket, key });
        return key;
      }, () => res.destroyed);
      const deleted = batched.results.filter(Boolean).length;
      const failed = batched.failed.map((f) => ({ key: f.item, error: f.error.message }));
      store.audit({
        action: 'r2-delete-batch', ip: clientIp(req), user: auth.user.username, accId, bucket,
        count: keys.length, deleted, failed: failed.length, aborted: batched.aborted || undefined,
      });
      return json(res, 200, { bucket, deleted, failed, aborted: batched.aborted || undefined });
    }

    // 复制 / 移动对象：走服务端 CopyObject（浏览器不参与传输，大对象也不会被缓冲）
    m = /^\/r2\/([\w-]+)\/object\/copy$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const body = await readJsonBody(req, 64 * 1024);
      const bucket = String(body.bucket || '');
      const from = String(body.from || '');
      const to = String(body.to || '');
      const move = body.move === true;
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      if (!validObjectKey(from) || !validObjectKey(to)) {
        return json(res, 400, { error: '源或目标键非法（1-1024 字节，不含控制字符）' });
      }
      if (from === to) return json(res, 400, { error: '源与目标相同，无需复制' });
      try {
        const creds = store.getR2Creds(accId);
        await s3.copyObject({ creds, bucket, from, to });
        // 注意参数名是 key：写成 from 会让 DELETE 作用在**桶**上（S3 语义里那是删桶）
        if (move) await s3.deleteObject({ creds, bucket, key: from });
        store.audit({
          action: move ? 'r2-move' : 'r2-copy', ip: clientIp(req), user: auth.user.username, accId, bucket, from, to,
        });
        return json(res, 200, { ok: true, from, to, moved: move });
      } catch (e) {
        return json(res, e.status || 502, { error: e.message });
      }
    }

    // 单对象：上传（PUT）/ 下载（GET）/ 删除（DELETE）
    m = /^\/r2\/([\w-]+)\/object$/.exec(p);
    if (m) {
      const accId = m[1];
      const bucket = String(url.searchParams.get('bucket') || '');
      const key = String(url.searchParams.get('key') || '');
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      if (!validObjectKey(key)) return json(res, 400, { error: '对象键非法（1-1024 字节，不含控制字符）' });

      if (method === 'GET') {
        try {
          return await streamR2Object(res, accId, bucket, key);
        } catch (e) {
          return json(res, e.status || 502, { error: e.message });
        }
      }
      if (method === 'PUT') {
        const body = await readBody(req, R2_MAX_UPLOAD);
        try {
          const creds = store.getR2Creds(accId);
          const r = await s3.putObject({
            creds, bucket, key, body,
            contentType: req.headers['content-type'] || 'application/octet-stream',
          });
          store.audit({
            action: 'r2-put', ip: clientIp(req), user: auth.user.username, accId, bucket, key, size: body.length,
          });
          return json(res, 200, { ok: true, etag: r.etag, size: body.length });
        } catch (e) {
          return json(res, e.status || 502, { error: e.message });
        }
      }
      if (method === 'DELETE') {
        try {
          const creds = store.getR2Creds(accId);
          await s3.deleteObject({ creds, bucket, key });
          store.audit({ action: 'r2-delete', ip: clientIp(req), user: auth.user.username, accId, bucket, key });
          return json(res, 200, { ok: true });
        } catch (e) {
          return json(res, e.status || 502, { error: e.message });
        }
      }
      return json(res, 405, { error: '不支持的方法' }, { Allow: 'GET, PUT, DELETE' });
    }

    // 下载票据（供浏览器原生下载，避免把会话令牌放进 URL）
    m = /^\/r2\/([\w-]+)\/ticket$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const body = await readJsonBody(req, 8 * 1024);
      const bucket = String(body.bucket || '');
      const key = String(body.key || '');
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      if (!validObjectKey(key)) return json(res, 400, { error: '对象键非法' });
      return json(res, 200, { ticket: makeTicket(accId, bucket, key), expiresIn: R2_TICKET_TTL });
    }

    // ===== R2 分片上传（S3 Multipart）=====

    m = /^\/r2\/([\w-]+)\/multipart\/(init|complete)$/.exec(p);
    if (m) {
      const accId = m[1];
      const action = m[2];
      if (method !== 'POST') {
        return json(res, 405, { error: '不支持的方法' }, { Allow: 'POST' });
      }
      const body = await readJsonBody(req, 16 * 1024);
      const bucket = String(body.bucket || '');
      const key = String(body.key || '');
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      if (!validObjectKey(key)) return json(res, 400, { error: '对象键非法' });

      try {
        const creds = store.getR2Creds(accId);
        if (action === 'init') {
          const r = await s3.createMultipart({
            creds, bucket, key, contentType: body.contentType,
          });
          return json(res, 200, { uploadId: r.uploadId });
        }

        const uploadId = String(body.uploadId || '');
        if (!UPLOAD_ID_RE.test(uploadId)) return json(res, 400, { error: 'uploadId 非法' });
        const raw = Array.isArray(body.parts) ? body.parts : [];
        if (!raw.length || raw.length > 10000) {
          return json(res, 400, { error: '分片数量非法（1-10000）' });
        }
        const parts = raw.map((pt) => ({
          partNumber: Number(pt.partNumber),
          etag: String(pt.etag || ''),
        }));
        for (const pt of parts) {
          // ETag 会被拼进 CompleteMultipartUpload 的 XML，因此只允许安全字符集，
          // 这同时挡掉了引号/尖括号形式的 XML 注入
          if (!Number.isInteger(pt.partNumber) || pt.partNumber < 1 || pt.partNumber > 10000
            || !/^[A-Za-z0-9._-]{1,128}$/.test(pt.etag)) {
            return json(res, 400, { error: '分片描述非法（partNumber 或 ETag 不合法）' });
          }
        }
        await s3.completeMultipart({ creds, bucket, key, uploadId, parts });
        store.audit({
          action: 'r2-put-multipart', ip: clientIp(req), user: auth.user.username, accId, bucket, key, parts: parts.length,
        });
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, e.status || 502, { error: e.message });
      }
    }

    m = /^\/r2\/([\w-]+)\/multipart\/part$/.exec(p);
    if (m) {
      if (method !== 'PUT') return json(res, 405, { error: '不支持的方法' }, { Allow: 'PUT' });
      const accId = m[1];
      const bucket = String(url.searchParams.get('bucket') || '');
      const key = String(url.searchParams.get('key') || '');
      const uploadId = String(url.searchParams.get('uploadId') || '');
      const partNumber = Number(url.searchParams.get('partNumber'));
      if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
      if (!validObjectKey(key)) return json(res, 400, { error: '对象键非法' });
      if (!UPLOAD_ID_RE.test(uploadId)) return json(res, 400, { error: 'uploadId 非法' });
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        return json(res, 400, { error: 'partNumber 非法（1-10000）' });
      }
      const chunk = await readBody(req, envInt('R2_MAX_PART_MB', 32, 1, 512) * 1024 * 1024);
      if (!chunk.length) return json(res, 400, { error: '分片内容为空' });
      try {
        const r = await s3.uploadPart({
          creds: store.getR2Creds(accId), bucket, key, uploadId, partNumber, body: chunk,
        });
        return json(res, 200, { ok: true, partNumber: r.partNumber, etag: r.etag, size: r.size });
      } catch (e) {
        return json(res, e.status || 502, { error: e.message });
      }
    }

    m = /^\/r2\/([\w-]+)\/multipart$/.exec(p);
    if (m && method === 'DELETE') {
      const accId = m[1];
      const bucket = String(url.searchParams.get('bucket') || '');
      const key = String(url.searchParams.get('key') || '');
      const uploadId = String(url.searchParams.get('uploadId') || '');
      if (!BUCKET_RE.test(bucket) || !validObjectKey(key) || !UPLOAD_ID_RE.test(uploadId)) {
        return json(res, 400, { error: '参数非法' });
      }
      try {
        await s3.abortMultipart({ creds: store.getR2Creds(accId), bucket, key, uploadId });
        store.audit({ action: 'r2-abort-multipart', ip: clientIp(req), user: auth.user.username, accId, bucket, key });
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, e.status || 502, { error: e.message });
      }
    }

  return false;
}

module.exports = { handle };
