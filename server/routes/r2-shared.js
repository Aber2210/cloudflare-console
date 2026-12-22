// routes/r2-shared.js — R2 域共用助手：S3 兼容常量、桶生命周期/自定义域、对象流式下载与票据
'use strict';
const clock = require('../clock');
const nodeCrypto = require('node:crypto');
const { pipeline } = require('node:stream');
const { envInt } = require('../util');
const store = require('../store');
const s3 = require('../s3');
const { cfCall } = require('../cf');
const zoneAccess = require('../zoneaccess');
const { json, readJsonBody, clientIp } = require('./http');

// ---------- R2 对象（S3 兼容，SigV4 签名） ----------
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const R2_MAX_UPLOAD = envInt('R2_MAX_UPLOAD_MB', 64, 1, 512) * 1024 * 1024;
// 批量删除的上限：一条请求删几百个对象已经足够覆盖"删一个目录"的日常场景，
// 再大就该走对象生命周期规则，而不是一次性请求。
const R2_DELETE_MAX = 200;
// KV 键只能逐条删（CF 没有批量端点），上限比 R2 小一档：每次都是 N 次上游请求。
const KV_DELETE_MAX = 200;
const R2_TICKET_TTL = 2 * 60 * 1000;

function validObjectKey(k) {
  if (typeof k !== 'string' || !k.length) return false;
  if (Buffer.byteLength(k, 'utf8') > 1024) return false;
  if (/[\u0000-\u001f\u007f]/.test(k)) return false; // 禁止控制字符（含换行）
  // 路径段安全：拒绝任何一段恰为 ".." 的键。只拒绝"段"而不是"子串"：文件名里出现两个点
  //（release..notes）是合法的，而 a/../../etc 这种越出桶前缀的路径必须拒绝。
  if (k.split(/[\\/]/).some((seg) => seg === '..')) return false;
  return true;
}

