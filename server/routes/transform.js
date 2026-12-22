// routes/transform.js — Transform 请求/响应头修改（Rulesets http_request_late_transform / http_response_headers_transform）
// 前置服务端校验（header 名、禁用头、set/add/remove 与值形状）并落审计；写操作未登记写区域 → 仅管理员可用。
'use strict';
const { clientIp, json, readJsonBody } = require('./http');
const { cfCall } = require('../cf');
const store = require('../store');
const zoneAccess = require('../zoneaccess');

const ZONE_RE = /^[a-f0-9]{32}$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const REQ_NO_MODIFY = new Set(['cookie', 'x-forwarded-for', 'true-client-ip', 'x-real-ip', 'x-forwarded-proto']);
const RESP_BLOCKED = new Set(['server', 'eh-cache-tag', 'eh-cdn-cache-control']);

const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const PHASES = {
  request: { phase: 'http_request_late_transform', name: 'Request header transform rules' },
  response: { phase: 'http_response_headers_transform', name: 'Response header transform rules' },
  origin: { phase: 'http_request_origin', name: 'Origin rules' },
};

/** 校验 headers 修改规则（request = 发往源站的请求头；response = 返回给访客的响应头） */
function headersProblem(rule, kind) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return 'rule 必须是对象';
  if (typeof rule.expression !== 'string' || !rule.expression.trim()) return '表达式不能为空';
  if (rule.description !== undefined && typeof rule.description !== 'string') return 'description 必须是字符串';
  if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') return 'enabled 必须是布尔值';
  const ap = rule.action_parameters;
  if (!ap || typeof ap !== 'object' || Array.isArray(ap)) return '缺少 action_parameters';
  const headers = ap.headers;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return 'headers 必须是对象';
  const names = Object.keys(headers);
  if (!names.length) return '至少需要一条 header 修改';
  if (names.length > 10) return '单条规则最多修改 10 个 header';
  for (const name of names) {
    if (!HEADER_NAME_RE.test(name) || name.length > 64) return `header 名非法：${name}`;
    const low = name.toLowerCase();
    const cfg = headers[name];
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return `${name} 的配置必须是对象`;
    const op = cfg.operation;
    if (!['set', 'add', 'remove'].includes(op)) return `${name} 的 operation 只能是 set/add/remove`;
    if (low.startsWith('cf-') || low.startsWith('x-cf-')) {
      if (!(kind === 'request' && low === 'cf-connecting-ip' && op === 'remove')) {
        return `禁止修改 ${name}（cf-/x-cf- 前缀保留）`;
      }
    }
    if (kind === 'response') {
      if (RESP_BLOCKED.has(low)) return `响应头 ${name} 不允许修改`;
      if (low === 'set-cookie' && op === 'set') return 'set-cookie 不能使用 set（会清掉其他 cookie），请使用 add';
    } else if (op !== 'remove' && REQ_NO_MODIFY.has(low)) {
      return `请求头 ${name} 不允许 set/add`;
    }
    const hasVal = cfg.value !== undefined;
    const hasExpr = cfg.expression !== undefined;
    if (op === 'remove') {
      if (hasVal || hasExpr) return `${name} 使用 remove 时不应带 value/expression`;
    } else {
      if (hasVal === hasExpr) return `${name} 需要且只能提供 value 或 expression 之一`;
      const v = hasVal ? cfg.value : cfg.expression;
      if (typeof v !== 'string' || !v.trim()) return `${name} 的 ${hasVal ? 'value' : 'expression'} 不能为空`;
      if (v.length > 2048) return `${name} 的 ${hasVal ? 'value' : 'expression'} 过长`;
    }
  }
  return null;
}

function validHost(h) {
  return typeof h === 'string' && h === h.trim() && HOSTNAME_RE.test(h);
}

/** Origin Rules（http_request_origin）：action route，至少覆盖 origin / host_header / sni 之一 */
function originProblem(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return 'rule 必须是对象';
  if (typeof rule.expression !== 'string' || !rule.expression.trim()) return '表达式不能为空';
  if (rule.description !== undefined && typeof rule.description !== 'string') return 'description 必须是字符串';
  if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') return 'enabled 必须是布尔值';
  const ap = rule.action_parameters;
  if (!ap || typeof ap !== 'object' || Array.isArray(ap)) return '缺少 action_parameters';
  const hasOrigin = ap.origin !== undefined;
  const hasHost = ap.host_header !== undefined;
  const hasSni = ap.sni !== undefined;
  if (!hasOrigin && !hasHost && !hasSni) return '至少需要 origin、host_header 或 sni 之一';
  if (hasOrigin) {
    const o = ap.origin;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return 'origin 必须是对象';
    if (!validHost(o.host)) return 'origin.host 必须是合法主机名或 IPv4';
    if (o.port !== undefined && (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535)) {
      return 'origin.port 必须是 1–65535 的整数';
    }
  }
  if (hasHost && !validHost(ap.host_header)) return 'host_header 必须是合法主机名';
  if (hasSni) {
    const sn = ap.sni;
    if (!sn || typeof sn !== 'object' || Array.isArray(sn)) return 'sni 必须是对象 {value}';
    if (!validHost(sn.value)) return 'sni.value 必须是合法主机名';
  }
  return null;
}

function normalizeOrigin(rule) {
  const ap = {};
  if (rule.action_parameters.origin !== undefined) {
    const o = rule.action_parameters.origin;
    ap.origin = { host: o.host };
    if (o.port !== undefined) ap.origin.port = o.port;
  }
  if (rule.action_parameters.host_header !== undefined) ap.host_header = rule.action_parameters.host_header;
  if (rule.action_parameters.sni !== undefined) ap.sni = { value: rule.action_parameters.sni.value };
  return {
    action: 'route',
    expression: String(rule.expression || '').trim(),
    description: typeof rule.description === 'string' ? rule.description : '',
    enabled: rule.enabled !== false,
    action_parameters: ap,
  };
}

