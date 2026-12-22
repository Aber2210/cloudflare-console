// routes/ops.js — 域名批量操作、日志外发状态、告警规则/历史、Zone 流量分析
'use strict';
const clock = require('../clock');
const {
  clientIp, json, mapLimit, readJsonBody,
} = require('./http');
const {
  BATCH_ACTIONS, normalizeAlert,
} = require('./helpers');
const store = require('../store');
const alertEngine = require('../alerts');
const zoneAccess = require('../zoneaccess');
const logForward = require('../logforward');
const { cfCall, cfRequest } = require('../cf');
const { zoneDailyQuery, assertGraphqlOk } = require('../graphql');

/** 告警评估忙碌时的统一 409 响应（告警忙碌 409：不能回 200 + 空结果伪装成"评估完成"） */
function busyJson(res, r) {
  const secs = Math.max(1, Math.round((clock.now() - (r.startedAt || clock.now())) / 1000));
  return json(res, 409, { error: `上一轮评估仍在进行（已 ${secs} 秒），请稍后再试` });
}

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  let m;

    // ===== 域名批量操作（多选后统一清缓存 / 改设置）=====
    m = /^\/batch\/([\w-]+)\/zones$/.exec(p);
    if (m) {
      if (method !== 'POST') {
        return json(res, 405, { error: '不支持的方法' }, { Allow: 'POST' });
      }
      const accId = m[1];
      const body = await readJsonBody(req, 64 * 1024);
      const action = String(body.action || '');
      const spec = BATCH_ACTIONS[action];
      if (!spec) {
        return json(res, 400, {
          error: `不支持的批量动作「${action || '(空)'}」，可选：${Object.keys(BATCH_ACTIONS).join(', ')}`,
        });
      }

      let value = null;
      if (spec.values) {
        value = String(body.value || '');
        if (!spec.values.includes(value)) {
          return json(res, 400, { error: `${spec.label}的取值必须为：${spec.values.join(' / ')}` });
        }
      }

      const rawIds = Array.isArray(body.zoneIds) ? body.zoneIds : [];
      // 过滤非法 ID 而不是整体报错：多选时混入一个坏 ID 不该让整批失败
      const zoneIds = [...new Set(rawIds.filter((z) => typeof z === 'string' && /^[a-f0-9]{32}$/i.test(z)))];
      if (!zoneIds.length) {
        return json(res, 400, { error: '请至少选择一个合法域名（32 位十六进制 zone id）' });
      }
      if (zoneIds.length > 100) {
        return json(res, 400, { error: `单次最多批量操作 100 个域名（本次 ${zoneIds.length} 个）` });
      }

      // 域名级授权：白名单之外还可能有通配模式，因此这里允许一次 id→域名的解析（结果有缓存）。
      // 口径：**整批全部越权**直接 403；混合批次中越权项不执行、以 `{ok:false, error:'未被授权操作该域名'}`
      // 出现在逐项 results 里（整批仍回 200，审计记 deniedCount）——调用方据此区分部分失败。
      const allowedIds = await zoneAccess.resolveAllowed(auth.user, accId, zoneIds);
      const denied = allowedIds === null
        ? []
        : zoneIds.filter((z) => !allowedIds.has(z.toLowerCase()));
      if (denied.length === zoneIds.length) {
        return json(res, 403, { error: '当前账户未被授权操作这些域名' });
      }

      let token;
      try { token = store.getAccountToken(accId); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }

      // 并发 4：CF 对同一账户的写请求有速率限制，打满反而更容易失败
      const results = await mapLimit(zoneIds, 4, async (zid) => {
        if (allowedIds !== null && !allowedIds.has(zid.toLowerCase())) {
          return { id: zid, ok: false, error: '未被授权操作该域名' };
        }
        try {
          if (action === 'purge_cache') {
            await cfCall(token, 'POST', `/zones/${zid}/purge_cache`, {
              body: JSON.stringify({ purge_everything: true }),
            });
          } else {
            await cfCall(token, 'PATCH', `/zones/${zid}/settings/${action}`, {
              body: JSON.stringify({ value }),
            });
          }
          return { id: zid, ok: true };
        } catch (e) {
          return { id: zid, ok: false, error: e.message };
        }
      });

      const okCount = results.filter((r) => r.ok).length;
      store.audit({
        action: `batch-${action}`, ip: clientIp(req), user: auth.user.username, accId, value,
        zoneCount: zoneIds.length, okCount, failCount: zoneIds.length - okCount,
        deniedCount: denied.length,
      });
      return json(res, 200, {
        action, label: spec.label, value,
        total: zoneIds.length, okCount, failCount: zoneIds.length - okCount,
        results,
      });
    }

    // ===== 日志外发状态（仅管理员）=====
    // 配置来自环境变量（LOG_FORWARD_URL / _SECRET / _KINDS / _QUEUE_MAX），
    // 接口只读：是否启用、投递计数、最近一次错误。改配置要重启容器——这是刻意的，
    // 免得「谁在什么时候把审计日志指向了哪里」变成一个可以在界面上悄悄改的动作。
    if (p === '/log-forward' && method === 'GET') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以查看日志外发状态' });
      }
      return json(res, 200, logForward.info());
    }

    // ===== 告警规则（仅管理员）=====
    if (/^\/alerts(\/|$)/.test(p)) {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以管理告警规则' });
      }

      if (p === '/alerts' && method === 'GET') {
        return json(res, 200, { rules: store.listAlerts(), engine: alertEngine.engineInfo() });
      }

      if (p === '/alerts' && method === 'POST') {
        const body = await readJsonBody(req, 32 * 1024);
        let fields, target;
        try {
          fields = normalizeAlert(body);
          target = await alertEngine.assertWebhookUrl(body.webhookUrl);
        } catch (e) {
          return json(res, e.status || 400, { error: e.message });
        }
        const rec = store.addAlert({ ...fields, webhookUrl: target.href });
        store.audit({
          action: 'alert-add', ip: clientIp(req), user: auth.user.username,
          name: rec.name, type: rec.type, threshold: rec.threshold,
        });
        return json(res, 200, { rule: rec });
      }

      // 立即评估全部规则（尊重冷却窗口）
      if (p === '/alerts/run' && method === 'POST') {
        const r = await alertEngine.runOnce({});
        // 告警忙碌 409：忙碌时不能回 200 + 空结果——界面会显示"评估完成：0 条规则"，
        // 用户以为规则没命中，实际是根本没评估。回 409 且不写 alert-run 审计。
        if (r.busy) return busyJson(res, r);
        store.audit({ action: 'alert-run', ip: clientIp(req), user: auth.user.username });
        // evaluated 是本次评估明细，rules 是评估后的最新规则状态（含 lastResult）
        return json(res, 200, { at: r.at, evaluated: r.rules, rules: store.listAlerts() });
      }

      // 告警历史时间线（每次「命中 / 投递失败 / 评估失败 / 无凭据」都会留痕）
      if (p === '/alerts/history' && method === 'GET') {
        const qs = url.searchParams;
        return json(res, 200, store.queryAlertHistory({
          ruleId: qs.get('ruleId') || '',
          status: qs.get('status') || '',
          limit: Math.min(Math.max(Number(qs.get('limit')) || 50, 1), 500),
          offset: Math.max(Number(qs.get('offset')) || 0, 0),
        }));
      }

      if (p === '/alerts/history/export' && method === 'GET') {
        const qs = url.searchParams;
        const data = store.queryAlertHistory({
          ruleId: qs.get('ruleId') || '', status: qs.get('status') || '', limit: 5000, offset: 0,
        });
        const csv = store.alertHistoryToCsv(data.entries);
        const stamp = clock.iso().slice(0, 19).replace(/[:T]/g, '-');
        store.audit({
          action: 'alert-history-export', ip: clientIp(req), user: auth.user.username,
          size: data.entries.length,
        });
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="alert-history-${stamp}.csv"`,
          'Content-Length': Buffer.byteLength(csv),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(csv);
      }

      m = /^\/alerts\/([\w-]+)(\/test)?$/.exec(p);
      if (m) {
        const id = m[1];
        const rule = store.findAlert(id);
        if (!rule) return json(res, 404, { error: '告警规则不存在' });

        // 强制评估一次并投递，用于验证 Webhook 是否可达（忽略冷却）
        if (m[2] === '/test' && method === 'POST') {
          const r = await alertEngine.runOnce({ ruleId: id, force: true });
          // 告警忙碌 409：与 /alerts/run 同一处理——忙碌不能伪装成"测试完成"
          if (r.busy) return busyJson(res, r);
          store.audit({
            action: 'alert-test', ip: clientIp(req), user: auth.user.username, name: rule.name,
          });
          return json(res, 200, { at: r.at, evaluated: r.rules, rules: store.listAlerts() });
        }

        if (method === 'PUT') {
          const body = await readJsonBody(req, 32 * 1024);
          let fields, webhookUrl = rule.webhookUrl;
          try {
            fields = normalizeAlert(body, rule);
            if (body.webhookUrl !== undefined) {
              webhookUrl = (await alertEngine.assertWebhookUrl(body.webhookUrl)).href;
            }
          } catch (e) {
            return json(res, e.status || 400, { error: e.message });
          }
          const updated = store.updateAlert(id, { ...fields, webhookUrl });
          store.audit({
            action: 'alert-update', ip: clientIp(req), user: auth.user.username,
            name: updated.name, enabled: updated.enabled,
          });
          return json(res, 200, { rule: updated });
        }

        if (method === 'DELETE') {
          store.removeAlert(id);
          store.audit({
            action: 'alert-delete', ip: clientIp(req), user: auth.user.username, name: rule.name,
          });
          return json(res, 200, { ok: true });
        }

        return json(res, 405, { error: '不支持的方法' }, { Allow: 'PUT, DELETE, POST' });
      }

      return json(res, 404, { error: `未知告警端点: ${method} /api${p}` });
    }

    // ===== Zone 流量分析（GraphQL）=====
    m = /^\/analytics\/([\w-]+)$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const body = await readJsonBody(req, 16 * 1024);
      const zoneTag = String(body.zoneTag || '');
      if (!/^[a-f0-9]{32}$/i.test(zoneTag)) {
        return json(res, 400, { error: 'zoneTag 格式非法（应为 32 位十六进制）' });
      }
      if (!(await zoneAccess.allows(auth.user, accId, zoneTag))) {
        return json(res, 403, { error: '当前账户未被授权访问该域名' });
      }
      const days = Math.min(Math.max(Number(body.days) || 7, 1), 30);

      let token;
      try { token = store.getAccountToken(accId); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }

      // 日期字面量已在服务端生成并校验，不接受客户端拼接的 GraphQL 片段
      const { query, fmt, since, until } = zoneDailyQuery(zoneTag, days,
        `dimensions{date}
          sum{requests pageViews cachedRequests bytes cachedBytes threats}
          uniq{uniques}`);

      const r = await cfRequest({
        token, method: 'POST', path: '/graphql',
        body: JSON.stringify({ query }), contentType: 'application/json',
      });
      let j;
      try { j = assertGraphqlOk(r); } catch (e) { return json(res, 502, { error: e.message }); }
      const groups = (j.data && j.data.viewer && j.data.viewer.zones
        && j.data.viewer.zones[0] && j.data.viewer.zones[0].httpRequests1dGroups) || [];
      return json(res, 200, { groups, period: { since: fmt(since), until: fmt(until), days } });
    }

  return false;
}

module.exports = { handle };
