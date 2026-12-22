// scripts/smoke/sections/m04-rotation-wildcard.mjs — 告警历史、日志轮转、通配授权 *.example.com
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
    R2A, Z1, ZID, accId, actions, addBody, audit, authH, bin, certEval, certRule, content, created, health, hook, hookUrl, list, me, missing, mkRule, storeMod, zones,
  } = S;

  console.log('\n== 16. 告警历史时间线 ==');
  const hist0 = await (await fetch(`${BASE}/api/alerts/history`, { headers: authH })).json();
  check('告警历史有记录（命中与投递失败都留痕）',
    hist0.matched >= 2 && Array.isArray(hist0.entries), `matched=${hist0.matched}`);
  const hFirst = hist0.entries[0] || {};
  check('历史条目含规则名/类型/命中数/域名',
    !!hFirst.ruleName && hFirst.type === 'cert_expiry'
      && typeof hFirst.count === 'number' && Array.isArray(hFirst.zones),
    JSON.stringify(hFirst).slice(0, 120));
  check('历史按新→旧排列',
    hist0.entries.length < 2 || hist0.entries[0].ts >= hist0.entries[1].ts);
  check('历史状态分布含「已推送」与「投递失败」',
    hist0.facets.statuses.some((s) => s.name === 'ok')
      && hist0.facets.statuses.some((s) => s.name === 'delivery-failed'));
  check('历史元信息带分片数与时间窗',
    hist0.shards >= 1 && !!hist0.window.from && !!hist0.window.to);
  check('域名在历史里已去重', (() => {
    const z = hist0.entries.find((e) => Array.isArray(e.zones) && e.zones.length)?.zones || [];
    return new Set(z).size === z.length;
  })());

  // 未命中的轮次不进历史：否则每 10 分钟 × 30 个域名会把时间线冲成噪声
  const quietRule = (await (await mkRule({
    name: '不会命中', type: 'cert_expiry', threshold: 1, webhookUrl: hookUrl,
  })).json()).rule;
  const quietEval = (await (await fetch(`${BASE}/api/alerts/${quietRule.id}/test`, {
    method: 'POST', headers: authH,
  })).json()).evaluated?.[0] || {};
  const hist1 = await (await fetch(`${BASE}/api/alerts/history`, { headers: authH })).json();
  check('未命中的轮次不写入历史（阈值 1 天 ⇒ no-items）',
    quietEval.status === 'no-items' && hist1.matched === hist0.matched,
    `${quietEval.status} / ${hist1.matched} vs ${hist0.matched}`);

  const byRule = await (await fetch(`${BASE}/api/alerts/history?ruleId=${certRule.id}`, { headers: authH })).json();
  check('按规则过滤历史',
    byRule.matched >= 1 && byRule.entries.every((e) => e.ruleId === certRule.id));
  const byStatus = await (await fetch(`${BASE}/api/alerts/history?status=delivery-failed`, { headers: authH })).json();
  check('按状态过滤历史',
    byStatus.matched >= 1 && byStatus.entries.every((e) => e.status === 'delivery-failed'));
  const histCapped = await (await fetch(`${BASE}/api/alerts/history?limit=9999`, { headers: authH })).json();
  check('历史的 limit 被收紧到 500', histCapped.limit === 500);

  const hCsvRes = await fetch(`${BASE}/api/alerts/history/export`, { headers: authH });
  const hCsvBytes = Buffer.from(await hCsvRes.clone().arrayBuffer());
  const hCsvText = hCsvBytes.toString('utf8');
  check('历史导出：附件头与状态码',
    hCsvRes.status === 200
      && /attachment; filename="alert-history-/.test(hCsvRes.headers.get('content-disposition') || ''));
  check('历史导出：以 UTF-8 BOM 开头（Excel 不乱码）',
    hCsvBytes[0] === 0xEF && hCsvBytes[1] === 0xBB && hCsvBytes[2] === 0xBF);
  const hCsvLines = hCsvText.replace(/^\uFEFF/, '').trim().split('\r\n');
  check('历史导出：表头与行数匹配（时间列标注 UTC）',
    hCsvLines[0].startsWith('ts_utc,ruleName,type,status,count,threshold,zones'),
    hCsvLines[0]);
  check('历史导出行数 = 匹配数 + 表头', hCsvLines.length === hist1.matched + 1,
    `${hCsvLines.length} vs ${hist1.matched + 1}`);

  // 只读账户不能看历史（里面有 Webhook 主机与业务域名）
  const hvUser = (await (await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'histviewer', password: 'Hq7-quiet-harbor', role: 'viewer', all: true }),
  })).json()).user;
  await settlePassword(BASE, authH, 'histviewer', 'Hq7-quiet-harbor');
  const hvTok = (await (await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'histviewer', password: 'Hq7-quiet-harbor' }),
  })).json()).token;
  check('只读账户读告警历史 → 403',
    (await fetch(`${BASE}/api/alerts/history`, { headers: { Authorization: `Bearer ${hvTok}` } })).status === 403);
  check('只读账户导出告警历史 → 403',
    (await fetch(`${BASE}/api/alerts/history/export`, { headers: { Authorization: `Bearer ${hvTok}` } })).status === 403);
  await fetch(`${BASE}/api/users/${hvUser.id}`, { method: 'DELETE', headers: authH });

  // 规则被删掉后历史仍在：这正是留痕的意义
  await fetch(`${BASE}/api/alerts/${quietRule.id}`, { method: 'DELETE', headers: authH });
  const histAfterDel = await (await fetch(`${BASE}/api/alerts/history`, { headers: authH })).json();
  check('删除规则不影响已有历史', histAfterDel.matched === hist1.matched);


  console.log('\n== 17. 日志轮转（审计 / 告警历史） ==');
  const rotData = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-rot-'));
  const rotPort = PORT + 7;
  const rotBase = `http://127.0.0.1:${rotPort}`;
  const rotSrv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...ENV,
      PORT: String(rotPort),
      DATA_DIR: rotData,
      AUDIT_MAX_MB: '0.003', // ≈3 KB：几十次写操作就能触发多次轮转
      AUDIT_KEEP: '2',
      ALERT_HISTORY_MAX_MB: '0.001',
      ALERT_HISTORY_KEEP: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  extraServers.push(rotSrv); // 中途抛异常也要收尸，否则端口会漏给下一次运行
  const rotReady = await (async () => {
    const t0 = Date.now();
    // 30s：整条套件里同时活着十几个实例，机器忙时 12s 不够（曾偶发红在这一条）
    while (Date.now() - t0 < 30000) {
      try { if ((await fetch(`${rotBase}/api/health`)).ok) return true; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  })();
  check('轮转实例就绪', rotReady);

  if (rotReady) {
    const rotTok = (await (await fetch(`${rotBase}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    })).json()).token;
    const rotH = { 'Content-Type': 'application/json', Authorization: `Bearer ${rotTok}` };
    const rotRule = (await (await fetch(`${rotBase}/api/alerts`, {
      method: 'POST', headers: rotH,
      body: JSON.stringify({
        name: '轮转用的规则', type: 'cert_expiry', threshold: 90,
        cooldownMs: 60000, webhookUrl: hookUrl,
      }),
    })).json()).rule;

    // 120 次改规则 ⇒ 120 条 alert-update 审计（每条 ~110 B），跨过 3 KB 阈值多次
    for (let i = 0; i < 120; i++) {
      await fetch(`${rotBase}/api/alerts/${rotRule.id}`, {
        method: 'PUT', headers: rotH, body: JSON.stringify({ enabled: i % 2 === 0 }),
      });
    }
    const rotFiles = fs.readdirSync(rotData);
    check('审计已轮转出分片', rotFiles.includes('audit.1.jsonl') && rotFiles.includes('audit.2.jsonl'),
      rotFiles.filter((f) => f.startsWith('audit')).join(','));
    check('保留份数受 AUDIT_KEEP 限制（不产生 audit.3）', !rotFiles.includes('audit.3.jsonl'));

    const rotAudit = await (await fetch(`${rotBase}/api/audit?action=alert-update&limit=500`, { headers: rotH })).json();
    check('跨分片检索：审计分片数为 3', rotAudit.shards === 3, `shards=${rotAudit.shards}`);
    check('跨分片检索能查到轮转前的旧记录', rotAudit.matched > 0);
    check('超出保留份数的旧记录已被淘汰（可见数 < 写入数）',
      rotAudit.matched < 120, `matched=${rotAudit.matched}`);

    // 告警历史轮转：阈值 1 KB、保留 1 份 ⇒ 最多 2 个文件
    for (let i = 0; i < 12; i++) {
      await fetch(`${rotBase}/api/alerts/${rotRule.id}/test`, { method: 'POST', headers: rotH });
    }
    const histFiles = fs.readdirSync(rotData).filter((f) => f.startsWith('alert-runs'));
    check('告警历史已轮转出分片', histFiles.includes('alert-runs.1.jsonl'), histFiles.join(','));
    check('告警历史保留份数受 ALERT_HISTORY_KEEP 限制',
      !histFiles.includes('alert-runs.2.jsonl'), histFiles.join(','));
    const rotHist = await (await fetch(`${rotBase}/api/alerts/history?limit=500`, { headers: rotH })).json();
    check('告警历史跨分片检索，且旧记录已被淘汰',
      rotHist.matched > 0 && rotHist.matched < 12, `matched=${rotHist.matched} shards=${rotHist.shards}`);
    check('告警历史分片数为 2', rotHist.shards === 2, `shards=${rotHist.shards}`);
  }
  rotSrv.kill();


  console.log('\n== 18. 域名通配授权（*.example.com） ==');
  // 先验纯函数语义：通配只吃子域、不吃 apex，且非法模式必须被丢掉
  const mp = storeMod.matchZonePattern;
  check('通配：*.example.com 命中 a.example.com', mp(['*.example.com'], 'a.example.com') === true);
  check('通配：*.example.com 命中多级子域 a.b.example.com', mp(['*.example.com'], 'a.b.example.com') === true);
  check('通配：*.example.com 不命中 apex', mp(['*.example.com'], 'example.com') === false);
  check('通配：后缀必须带点（xxexample.com 不算）', mp(['*.example.com'], 'xxexample.com') === false);
  check('通配：精确模式只命中自身',
    mp(['example.com'], 'example.com') === true && mp(['example.com'], 'a.example.com') === false);
  check('通配：非法模式被丢弃',
    storeMod.normalizeZonePatterns(['*.*.com', '*', 'exa mple.com', '*.example.com'], 'list').join(',') === '*.example.com');
  check('通配：zoneMode=all 时不保留模式',
    storeMod.normalizeZonePatterns(['*.example.com'], 'all').length === 0);

  const accW = (await (await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ name: '通配凭据', token: 'zone-scope-token-abcdefghijklmnop' }),
  })).json()).account;
  const accApex = (await (await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ name: '主域凭据', token: 'apex-token-abcdefghijklmnop' }),
  })).json()).account;
  check('创建通配测试用的两个凭据', !!accW.id && !!accApex.id);

  const wUser = (await (await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      username: 'wilduser', password: 'Wq7-quiet-harbor', role: 'viewer', all: true,
      zoneMode: 'list', zoneIds: [], zonePatterns: ['*.example.com'],
    }),
  })).json()).user;
  check('创建通配授权用户（id 白名单为空、模式 1 条）',
    wUser?.scope.zoneMode === 'list' && wUser.scope.zoneIds.length === 0
      && wUser.scope.zonePatterns.join(',') === '*.example.com');
  check('id 白名单为空但模式非空 ⇒ 不是「零可见」（zoneAllowList 仍返回空 Set）',
    storeMod.zoneAllowList({ role: 'viewer', scope: { all: true, zoneMode: 'list', zoneIds: [] } }, accW.id).size === 0
      && storeMod.zonePatterns({ role: 'viewer', scope: { all: true, zoneMode: 'list', zonePatterns: ['*.example.com'] } }, accW.id).length === 1);
  await settlePassword(BASE, authH, 'wilduser', 'Wq7-quiet-harbor');

  const wTok = (await (await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'wilduser', password: 'Wq7-quiet-harbor' }),
  })).json()).token;
  const wH = { 'Content-Type': 'application/json', Authorization: `Bearer ${wTok}` };

  // 冷缓存：先不拉列表，直接按 zone id 访问子域——需要把 id 反查成域名才能判定
  const wCold = await fetch(`${BASE}/api/cf/${accW.id}/zones/${Z1}/dns_records`, { headers: wH });
  check('通配命中：冷缓存下按 zone id 访问子域放行', wCold.status === 200, `status=${wCold.status}`);

  const wList = await (await fetch(`${BASE}/api/cf/${accW.id}/zones`, { headers: wH })).json();
  check('通配：域名列表只返回命中的子域（3 个）', wList.result?.length === 3,
    JSON.stringify((wList.result || []).map((z) => z.name)));
  check('通配：列表分页信息被同步修正',
    wList.result_info?.total_count === 3 && wList.result_info?.total_pages === 1);

  const ZAPEX = '1'.repeat(32);
  const wApex = await (await fetch(`${BASE}/api/cf/${accApex.id}/zones`, { headers: wH })).json();
  check('通配：*.example.com 不覆盖 apex（主域凭据下 0 个域名）', wApex.result?.length === 0);
  check('通配：访问 apex 的 DNS → 403',
    (await fetch(`${BASE}/api/cf/${accApex.id}/zones/${ZAPEX}/dns_records`, { headers: wH })).status === 403);

  // 追加一条精确模式；同时塞一个非法模式，验证它被静默丢弃而不是整单失败
  await fetch(`${BASE}/api/users/${wUser.id}`, {
    method: 'PUT', headers: authH,
    body: JSON.stringify({ zonePatterns: ['*.example.com', 'example.com', '*.*.com'] }),
  });
  const wApex2 = await (await fetch(`${BASE}/api/cf/${accApex.id}/zones`, { headers: wH })).json();
  check('加一条精确模式后 apex 可见（1 个）', wApex2.result?.length === 1);
  check('精确模式放行 apex 的 DNS',
    (await fetch(`${BASE}/api/cf/${accApex.id}/zones/${ZAPEX}/dns_records`, { headers: wH })).status === 200);

  const wAfter = (await (await fetch(`${BASE}/api/users`, { headers: authH })).json())
    .users.find((u) => u.id === wUser.id);
  check('非法通配模式被服务端丢弃（只留 2 条）', wAfter.scope.zonePatterns.length === 2,
    JSON.stringify(wAfter.scope.zonePatterns));
  check('只改通配模式不会动凭据范围', wAfter.scope.all === true && wAfter.scope.zoneMode === 'list');

  // 清空模式 ⇒ 立刻回到 fail-closed（缓存里还有域名也不该放行）
  await fetch(`${BASE}/api/users/${wUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ zonePatterns: [] }),
  });
  const wEmpty = await (await fetch(`${BASE}/api/cf/${accW.id}/zones`, { headers: wH })).json();
  check('清空通配模式后零可见（fail-closed）', wEmpty.result?.length === 0);
  check('清空后按 id 访问 → 403（缓存不产生"残留授权"）',
    (await fetch(`${BASE}/api/cf/${accW.id}/zones/${Z1}/dns_records`, { headers: wH })).status === 403);
  check('管理员不受通配模式影响',
    (await (await fetch(`${BASE}/api/cf/${accW.id}/zones`, { headers: authH })).json()).result?.length === 3);

  // U16：未知 zoneId 的否定结果短缓存（同一 id 第二次不再触发上游反查）
  await fetch(`${BASE}/api/users/${wUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ zonePatterns: ['*.example.com'] }),
  });
  {
    const ghostId = 'deadbeef'.repeat(4);
    const ghostHits = () => seen.filter((s) => s.method === 'ZONE-GET' && s.path.endsWith(`/zones/${ghostId}`)).length;
    await new Promise((r) => setTimeout(r, 200));
    const g0 = ghostHits();
    const gr1 = await fetch(`${BASE}/api/cf/${accW.id}/zones/${ghostId}/dns_records`, { headers: wH });
    await new Promise((r) => setTimeout(r, 200));
    const g1 = ghostHits();
    const gr2 = await fetch(`${BASE}/api/cf/${accW.id}/zones/${ghostId}/dns_records`, { headers: wH });
    await new Promise((r) => setTimeout(r, 200));
    const g2 = ghostHits();
    check('未知 zoneId 被拒绝（fail-closed）', gr1.status === 403 && gr2.status === 403, `${gr1.status}/${gr2.status}`);
    check('未知 zoneId 的否定结果被缓存（第二次不重复上游反查）',
      g1 - g0 === 1 && g2 - g1 === 0, `${g0}/${g1}/${g2}`);
  }

  await fetch(`${BASE}/api/users/${wUser.id}`, { method: 'DELETE', headers: authH });
  await fetch(`${BASE}/api/accounts/${accW.id}`, { method: 'DELETE', headers: authH });
  await fetch(`${BASE}/api/accounts/${accApex.id}`, { method: 'DELETE', headers: authH });

  // U16：每凭据每分钟上游反查预算（独立实例 ZONE_LOOKUP_PER_MIN=2）——第三次直接拒绝且不打上游
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-zonelookup-'));
    const port = PORT + 62;
    extraServers.push(startServer({ PORT: String(port), DATA_DIR: dir, ZONE_LOOKUP_PER_MIN: '2' }));
    const lb = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(`${lb}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const lg = await (await fetch(`${lb}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
    })).json();
    const bH = { 'Content-Type': 'application/json', Authorization: `Bearer ${lg.token}` };
    const bAcc = (await (await fetch(`${lb}/api/accounts`, {
      method: 'POST', headers: bH,
      body: JSON.stringify({ name: '预算凭据', token: 'zone-budget-token-abcdefghijklm' }),
    })).json()).account;
    const bUser = (await (await fetch(`${lb}/api/users`, {
      method: 'POST', headers: bH,
      body: JSON.stringify({
        username: 'budgetuser', password: 'Bq7-quiet-harbor', role: 'viewer', all: true,
        zoneMode: 'list', zoneIds: [], zonePatterns: ['*.example.com'],
      }),
    })).json()).user;
    await settlePassword(lb, bH, 'budgetuser', 'Bq7-quiet-harbor');
    const bTok = (await (await fetch(`${lb}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'budgetuser', password: 'Bq7-quiet-harbor' }),
    })).json()).token;
    const bVH = { Authorization: `Bearer ${bTok}` };
    const gids = ['a1'.repeat(16), 'b2'.repeat(16), 'c3'.repeat(16)];
    const codes = [];
    for (const gid of gids) {
      const r = await fetch(`${lb}/api/cf/${bAcc.id}/zones/${gid}/dns_records`, { headers: bVH });
      codes.push(r.status);
    }
    await new Promise((r) => setTimeout(r, 200));
    const hits = seen.filter((s) => s.method === 'ZONE-GET'
      && gids.some((gid) => s.path.endsWith(`/zones/${gid}`))).length;
    check('zone 反查预算：前 2 次打上游，第 3 个未知 id 直接拒绝且不打上游',
      codes.every((c) => c === 403) && hits === 2, `codes=${codes.join(',')} hits=${hits}`);
    check('创建预算测试用户成功', !!bUser?.id && !!bAcc?.id);
  }

}
