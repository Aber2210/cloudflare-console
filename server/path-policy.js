// path-policy.js — 通用代理的路径安全策略（纯函数，无 I/O、无请求上下文）
//
// 为什么单独一层：这些判定原先内联在 router.js 的 handleApi 闭包里，只能靠端到端 smoke 覆盖；
// 抽成纯函数后可以直接枚举编码/斜杠/点段用例（scripts/path-policy-test.mjs），
// 也是后续拆路由的前置。所有规则都保持原行为：判定必须作用在"上游解码后真正会走的路径"上。
'use strict';

// ---------- 敏感端点（令牌/成员管理）----------
// 允许铸造/列举长期令牌的端点默认禁止，避免被盗会话升级为持久化后门
const SENSITIVE_RE = [
  // b04 / N-03：必须大小写不敏感。旧写法只匹配小写，`/USER/TOKENS`、`/Accounts/<id>/Tokens`
  // 这类大写变体会绕过拦截被原样透传——上游若按不敏感路由，等于把令牌管理端点放出去了。
  /^\/user\/tokens(\/|$)/i,
  /^\/accounts\/[\w-]+\/tokens(\/|$)/i,
  /^\/accounts\/[\w-]+\/members(\/|$)/i,
];
const ALLOW_TOKEN_MGMT = process.env.ALLOW_TOKEN_MGMT === '1';

// ---------- 写区域划分 ----------
// editor 角色按区域授权（只对写操作生效）。顺序无关，命中即返回。
// 未登记的端点 → null → editor 被拒绝（fail-closed）。
const WRITE_AREA_RULES = [
  ['dns', /^\/cf\/[\w-]+\/zones\/[a-f0-9]{32}\/dns_records(\/|$)/i],
  ['dns', /^\/cf\/[\w-]+\/zones\/[a-f0-9]{32}\/dns_records\/batch$/i],
  ['dns', /^\/cf\/[\w-]+\/zones\/[a-f0-9]{32}\/dnssec(\/|$)/i],
  ['cache', /^\/cf\/[\w-]+\/zones\/[a-f0-9]{32}\/(purge_cache|cache_rules|page_rules)(\/|$)/i],
  ['workers', /^\/cf\/[\w-]+\/accounts\/[a-f0-9]{32}\/workers(\/|$)/i],
  // 域名级 Worker 路由（/zones/:id/workers/routes）也算 workers 区域：
  // 它不归 accounts 前缀那条规则管，漏了会让"只给 workers 权限"的 editor 连路由都改不了。
  ['workers', /^\/cf\/[\w-]+\/zones\/[a-f0-9]{32}\/workers(\/|$)/i],
  ['workers', /^\/workers\/[\w-]+\/[\w.-]+\/rollback$/],
  // 账户级资源：KV / R2 / D1。只登记"数据面"端点，
  // 凭据管理（/r2/:acc/creds）刻意不在其中——那把 S3 密钥指向哪里，属于账户级信任，只有管理员能改。
  ['kv', /^\/cf\/[\w-]+\/accounts\/[a-f0-9]{32}\/storage\/kv(\/|$)/i],
  ['kv', /^\/kv\/[\w-]+\/[\w-]+\/import$/],
  ['kv', /^\/kv\/[\w-]+\/[\w-]+\/delete-batch$/],
  ['r2', /^\/cf\/[\w-]+\/accounts\/[a-f0-9]{32}\/r2(\/|$)/i],
  ['r2', /^\/r2\/[\w-]+\/(lifecycle|domains|objects|object|multipart|cors)(\/|$)/],
  ['d1', /^\/cf\/[\w-]+\/accounts\/[a-f0-9]{32}\/d1(\/|$)/i],
  ['pages', /^\/cf\/[\w-]+\/accounts\/[a-f0-9]{32}\/pages(\/|$)/i],
];

/** 写操作所属区域（dns/cache/workers/kv/r2/d1/pages）；未登记返回 null（fail-closed） */
function writeAreaOf(p) {
  const hit = WRITE_AREA_RULES.find(([, re]) => re.test(p));
  return hit ? hit[0] : null;
}

/**
 * 命中令牌/成员管理端点则返回该路径（403），否则 null。
 * 第二个参数便于单测覆盖开关两态；生产调用不传，沿用进程启动时的 ALLOW_TOKEN_MGMT。
 */
