// routes/accounts.js — 多账户总览与凭据管理：/overview、/accounts 及 Token 轮换/验证/CF 账户列表
'use strict';
const {
  ANALYTICS_TTL, OVERVIEW_TRAFFIC_ZONES, TRAFFIC_CONCURRENCY, clientIp, json, mapLimit, readJsonBody, zoneTraffic,
} = require('./http');
const store = require('../store');
const zoneAccess = require('../zoneaccess');
const { cfCall, listCfAccounts } = require('../cf');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  let m;

    // ===== 多账户总览（服务端聚合，避免前端逐个切换凭据） =====
    if (p === '/overview' && method === 'GET') {
      const allAccounts = store.listAccounts();
      const accounts = auth.role === 'admin'
        ? allAccounts
        : allAccounts.filter((a) => store.userCanAccessAccount(auth.user, a.id));
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 30);
      const withTraffic = url.searchParams.get('traffic') === '1';
      const items = await Promise.all(accounts.map(async (a) => {
        const base = {
          id: a.id, name: a.name, email: a.email, verified: a.verified,
          cfAccountId: a.cfAccountId, cfAccountName: a.cfAccountName,
        };
        if (!a.verified) return { ...base, error: 'Token 尚未验证' };
        let token;
        try { token = store.getAccountToken(a.id); }
        catch (e) { return { ...base, error: e.message }; }
        try {
          const zr = await cfCall(token, 'GET', '/zones', { query: { per_page: 50 } });
          const zonesAll = zr.result || [];
          // 预热 id→域名 缓存（受限账号做通配判定时要用）
          zoneAccess.prime(a.id, zonesAll);
          // 域名级授权：受限账号的"域名数/流量"只统计被授权的域名（含通配模式）
          const allowZones = store.zoneAllowList(auth.user, a.id);
          const zones = allowZones === null
            ? zonesAll
            : zonesAll.filter((z) => zoneAccess.allowsZoneObject(auth.user, a.id, z));
          const plans = {};
          zones.forEach((z) => {
            const k = z.plan?.name || 'Free';
            plans[k] = (plans[k] || 0) + 1;
          });

          // 流量汇总：并发受限 + 结果缓存；超出上限的域名明确标注未覆盖
          let traffic = null;
          if (withTraffic) {
            const targets = zones.slice(0, OVERVIEW_TRAFFIC_ZONES);
            const sums = await mapLimit(targets, TRAFFIC_CONCURRENCY, (z) => zoneTraffic(token, z.id, days));
            const agg = { requests: 0, pageViews: 0, bytes: 0, cachedRequests: 0, threats: 0, uniques: 0 };
            const perZone = [];
            targets.forEach((z, i) => {
              const s = sums[i];
              if (!s || s.error) {
                perZone.push({ id: z.id, name: z.name, error: s?.error || '查询失败' });
                return;
              }
              agg.requests += s.requests;
              agg.pageViews += s.pageViews;
              agg.bytes += s.bytes;
              agg.cachedRequests += s.cachedRequests;
              agg.threats += s.threats;
              agg.uniques += s.uniques;
              perZone.push({ id: z.id, name: z.name, requests: s.requests, bytes: s.bytes, threats: s.threats });
            });
            traffic = {
              ...agg,
              hitRate: agg.requests ? Number((agg.cachedRequests / agg.requests * 100).toFixed(1)) : 0,
              covered: perZone.filter((x) => !x.error).length,
              total: zones.length,
              top: perZone.filter((x) => !x.error).sort((a, b) => b.requests - a.requests).slice(0, 5),
              days,
            };
          }

          return {
            ...base,
            zonesCount: allowZones === null
              ? ((zr.result_info && zr.result_info.total_count) ?? zones.length)
              : zones.length,
            activeCount: zones.filter((z) => z.status === 'active').length,
            plans,
            zones: zones.map((z) => ({
              id: z.id, name: z.name, status: z.status,
              plan: z.plan?.name || 'Free', paused: !!z.paused,
            })),
            traffic,
          };
        } catch (e) {
          return { ...base, error: e.message };
        }
      }));
      return json(res, 200, {
        accounts: items,
        limits: {
          zones: OVERVIEW_TRAFFIC_ZONES,
          ttlMs: ANALYTICS_TTL,
          concurrency: TRAFFIC_CONCURRENCY,
        },
      });
    }

    // ===== 账户管理 =====
    if (p === '/accounts' && method === 'GET') {
      const all = store.listAccounts();
      const visible = auth.role === 'admin'
        ? all
        : all.filter((a) => store.userCanAccessAccount(auth.user, a.id));
      return json(res, 200, { accounts: visible });
    }

    if (p === '/accounts' && method === 'POST') {
      const body = await readJsonBody(req, 64 * 1024);
      const token = String(body.token || '').trim();
      if (!token) return json(res, 400, { error: '缺少 API Token' });
      if (!/^[\x21-\x7e]{20,300}$/.test(token)) {
        return json(res, 400, { error: 'Token 格式非法（应为 20-300 个可见 ASCII 字符）' });
      }

      let verified = false;
      let verifyError = null;
      let cfAccounts = [];
      let email = null;
      try {
        const v = await cfCall(token, 'GET', '/user/tokens/verify');
        verified = v.result && v.result.status === 'active';
        if (!verified) verifyError = `Token 状态为 ${v.result && v.result.status}`;
      } catch (e) {
        verifyError = e.message;
      }
      if (verified) {
        try {
          cfAccounts = await listCfAccounts(token);
          const u = await cfCall(token, 'GET', '/user');
          email = (u.result && u.result.email) || null;
        } catch { /* 无 Account:Read 权限时忽略，稍后可手动指定 */ }
      }

      const chosen = body.cfAccountId
        ? cfAccounts.find((a) => a.id === body.cfAccountId) || { id: body.cfAccountId, name: null }
        : cfAccounts[0] || null;

      const acc = store.addAccount({
        name: body.name,
        token,
        cfAccountId: chosen ? chosen.id : null,
        cfAccountName: chosen ? chosen.name : null,
        email,
      });
      if (verified) store.setVerified(acc.id, true);
      store.audit({ action: 'account-add', ip: clientIp(req), user: auth.user.username, accId: acc.id, name: acc.name });

      return json(res, 200, {
        account: store.listAccounts().find((a) => a.id === acc.id),
        verified,
        verifyError,
        cfAccounts,
        needCfAccountChoice: verified && cfAccounts.length > 1 && !body.cfAccountId,
      });
    }

    m = /^\/accounts\/([\w-]+)$/.exec(p);
    if (m) {
      const id = m[1];
      if (method === 'PUT') {
        const body = await readJsonBody(req, 64 * 1024);
        const patch = {};
        if (body.name !== undefined) {
          if (typeof body.name !== 'string' || body.name.trim().length > 64) {
            return json(res, 400, { error: '名称需为不超过 64 字符的字符串' });
          }
          patch.name = body.name;
        }
        if (body.cfAccountId !== undefined) {
          if (typeof body.cfAccountId !== 'string' || !/^[a-f0-9]{32}$/i.test(body.cfAccountId)) {
            return json(res, 400, { error: 'Cloudflare Account ID 格式非法（32 位十六进制）' });
          }
          patch.cfAccountId = body.cfAccountId;
          patch.cfAccountName = body.cfAccountName;
        }
        const acc = store.updateAccount(id, patch);
        if (!acc) return json(res, 404, { error: '账户不存在' });
        store.audit({ action: 'account-update', ip: clientIp(req), user: auth.user.username, accId: id });
        return json(res, 200, { account: acc });
      }
      if (method === 'DELETE') {
        const ok = store.removeAccount(id);
        if (ok) {
          zoneAccess.invalidate(id); // 丢掉该凭据的 id → 域名 缓存，避免复用下一条凭据时误判
          store.audit({ action: 'account-delete', ip: clientIp(req), user: auth.user.username, accId: id });
        }
        return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '账户不存在' });
      }
      return json(res, 405, { error: '不支持的方法' }, { Allow: 'PUT, DELETE' });
    }

    // 更新 Token（轮换）
    m = /^\/accounts\/([\w-]+)\/token$/.exec(p);
    if (m && method === 'PUT') {
      const id = m[1];
      const body = await readJsonBody(req, 64 * 1024);
      const token = String(body.token || '').trim();
      if (!/^[\x21-\x7e]{20,300}$/.test(token)) return json(res, 400, { error: 'Token 格式非法' });
      if (!store.findRaw(id)) return json(res, 404, { error: '账户不存在' });

      let verified = false, verifyError = null, cfAccounts = [];
      try {
        const v = await cfCall(token, 'GET', '/user/tokens/verify');
        verified = v.result && v.result.status === 'active';
        if (verified) cfAccounts = await listCfAccounts(token);
      } catch (e) { verifyError = e.message; }

      const acc = store.replaceToken(id, token);
      if (verified) store.setVerified(id, true);
      store.audit({ action: 'account-token-rotate', ip: clientIp(req), user: auth.user.username, accId: id });
      return json(res, 200, { account: acc, verified, verifyError, cfAccounts });
    }

    // 重新验证 / 同步 CF 账户
    m = /^\/accounts\/([\w-]+)\/verify$/.exec(p);
    if (m && method === 'POST') {
      const id = m[1];
      let token;
      try { token = store.getAccountToken(id); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }

      try {
        const v = await cfCall(token, 'GET', '/user/tokens/verify');
        const active = v.result && v.result.status === 'active';
        store.setVerified(id, active);
        let cfAccounts = [];
        if (active) {
          try {
            cfAccounts = await listCfAccounts(token);
            const acc = store.findRaw(id);
            if (!acc.cfAccountId && cfAccounts[0]) {
              store.updateAccount(id, {
                cfAccountId: cfAccounts[0].id, cfAccountName: cfAccounts[0].name,
              });
            }
          } catch { /* 权限不足则跳过 */ }
        }
        return json(res, 200, {
          verified: active, status: v.result && v.result.status, cfAccounts,
        });
      } catch (e) {
        return json(res, 502, { error: `验证失败: ${e.message}` });
      }
    }

    // 列出该 Token 可访问的 CF 账户（用于多账户选择）
    m = /^\/accounts\/([\w-]+)\/cfaccounts$/.exec(p);
    if (m && method === 'GET') {
      let token;
      try { token = store.getAccountToken(m[1]); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }
      try {
        return json(res, 200, { cfAccounts: await listCfAccounts(token) });
      } catch (e) {
        return json(res, 502, { error: `获取账户列表失败: ${e.message}` });
      }
    }

  return false;
}

module.exports = { handle };
