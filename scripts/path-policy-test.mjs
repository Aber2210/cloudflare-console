// path-policy-test.mjs — server/path-policy.js 的纯函数单测（零依赖、无需浏览器/服务）
//
// 独立运行：node scripts/path-policy-test.mjs   （失败退出码 1）
// 也被 scripts/smoke.mjs 调用（runPolicyTests），因此 `npm test` 同样覆盖这些用例。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { writeAreaOf, blockedPath, checkProxyPath } = require('../server/path-policy.js');

const Z32 = 'a'.repeat(32);

/** 用例表：[名称, 实际值, 期望值]；错误分支比较 status + error 文案，成功分支比较 path */
export function policyCases() {
  const cases = [];
  const ok = (name, apiPath, expectPath) => {
    const r = checkProxyPath(apiPath);
    cases.push([`checkProxyPath 放行：${name}`, r.ok === true && r.path === expectPath,
      JSON.stringify({ got: r, want: expectPath })]);
  };
  const bad = (name, apiPath, expectError) => {
    const r = checkProxyPath(apiPath);
    cases.push([`checkProxyPath 拒绝：${name}`, r.ok === false && r.status === 400 && r.error === expectError,
      JSON.stringify({ got: r, want: expectError })]);
  };

  // ---- checkProxyPath：合法路径 ----
  ok('根路径', '/', '/');
  ok('普通端点', '/zones', '/zones');
  ok('带查询串的路径（由调用方传入的 pathname）', '/zones?x=1', '/zones?x=1');
  ok('KV 键值段里的 %2F 放行并解码', `/accounts/acc1/storage/kv/namespaces/ns1/values/a%2Fb`,
    '/accounts/acc1/storage/kv/namespaces/ns1/values/a/b');
  ok('Email 地址里的 %40 放行并解码', '/accounts/acc1/email/routing/addresses/a%40b.com',
    '/accounts/acc1/email/routing/addresses/a@b.com');
  ok('KV 键名含连续点（子串不是 .. 段）放行', '/accounts/acc1/storage/kv/namespaces/ns1/values/config..bak',
    '/accounts/acc1/storage/kv/namespaces/ns1/values/config..bak');
  ok('KV 键名以 .. 结尾（非 .. 段）放行', '/accounts/acc1/storage/kv/namespaces/ns1/values/a..',
    '/accounts/acc1/storage/kv/namespaces/ns1/values/a..');

  // ---- checkProxyPath：连续斜杠（双斜杠拒绝）----
  bad('连续斜杠 //user/tokens', '//user/tokens', '路径不能包含连续的斜杠');
  bad('中间连续斜杠', '/zones//x', '路径不能包含连续的斜杠');
  bad('编码 %2F 连续展开仍被结构编码检查拦住', '/user%2F%2Ftokens', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');

  // ---- checkProxyPath：编码结构（路径段安全 / R2-4）----
  bad('%2E 编码的点（任意位置）', '/zones%2Ehtml', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('%2e 小写变体', '/a%2eb', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('%5C 编码的反斜杠', '/a%5Cb', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('%5c 小写变体', '/a%5cb', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('%2F 不在 KV 值段', '/user%2Ftokens', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('KV 值段里 %2F 解码后含 .. 段', '/accounts/acc1/storage/kv/namespaces/ns1/values/a%2F..%2Fb',
    '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('解码后出现控制字符', '/zones%00x', '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径');
  bad('非法百分号编码', '/zones%ZZ', '路径编码非法');
  bad('%25 二次解码入口任意位置都拒绝', '/zones/a%25b',
    '该路径包含无法安全转义的编码（常见于键名中的 %）。请用 wrangler 操作该键，或改用不含 % 的键名');

  // ---- checkProxyPath：点段 / 反斜杠 / 控制字符（未编码路径）----
  bad('明文 .. 段', '/zones/../user/tokens', '非法路径');
  bad('明文 . 段', '/zones/./x', '非法路径');
  bad('明文反斜杠', '/zones\\x', '非法路径');
  bad('明文控制字符', '/zones\x01x', '非法路径');
  bad('明文 DEL', '/zones\x7fx', '非法路径');

  // ---- writeAreaOf：写区域映射 ----
  const areas = [
    ['dns：dns_records', `/cf/acc1/zones/${Z32}/dns_records`, 'dns'],
    ['dns：dns_records/batch', `/cf/acc1/zones/${Z32}/dns_records/batch`, 'dns'],
    ['cache：purge_cache', `/cf/acc1/zones/${Z32}/purge_cache`, 'cache'],
    ['cache：cache_rules', `/cf/acc1/zones/${Z32}/cache_rules`, 'cache'],
    ['cache：page_rules', `/cf/acc1/zones/${Z32}/page_rules`, 'cache'],
    ['workers：账户级', `/cf/acc1/accounts/${Z32}/workers/scripts`, 'workers'],
    ['workers：域名级路由', `/cf/acc1/zones/${Z32}/workers/routes`, 'workers'],
    ['workers：回滚', '/workers/acc1/demo-worker/rollback', 'workers'],
    ['kv：账户级', `/cf/acc1/accounts/${Z32}/storage/kv/namespaces`, 'kv'],
    ['kv：导入', '/kv/acc1/ns1/import', 'kv'],
    ['kv：批量删除', '/kv/acc1/ns1/delete-batch', 'kv'],
    ['r2：账户级', `/cf/acc1/accounts/${Z32}/r2/buckets`, 'r2'],
    ['r2：对象列表', '/r2/acc1/objects', 'r2'],
    ['r2：批量删除（子路径）', '/r2/acc1/objects/batch-delete', 'r2'],
    ['r2：对象复制', '/r2/acc1/object/copy', 'r2'],
    ['r2：桶 CORS 策略', '/r2/acc1/cors', 'r2'],
    ['d1：账户级', `/cf/acc1/accounts/${Z32}/d1/database`, 'd1'],
    ['pages：账户级', `/cf/acc1/accounts/${Z32}/pages/projects`, 'pages'],
    ['未登记：zones 列表', '/cf/acc1/zones', null],
    ['未登记：zone settings', `/cf/acc1/zones/${Z32}/settings`, null],
    ['未登记：R2 S3 凭据管理（仅管理员）', '/r2/acc1/creds', null],
    ['未登记：KV 命名空间列表（根路径）', '/kv/acc1', null],
    ['未登记：空路径', '/', null],
  ];
  for (const [name, p, want] of areas) {
    const got = writeAreaOf(p);
    cases.push([`writeAreaOf：${name}`, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`]);
  }

  // ---- blockedPath：令牌/成员管理端点拦截 ----
  const blocked = [
    ['/user/tokens', '/user/tokens'],
    ['/user/tokens/abc', '/user/tokens'],
    ['/USER/TOKENS（b04 大小写不敏感）', '/USER/TOKENS'],
    ['/accounts/acc1/tokens', '/accounts/acc1/tokens'],
    ['/Accounts/acc1/Tokens（大写变体）', '/Accounts/acc1/Tokens'],
    ['/accounts/acc1/members', '/accounts/acc1/members'],
  ];
  for (const [label, p] of blocked) {
    const got = blockedPath(p, false);
    cases.push([`blockedPath（默认拦截）：${label}`, got === p, `got=${JSON.stringify(got)} want=${JSON.stringify(p)}`]);
    const allowed = blockedPath(p, true);
    cases.push([`blockedPath（ALLOW_TOKEN_MGMT=1 放行）：${label}`, allowed === null, `got=${JSON.stringify(allowed)}`]);
  }
  for (const p of ['/zones', '/user', '/accounts/acc1/storage/kv', '/zones/user/tokens']) {
    const got = blockedPath(p, false);
    cases.push([`blockedPath 不误伤：${p}`, got === null, `got=${JSON.stringify(got)}`]);
  }
  return cases;
}

/** 运行全部用例；返回 { pass, fail, details }（details 仅含失败项） */
export function runPolicyTests(log = null) {
  const results = policyCases().map(([name, ok, detail]) => ({ name, ok: !!ok, detail }));
  const failed = results.filter((r) => !r.ok);
  if (log) {
    for (const r of failed) log(`  FAIL ${r.name} ${r.detail}`);
  }
  return { pass: results.length - failed.length, fail: failed.length, details: failed };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const r = runPolicyTests(console.log);
  console.log(`path-policy 纯函数单测：${r.pass} 通过 / ${r.fail} 失败`);
  if (r.fail) process.exit(1);
}