function blockedPath(apiPath, allowTokenMgmt = ALLOW_TOKEN_MGMT) {
  if (allowTokenMgmt) return null;
  return SENSITIVE_RE.some((re) => re.test(apiPath)) ? apiPath : null;
}

// KV 值读取是唯一允许 %2F 的位置：KV 的 key 官方要求整段 URL 编码，key 里带 / 是常态，
// 否则值读取会直接坏掉；解码后仍会检查有无 .. 段，所以放行不等于丢掉守卫。
const KV_VALUE_SEGMENT = /^\/accounts\/[\w-]+\/storage\/kv\/namespaces\/[\w-]+\/values\/[^/]+$/i;

/**
 * 通用代理路径的归一化与安全判定。
 * 返回 `{ ok: true, path }`（path 为解码后的判定路径）或 `{ ok: false, status, error }`。
 *
 * 路径段安全：安全判定必须作用在"上游解码后真正会走的路径"上。WHATWG URL 不解码 %2F/%2e，
 * 于是 includes('..')、SENSITIVE_RE、/zones/<id>/ 全部失配，请求却照样被转发。
 * 这里先解码，再用解码结果做全部判定；同时拒绝会改变路径结构的编码：
 *   %5C / %2E / %25 一律拒绝（反斜杠、编码的点段、二次解码的入口）；
 *   %2F 只对"单个键值段"放行（见 KV_VALUE_SEGMENT）。
 * 为什么不干脆拒绝所有 %：Email Routing 的地址里 @ 被编码成 %40，一刀切会打断功能。
 *
 * 双斜杠拒绝：连续斜杠也是同一类"守卫与上游看到的不是同一条路径"。//user/tokens 既躲开 SENSITIVE_RE
 * （锚点是 ^/user/），又会被 nginx 的 merge_slashes 合并成 /user/tokens——实测能返回 200 并真的打到
 * 令牌铸造端点。CF 的端点里没有空段，直接拒绝，不要试图"归一化后放行"。
 */
function checkProxyPath(apiPath) {
  const p = String(apiPath || '');
  if (/\/{2,}/.test(p)) {
    return { ok: false, status: 400, error: '路径不能包含连续的斜杠' };
  }
  let judgedPath = p;
  if (p.includes('%')) {
    try {
      judgedPath = decodeURIComponent(p);
    } catch {
      return { ok: false, status: 400, error: '路径编码非法' };
    }
    // R2-4：%25 是"二次解码"的入口，任何位置都不能放行——放行等于把判定权交给上游。
    // 文案给出可执行方案：KV 键名由前端 encodeURIComponent 生成，用户无法"改成未编码"。
    if (/%25/i.test(p)) {
      return {
        ok: false,
        status: 400,
        error: '该路径包含无法安全转义的编码（常见于键名中的 %）。'
          + '请用 wrangler 操作该键，或改用不含 % 的键名',
      };
    }
    if (/%5c|%2e/i.test(p)
      || (/%2f/i.test(p) && !KV_VALUE_SEGMENT.test(p))
      || /[\x00-\x1f\x7f]/.test(judgedPath)
      || judgedPath.includes('\\')
      || judgedPath.split('/').some((seg) => seg === '..' || seg === '.')) {
      return { ok: false, status: 400, error: '路径不能包含会改变路径结构的百分号编码，请直接使用未编码的端点路径' };
    }
  }
  // R2-4：`..` 必须按**段**判定，不能用子串。KV 的键是任意字符串，
  // config..bak / release..notes / a.. 都是合法键名——旧实现用 includes('..')
  // 让这些键的读、写、删全部 400，且同一个函数里解码分支已经是段级判定（两套口径）。
  if (p.split(/[\\/]/).some((seg) => seg === '..' || seg === '.')
    || p.includes('\\') || /[\x00-\x1f\x7f]/.test(p)) {
    return { ok: false, status: 400, error: '非法路径' };
  }
  return { ok: true, path: judgedPath };
}

module.exports = {
  writeAreaOf,
  blockedPath,
  checkProxyPath,
  SENSITIVE_RE,
  WRITE_AREA_RULES,
  ALLOW_TOKEN_MGMT,
};
