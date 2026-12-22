// scripts/smoke/sections/m03-audit-batch-alerts.mjs — 审计检索、域名批量操作、告警规则与 Webhook、域名级授权
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { S } from '../harness.mjs';

export async function run() {
  const {
    BASE, DATA, ENV, ROOT, PORT, STUB_PORT, S3_PORT, WEBHOOK_PORT, ACCOUNT_ID, PNG,
    check, startServer, waitReady, settlePassword,
    stub, s3Stub, hookServer, seen, s3Seen, s3Store, mpuStore, hookSeen, extraServers,
    require, DNSTools, s3mod, cryptoMod, server,
    R2A, ZID, accId, actions, addBody, audit, authH, bin, content, health, list, me, missing, zones,
  } = S;

  console.log('\n== 12. 审计日志检索与导出 ==');
  const auditFirst = await (await fetch(`${BASE}/api/audit?limit=5`, { headers: authH })).json();
  check('审计接口返回分页与统计字段',
    typeof auditFirst.matched === 'number' && Array.isArray(auditFirst.entries) && auditFirst.limit === 5);
  check('审计接口返回动作分布（供下拉框）',
    Array.isArray(auditFirst.facets?.actions) && auditFirst.facets.actions.length > 0);

  const byAction = await (await fetch(`${BASE}/api/audit?action=login&limit=50`, { headers: authH })).json();
  check('按动作过滤只返回该动作',
    byAction.matched >= 1 && byAction.entries.every((e) => e.action === 'login'));
  check('动作过滤后匹配数小于全量', byAction.matched < auditFirst.matched);

  const byKeyword = await (await fetch(`${BASE}/api/audit?q=reader&limit=50`, { headers: authH })).json();
  check('关键词命中用户相关记录', byKeyword.matched >= 1);
  check('关键词过滤缩小了结果集', byKeyword.matched < auditFirst.matched);

  const future = new Date(Date.now() + 3600 * 1000).toISOString();
  const noneYet = await (await fetch(`${BASE}/api/audit?from=${encodeURIComponent(future)}`, { headers: authH })).json();
  check('起始时间在未来 ⇒ 0 条', noneYet.matched === 0);

  const pastHour = new Date(Date.now() - 3600 * 1000).toISOString();
  const sinceHour = await (await fetch(`${BASE}/api/audit?from=${encodeURIComponent(pastHour)}`, { headers: authH })).json();
  {
    const badFrom = await fetch(`${BASE}/api/audit?from=${encodeURIComponent('2026-13-45T99:99:99Z')}`, { headers: authH });
    check('非法 from 时间返回 400（形状合法但数值非法不再抛 RangeError → 500）',
      badFrom.status === 400, String(badFrom.status));
    const okEmpty = await (await fetch(`${BASE}/api/audit?from=${encodeURIComponent('2030-01-01T00:00:00Z')}`, { headers: authH })).json();
    check('合法 from 过滤仍正常工作', Array.isArray(okEmpty.entries) && okEmpty.entries.length === 0);
  }
  check('起始时间在过去 ⇒ 命中全部', sinceHour.matched === auditFirst.matched);

  const failOnly = await (await fetch(`${BASE}/api/audit?ok=0&limit=50`, { headers: authH })).json();
  check('只看失败：每条都是失败记录',
    failOnly.entries.length > 0 &&
    failOnly.entries.every((e) => e.ok === false || (typeof e.status === 'number' && e.status >= 400)));

  const twoRows = await (await fetch(`${BASE}/api/audit?limit=2`, { headers: authH })).json();
  const secondRow = await (await fetch(`${BASE}/api/audit?limit=1&offset=1`, { headers: authH })).json();
  check('offset 分页与首页第二条一致',
    twoRows.entries.length === 2 &&
    JSON.stringify(secondRow.entries[0]) === JSON.stringify(twoRows.entries[1]));

  const csvRes = await fetch(`${BASE}/api/audit/export?action=login`, { headers: authH });
  // Response.text() 会按规范剥掉 BOM，因此校验 BOM 必须看原始字节
  const csvBytes = Buffer.from(await csvRes.clone().arrayBuffer());
  const auditCsv = csvBytes.toString('utf8');
  check('导出 CSV：状态与类型正确',
    csvRes.status === 200 && (csvRes.headers.get('content-type') || '').includes('text/csv'));
  check('导出 CSV：带附件头', /attachment; filename="audit-/.test(csvRes.headers.get('content-disposition') || ''));
  check('导出 CSV：以 UTF-8 BOM 开头（Excel 不乱码）',
    csvBytes[0] === 0xEF && csvBytes[1] === 0xBB && csvBytes[2] === 0xBF);
  // 时间列显式标成 ts_utc：导出文件离开浏览器后没人替它转时区，列名必须自己说清楚是 UTC
  check('导出 CSV：含表头且时间列标注 UTC', auditCsv.includes('ts_utc,action,user'));
  check('导出 CSV：行数 = 匹配数 + 表头',
    auditCsv.trim().split('\r\n').length === byAction.matched + 1);
  // 列名标了 UTC，值就必须还是 ISO UTC 原文 —— 否则这个标注反而成了误导
  check('导出 CSV：时间值仍是 ISO UTC 原文',
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z,/.test((auditCsv.trim().split('\r\n')[1] || '')));

  // 导出的是文本文件，接收方往往会用 Excel 打开 —— 公式注入必须挡掉
  const storeMod = require('../server/store.js');
  const injCsv = storeMod.auditToCsv([{ ts: 't', action: '=1+1', user: 'a,b', target: 'has"quote' }]);
  check('CSV 公式注入被转义', injCsv.includes("'=1+1"));
  check('CSV 逗号与引号被正确转义', injCsv.includes('"a,b"') && injCsv.includes('"has""quote"'));

  // 只读账户不得访问这三类新能力
  const mkAuditViewer = await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'probe', password: 'Zx7-quiet-harbor', role: 'viewer' }),
  });
  const probeId = (await mkAuditViewer.json()).user.id;
  await settlePassword(BASE, authH, 'probe', 'Zx7-quiet-harbor');
  const probeLogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'probe', password: 'Zx7-quiet-harbor' }),
  })).json();
  const probeH = { Authorization: `Bearer ${probeLogin.token}` };
  check('只读账户不能导出审计 → 403',
    (await fetch(`${BASE}/api/audit/export`, { headers: probeH })).status === 403);
  check('只读账户不能管理告警 → 403',
    (await fetch(`${BASE}/api/alerts`, { headers: probeH })).status === 403);
  check('只读账户不能批量操作 → 403', (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: probeH,
    body: JSON.stringify({ action: 'purge_cache', zoneIds: ['1'.repeat(32)] }),
  })).status === 403);
  await fetch(`${BASE}/api/users/${probeId}`, { method: 'DELETE', headers: authH });


  console.log('\n== 13. 域名批量操作 ==');
  const ZA = '1'.repeat(32);
  const ZB = '2'.repeat(32);
  const ZMISS = '9'.repeat(32); // 桩里固定返回 404

  const batchOk = await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'purge_cache', zoneIds: [ZA, ZB] }),
  });
  const bOk = await batchOk.json();
  check('批量清缓存：两个都成功',
    batchOk.status === 200 && bOk.total === 2 && bOk.okCount === 2 && bOk.failCount === 0);
  check('批量清缓存：桩确实收到 2 次请求',
    seen.filter((s) => s.method === 'PURGE').length >= 2);

  const batchPartial = await (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'purge_cache', zoneIds: [ZA, ZMISS] }),
  })).json();
  check('部分失败不会让整批报错',
    batchPartial.okCount === 1 && batchPartial.failCount === 1);
  check('失败项带出上游错误原因',
    /zone not found/.test(batchPartial.results.find((r) => !r.ok)?.error || ''));

  const batchSsl = await (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'ssl', value: 'strict', zoneIds: [ZA, ZB] }),
  })).json();
  check('批量改 SSL 成功', batchSsl.okCount === 2 && batchSsl.value === 'strict');
  const sslCalls = seen.filter((s) => s.method === 'SETTING-PATCH' && /\/settings\/ssl$/.test(s.path));
  check('桩收到的是 PATCH /settings/ssl 且值为 strict',
    sslCalls.length >= 2 && sslCalls[sslCalls.length - 1].body?.value === 'strict');

  check('未知批量动作 → 400', (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'drop_database', zoneIds: [ZA] }),
  })).status === 400);
  check('非法取值 → 400', (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'ssl', value: 'bogus', zoneIds: [ZA] }),
  })).status === 400);
  check('空选择 → 400', (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'purge_cache', zoneIds: [] }),
  })).status === 400);
  check('非法 zone id 被过滤后视为空 → 400', (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ action: 'purge_cache', zoneIds: ['not-a-zone', '../etc'] }),
  })).status === 400);
  check('超过 100 个域名 → 400', (await fetch(`${BASE}/api/batch/${accId}/zones`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      action: 'purge_cache',
      zoneIds: Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(32, '0')), // 必须互不相同，否则会被去重
    }),
  })).status === 400);
  check('批量操作只接受 POST → 405',
    (await fetch(`${BASE}/api/batch/${accId}/zones`, { headers: authH })).status === 405);

  const batchAudit = await (await fetch(`${BASE}/api/audit?action=batch-purge_cache`, { headers: authH })).json();
  check('批量操作写入审计（含成功/失败计数与操作者归因）',
    batchAudit.matched >= 1 && typeof batchAudit.entries[0].zoneCount === 'number'
      && batchAudit.entries[0].user === 'tester');

  // == 13b. Zone TLS 设置扩展（最低 TLS / TLS 1.3 / 机会性加密 / HSTS 嵌套对象）
  const zset = (p) => `${BASE}/api/cf/${accId}/zones/${ZA}/settings${p || ''}`;
  const setList = await (await fetch(zset(), { headers: authH })).json();
  const setMap = Object.fromEntries((setList.result || []).map((s) => [s.id, s.value]));
  const hsts0 = setMap.security_header && setMap.security_header.strict_transport_security;
  check('设置集合含 TLS 扩展字段与 HSTS 嵌套对象',
    setList.success === true && typeof setMap.min_tls_version === 'string'
      && typeof setMap.tls_1_3 === 'string' && setMap.opportunistic_encryption === 'off'
      && hsts0 && typeof hsts0 === 'object' && hsts0.enabled === false,
    JSON.stringify(Object.keys(setMap)));
  const hstsVal = {
    strict_transport_security: {
      enabled: true, max_age: 15552000, include_subdomains: true, preload: false, nosniff: true,
    },
  };
  const hstsPatch = await fetch(zset('/security_header'), {
    method: 'PATCH', headers: authH, body: JSON.stringify({ value: hstsVal }),
  });
  const hstsAfter = await (await fetch(zset('/security_header'), { headers: authH })).json();
  check('HSTS 嵌套对象 PATCH 后按原形状读回',
    hstsPatch.status === 200
      && JSON.stringify(hstsAfter.result?.value) === JSON.stringify(hstsVal),
    JSON.stringify(hstsAfter.result?.value));
  const tlsPatch = await fetch(zset('/min_tls_version'), {
    method: 'PATCH', headers: authH, body: JSON.stringify({ value: '1.3' }),
  });
  const tls13Patch = await fetch(zset('/tls_1_3'), {
    method: 'PATCH', headers: authH, body: JSON.stringify({ value: 'zrt' }),
  });
  const tlsAgain = await (await fetch(zset(), { headers: authH })).json();
  const tlsMap = Object.fromEntries((tlsAgain.result || []).map((s) => [s.id, s.value]));
  check('min_tls_version / tls_1_3 更新后集合读回新值',
    tlsPatch.status === 200 && tls13Patch.status === 200
      && tlsMap.min_tls_version === '1.3' && tlsMap.tls_1_3 === 'zrt',
    JSON.stringify({ min: tlsMap.min_tls_version, tls13: tlsMap.tls_1_3 }));

  // == 13c. Zone 设置扩展（开关 / 选择 / 数值）
  const zsetW = (id, value) => fetch(zset(`/${id}`), {
    method: 'PATCH', headers: authH, body: JSON.stringify({ value }),
  });
  const readSettings = async () => {
    const j = await (await fetch(zset(), { headers: authH })).json();
    return Object.fromEntries((j.result || []).map((s) => [s.id, s.value]));
  };
  const ext0 = await readSettings();
  check('设置集合含扩展性能/缓存/安全开关初始值',
    ext0.browser_check === 'on' && ext0.email_obfuscation === 'on' && ext0.hotlink_protection === 'off'
      && ext0.brotli === 'on' && ext0.http3 === 'on' && ext0.websockets === 'on' && ext0.ipv6 === 'on'
      && ext0.rocket_loader === 'off' && ext0.webp === 'on'
      && ext0.cache_level === 'basic' && ext0.polish === 'off'
      && ext0.browser_cache_ttl === 14400 && ext0.challenge_ttl === 1800,
    JSON.stringify({
      bc: ext0.browser_check, ho: ext0.hotlink_protection, br: ext0.brotli, h3: ext0.http3,
      ws: ext0.websockets, ipv6: ext0.ipv6, rl: ext0.rocket_loader, cl: ext0.cache_level,
      pl: ext0.polish, bttl: ext0.browser_cache_ttl, cttl: ext0.challenge_ttl,
    }));
  await zsetW('brotli', 'off');
  await zsetW('hotlink_protection', 'on');
  await zsetW('websockets', 'off');
  const ext1 = await readSettings();
  check('设置开关 PATCH 后集合读回新值且未波及其它项',
    ext1.brotli === 'off' && ext1.hotlink_protection === 'on' && ext1.websockets === 'off'
      && ext1.http3 === 'on' && ext1.browser_check === 'on',
    JSON.stringify({ br: ext1.brotli, ho: ext1.hotlink_protection, ws: ext1.websockets, h3: ext1.http3 }));
  await zsetW('cache_level', 'aggressive');
  await zsetW('polish', 'lossy');
  const ext2 = await readSettings();
  check('设置选择项 PATCH 后集合读回 cache_level / polish',
    ext2.cache_level === 'aggressive' && ext2.polish === 'lossy',
    JSON.stringify({ cl: ext2.cache_level, pl: ext2.polish }));
  await zsetW('browser_cache_ttl', 7200);
  await zsetW('challenge_ttl', 7200);
  const ext3 = await readSettings();
  check('设置数值项 PATCH 后集合读回数字类型（browser_cache_ttl / challenge_ttl）',
    ext3.browser_cache_ttl === 7200 && ext3.challenge_ttl === 7200
      && typeof ext3.browser_cache_ttl === 'number' && typeof ext3.challenge_ttl === 'number',
    JSON.stringify({ b: ext3.browser_cache_ttl, c: ext3.challenge_ttl }));

  console.log('\n== 14. 告警规则与 Webhook ==');
  const mkRule = async (body) => fetch(`${BASE}/api/alerts`, {
    method: 'POST', headers: authH, body: JSON.stringify(body),
  });
  const hookUrl = `http://127.0.0.1:${WEBHOOK_PORT}/hook`;

  check('未知规则类型 → 400', (await mkRule({
    name: 'x', type: 'no_such_type', threshold: 1, webhookUrl: hookUrl,
  })).status === 400);
  check('阈值越界 → 400', (await mkRule({
    name: 'x', type: 'cert_expiry', threshold: 999, webhookUrl: hookUrl,
  })).status === 400);
  check('非 http(s) 协议的 Webhook → 400', (await mkRule({
    name: 'x', type: 'cert_expiry', threshold: 14, webhookUrl: 'ftp://example.com/hook',
  })).status === 400);
  check('缺少名称 → 400', (await mkRule({
    name: '', type: 'cert_expiry', threshold: 14, webhookUrl: hookUrl,
  })).status === 400);

  const created = await mkRule({
    name: '证书到期', type: 'cert_expiry', threshold: 14, cooldownMs: 60000, webhookUrl: hookUrl,
  });
  const certRule = (await created.json()).rule;
  check('创建证书到期规则', created.status === 200 && !!certRule.id && certRule.enabled === true);

  const listAlerts = await (await fetch(`${BASE}/api/alerts`, { headers: authH })).json();
  check('规则列表含引擎元信息（4 种类型，每种都带单位与取值区间）',
    Array.isArray(listAlerts.rules) && listAlerts.engine?.types?.length === 4
    && listAlerts.engine.types.every((t) => t.unit && Number.isFinite(t.min) && Number.isFinite(t.max)));
  check('未评估过的规则 lastResult 为 null', listAlerts.rules[0].lastResult === null);
  check('告警引擎默认并发为 4（此前先以 1 全量验证与旧串行等价，可设 ALERT_CONCURRENCY=1 回退）',
    listAlerts.engine?.concurrency === 4);

  const tested = await (await fetch(`${BASE}/api/alerts/${certRule.id}/test`, {
    method: 'POST', headers: authH,
  })).json();
  const certEval = (tested.evaluated || [])[0] || {};
  check('测试评估命中证书到期',
    certEval.count >= 1 && certEval.items?.[0]?.daysLeft <= 14,
    JSON.stringify(certEval.items?.[0] || {}));
  check('测试评估投递成功', certEval.delivery?.ok === true && certEval.status === 'ok');

  check('Webhook 收到 POST', hookSeen.length >= 1);
  const hook = hookSeen[0] || { headers: {}, body: '', json: null };
  check('Webhook 带 HMAC 签名头',
    /^sha256=[a-f0-9]{64}$/.test(hook.headers['x-cfconsole-signature'] || ''));
  check('Webhook 事件类型为 alert', hook.json?.event === 'alert');
  check('Webhook 载荷含命中项', Array.isArray(hook.json?.items) && hook.json.items.length >= 1);

  const jwtSecret = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')).jwtSecret;
  const expectedSig = crypto.createHmac('sha256', jwtSecret).update(hook.body).digest('hex');
  check('Webhook 签名可被独立验真（与 JWT_SECRET 同一密钥）',
    hook.headers['x-cfconsole-signature'] === `sha256=${expectedSig}`);

  // D2/D5：V2 签名头用 HKDF-SHA256 派生的独立密钥（域分离），旧头保留一个 minor 周期
  const derivedKey = Buffer.from(crypto.hkdfSync(
    'sha256', Buffer.from(jwtSecret, 'utf8'), Buffer.alloc(0),
    Buffer.from('cf-console:webhook-signature:v2', 'utf8'), 32
  ));
  const expectedSigV2 = crypto.createHmac('sha256', derivedKey).update(hook.body).digest('hex');
  check('Webhook 带 V2 签名头且可被 HKDF 派生密钥独立验真',
    /^sha256=[a-f0-9]{64}$/.test(hook.headers['x-cfconsole-signature-v2'] || '')
    && hook.headers['x-cfconsole-signature-v2'] === `sha256=${expectedSigV2}`,
    String(hook.headers['x-cfconsole-signature-v2']).slice(0, 24));
  check('V2 签名密钥是派生的（V2 签名 ≠ 直接用 jwtSecret 的签名）',
    expectedSigV2 !== expectedSig
    && hook.headers['x-cfconsole-signature-v2'] !== hook.headers['x-cfconsole-signature']);

  const runAgain = await (await fetch(`${BASE}/api/alerts/run`, { method: 'POST', headers: authH })).json();
  const cooled = (runAgain.evaluated || []).find((x) => x.ruleId === certRule.id) || {};
  check('冷却窗口内不重复投递', cooled.status === 'cooldown' && cooled.count >= 1);
  const hookCountAfterCooldown = hookSeen.length;

  const tested2 = await (await fetch(`${BASE}/api/alerts/${certRule.id}/test`, {
    method: 'POST', headers: authH,
  })).json();
  check('「测试」忽略冷却窗口强制投递',
    (tested2.evaluated || [])[0]?.delivery?.ok === true && hookSeen.length > hookCountAfterCooldown);

  const spikeRule = (await (await mkRule({
    name: '流量突增', type: 'traffic_spike', threshold: 1.5, webhookUrl: hookUrl,
  })).json()).rule;
  const spikeEval = (await (await fetch(`${BASE}/api/alerts/${spikeRule.id}/test`, {
    method: 'POST', headers: authH,
  })).json()).evaluated?.[0] || {};
  check('流量突增规则命中（当日是前日均值的 2 倍）',
    spikeEval.count >= 1 && spikeEval.items?.[0]?.ratio >= 1.5,
    JSON.stringify(spikeEval.items?.[0] || {}));

  const errRule = (await (await mkRule({
    name: '5xx 比例', type: 'http_5xx', threshold: 5, webhookUrl: hookUrl,
  })).json()).rule;
  const errEval = (await (await fetch(`${BASE}/api/alerts/${errRule.id}/test`, {
    method: 'POST', headers: authH,
  })).json()).evaluated?.[0] || {};
  check('5xx 规则命中（200/2000 = 10%）',
    errEval.count >= 1 && errEval.items?.[0]?.rate >= 5,
    JSON.stringify(errEval.items?.[0] || {}));

  // Webhook 不可达时：规则状态为投递失败，审计里也必须标成失败（否则列表会显示绿色成功）
  const deadRule = (await (await mkRule({
    name: '投递不到', type: 'cert_expiry', threshold: 90, webhookUrl: 'http://127.0.0.1:18999/none',
  })).json()).rule;
  const deadEval = (await (await fetch(`${BASE}/api/alerts/${deadRule.id}/test`, {
    method: 'POST', headers: authH,
  })).json()).evaluated?.[0] || {};
  check('Webhook 不可达时报投递失败',
    deadEval.status === 'delivery-failed' && deadEval.delivery?.ok === false);
  const deadAudit = await (await fetch(`${BASE}/api/audit?action=alert-delivery-failed`, { headers: authH })).json();
  check('投递失败在审计里标记为失败记录', deadAudit.entries.some((e) => e.ok === false));
  await fetch(`${BASE}/api/alerts/${deadRule.id}`, { method: 'DELETE', headers: authH });

  const toggled = await (await fetch(`${BASE}/api/alerts/${spikeRule.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ enabled: false }),
  })).json();
  check('停用规则', toggled.rule.enabled === false);
  const retuned = await (await fetch(`${BASE}/api/alerts/${spikeRule.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ threshold: 4 }),
  })).json();
  check('只改阈值时其他字段保持不变',
    retuned.rule.threshold === 4 && retuned.rule.type === 'traffic_spike');

  check('规则不存在 → 404',
    (await fetch(`${BASE}/api/alerts/nonexistent`, { method: 'PUT', headers: authH, body: '{}' })).status === 404);
  check('删除规则', (await fetch(`${BASE}/api/alerts/${spikeRule.id}`, {
    method: 'DELETE', headers: authH,
  })).status === 200);
  check('删除后列表减少',
    (await (await fetch(`${BASE}/api/alerts`, { headers: authH })).json()).rules.length === 2);

  // SSRF 防护：默认配置下不允许把服务端当内网探测器
  console.log('\n   -- 默认配置下私网 Webhook 必须被拒绝 --');
  const strictData = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-strict-'));
  const strictEnv = { ...ENV, PORT: String(PORT + 6), DATA_DIR: strictData, ALERT_ALLOW_PRIVATE: '', ALERT_ALLOW_HTTP: '' };
  const strictSrv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: strictEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const strictBase = `http://127.0.0.1:${PORT + 6}`;
  const strictReady = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      try { if ((await fetch(`${strictBase}/api/health`)).ok) return true; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  })();
  check('严格模式实例就绪', strictReady);
  if (strictReady) {
    const sLogin = await (await fetch(`${strictBase}/api/login`, {
      method: 'POST', body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    })).json();
    const sH = { Authorization: `Bearer ${sLogin.token}` };
    const priv = await fetch(`${strictBase}/api/alerts`, {
      method: 'POST', headers: sH,
      body: JSON.stringify({ name: 'x', type: 'cert_expiry', threshold: 14, webhookUrl: 'https://127.0.0.1/hook' }),
    });
    const privBody = await priv.json();
    check('回环地址 Webhook 被拒绝 → 400', priv.status === 400 && /内网/.test(privBody.error || ''));
    check('http 协议 Webhook 被拒绝 → 400', (await fetch(`${strictBase}/api/alerts`, {
      method: 'POST', headers: sH,
      body: JSON.stringify({ name: 'x', type: 'cert_expiry', threshold: 14, webhookUrl: 'http://example.com/hook' }),
    })).status === 400);
    check('URL 内嵌凭据被拒绝 → 400', (await fetch(`${strictBase}/api/alerts`, {
      method: 'POST', headers: sH,
      body: JSON.stringify({ name: 'x', type: 'cert_expiry', threshold: 14, webhookUrl: 'https://u:p@example.com/hook' }),
    })).status === 400);
  }
  strictSrv.kill();


  console.log('\n== 15. 域名级授权（zone scope） ==');
  const Z1 = 'e'.repeat(32);
  const Z2 = 'f'.repeat(32);
  const Z3 = 'ab'.repeat(16);

  const accBRes = await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ name: '多域名凭据', token: 'zone-scope-token-abcdefghijklmnop' }),
  });
  const accB = (await accBRes.json()).account;
  check('创建多域名凭据', accBRes.status === 200 && !!accB.id);

  const adminZones = await (await fetch(`${BASE}/api/cf/${accB.id}/zones`, { headers: authH })).json();
  check('管理员看到该凭据下全部 3 个域名', adminZones.result?.length === 3);

  const mkZ = await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      username: 'zscoped', password: 'Zx7-quiet-harbor', role: 'viewer',
      accountIds: [accB.id], zoneMode: 'list', zoneIds: [Z1],
    }),
  });
  const zUser = (await mkZ.json()).user;
  check('创建用户时可同时指定凭据与域名范围',
    mkZ.status === 200 && zUser.scope.zoneMode === 'list'
    && zUser.scope.zoneIds.length === 1 && zUser.scope.all === false);
  await settlePassword(BASE, authH, 'zscoped', 'Zx7-quiet-harbor');

  const zLogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'zscoped', password: 'Zx7-quiet-harbor' }),
  })).json();
  const zH = { Authorization: `Bearer ${zLogin.token}` };

  const zList = await (await fetch(`${BASE}/api/cf/${accB.id}/zones`, { headers: zH })).json();
  check('域名列表只返回被授权的域名', zList.result?.length === 1 && zList.result[0].id === Z1);
  check('列表分页信息随之修正（否则前端会以为还有下一页）', zList.result_info?.total_count === 1);

  check('未授权域名的读操作被拒绝 → 403',
    (await fetch(`${BASE}/api/cf/${accB.id}/zones/${Z2}/dns_records`, { headers: zH })).status === 403);
  const zDns = await fetch(`${BASE}/api/cf/${accB.id}/zones/${Z1}/dns_records`, { headers: zH });
  check('已授权域名的读操作放行 → 200', zDns.status === 200, 'status=' + zDns.status + ' body=' + (await zDns.clone().text()).slice(0, 200));
  check('账户级接口不受域名限制（Workers 列表仍可访问）',
    (await fetch(`${BASE}/api/cf/${accB.id}/accounts/${ACCOUNT_ID}/workers/scripts`, { headers: zH })).status === 200);
  check('通用 GraphQL 透传对受限账号关闭（避免绕过 zoneTag 校验）→ 403',
    (await fetch(`${BASE}/api/cf/${accB.id}/graphql`, {
      method: 'POST', headers: zH, body: JSON.stringify({ query: 'query{viewer{user{email}}}' }),
    })).status === 403);

  const anOk = await fetch(`${BASE}/api/analytics/${accB.id}`, {
    method: 'POST', headers: zH, body: JSON.stringify({ zoneTag: Z1, days: 7 }),
  });
  check('只读账号可用流量分析（读语义的 POST 已放行）', anOk.status === 200);
  check('流量分析：未授权域名被拒绝 → 403', (await fetch(`${BASE}/api/analytics/${accB.id}`, {
    method: 'POST', headers: zH, body: JSON.stringify({ zoneTag: Z2, days: 7 }),
  })).status === 403);

  const zOv = await (await fetch(`${BASE}/api/overview?traffic=1&days=7`, { headers: zH })).json();
  check('总览只统计被授权的域名',
    zOv.accounts?.length === 1 && zOv.accounts[0].zonesCount === 1
    && zOv.accounts[0].traffic?.total === 1);

  // 越权写操作仍然由「只读角色」先挡下，域名级拦截是第二道防线
  check('只读账号的批量操作仍被角色拦截 → 403',
    (await fetch(`${BASE}/api/batch/${accB.id}/zones`, {
      method: 'POST', headers: zH,
      body: JSON.stringify({ action: 'purge_cache', zoneIds: [Z1] }),
    })).status === 403);

  // 规则引擎层的语义（HTTP 层只暴露得到"读"路径，写路径要等非管理员写角色出现）
  const zUserRaw = { role: 'viewer', scope: { all: false, accountIds: [accB.id], zoneMode: 'list', zoneIds: [Z1] } };
  check('userCanAccessZone：管理员恒可访问',
    storeMod.userCanAccessZone({ role: 'admin' }, accB.id, Z2) === true);
  check('userCanAccessZone：受限账号越权为 false',
    storeMod.userCanAccessZone(zUserRaw, accB.id, Z2) === false);
  check('userCanAccessZone：受限账号授权域名内为 true',
    storeMod.userCanAccessZone(zUserRaw, accB.id, Z1) === true);
  check('userCanAccessZone：凭据越权时直接 false',
    storeMod.userCanAccessZone({ role: 'viewer', scope: { all: false, accountIds: [] } }, accB.id, Z1) === false);
  check('zoneAllowList：zoneMode=all 返回 null（不限）',
    storeMod.zoneAllowList({ role: 'viewer', scope: { all: true, zoneMode: 'all', zoneIds: [] } }, accB.id) === null);
  check('zoneAllowList：list 但列表为空 ⇒ 空集合（fail-closed）',
    storeMod.zoneAllowList({ role: 'viewer', scope: { all: true, zoneMode: 'list', zoneIds: [] } }, accB.id).size === 0);

  // 只改域名范围不能把凭据范围悄悄放开为「全部」（曾经会，因为 updateUser 直接重建 scope）
  const onlyZone = await fetch(`${BASE}/api/users/${zUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ zoneMode: 'list', zoneIds: [Z1, Z2] }),
  });
  const onlyZoneBody = await onlyZone.json();
  check('只提交域名范围时凭据范围保持不变',
    onlyZoneBody.user?.scope.all === false && onlyZoneBody.user.scope.accountIds.length === 1);
  check('域名范围已更新为 2 个', onlyZoneBody.user?.scope.zoneIds.length === 2);
  const zList2 = await (await fetch(`${BASE}/api/cf/${accB.id}/zones`, { headers: zH })).json();
  check('放开到 2 个域名后列表返回 2 条', zList2.result?.length === 2);

  await fetch(`${BASE}/api/users/${zUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ zoneMode: 'list', zoneIds: [] }),
  });
  const zList0 = await (await fetch(`${BASE}/api/cf/${accB.id}/zones`, { headers: zH })).json();
  check('域名列表清空 ⇒ 一个都看不到（fail-closed）', zList0.result?.length === 0);
  const ov0 = await (await fetch(`${BASE}/api/overview`, { headers: zH })).json();
  check('总览的域名数随之归零', ov0.accounts?.[0]?.zonesCount === 0);

  await fetch(`${BASE}/api/users/${zUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ zoneMode: 'all' }),
  });
  const zListAll = await (await fetch(`${BASE}/api/cf/${accB.id}/zones`, { headers: zH })).json();
  check('改回「全部域名」后恢复 3 条', zListAll.result?.length === 3);

  await fetch(`${BASE}/api/users/${zUser.id}`, { method: 'DELETE', headers: authH });
  await fetch(`${BASE}/api/accounts/${accB.id}`, { method: 'DELETE', headers: authH });

  Object.assign(S, { Z1, certEval, certRule, created, hook, hookUrl, mkRule, storeMod });
}