function normalizeRule(rule) {
  return {
    action: 'rewrite',
    expression: String(rule.expression || '').trim(),
    description: typeof rule.description === 'string' ? rule.description : '',
    enabled: rule.enabled !== false,
    action_parameters: { headers: rule.action_parameters.headers },
  };
}

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  const mh = /^\/transform\/([\w-]+)\/headers\/(request|response)$/.exec(p);
  const mo = /^\/transform\/([\w-]+)\/origin$/.exec(p);
  if (!mh && !mo) return false;
  const accId = (mh || mo)[1];
  const kind = mh ? mh[2] : 'origin';
  const meta = PHASES[kind];
  if (!['GET', 'PUT', 'DELETE'].includes(method)) {
    return json(res, 405, { error: '不支持的方法' }, { Allow: 'GET, PUT, DELETE' });
  }
  const raw = store.findRaw(accId);
  if (!raw) return json(res, 404, { error: '账户不存在' });
  if (!raw.cfAccountId) {
    return json(res, 400, { error: '该凭据缺少 Cloudflare Account ID，请先到「凭据」页同步账户' });
  }
  const zoneId = String(url.searchParams.get('zone') || '');
  if (!ZONE_RE.test(zoneId)) return json(res, 400, { error: 'zone 参数非法' });
  if (!(await zoneAccess.allows(auth.user, accId, zoneId))) {
    return json(res, 403, { error: '当前用户未被授权该域名所属的站点' });
  }
  let token;
  try { token = store.getAccountToken(accId); } catch (e) {
    return json(res, e.status || 500, { error: e.message });
  }
  const epPath = `/zones/${zoneId}/rulesets/phases/${meta.phase}/entrypoint`;

  if (method === 'GET') {
    try {
      const r = await cfCall(token, 'GET', epPath);
      const result = r.result || {};
      return json(res, 200, {
        ruleset: { id: result.id || null, rules: Array.isArray(result.rules) ? result.rules : [] },
      });
    } catch (e) {
      // 尚未创建该 phase 的规则集属正常情况
      if (e.status === 404 || e.cfStatus === 404) return json(res, 200, { ruleset: null });
      return json(res, e.status || 502, { error: e.message });
    }
  }

  if (method === 'PUT') {
    const body = await readJsonBody(req, 128 * 1024);
    if (kind === 'origin') {
      const problem = originProblem(body.rule);
      if (problem) return json(res, 400, { error: `源站规则非法：${problem}` });
    } else {
      const problem = headersProblem(body.rule, kind);
      if (problem) return json(res, 400, { error: `Header 修改规则非法：${problem}` });
    }
    const payload = kind === 'origin' ? normalizeOrigin(body.rule) : normalizeRule(body.rule);
    const rulesetId = body.rulesetId ? String(body.rulesetId) : null;
    const ruleId = body.ruleId ? String(body.ruleId) : null;
    if (rulesetId && !ID_RE.test(rulesetId)) return json(res, 400, { error: 'rulesetId 非法' });
    if (ruleId && !ID_RE.test(ruleId)) return json(res, 400, { error: 'ruleId 非法' });
    if (ruleId && !rulesetId) return json(res, 400, { error: '编辑规则需要 rulesetId' });
    try {
      let result;
      if (ruleId) {
        const r = await cfCall(token, 'PATCH',
          `/zones/${zoneId}/rulesets/${rulesetId}/rules/${encodeURIComponent(ruleId)}`, {
            body: JSON.stringify(payload), contentType: 'application/json',
          });
        result = r.result || null;
      } else if (rulesetId) {
        const r = await cfCall(token, 'POST', `/zones/${zoneId}/rulesets/${rulesetId}/rules`, {
          body: JSON.stringify(payload), contentType: 'application/json',
        });
        result = r.result || null;
      } else {
        const r = await cfCall(token, 'POST', `/zones/${zoneId}/rulesets`, {
          body: JSON.stringify({ name: meta.name, kind: 'zone', phase: meta.phase, rules: [payload] }),
          contentType: 'application/json',
        });
        result = r.result || null;
      }
      const baseAction = kind === 'origin' ? 'origin-rule' : 'transform-header';
      const audit = {
        action: ruleId ? `${baseAction}-update` : `${baseAction}-set`,
        ip: clientIp(req), user: auth.user.username, accId, zoneId, phase: meta.phase,
        ruleId: ruleId || (result && result.id) || undefined,
      };
      if (kind !== 'origin') audit.headers = Object.keys(payload.action_parameters.headers).length;
      store.audit(audit);
      return json(res, 200, { ok: true, rule: result });
    } catch (e) {
      return json(res, e.status || 502, { error: e.message });
    }
  }

  // DELETE
  const rsid = String(url.searchParams.get('rulesetId') || '');
  const rid = String(url.searchParams.get('ruleId') || '');
  if (!ID_RE.test(rsid) || !ID_RE.test(rid)) {
    return json(res, 400, { error: '缺少或非法的 rulesetId / ruleId' });
  }
  try {
    await cfCall(token, 'DELETE', `/zones/${zoneId}/rulesets/${rsid}/rules/${encodeURIComponent(rid)}`);
  } catch (e) {
    return json(res, e.status || 502, { error: e.message });
  }
  store.audit({
    action: kind === 'origin' ? 'origin-rule-del' : 'transform-header-del',
    ip: clientIp(req), user: auth.user.username, accId, zoneId, phase: meta.phase, ruleId: rid,
  });
  return json(res, 200, { ok: true });
}

module.exports = { handle, headersProblem, originProblem };
