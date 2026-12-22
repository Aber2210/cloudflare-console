// routes/proxy.js — Workers 版本回滚与通用 Cloudflare API 代理
'use strict';
const {
  PROXY_METHODS, clientIp, json, readBody, readJsonBody,
} = require('./http');
const {
  sendRestrictedZoneList,
} = require('./helpers');
const store = require('../store');
const zoneAccess = require('../zoneaccess');
const { cfCall, cfRequest } = require('../cf');
const { blockedPath, checkProxyPath } = require('../path-policy');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  let m;

    // ===== Workers 版本回滚 =====
    // 读版本列表走通用代理就够；但「回滚」是用户能感知的写操作，必须落审计，
    // 而且要把 400/502 分清楚——"版本 id 写错"和"上游挂了"不是一回事。
    m = /^\/workers\/([\w-]+)\/([\w.-]+)\/rollback$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const scriptName = m[2];
      if (!store.userCanAccessAccount(auth.user, accId)) {
        return json(res, 403, { error: '当前账户未被授权访问该凭据' });
      }
      const raw = store.findRaw(accId);
      if (!raw) return json(res, 404, { error: '账户不存在' });
      if (!raw.cfAccountId) return json(res, 400, { error: '该凭据缺少 Cloudflare Account ID，请先同步账户' });

      const body = await readJsonBody(req, 16 * 1024);
      const versionId = String(body.versionId || '').trim();
      if (!/^[A-Za-z0-9-]{8,64}$/.test(versionId)) {
        return json(res, 400, { error: 'versionId 格式非法' });
      }
      let token;
      try { token = store.getAccountToken(accId); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }

      try {
        // Workers 的「回滚」= 新建一个 100% 指向旧版本的部署（不是原地修改）
        await cfCall(token, 'POST',
          `/accounts/${raw.cfAccountId}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`, {
            body: JSON.stringify({
              strategy: 'percentage',
              versions: [{ version_id: versionId, percentage: 100 }],
            }),
            contentType: 'application/json',
          });
      } catch (e) {
        return json(res, e.status || 502, { error: `回滚失败：${e.message}` });
      }
      store.audit({
        action: 'worker-rollback', ip: clientIp(req), user: auth.user.username, accId, name: scriptName, versionId,
      });
      return json(res, 200, { ok: true, name: scriptName, versionId });
    }

    // ===== 通用 Cloudflare API 代理 =====
    m = /^\/cf\/([\w-]+)(\/.*)?$/.exec(p);
    if (m) {
      if (!PROXY_METHODS.has(method)) {
        return json(res, 405, { error: '不支持的 HTTP 方法' }, { Allow: [...PROXY_METHODS].join(', ') });
      }
      const accId = m[1];
      const apiPath = m[2] || '/';

      // 路径归一化与安全判定见 path-policy.js（纯函数 + 独立单测）：
      // 连续斜杠 / 会改变路径结构的编码 / 点段 / 控制字符 → 400，并返回解码后的判定路径。
      const judged = checkProxyPath(apiPath);
      if (!judged.ok) return json(res, judged.status, { error: judged.error });
      const judgedPath = judged.path;
      const blocked = blockedPath(judgedPath);
      if (blocked) {
        return json(res, 403, {
          error: '该端点（令牌/成员管理）默认被拦截，避免会话被盗后铸造长效令牌。' +
            '如确需使用，请设置 ALLOW_TOKEN_MGMT=1 后重启。',
        });
      }

      let token;
      try { token = store.getAccountToken(accId); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }

      // 域名级授权：路径里出现 zone id 时，该域名必须在用户的授权范围内
      // （白名单按 id 判定；通配模式需要把 id 反查成域名，可能触发一次带缓存的上游查询）
      const allowZones = store.zoneAllowList(auth.user, accId);
      if (allowZones !== null) {
        // 路径段安全：用解码后的路径做域名命中判定（zHit），否则 zones%2F<id> 会绕过授权
        const zHit = /(?:^|\/)zones\/([a-f0-9]{32})(?:\/|$)/i.exec(judgedPath);
        if (zHit && !(await zoneAccess.allows(auth.user, accId, zHit[1]))) {
          return json(res, 403, { error: '当前账户未被授权访问该域名' });
        }
        // 通用 GraphQL 透传能绕过 /analytics 的 zoneTag 校验（zoneTag 藏在请求体里），
        // 因此对域名受限的账号直接关闭，改走只查询授权域名的「流量分析」接口。
        if (/^\/graphql\/?$/i.test(judgedPath)) {
          return json(res, 403, {
            error: '当前账户的域名授权受限，不能使用通用 GraphQL 透传；请使用「流量分析」页。',
          });
        }
        // 受限域名列表聚合与非 JSON 处理：受限账号的 /zones 列表单独处理（服务端聚合 + 过滤，且非 JSON 一律 502）
        if (method === 'GET' && /^\/zones\/?$/i.test(judgedPath)) {
          return await sendRestrictedZoneList(res, {
            user: auth.user, accId, apiPath, token, url,
          });
        }
      }

      const body = await readBody(req, 30 * 1024 * 1024);

      const upstream = await cfRequest({
        token,
        method,
        path: apiPath,
        query: url.searchParams,
        body: body.length ? body : null,
        contentType: req.headers['content-type'] || 'application/json',
        headers: {
          accept: req.headers.accept || 'application/json',
          'if-match': req.headers['if-match'],
          'if-none-match': req.headers['if-none-match'],
        },
      });

      const hdrs = {
        'Content-Type': upstream.headers['content-type'] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Upstream': 'cloudflare',
      };
      if (upstream.headers['cf-ray']) hdrs['X-CF-Ray'] = upstream.headers['cf-ray'];
      if (upstream.headers['content-disposition']) hdrs['Content-Disposition'] = upstream.headers['content-disposition'];

      // 说明：受限账号的 GET /zones 已在上面走 sendRestrictedZoneList（受限域名列表聚合与非 JSON 处理），
      // 这里只剩管理员/不受限账号，原样透传上游分页与结果。

      if (method !== 'GET') {
        store.audit({
          action: 'cf', method, path: apiPath, user: auth.user.username, accId,
          status: upstream.status, ip: clientIp(req),
        });
      }
      res.writeHead(upstream.status, hdrs);
      return res.end(upstream.body);
    }

  return false;
}

module.exports = { handle };