// ---------- R2 桶配置：生命周期规则 / 自定义域 / CORS ----------
// 都是 Cloudflare 的**账户级**端点（与 S3 凭据无关，走正常的 API Token）。
// 关键语义：PUT lifecycle 是「整体替换」——提交的数组就是最终状态，少带一条等于删掉一条。
// 因此服务端不提供"单条增删"接口，前端必须读-改-写整份数组；这里只做结构校验与审计。
const LIFECYCLE_MAX_RULES = 100;
const LIFECYCLE_MAX_AGE = 10 * 365 * 86400; // 10 年（秒）
const ZONE_ID_RE = /^[a-f0-9]{32}$/i;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const MIN_TLS = new Set(['1.0', '1.1', '1.2', '1.3']);
// R2 桶 CORS 策略（账户级 API）：每条规则最多 5 种方法；origins 支持 * 或 scheme://host[:port]（最多一个通配符）
const CORS_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'];
const CORS_MAX_RULES = 100;
const CORS_HEADER_RE = /^(?:\*|[A-Za-z0-9!#$%&'*+.^_`|~-]+)$/;

function validCorsOrigin(o) {
  if (typeof o !== 'string' || !o || o.trim() !== o) return false;
  if (o === '*') return true;
  if (!/^https?:\/\//i.test(o)) return false;
  const rest = o.slice(o.indexOf('://') + 3);
  if (!rest || /[\s/?#@\\]/.test(rest)) return false;
  if ((rest.match(/\*/g) || []).length > 1) return false;
  if (rest.startsWith('[')) {
    return /^\[[0-9a-f:.]+\](?::\d{1,5})?$/i.test(rest);
  }
  const m = /^([a-z0-9*][a-z0-9*.-]*)(?::(\d{1,5}))?$/i.exec(rest);
  if (!m) return false;
  if (m[2] && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return false;
  return true;
}

function corsProblem(rules) {
  if (!Array.isArray(rules)) return 'rules 必须是数组';
  if (rules.length > CORS_MAX_RULES) return `单桶最多 ${CORS_MAX_RULES} 条 CORS 规则`;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const at = `第 ${i + 1} 条`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return `${at}不是对象`;
    if (r.id !== undefined && (typeof r.id !== 'string' || !r.id || r.id.length > 128)) return `${at}的 id 非法`;
    const a = r.allowed;
    if (!a || typeof a !== 'object' || Array.isArray(a)) return `${at}缺少 allowed`;
    if (!Array.isArray(a.origins) || !a.origins.length) return `${at}的 allowed.origins 不能为空`;
    if (!a.origins.every(validCorsOrigin)) {
      return `${at}的 origin 非法（需为 * 或 scheme://host[:port]，最多一个通配符，不含路径）`;
    }
    if (!Array.isArray(a.methods) || !a.methods.length) return `${at}的 allowed.methods 不能为空`;
    if (!a.methods.every((mt) => CORS_METHODS.includes(mt))) {
      return `${at}的 method 非法（仅支持 ${CORS_METHODS.join('/')}）`;
    }
    if (a.headers !== undefined && (!Array.isArray(a.headers)
      || a.headers.some((h) => typeof h !== 'string' || !CORS_HEADER_RE.test(h)))) {
      return `${at}的 allowed.headers 非法`;
    }
    if (r.exposeHeaders !== undefined && (!Array.isArray(r.exposeHeaders)
      || r.exposeHeaders.some((h) => typeof h !== 'string' || !CORS_HEADER_RE.test(h)))) {
      return `${at}的 exposeHeaders 非法`;
    }
    if (r.maxAgeSeconds !== undefined
      && (!Number.isInteger(r.maxAgeSeconds) || r.maxAgeSeconds < 0 || r.maxAgeSeconds > 86400)) {
      return `${at}的 maxAgeSeconds 必须是 0–86400 的整数`;
    }
  }
  return null;
}

/** 校验单个过渡条件（deleteObjectsTransition / storageClassTransitions[] 共用） */
function transitionProblem(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return '必须是对象';
  const c = t.condition;
  if (!c || typeof c !== 'object') return '缺少 condition';
  if (c.type === 'Age') {
    const s = Number(c.maxAge);
    if (!Number.isInteger(s) || s < 1 || s > LIFECYCLE_MAX_AGE) {
      return `maxAge 必须是 1 秒到 ${LIFECYCLE_MAX_AGE} 秒之间的整数（收到 ${JSON.stringify(c.maxAge)}）`;
    }
    return null;
  }
  if (c.type === 'Date') {
    if (!c.date || Number.isNaN(Date.parse(c.date))) return 'date 不是合法时间';
    return null;
  }
  return 'condition.type 只能是 Age 或 Date';
}

/**
 * 规则结构校验。**故意不改写规则内容**：CF 的规则里还有 storageClassTransitions
 * 这类界面不管的字段，原样回传才不会把别人设的规则悄悄删掉。
 * @returns {string|null} 出错原因（null 表示通过）
 */
function lifecycleProblem(rules) {
  if (!Array.isArray(rules)) return 'rules 必须是数组';
  if (rules.length > LIFECYCLE_MAX_RULES) return `单桶最多 ${LIFECYCLE_MAX_RULES} 条规则`;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const at = `第 ${i + 1} 条`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return `${at}不是对象`;
    if (r.enabled !== undefined && typeof r.enabled !== 'boolean') return `${at}的 enabled 必须是布尔值`;
    if (r.conditions !== undefined) {
      if (!r.conditions || typeof r.conditions !== 'object') return `${at}的 conditions 必须是对象`;
      const p = r.conditions.prefix;
      if (p !== undefined) {
        if (typeof p !== 'string' || Buffer.byteLength(p, 'utf8') > 1024) return `${at}的前缀非法（≤1024 字节）`;
        if (/[\u0000-\u001f\u007f]/.test(p)) return `${at}的前缀含控制字符`;
      }
    }
    let actions = 0;
    for (const key of ['deleteObjectsTransition', 'abortMultipartUploadsTransition']) {
      if (r[key] === undefined || r[key] === null) continue;
      const p = transitionProblem(r[key]);
      if (p) return `${at}的 ${key}：${p}`;
      actions++;
    }
    if (r.storageClassTransitions !== undefined) {
      if (!Array.isArray(r.storageClassTransitions)) return `${at}的 storageClassTransitions 必须是数组`;
      for (const st of r.storageClassTransitions) {
        if (!st || typeof st.storageClass !== 'string' || !st.storageClass) {
          return `${at}的存储类过渡缺少 storageClass`;
        }
        const p = transitionProblem(st);
        if (p) return `${at}的存储类过渡：${p}`;
        actions++;
      }
    }
    if (!actions) return `${at}没有任何过渡动作（这样的规则永远不会生效）`;
  }
  return null;
}

/**
 * 把域名逐级往上试，找出它所属的站点 id。
 * `cdn.example.com` 的站点可能是 `cdn.example.com` 也可能是 `example.com`，只能从长到短问。
 */
async function resolveZoneId(token, domain) {
  const parts = domain.split('.');
  for (let i = 0; i <= parts.length - 2 && i < 5; i++) {
    const candidate = parts.slice(i).join('.');
    try {
      const r = await cfCall(token, 'GET', '/zones', { query: { name: candidate, per_page: 1 } });
      const z = (r.result || [])[0];
      if (z && ZONE_ID_RE.test(z.id)) return z.id;
    } catch { /* 换更短的父域再试 */ }
  }
  return null;
}

/** 解析账户的真实 account_id 与 Token（两个 R2 配置端点共用） */
function r2Account(accId) {
  const raw = store.findRaw(accId);
  if (!raw) return { error: [404, '账户不存在'] };
  if (!raw.cfAccountId) return { error: [400, '该凭据缺少 Cloudflare Account ID，请先到「凭据」页同步账户'] };
  try {
    return { raw, accountId: raw.cfAccountId, token: store.getAccountToken(accId) };
  } catch (e) {
    return { error: [e.status || 500, e.message] };
  }
}

/** GET / PUT /api/r2/:acc/lifecycle?bucket= */
async function handleR2Lifecycle(req, res, accId, method, url, user) {
  const bucket = String(url.searchParams.get('bucket') || '');
  if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
  if (method !== 'GET' && method !== 'PUT') {
    return json(res, 405, { error: '不支持的方法' }, { Allow: 'GET, PUT' });
  }
  const acct = r2Account(accId);
  if (acct.error) return json(res, acct.error[0], { error: acct.error[1] });
  const apiPath = `/accounts/${acct.accountId}/r2/buckets/${bucket}/lifecycle`;

  if (method === 'GET') {
    try {
      const r = await cfCall(acct.token, 'GET', apiPath);
      const rules = r.result && Array.isArray(r.result.rules) ? r.result.rules : [];
      return json(res, 200, { bucket, rules });
    } catch (e) {
      // 从未配置过生命周期的桶，CF 会以 404/10000 之类的错误回应——那是"空"，不是故障
      if (e.status === 404 || e.cfStatus === 404) return json(res, 200, { bucket, rules: [] });
      return json(res, e.status || 502, { error: e.message });
    }
  }

  const body = await readJsonBody(req, 256 * 1024);
  const problem = lifecycleProblem(body.rules);
  if (problem) return json(res, 400, { error: `生命周期规则非法：${problem}` });
  try {
    await cfCall(acct.token, 'PUT', apiPath, {
      body: JSON.stringify({ rules: body.rules }), contentType: 'application/json',
    });
  } catch (e) {
    return json(res, e.status || 502, { error: e.message });
  }
  store.audit({
    action: 'r2-lifecycle-set', ip: clientIp(req), user: user && user.username, accId, bucket, rules: body.rules.length,
  });
  return json(res, 200, { ok: true, bucket, rules: body.rules });
}

/** GET / PUT / DELETE /api/r2/:acc/cors?bucket= */
async function handleR2Cors(req, res, accId, method, url, user) {
  const bucket = String(url.searchParams.get('bucket') || '');
  if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
  if (!['GET', 'PUT', 'DELETE'].includes(method)) {
    return json(res, 405, { error: '不支持的方法' }, { Allow: 'GET, PUT, DELETE' });
  }
  const acct = r2Account(accId);
  if (acct.error) return json(res, acct.error[0], { error: acct.error[1] });
  const apiPath = `/accounts/${acct.accountId}/r2/buckets/${bucket}/cors`;

  if (method === 'GET') {
    try {
      const r = await cfCall(acct.token, 'GET', apiPath);
      const rules = r.result && Array.isArray(r.result.rules) ? r.result.rules : [];
      return json(res, 200, { bucket, rules });
    } catch (e) {
      // 未配置 CORS 的桶上游可能回 404——那是"空"，不是故障
      if (e.status === 404 || e.cfStatus === 404) return json(res, 200, { bucket, rules: [] });
      return json(res, e.status || 502, { error: e.message });
    }
  }

  if (method === 'DELETE') {
    try {
      await cfCall(acct.token, 'DELETE', apiPath);
    } catch (e) {
      if (!(e.status === 404 || e.cfStatus === 404)) return json(res, e.status || 502, { error: e.message });
    }
    store.audit({ action: 'r2-cors-clear', ip: clientIp(req), user: user && user.username, accId, bucket });
    return json(res, 200, { ok: true, bucket, rules: [] });
  }

  const body = await readJsonBody(req, 64 * 1024);
  const problem = corsProblem(body.rules);
  if (problem) return json(res, 400, { error: `CORS 规则非法：${problem}` });
  try {
    await cfCall(acct.token, 'PUT', apiPath, {
      body: JSON.stringify({ rules: body.rules }), contentType: 'application/json',
    });
  } catch (e) {
    return json(res, e.status || 502, { error: e.message });
  }
  store.audit({
    action: 'r2-cors-set', ip: clientIp(req), user: user && user.username, accId, bucket, rules: body.rules.length,
  });
  return json(res, 200, { ok: true, bucket, rules: body.rules });
}

/**
 * GET / POST / PATCH / DELETE /api/r2/:acc/domains?bucket=
 * 自定义域挂在某个站点（zone）下面，所以 zoneId 也会参与域名级授权判定——
 * 这是本项目里少数「请求体里带 zone id 但**可以**校验」的端点（对比 GraphQL 的 zoneTag）。
 */
async function handleR2Domains(req, res, accId, method, url, user) {
  const bucket = String(url.searchParams.get('bucket') || '');
  if (!BUCKET_RE.test(bucket)) return json(res, 400, { error: '桶名格式非法' });
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
    return json(res, 405, { error: '不支持的方法' }, { Allow: 'GET, POST, PATCH, DELETE' });
  }
  const acct = r2Account(accId);
  if (acct.error) return json(res, acct.error[0], { error: acct.error[1] });
  const base = `/accounts/${acct.accountId}/r2/buckets/${bucket}/domains`;
  const allowZones = store.zoneAllowList(user, accId);

  // 受限用户只能操作自己授权站点下的域名；未授权一律拒绝（fail-closed）。
  // 注意与 README 边界 #4 的关系：R2 桶/对象本身是账户级资源，不受域名范围约束；
  // 但**自定义域配置**带 zoneId，属于站点级对象。editor 被授予 r2 写区域后也能调用本模块，
  // 此时 zoneAllowList 非 null 的用户会被要求对 zoneId 通过域名授权判定，拒绝分支真实生效。
  const zoneProblem = async (zoneId) => {
    if (allowZones === null) return null;
    if (!zoneId) return '缺少所属站点（zoneId）';
    return (await zoneAccess.allows(user, accId, zoneId)) ? null : '当前用户未被授权该域名所属的站点';
  };

  const listCustom = async () => {
    const r = await cfCall(acct.token, 'GET', `${base}/custom`);
    return (r.result && Array.isArray(r.result.domains)) ? r.result.domains : [];
  };

  if (method === 'GET') {
    try {
      const [custom, managed] = await Promise.all([
        listCustom(),
        cfCall(acct.token, 'GET', `${base}/managed`).catch(() => null),
      ]);
      return json(res, 200, {
        bucket,
        custom,
        managed: (managed && managed.result) ? managed.result : null,
      });
    } catch (e) {
      if (e.status === 404 || e.cfStatus === 404) return json(res, 200, { bucket, custom: [], managed: null });
      return json(res, e.status || 502, { error: e.message });
    }
  }

  if (method === 'POST') {
    const body = await readJsonBody(req, 32 * 1024);
    const domain = String(body.domain || '').trim().toLowerCase();
    if (!DOMAIN_RE.test(domain)) return json(res, 400, { error: '域名格式非法（应为 cdn.example.com 这样的主机名）' });
    let zoneId = String(body.zoneId || '').trim();
    if (zoneId && !ZONE_ID_RE.test(zoneId)) return json(res, 400, { error: 'zoneId 格式非法（32 位十六进制）' });
    if (!zoneId) {
      zoneId = await resolveZoneId(acct.token, domain);
      if (!zoneId) {
        return json(res, 400, {
          error: '找不到该域名所属的站点：请先在 Cloudflare 添加这个域名，或在表单里手动选择所属站点',
        });
      }
    }
    const zp = await zoneProblem(zoneId);
    if (zp) return json(res, 403, { error: zp });

    const payload = { domain, zoneId, enabled: body.enabled !== false };
    if (body.minTLS !== undefined && body.minTLS !== null && body.minTLS !== '') {
      const v = String(body.minTLS);
      if (!MIN_TLS.has(v)) return json(res, 400, { error: 'minTLS 只能是 1.0 / 1.1 / 1.2 / 1.3' });
      payload.minTLS = v;
    }
    try {
      await cfCall(acct.token, 'POST', `${base}/custom`, {
        body: JSON.stringify(payload), contentType: 'application/json',
      });
    } catch (e) {
      return json(res, e.status || 502, { error: e.message });
    }
    store.audit({ action: 'r2-domain-add', ip: clientIp(req), user: user && user.username, accId, bucket, domain, zoneId });
    return json(res, 200, { ok: true, domain, zoneId });
  }

  // 下面两个动作要先知道域名属于哪个站点，才能判定授权范围。
  // 请求体只能读一次（读第二次会一直等新数据 → 请求挂死），所以这里读一份复用。
  let body = null;
  if (method !== 'DELETE') body = await readJsonBody(req, 32 * 1024);
  const target = (method === 'DELETE'
    ? String(url.searchParams.get('domain') || '')
    : String(body.domain || '')).trim().toLowerCase();
  if (!DOMAIN_RE.test(target)) return json(res, 400, { error: '域名格式非法' });

  let existing;
  try {
    existing = (await listCustom()).find((d) => String(d.domain).toLowerCase() === target);
  } catch (e) {
    return json(res, e.status || 502, { error: e.message });
  }
  if (!existing) return json(res, 404, { error: `该桶没有绑定域名 ${target}` });

  const zp = await zoneProblem(existing.zoneId);
  if (zp) return json(res, 403, { error: zp });

  if (method === 'PATCH') {
    const payload = {};
    if (body.enabled !== undefined) payload.enabled = !!body.enabled;
    if (body.minTLS !== undefined) {
      const v = String(body.minTLS);
      if (!MIN_TLS.has(v)) return json(res, 400, { error: 'minTLS 只能是 1.0 / 1.1 / 1.2 / 1.3' });
      payload.minTLS = v;
    }
    if (!Object.keys(payload).length) return json(res, 400, { error: '没有要修改的字段' });
    try {
      await cfCall(acct.token, 'PATCH', `${base}/custom/${encodeURIComponent(target)}`, {
        body: JSON.stringify(payload), contentType: 'application/json',
      });
    } catch (e) {
      return json(res, e.status || 502, { error: e.message });
    }
    store.audit({
      action: 'r2-domain-update', ip: clientIp(req), user: user && user.username, accId, bucket, domain: target, ...payload,
    });
    return json(res, 200, { ok: true, domain: target, ...payload });
  }

  try {
    await cfCall(acct.token, 'DELETE', `${base}/custom/${encodeURIComponent(target)}`);
  } catch (e) {
    return json(res, e.status || 502, { error: e.message });
  }
  store.audit({ action: 'r2-domain-del', ip: clientIp(req), user: user && user.username, accId, bucket, domain: target });
  return json(res, 200, { ok: true, domain: target });
}

/**
 * 下载票据：短时效、绑定单个对象的 HMAC，用于浏览器原生下载
 * （原生导航无法携带 Authorization 头，而把会话令牌放进 URL 会泄漏到历史与日志）。
 */
/** 票据签名串：签发与校验共用同一构造，避免两处格式漂移导致票据全部失效 */
function ticketSig(accId, bucket, key, exp) {
  return nodeCrypto.createHmac('sha256', store.getConfig().jwtSecret)
    .update(`${accId}\n${bucket}\n${key}\n${exp}`).digest('base64url');
}

function makeTicket(accId, bucket, key) {
  const exp = clock.now() + R2_TICKET_TTL;
  return `${exp}.${ticketSig(accId, bucket, key, exp)}`;
}

function checkTicket(accId, bucket, key, ticket) {
  const m = /^(\d{13,16})\.([A-Za-z0-9_-]{20,64})$/.exec(String(ticket || ''));
  if (!m) return false;
  const exp = Number(m[1]);
  if (!(exp > clock.now())) return false;
  const expect = ticketSig(accId, bucket, key, exp);
  const a = Buffer.from(m[2], 'utf8');
  const b = Buffer.from(expect, 'utf8');
  return a.length === b.length && nodeCrypto.timingSafeEqual(a, b);
}

function drainSmall(stream, limit = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (d) => { size += d.length; if (size <= limit) chunks.push(d); });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

function safeFilename(key) {
  const base = String(key).split('/').pop() || 'download';
  return base.replace(/[\r\n"\\]/g, '_').slice(0, 180);
}

/** 以流方式把 R2 对象转发给浏览器（不在服务端缓冲整个对象） */
async function streamR2Object(res, accId, bucket, key) {
  const creds = store.getR2Creds(accId);
  const r = await s3.getObjectStream({ creds, bucket, key, timeoutMs: 60000 });

  if (r.status >= 400) {
    const text = (await drainSmall(r.stream)).toString('utf8');
    const code = /<Code>([^<]*)<\/Code>/.exec(text);
    const msg = /<Message>([^<]*)<\/Message>/.exec(text);
    const status = r.status === 404 ? 404 : (r.status === 403 ? 403 : 502);
    return json(res, status, {
      error: `[${code ? code[1] : 'R2'}] ${msg ? msg[1] : '读取对象失败'}`,
    });
  }

  const name = safeFilename(key);
  const hdrs = {
    'Content-Type': r.headers['content-type'] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition':
      `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  if (r.headers['content-length']) hdrs['Content-Length'] = r.headers['content-length'];
  if (r.headers['etag']) hdrs['ETag'] = r.headers['etag'];

  res.writeHead(200, hdrs);
  // 客户端中断下载时 pipeline 会销毁上游 S3 流（pipe 只解绑，源流会悬置到超时/GC）
  pipeline(r.stream, res, (err) => { if (err && !res.destroyed) res.destroy(); });
}

module.exports = {
  BUCKET_RE, R2_MAX_UPLOAD, R2_DELETE_MAX, KV_DELETE_MAX, R2_TICKET_TTL,
  validObjectKey, handleR2Lifecycle, handleR2Domains, handleR2Cors,
  makeTicket, checkTicket, streamR2Object,
};
