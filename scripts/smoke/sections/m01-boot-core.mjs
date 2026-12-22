// scripts/smoke/sections/m01-boot-core.mjs — 启动/认证/账户/代理/分析/Workers/缓存规则/页面规则/DNS 解析/改密与登出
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
  } = S;
  let token; // 只在登录段内部使用（authH 才跨段共享）

  console.log('\n== 1. 启动与静态资源 ==');
  check('服务就绪', await waitReady());
  const health = await (await fetch(`${BASE}/api/health`)).json();
  check('健康检查含数据目录可写探测', health.ok === true && health.dataDir === true);

  // liveness 必须是"只读 + 毫秒级"：曾经它每次探活都写一个探针文件，在带实时扫描/慢盘的宿主机上
  // 单次 2.5s、偶发 503，而 Docker HEALTHCHECK 超时是 5s —— 容器会被周期性判成不健康并重启。
  {
    // 服务启动时会**故意**留一个 .ready-probe（"只覆盖写、不删除"——删除在某些环境会误判不可写）。
    // 它是异步写的，可能落在下面这行基线快照之后，于是被误算成"liveness 新增的文件"。
    // 这里先等它落定（最多 2s），基线才稳定；断言本身仍然要求 health 不再新增任何文件。
    for (let i = 0; i < 40 && !fs.existsSync(path.join(DATA, '.ready-probe')); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const filesBefore = new Set(fs.readdirSync(DATA));
    const lat = [];
    let allOk = true;
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const r = await fetch(`${BASE}/api/health`);
      lat.push(performance.now() - t0);
      if (!r.ok) allOk = false;
    }
    lat.sort((a, b) => a - b);
    const added = fs.readdirSync(DATA).filter((f) => !filesBefore.has(f));
    check('liveness 连探 30 次全部 200', allOk);
    check('liveness 不落盘（数据目录无新增文件）', added.length === 0, added.join(','));
    check('liveness 是毫秒级（写盘回归防线）',
      lat[Math.floor(lat.length / 2)] < 100 && lat[lat.length - 1] < 1000,
      `p50=${lat[Math.floor(lat.length / 2)].toFixed(1)}ms max=${lat[lat.length - 1].toFixed(1)}ms`);
  }

  {
    const rr = await fetch(`${BASE}/api/ready`);
    const rb = await rr.json();
    check('readiness 正常时返回 200', rr.status === 200 && rb.ok === true, String(rr.status));
    check('readiness 报告数据目录可写', rb.dataDir && rb.dataDir.writable === true, JSON.stringify(rb.dataDir));
    // F6 改了这条既有断言的预期：deep=1 现在只对已鉴权管理员生效（匿名请求会驱动落盘，
    // 等于给了一个无鉴权的磁盘写入口）。管理员路径的探测在拿到令牌后验证（见 == 2 == 之后）。
    const d = await (await fetch(`${BASE}/api/ready?deep=1`)).json();
    check('匿名 readiness?deep=1 只读缓存、不触发落盘探测（F6）',
      d.ok === true && d.dataDir.mode === 'cached', JSON.stringify(d.dataDir));
  }

  const home = await fetch(`${BASE}/`);
  const csp = home.headers.get('content-security-policy') || '';
  check('首页返回 HTML', home.status === 200 && (home.headers.get('content-type') || '').includes('text/html'));
  check('安全响应头: CSP 含 frame-ancestors none', csp.includes("frame-ancestors 'none'"));
  check('安全响应头: X-Frame-Options=DENY', home.headers.get('x-frame-options') === 'DENY');

  const asset = await fetch(`${BASE}/app.js?v=2`);
  check('带版本参数的静态资源可访问', asset.status === 200);
  const missing = await fetch(`${BASE}/nope.css`);
  check('缺失静态资源返回 404（不回退 index.html）', missing.status === 404);


  console.log('\n== 2. 认证 ==');
  check('未登录访问受保护端点 → 401', (await fetch(`${BASE}/api/accounts`)).status === 401);
  check('错误密码 → 401', (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: 'wrong-pass' }),
  })).status === 401);
  check('非法 JSON 请求体 → 400', (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: '{not json', headers: { 'Content-Type': 'application/json' },
  })).status === 400);

  const loginRes = await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
  });
  const loginBody = await loginRes.json();
  token = loginBody.token;
  check('正确凭据登录成功', loginRes.status === 200 && typeof token === 'string');
  const authH = { Authorization: `Bearer ${token}` };
  check('篡改令牌 → 401', (await fetch(`${BASE}/api/me`, {
    headers: { Authorization: `Bearer ${token.slice(0, -3)}abc` },
  })).status === 401);
  const me = await (await fetch(`${BASE}/api/me`, { headers: authH })).json();
  check('/api/me 返回用户名', me.user === 'tester');
  {
    const pkgVersion = require('../package.json').version;
    check('登录响应下发应用版本（来自 package.json）', loginBody.version === pkgVersion);
    check('/api/me 下发应用版本（页脚/设置页据此渲染，不再写死）', me.version === pkgVersion);
  }

  // F6：deep=1 的管理员路径仍要做真实落盘探测（否则等于把排障能力也一起关掉）
  {
    const d = await (await fetch(`${BASE}/api/ready?deep=1`, { headers: authH })).json();
    check('管理员 readiness?deep=1 走真实落盘探测', d.ok === true && d.dataDir.mode === 'probe', JSON.stringify(d.dataDir));
    // 探测点是固定文件、覆盖写：既不残留一堆临时文件，也不会越写越大
    const probe = path.join(DATA, '.ready-probe');
    const s1 = fs.existsSync(probe) ? fs.statSync(probe).size : -1;
    for (let i = 0; i < 3; i++) await fetch(`${BASE}/api/ready?deep=1`, { headers: authH });
    const s2 = fs.existsSync(probe) ? fs.statSync(probe).size : -1;
    check('落盘探测的探测点存在且很小', s1 >= 0 && s1 < 64, `size=${s1}`);
    check('反复探测不会让探测文件变大（是覆盖写而非追加）', s2 === s1, `${s1} → ${s2}`);
  }


  console.log('\n== 3. 账户模型（P0 修复：cfAccountId） ==');
  const addRes = await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ name: '主账户', token: 'valid-token-abcdefghijklmnop' }),
  });
  const addBody = await addRes.json();
  check('添加账户成功', addRes.status === 200 && !!addBody.account?.id);
  check('自动解析出 Cloudflare Account ID', addBody.account?.cfAccountId === ACCOUNT_ID,
    `实际: ${addBody.account?.cfAccountId}`);
  check('Token 在线验证通过', addBody.verified === true);
  check('记录 Token 所属邮箱', addBody.account?.email === 'tester@example.com');

  const accId = addBody.account.id;
  const rawDisk = fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8');
  check('Token 密文落盘（文件中无明文）', !rawDisk.includes('valid-token-abcdefghijklmnop'));
  check('数据文件权限为 0600', process.platform === 'win32' ||
    (fs.statSync(path.join(DATA, 'accounts.json')).mode & 0o777) === 0o600);

  const list = await (await fetch(`${BASE}/api/accounts`, { headers: authH })).json();
  check('账户列表不返回 Token', !('token' in list.accounts[0]));

  check('不支持的账户方法 → 405', (await fetch(`${BASE}/api/accounts/${accId}`, {
    method: 'POST', headers: authH, body: '{}',
  })).status === 405);


  console.log('\n== 4. 通用代理（透传正确性） ==');
  const zones = await (await fetch(`${BASE}/api/cf/${accId}/zones?per_page=50&page=1`, { headers: authH })).json();
  check('Zones 查询成功', zones.success === true && zones.result.length === 1);
  const lastZones = seen.filter((s) => s.path === '/client/v4/zones').pop();
  check('查询参数原样透传到上游', lastZones?.query.per_page === '50' && lastZones?.query.page === '1',
    JSON.stringify(lastZones?.query));

  const scripts = await fetch(`${BASE}/api/cf/${accId}/accounts/${ACCOUNT_ID}/workers/scripts`, { headers: authH });
  check('账户级路径使用真实 account_id 可达', scripts.status === 200 &&
    (await scripts.clone().json()).success === true);

  const content = await fetch(`${BASE}/api/cf/${accId}/accounts/${ACCOUNT_ID}/workers/scripts/demo/content`,
    { headers: { ...authH, Accept: 'application/javascript' } });
  const contentText = await content.text();
  check('Worker 源码按原文返回（未被 JSON 改写）', contentText.startsWith('export default'));
  check('Accept 头透传到上游', seen.some((s) => s.headers.accept === 'application/javascript'));

  const bin = await fetch(`${BASE}/api/cf/${accId}/binary`, { headers: authH });
  const binBuf = Buffer.from(await bin.arrayBuffer());
  check('二进制响应逐字节一致（无 utf8 损坏）', binBuf.equals(PNG), `长度 ${binBuf.length}`);
  check('二进制 Content-Type 保留', (bin.headers.get('content-type') || '').includes('image/png'));

  const forbidden = await fetch(`${BASE}/api/cf/${accId}/forbidden`, { headers: authH });
  const forbiddenBody = await forbidden.json();
  check('上游错误状态透传（403）', forbidden.status === 403);
  check('上游错误体保留 CF 错误码', forbiddenBody.errors?.[0]?.code === 10000);
  check('标记 X-Upstream 头（前端据此不误判登出）', forbidden.headers.get('x-upstream') === 'cloudflare');

  check('令牌管理端点默认拦截', (await fetch(`${BASE}/api/cf/${accId}/user/tokens`, { headers: authH })).status === 403);
  check('路径穿越被拒绝', (await fetch(`${BASE}/api/cf/${accId}/../../evil`, { headers: authH })).status !== 500);


  console.log('\n== 5. Zone 流量分析（GraphQL） ==');
  const anRes = await fetch(`${BASE}/api/analytics/${accId}`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ zoneTag: 'b'.repeat(32), days: 7 }),
  });
  const anBody = await anRes.json();
  check('分析查询成功', anRes.status === 200 && (anBody.groups || []).length === 2);
  check('返回统计周期', anBody.period?.days === 7);
  const gql = seen.filter((s) => s.method === 'GRAPHQL').pop();
  check('GraphQL 查询包含 zoneTag 字面量', (gql?.queryText || '').includes('b'.repeat(32)));
  check('非法 zoneTag → 400', (await fetch(`${BASE}/api/analytics/${accId}`, {
    method: 'POST', headers: authH, body: JSON.stringify({ zoneTag: 'not-a-zone' }),
  })).status === 400);
  check('未登录访问分析 → 401', (await fetch(`${BASE}/api/analytics/${accId}`, {
    method: 'POST', body: JSON.stringify({ zoneTag: 'b'.repeat(32) }),
  })).status === 401);


  console.log('\n== 6. Worker 变量/密钥与多账户总览 ==');
  const W = `${BASE}/api/cf/${accId}/accounts/${ACCOUNT_ID}/workers/scripts/demo`;

  const settingsRes = await fetch(`${W}/settings`, { headers: authH });
  const settingsBody = await settingsRes.json();
  check('读取 Worker 运行配置', settingsRes.status === 200 && (settingsBody.result?.bindings || []).length === 2);

  const putSettings = await fetch(`${W}/settings`, {
    method: 'PUT', headers: authH,
    body: JSON.stringify({
      bindings: [
        { name: 'KV', type: 'kv_namespace', namespace_id: 'ns1' },
        { name: 'API_BASE', type: 'plain_text', text: 'https://new.example.com' },
      ],
    }),
  });
  const seenPut = seen.filter((s) => s.method === 'PUT-SETTINGS').pop();
  check('保存变量成功', putSettings.status === 200);
  check('提交完整 bindings（资源绑定未丢失）', seenPut?.body?.bindings?.length === 2);
  check('明文变量值已更新',
    seenPut?.body?.bindings?.[1]?.text === 'https://new.example.com' &&
    seenPut?.body?.bindings?.[0]?.type === 'kv_namespace');

  const secretsRes = await fetch(`${W}/secrets`, { headers: authH });
  check('读取 Secret 名称列表', (await secretsRes.json()).result?.[0]?.name === 'API_KEY');

  const addSecret = await fetch(`${W}/secrets`, {
    method: 'PUT', headers: authH,
    body: JSON.stringify({ name: 'TOKEN', text: 's3cret', type: 'secret_text' }),
  });
  check('新增 Secret', addSecret.status === 200 &&
    seen.filter((s) => s.method === 'PUT-SECRET').pop()?.body?.name === 'TOKEN');

  const delSecret = await fetch(`${W}/secrets/API_KEY`, { method: 'DELETE', headers: authH });
  check('删除 Secret', delSecret.status === 200 &&
    seen.some((s) => s.method === 'DELETE-SECRET'));

  const overview = await fetch(`${BASE}/api/overview`, { headers: authH });
  const ovBody = await overview.json();
  check('多账户总览返回聚合数据', overview.status === 200 && ovBody.accounts?.length === 1);
  check('总览包含域名数量与激活数',
    ovBody.accounts[0].zonesCount === 1 && ovBody.accounts[0].activeCount === 1);
  check('总览不泄露 Token 字段', !('token' in (ovBody.accounts[0] || {})));

  const ovT = await fetch(`${BASE}/api/overview?traffic=1&days=7`, { headers: authH });
  const ovTBody = await ovT.json();
  const tr = ovTBody.accounts[0].traffic;
  check('总览包含跨账户流量汇总', !!tr && tr.requests === 3000 && tr.bytes === 3145728);
  check('缓存命中率计算正确', tr.hitRate === 66.7, `实际 ${tr?.hitRate}`);
  check('覆盖域名计数与 Top 排序',
    tr.covered === 1 && tr.total === 1 && tr.top[0].name === 'example.com' && tr.top[0].requests === 3000);

  const gqlBefore = seen.filter((s) => s.method === 'GRAPHQL').length;
  await fetch(`${BASE}/api/overview?traffic=1&days=7`, { headers: authH });
  check('5 分钟内重复请求命中缓存（不再打 GraphQL）',
    seen.filter((s) => s.method === 'GRAPHQL').length === gqlBefore);

  const ovClamp = await (await fetch(`${BASE}/api/overview?traffic=1&days=999`, { headers: authH })).json();
  check('days 参数被限制在 30 天以内', ovClamp.accounts[0].traffic.days === 30);


  console.log('\n== 7. 缓存规则（Cache Rules） ==');
  const ZID = 'c'.repeat(32); // 必须是合法十六进制，桩与后端都会校验
  const crGet = await fetch(`${BASE}/api/cf/${accId}/zones/${ZID}/rulesets/phases/http_request_cache_settings/entrypoint`,
    { headers: authH });
  const crBody = await crGet.json();
  check('读取缓存规则集', crGet.status === 200 && crBody.result?.rules?.length === 1);

  const crAdd = await fetch(`${BASE}/api/cf/${accId}/zones/${ZID}/rulesets/rs-cache/rules`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      action: 'set_cache_settings',
      action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 86400 } },
      expression: 'http.request.uri.path contains "/assets/"',
      description: '资源长缓存',
      enabled: true,
    }),
  });
  const crSeen = seen.filter((s) => s.method === 'CACHE-RULE-POST').pop();
  check('新增缓存规则成功', crAdd.status === 200);
  check('规则动作为 set_cache_settings', crSeen?.body?.action === 'set_cache_settings');
  check('Edge TTL 参数正确传递',
    crSeen?.body?.action_parameters?.edge_ttl?.default === 86400 &&
    crSeen?.body?.action_parameters?.edge_ttl?.mode === 'override_origin');

  const crToggle = await fetch(`${BASE}/api/cf/${accId}/zones/${ZID}/rulesets/rs-cache/rules/cr1`, {
    method: 'PATCH', headers: authH, body: JSON.stringify({ enabled: false }),
  });
  check('停用/启用缓存规则', crToggle.status === 200 &&
    seen.filter((s) => s.method === 'CACHE-RULE-PATCH').pop()?.body?.enabled === false);

  const crDel = await fetch(`${BASE}/api/cf/${accId}/zones/${ZID}/rulesets/rs-cache/rules/cr1`, {
    method: 'DELETE', headers: authH,
  });
  check('删除缓存规则', crDel.status === 200 && seen.some((s) => s.method === 'CACHE-RULE-DELETE'));


  console.log('\n== 7B. 页面规则（Page Rules 兼容层） ==');
  const prBase = `${BASE}/api/cf/${accId}/zones/${ZID}/pagerules`;
  const prList = await fetch(prBase, { headers: authH });
  const prListBody = await prList.json();
  check('读取页面规则列表', prList.status === 200 && prListBody.result?.length === 1);
  check('列表包含 URL 匹配与动作',
    prListBody.result[0].targets[0].constraint.value === '*example.com/blog/*' &&
    prListBody.result[0].actions[0].value === 'bypass');

  const prAdd = await fetch(prBase, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      targets: [{ target: 'url', constraint: { operator: 'matches', value: '*example.com/old/*' } }],
      actions: [{ id: 'forwarding_url', value: { url: 'https://example.com/new/$1', status_code: 301 } }],
      status: 'active', priority: 1,
    }),
  });
  const prSeen = seen.filter((s) => s.method === 'PAGE-RULE-POST').pop();
  check('新增页面规则成功', prAdd.status === 200);
  check('targets 使用 matches 算子且保留通配符',
    prSeen?.body?.targets?.[0]?.constraint?.operator === 'matches' &&
    prSeen?.body?.targets?.[0]?.constraint?.value === '*example.com/old/*');
  check('转发动作含目标 URL 与 301 状态码',
    prSeen?.body?.actions?.[0]?.id === 'forwarding_url' &&
    prSeen?.body?.actions?.[0]?.value?.status_code === 301 &&
    prSeen?.body?.actions?.[0]?.value?.url === 'https://example.com/new/$1');

  const prToggle = await fetch(`${prBase}/pr1`, {
    method: 'PATCH', headers: authH, body: JSON.stringify({ status: 'disabled' }),
  });
  check('停用页面规则', prToggle.status === 200 &&
    seen.filter((s) => s.method === 'PAGE-RULE-PATCH').pop()?.body?.status === 'disabled');

  const prDel = await fetch(`${prBase}/pr1`, { method: 'DELETE', headers: authH });
  check('删除页面规则', prDel.status === 200 && seen.some((s) => s.method === 'PAGE-RULE-DELETE'));


  console.log('\n== 8. DNS 导入导出解析 ==');  const bindText = 'www 300 IN A 1.2.3.4\n@ 300 IN MX 10 mail.example.com.\nmail IN TXT "v=spf1 -all"';
  const pb = DNSTools.parseBind(bindText, 'example.com');
  check('BIND 解析出 3 条记录', pb.records.length === 3, JSON.stringify(pb.errors));
  check('相对名称补全为 FQDN / @ 归一为域名',
    pb.records[0].name === 'www.example.com' && pb.records[1].name === 'example.com');
  check('MX 优先级拆分为独立字段',
    pb.records[1].priority === 10 && pb.records[1].content === 'mail.example.com.');
  check('TXT 去引号保留内容', pb.records[2].content === 'v=spf1 -all');
  const rt = DNSTools.parseBind(DNSTools.toBind(pb.records, 'example.com'), 'example.com');
  check('BIND 导出后可原样解析（往返一致）',
    rt.records.length === 3 && rt.records[2].content === 'v=spf1 -all' && rt.records[1].priority === 10);

  const csvText = 'type,name,content,ttl,proxied,priority\nA,www,1.1.1.1,300,true,\nMX,@,mail.example.com,1,false,10';
  const pc = DNSTools.parseCsv(csvText, 'example.com');
  check('CSV 解析（含代理标记与优先级）',
    pc.records.length === 2 && pc.records[0].proxied === true && pc.records[1].priority === 10);
  check('CSV 导出含标准表头', DNSTools.toCsv(pc.records).startsWith('type,name,content'));
  const pcBlankName = DNSTools.parseCsv('type,name,content\nA,,1.2.3.4\nA,  ,1.2.3.5\n', 'example.com');
  check('CSV 空名称行被拒绝（不会静默当作根域名 @）',
    pcBlankName.records.length === 0 && pcBlankName.errors.length === 2
    && pcBlankName.errors.every((e) => /名称/.test(e)), JSON.stringify(pcBlankName));
  const pcAtName = DNSTools.parseCsv('type,name,content\nA,@,1.2.3.4\n', 'example.com');
  check('CSV 显式 @ 仍映射为根域名',
    pcAtName.records.length === 1 && pcAtName.records[0].name === 'example.com' && pcAtName.errors.length === 0,
    JSON.stringify(pcAtName));
  // N20：BIND 注释剥离必须引号感知——TXT 引号内的 ; 与 // 是内容（如 SPF 多段），不能当注释截断
  const pbQuote = DNSTools.parseBind([
    'a IN TXT "v=spf1 ~all; -all ; still"',
    'b IN TXT "foo//bar"',
    'c IN TXT "say \\"hi;there\\""',
    'd 300 IN A 1.2.3.4  ; trailing comment',
    'e 300 IN TXT "ok" // tail comment',
  ].join('\n'), 'example.com');
  check('BIND TXT 引号内的 ; 与 // 不被当注释剥离',
    pbQuote.records.length === 5
    && pbQuote.records[0].content === 'v=spf1 ~all; -all ; still'
    && pbQuote.records[1].content === 'foo//bar'
    && pbQuote.records[2].content === 'say "hi;there"',
    JSON.stringify(pbQuote.records.slice(0, 3)));
  check('BIND 引号外的行尾注释（; 与 //）仍按旧行为剥离',
    pbQuote.records[3].content === '1.2.3.4' && pbQuote.records[3].name === 'd.example.com'
    && pbQuote.records[4].content === 'ok',
    JSON.stringify(pbQuote.records.slice(3)));
  check('未知记录类型被拒绝并报错',
    DNSTools.parseBind('x IN FOO bar', 'example.com').errors.length === 1);


  console.log('\n== 9. 会话吊销与密码策略 ==');
  check('弱密码被拒绝', (await fetch(`${BASE}/api/password`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ oldPassword: 'str0ng-pass-9', newPassword: '123456' }),
  })).status === 400);

  const pwRes = await fetch(`${BASE}/api/password`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ oldPassword: 'str0ng-pass-9', newPassword: 'N3w-strong-pass' }),
  });
  const pwBody = await pwRes.json();
  check('合规密码修改成功并返回新令牌', pwRes.status === 200 && typeof pwBody.token === 'string');
  check('旧会话立即失效（sessionVersion 递增）', (await fetch(`${BASE}/api/me`, { headers: authH })).status === 401);
  check('新令牌可用', (await fetch(`${BASE}/api/me`, {
    headers: { Authorization: `Bearer ${pwBody.token}` },
  })).status === 200);


  console.log('\n== 10. 审计日志与登出 ==');
  const audit = await (await fetch(`${BASE}/api/audit?limit=50`, {
    headers: { Authorization: `Bearer ${pwBody.token}` },
  })).json();
  const actions = (audit.entries || []).map((e) => e.action);
  check('记录了登录/账户添加/改密操作',
    actions.includes('login') && actions.includes('account-add') && actions.includes('password-change'),
    actions.join(','));

  const logoutRes = await fetch(`${BASE}/api/logout`, {
    method: 'POST', headers: { Authorization: `Bearer ${pwBody.token}` },
  });
  check('登出成功', logoutRes.status === 200);
  check('登出后令牌失效', (await fetch(`${BASE}/api/me`, {
    headers: { Authorization: `Bearer ${pwBody.token}` },
  })).status === 401);

  Object.assign(S, { ZID, accId, actions, addBody, audit, authH, bin, content, health, list, me, missing, zones });
}
