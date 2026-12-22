#!/usr/bin/env node
// live-check.mjs — 对着**真实** Cloudflare 账户验证本面板依赖的协议假设
//
// 为什么要这个脚本：仓库里 735 条断言全部跑在本地桩（scripts/cf-stub.mjs）上。
// 桩一致只证明"面板与桩的约定自洽"，不证明"Cloudflare 真的这样"。凡是靠文档推断的
// 端点形状（分页字段、batch 的 patches、值过滤语义…）都应该能在真实账户上被证实或推翻。
//
// 用法：
//   CF_LIVE_TOKEN=<token>            npm run live:check          # 只读检查（默认）
//   CF_LIVE_TOKEN=<token> LIVE_WRITE=1 npm run live:check        # 另跑可回滚的写检查
//   npm run live:check:dry                                       # 对着本地桩跑一遍，不需要令牌
//
// 环境变量：
//   CF_LIVE_TOKEN   必填（dry 模式除外）。建议只勾 Read 权限；跑写检查时再加对应 Edit。
//   CF_LIVE_ACCOUNT 可选，指定账户 ID；不给就取 /accounts 的第一个。
//   CF_API_BASE     可选，覆盖 API 根地址（dry 模式用它指向本地桩）。
//   LIVE_WRITE=1    开启写检查（会在第一个域名下创建/修改/删除一条 TXT 记录，并清理）。
//
// 退出码：0 全部通过（含跳过）；1 有失败；2 环境不满足（无令牌、CI 里误跑）。
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const DRY = process.env.LIVE_DRY === '1' || process.argv.includes('--dry');
const WRITE = process.env.LIVE_WRITE === '1';
const TOKEN = process.env.CF_LIVE_TOKEN || (DRY ? 'dry-mode-token' : '');
const BASE = () => process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4';

const results = [];
const record = (name, state, detail) => {
  results.push({ name, state, detail });
  const mark = state === 'ok' ? 'ok  ' : state === 'skip' ? '--  ' : 'FAIL';
  console.log(`${mark} ${name}${detail ? `  ${detail}` : ''}`);
};

async function api(path, opts = {}) {
  const res = await fetch(`${BASE()}${path}`, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let body = null;
  const text = await res.text();
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 200) }; }
  return { status: res.status, body };
}

const first = (arr) => (Array.isArray(arr) && arr.length ? arr[0] : null);

async function checkReadOnly(ctx) {
  const verify = await api('/user/tokens/verify');
  record('令牌可用（/user/tokens/verify）',
    verify.status === 200 && verify.body && verify.body.success ? 'ok' : 'fail',
    `${verify.status}${verify.body && verify.body.result ? ` ${verify.body.result.status}` : ''}`);
  if (verify.status !== 200) return;

  const accounts = await api('/accounts?per_page=5');
  const account = process.env.CF_LIVE_ACCOUNT
    ? { id: process.env.CF_LIVE_ACCOUNT }
    : first(accounts.body && accounts.body.result);
  record('能列出账户（/accounts）', account ? 'ok' : 'fail',
    account ? `account=${String(account.id).slice(0, 8)}…` : `${accounts.status}`);

  const zones = await api('/zones?per_page=5');
  const zone = first(zones.body && zones.body.result);
  record('能列出域名（/zones）', zone ? 'ok' : 'skip', zone ? zone.name : '账号下没有域名，后续域名相关检查跳过');
  if (!zone) return;

  ctx.zoneId = zone.id;
  ctx.accountId = (account && account.id) || zone.account?.id;

  // 分页字段：面板的 DNS 分页读 result_info.total_count / total_pages
  const page = await api(`/zones/${zone.id}/dns_records?per_page=1&page=1`);
  const info = (page.body && page.body.result_info) || {};
  record('DNS 分页字段（total_count / total_pages 存在）',
    typeof info.total_count === 'number' && typeof info.total_pages === 'number' ? 'ok' : 'fail',
    JSON.stringify({ total_count: info.total_count, total_pages: info.total_pages }));

  // 类型过滤：面板的"按类型筛选"直接把它透传给上游
  const byType = await api(`/zones/${zone.id}/dns_records?per_page=50&type=A`);
  const rows = (byType.body && byType.body.result) || [];
  record('DNS type 过滤生效（返回项全是 A）',
    byType.status === 200 && rows.every((r) => r.type === 'A') ? 'ok' : 'fail',
    `${byType.status} / ${rows.length} 条`);

  // 规则形状：面板"就地编辑"是把整条规则提交回去的，字段名对不上就会丢字段
  const rulesets = await api(`/zones/${zone.id}/rulesets/phases/http_request_cache_settings/entrypoint`);
  const rsRules = (rulesets.body && rulesets.body.result && rulesets.body.result.rules) || [];
  if (rulesets.status === 404) {
    record('缓存规则集入口（entrypoint）', 'skip', '404：该域名还没建缓存规则');
  } else if (rulesets.status !== 200) {
    record('缓存规则集入口（entrypoint）', 'fail', String(rulesets.status));
  } else if (!rsRules.length) {
    record('缓存规则的字段形状', 'skip', '规则集里还没有规则，无法验证字段');
  } else {
    const r0 = rsRules[0];
    const need = ['id', 'action', 'expression', 'enabled'];
    const missing = need.filter((k) => !(k in r0));
    record('缓存规则的字段形状（id/action/expression/enabled）',
      missing.length ? 'fail' : 'ok',
      missing.length ? `缺 ${missing.join(',')}——编辑时会丢字段` : `${rsRules.length} 条`);
  }

  const pageRules = await api(`/zones/${zone.id}/pagerules`);
  const prs = (pageRules.body && pageRules.body.result) || [];
  if (pageRules.status !== 200) {
    record('页面规则可读（/pagerules）', 'fail', String(pageRules.status));
  } else if (!prs.length) {
    record('页面规则字段形状', 'skip', '没有页面规则，无法验证 priority 字段');
  } else {
    // priority 是"编辑不改顺序"的前提：面板 PUT 时会回传它
    const missing = ['id', 'priority', 'status', 'targets', 'actions'].filter((k) => !(k in prs[0]));
    record('页面规则字段形状（含 priority）', missing.length ? 'fail' : 'ok',
      missing.length ? `缺 ${missing.join(',')}——编辑可能改变优先级` : `${prs.length} 条`);
  }

  const email = await api(`/zones/${zone.id}/email/routing`);
  record('Email Routing 可读', [200, 404, 403].includes(email.status) ? 'ok' : 'fail',
    `${email.status}${email.status === 403 ? '（令牌无权限，属正常）' : ''}`);

  // DNSSEC：面板读 status 并按需展示 algorithm/digest/ds 等；形状对不上时卡片会缺字段或误判开关
  const dnssec = await api(`/zones/${zone.id}/dnssec`);
  if (dnssec.status === 403) {
    record('DNSSEC 可读（/zones/:id/dnssec）', 'skip', '403（令牌无该权限）');
  } else if (dnssec.status !== 200) {
    record('DNSSEC 可读（/zones/:id/dnssec）', 'fail', String(dnssec.status));
  } else {
    const r = (dnssec.body && dnssec.body.result) || {};
    const extra = ['algorithm', 'digest_algorithm', 'digest', 'ds', 'key_tag', 'modified_on']
      .filter((k) => k in r);
    record('DNSSEC 字段形状（status + 摘要字段）',
      typeof r.status === 'string' && r.status ? 'ok' : 'fail',
      `status=${r.status} 摘要字段=${extra.length}/6`);
  }

  // TLS 扩展设置：面板从 /settings 集合读取 min_tls_version / tls_1_3 / opportunistic_encryption 与嵌套的 security_header
  const settings = await api(`/zones/${zone.id}/settings`);
  if (settings.status === 403) {
    record('Zone 设置集合可读（TLS 扩展 / HSTS 形状）', 'skip', '403（令牌无该权限）');
  } else if (settings.status !== 200) {
    record('Zone 设置集合可读（TLS 扩展 / HSTS 形状）', 'fail', String(settings.status));
  } else {
    const list = (settings.body && settings.body.result) || [];
    const sm = Object.fromEntries((Array.isArray(list) ? list : []).map((s) => [s.id, s.value]));
    const hsts = sm.security_header && typeof sm.security_header === 'object'
      && sm.security_header.strict_transport_security;
    const okShape = typeof sm.min_tls_version === 'string' && typeof sm.tls_1_3 === 'string'
      && typeof sm.opportunistic_encryption === 'string'
      && hsts && typeof hsts === 'object' && 'enabled' in hsts && 'max_age' in hsts;
    record('Zone 设置集合形状（min_tls_version / tls_1_3 / OE / HSTS 嵌套对象）',
      okShape ? 'ok' : 'fail',
      `min_tls=${sm.min_tls_version} tls1.3=${sm.tls_1_3} oe=${sm.opportunistic_encryption} hsts=${hsts ? 'object' : typeof sm.security_header}`);

    // Zone 设置扩展：开关（on/off）、选择项（cache_level/polish）、数值项（browser_cache_ttl/challenge_ttl）
    const extraSpec = [
      ['browser_check', 'toggle'], ['email_obfuscation', 'toggle'], ['hotlink_protection', 'toggle'],
      ['brotli', 'toggle'], ['http3', 'toggle'], ['websockets', 'toggle'], ['ipv6', 'toggle'],
      ['rocket_loader', 'toggle'], ['webp', 'toggle'],
      ['cache_level', 'cache'], ['polish', 'polish'],
      ['browser_cache_ttl', 'num'], ['challenge_ttl', 'num'],
    ];
    const extraBad = [];
    let extraPresent = 0;
    for (const [id, kind] of extraSpec) {
      if (!(id in sm)) continue;
      extraPresent += 1;
      const v = sm[id];
      const good = kind === 'toggle' ? (v === 'on' || v === 'off')
        : kind === 'cache' ? ['bypass', 'basic', 'simplified', 'aggressive', 'cache_everything'].includes(v)
          : kind === 'polish' ? ['off', 'lossless', 'lossy'].includes(v)
            : typeof v === 'number';
      if (!good) extraBad.push(`${id}=${JSON.stringify(v)}`);
    }
    record('Zone 设置扩展形状（开关 / cache_level / polish / 数值项）',
      extraBad.length === 0 ? 'ok' : 'fail',
      extraBad.length ? extraBad.join(' ') : `${extraPresent}/${extraSpec.length} 项存在且类型合法`);
  }

  // WAF 速率限制规则：面板读 http_ratelimit 入口规则集的 ratelimit 字段（阈值/周期/缓解/特征）
  const rl = await api(`/zones/${zone.id}/rulesets/phases/http_ratelimit/entrypoint`);
  if (rl.status === 403) {
    record('速率限制规则入口可读（http_ratelimit）', 'skip', '403（令牌无该权限）');
  } else if (rl.status === 404) {
    record('速率限制规则入口可读（http_ratelimit）', 'skip', '404：尚未创建限流规则集');
  } else if (rl.status !== 200) {
    record('速率限制规则入口可读（http_ratelimit）', 'fail', String(rl.status));
  } else {
    const rr = (rl.body && rl.body.result) || {};
    const list = Array.isArray(rr.rules) ? rr.rules : null;
    const r0 = list && list[0];
    const lim = r0 && r0.ratelimit;
    const okShape = !!rr.id && Array.isArray(list)
      && (!r0 || (lim && Array.isArray(lim.characteristics) && typeof lim.period === 'number'
        && typeof lim.requests_per_period === 'number'));
    record('速率限制规则形状（ratelimit.characteristics / period / requests_per_period）',
      okShape ? 'ok' : 'fail',
      `${list ? list.length : '?'} 条${r0 ? `，含 ratelimit（period=${lim && lim.period}）` : '（空规则集）'}`);
  }

  // Redirect / URL Rewrite：面板按 phase 读 entrypoint 规则集（404 视为尚未创建）
  for (const [phase, label] of [
    ['http_request_dynamic_redirect', '动态重定向'],
    ['http_request_transform', 'URL 重写'],
  ]) {
    const r = await api(`/zones/${zone.id}/rulesets/phases/${phase}/entrypoint`);
    if (r.status === 403) {
      record(`${label}规则入口可读（${phase}）`, 'skip', '403（令牌无该权限）');
    } else if (r.status === 404) {
      record(`${label}规则入口可读（${phase}）`, 'skip', '404：尚未创建规则集');
    } else if (r.status !== 200) {
      record(`${label}规则入口可读（${phase}）`, 'fail', String(r.status));
    } else {
      const rr = (r.body && r.body.result) || {};
      const list = Array.isArray(rr.rules) ? rr.rules : null;
      const r0 = list && list[0];
      const ap = r0 && r0.action_parameters;
      let shapeOk = !!rr.id && Array.isArray(list);
      let detail = `${list ? list.length : '?'} 条`;
      if (r0) {
        if (phase === 'http_request_dynamic_redirect') {
          const fv = (ap && ap.from_value) || {};
          const tu = fv.target_url || {};
          shapeOk = shapeOk && r0.action === 'redirect' && typeof fv.status_code === 'number'
            && typeof tu.value === 'string' && typeof fv.preserve_query_string === 'boolean';
          detail += `，status_code=${fv.status_code}，target=${typeof tu.value}`;
        } else {
          const uri = (ap && ap.uri) || {};
          const pth = uri.path || {};
          shapeOk = shapeOk && r0.action === 'rewrite' && typeof pth.value === 'string';
          detail += `，action=${r0.action}，path=${typeof pth.value}`;
        }
      }
      record(`${label}规则形状（${phase}）`, shapeOk ? 'ok' : 'fail', detail);
    }
  }

  // Transform 请求/响应头修改：两 phase 的 entrypoint 规则 action=rewrite，headers 对象含 operation + value/expression
  for (const [phase, label] of [
    ['http_request_late_transform', '请求头修改'],
    ['http_response_headers_transform', '响应头修改'],
  ]) {
    const r = await api(`/zones/${zone.id}/rulesets/phases/${phase}/entrypoint`);
    if (r.status === 403) {
      record(`${label}规则入口可读（${phase}）`, 'skip', '403（令牌无该权限）');
    } else if (r.status === 404) {
      record(`${label}规则入口可读（${phase}）`, 'skip', '404：尚未创建规则集');
    } else if (r.status !== 200) {
      record(`${label}规则入口可读（${phase}）`, 'fail', String(r.status));
    } else {
      const rr = (r.body && r.body.result) || {};
      const list = Array.isArray(rr.rules) ? rr.rules : null;
      const r0 = list && list[0];
      let shapeOk = !!rr.id && Array.isArray(list);
      let detail = `${list ? list.length : '?'} 条`;
      if (r0) {
        const hdrs = r0.action_parameters && r0.action_parameters.headers;
        shapeOk = shapeOk && r0.action === 'rewrite' && hdrs && typeof hdrs === 'object'
          && Object.values(hdrs).every((c) => c && ['set', 'add', 'remove'].includes(c.operation)
            && (c.operation === 'remove' || typeof c.value === 'string' || typeof c.expression === 'string'));
        detail += `，action=${r0.action}，headers=${hdrs && typeof hdrs === 'object' ? Object.keys(hdrs).length : '?'}`;
      }
      record(`${label}规则形状（${phase}）`, shapeOk ? 'ok' : 'fail', detail);
    }
  }

  // Origin Rules：http_request_origin entrypoint（action route，action_parameters 至少一项 origin/host_header/sni）
  {
    const r = await api(`/zones/${zone.id}/rulesets/phases/http_request_origin/entrypoint`);
    if (r.status === 403) {
      record('源站覆盖规则入口可读（http_request_origin）', 'skip', '403（令牌无该权限）');
    } else if (r.status === 404) {
      record('源站覆盖规则入口可读（http_request_origin）', 'skip', '404：尚未创建规则集');
    } else if (r.status !== 200) {
      record('源站覆盖规则入口可读（http_request_origin）', 'fail', String(r.status));
    } else {
      const rr = (r.body && r.body.result) || {};
      const list = Array.isArray(rr.rules) ? rr.rules : null;
      const r0 = list && list[0];
      const ap = (r0 && r0.action_parameters) || {};
      const okShape = !!rr.id && Array.isArray(list)
        && (!r0 || (r0.action === 'route'
          && ((ap.origin && typeof ap.origin.host === 'string')
            || typeof ap.host_header === 'string'
            || (ap.sni && typeof ap.sni.value === 'string'))));
      record('源站覆盖规则形状（http_request_origin）',
        okShape ? 'ok' : 'fail',
        `${list ? list.length : '?'} 条${r0 ? `，action=${r0.action}` : '（空规则集）'}`);
    }
  }

  // WAF 托管规则集：账户目录（kind=managed）与 zone 托管入口 execute 规则
  if (ctx.accountId) {
    const mgList = await api(`/accounts/${ctx.accountId}/rulesets`);
    if (mgList.status === 403) {
      record('WAF 托管规则集目录可读（GET /accounts/:id/rulesets）', 'skip', '403（令牌无该权限）');
    } else if (mgList.status !== 200) {
      record('WAF 托管规则集目录可读（GET /accounts/:id/rulesets）', 'fail', String(mgList.status));
    } else {
      const arr = mgList.body && mgList.body.result;
      const managed = Array.isArray(arr) ? arr.filter((rs) => rs && rs.kind === 'managed') : [];
      const shapeOk = Array.isArray(arr)
        && managed.every((rs) => typeof rs.id === 'string' && typeof rs.name === 'string');
      record('WAF 托管规则集目录形状（managed 项含 id/name）',
        shapeOk ? 'ok' : 'fail',
        `${Array.isArray(arr) ? arr.length : '?'} 项，其中 managed ${managed.length} 个`);
    }
  }
  const mgEp = await api(`/zones/${zone.id}/rulesets/phases/http_request_firewall_managed/entrypoint`);
  if (mgEp.status === 403) {
    record('zone 托管规则入口可读（http_request_firewall_managed）', 'skip', '403（令牌无该权限）');
  } else if (mgEp.status === 404) {
    record('zone 托管规则入口可读（http_request_firewall_managed）', 'skip', '404：尚未部署托管规则集');
  } else if (mgEp.status !== 200) {
    record('zone 托管规则入口可读（http_request_firewall_managed）', 'fail', String(mgEp.status));
  } else {
    const rr = (mgEp.body && mgEp.body.result) || {};
    const list = Array.isArray(rr.rules) ? rr.rules : null;
    const r0 = list && list[0];
    const ap = r0 && r0.action_parameters;
    const okShape = !!rr.id && Array.isArray(list)
      && (!r0 || (r0.action === 'execute' && ap && typeof ap.id === 'string' && /^[a-f0-9]{32}$/i.test(ap.id)
        && typeof r0.expression === 'string'
        && (r0.enabled === undefined || typeof r0.enabled === 'boolean')));
    record('zone 托管规则形状（execute + action_parameters.id）',
      okShape ? 'ok' : 'fail',
      `${list ? list.length : '?'} 条${r0 ? `，action=${r0.action}，id=${ap && ap.id ? `${String(ap.id).slice(0, 8)}…` : '?'}` : '（空规则集）'}`);
  }

  if (ctx.accountId) {
    const kv = await api(`/accounts/${ctx.accountId}/storage/kv/namespaces?per_page=5`);
    record('KV 命名空间可读', kv.status === 200 ? 'ok' : 'fail', String(kv.status));

    // KV 前缀过滤：只读也能验语义——用"真实键名"当前缀应恰好命中它自己，
    // 用不可能存在的前缀应当返回空。两条一起才说明 prefix 真的在服务端过滤。
    const ns = first(kv.body && kv.body.result);
    if (!ns) {
      record('KV prefix 过滤语义', 'skip', '没有命名空间');
    } else {
      const keys = await api(`/accounts/${ctx.accountId}/storage/kv/namespaces/${ns.id}/keys?limit=1`);
      const anyKey = first(keys.body && keys.body.result);
      if (!anyKey) {
        record('KV prefix 过滤语义', 'skip', '命名空间里没有键');
      } else {
        const hit = await api(`/accounts/${ctx.accountId}/storage/kv/namespaces/${ns.id}/keys`
          + `?limit=10&prefix=${encodeURIComponent(anyKey.name)}`);
        const hitRows = (hit.body && hit.body.result) || [];
        const miss = await api(`/accounts/${ctx.accountId}/storage/kv/namespaces/${ns.id}/keys`
          + `?limit=10&prefix=${encodeURIComponent('__cfconsole_nonexistent_prefix__')}`);
        const missRows = (miss.body && miss.body.result) || [];
        const okShape = hitRows.some((k) => k.name === anyKey.name)
          && hitRows.every((k) => String(k.name).startsWith(anyKey.name))
          && missRows.length === 0;
        record('KV prefix 过滤语义（命中自身、不命中不存在的键）', okShape ? 'ok' : 'fail',
          `hit=${hitRows.length} miss=${missRows.length}`);
      }
    }

    // 读接口的"形状"：面板到处在假设「result 是数组、元素里有 name/uuid」。
    // 形状不对时列表会静默渲染成空（比报错更难发现），所以单独查。
    // pick 用来从响应里取出"列表"：多数端点是 result 直接为数组，
    // 但 R2 桶列表是 result.buckets（少见的嵌套）——这类不对称正是会让列表静默渲染成空的原因。
    const shape = (name, res, keys, pick = (b) => b && b.result) => {
      if (res.status === 403) return record(name, 'skip', '403（令牌无该权限）');
      if (res.status !== 200) return record(name, 'fail', String(res.status));
      const list = pick(res.body);
      if (!Array.isArray(list)) return record(name, 'fail', `列表不是数组（${typeof list}）`);
      if (!list.length) return record(name, 'skip', '列表为空，无法验证字段');
      const miss = keys.filter((k) => !(k in list[0]));
      return record(name, miss.length ? 'fail' : 'ok',
        miss.length ? `缺 ${miss.join(',')}` : `${list.length} 项`);
    };

    const r2 = await api(`/accounts/${ctx.accountId}/r2/buckets`);
    shape('R2 桶列表形状（result.buckets 数组 + name）', r2, ['name'],
      (b) => b && b.result && b.result.buckets);

    const bucket = first(r2.body && r2.body.result && r2.body.result.buckets);
    if (bucket) {
      // 生命周期：面板读的是 result.rules（可能是空数组），"整体替换"语义就靠它
      const lc = await api(`/accounts/${ctx.accountId}/r2/buckets/${encodeURIComponent(bucket.name)}/lifecycle`);
      if (lc.status === 403) record('R2 生命周期返回形状（result.rules）', 'skip', '403');
      else if (lc.status === 404) record('R2 生命周期返回形状（result.rules）', 'skip', '404：该桶没配生命周期');
      else if (lc.status !== 200) record('R2 生命周期返回形状（result.rules）', 'fail', String(lc.status));
      else {
        const rules = lc.body && lc.body.result && lc.body.result.rules;
        record('R2 生命周期返回形状（result.rules 是数组）', Array.isArray(rules) ? 'ok' : 'fail',
          Array.isArray(rules) ? `${rules.length} 条规则` : `result.rules=${typeof rules}`);
      }
      // CORS：面板读 result.rules[].allowed.{origins,methods,headers} / exposeHeaders / maxAgeSeconds
      const cors = await api(`/accounts/${ctx.accountId}/r2/buckets/${encodeURIComponent(bucket.name)}/cors`);
      if (cors.status === 403) record('R2 桶 CORS 策略形状（rules[].allowed）', 'skip', '403');
      else if (cors.status === 404) record('R2 桶 CORS 策略形状（rules[].allowed）', 'skip', '404：该桶未配置 CORS');
      else if (cors.status !== 200) record('R2 桶 CORS 策略形状（rules[].allowed）', 'fail', String(cors.status));
      else {
        const rules = cors.body && cors.body.result && cors.body.result.rules;
        if (!Array.isArray(rules)) {
          record('R2 桶 CORS 策略形状（rules[].allowed）', 'fail', `result.rules=${typeof rules}`);
        } else if (!rules.length) {
          record('R2 桶 CORS 策略形状（rules[].allowed）', 'skip', '规则为空，无法验证字段');
        } else {
          const okShape = rules.every((r) => r && r.allowed
            && Array.isArray(r.allowed.origins) && r.allowed.origins.length > 0
            && r.allowed.origins.every((o) => typeof o === 'string')
            && Array.isArray(r.allowed.methods) && r.allowed.methods.length > 0
            && r.allowed.methods.every((m) => typeof m === 'string')
            && (r.allowed.headers === undefined || (Array.isArray(r.allowed.headers)
              && r.allowed.headers.every((h) => typeof h === 'string')))
            && (r.exposeHeaders === undefined || (Array.isArray(r.exposeHeaders)
              && r.exposeHeaders.every((h) => typeof h === 'string')))
            && (r.maxAgeSeconds === undefined || (typeof r.maxAgeSeconds === 'number'
              && r.maxAgeSeconds >= 0 && r.maxAgeSeconds <= 86400)));
          record('R2 桶 CORS 策略形状（rules[].allowed）', okShape ? 'ok' : 'fail',
            `${rules.length} 条规则，首条 ${(rules[0].allowed && rules[0].allowed.origins || []).length} 个 origin`);
        }
      }
    } else {
      record('R2 生命周期返回形状（result.rules）', 'skip', '没有桶');
      record('R2 桶 CORS 策略形状（rules[].allowed）', 'skip', '没有桶');
    }

    const pages = await api(`/accounts/${ctx.accountId}/pages/projects`);
    shape('Pages 项目形状（数组 + name）', pages, ['name']);
    {
      const pageList = Array.isArray(pages.body && pages.body.result) ? pages.body.result : [];
      const pj = pageList[0];
      if (pages.status === 200 && pj) {
        const pdetail = await api(`/accounts/${ctx.accountId}/pages/projects/${encodeURIComponent(pj.name)}`);
        const pb = pdetail.body && pdetail.body.result;
        const detailOk = pdetail.status === 200 && !!pb
          && !!pb.build_config && typeof pb.build_config === 'object'
          && !!pb.deployment_configs && typeof pb.deployment_configs === 'object'
          && !!pb.deployment_configs.production && typeof pb.deployment_configs.production === 'object'
          && (!pb.deployment_configs.production.env_vars
            || typeof pb.deployment_configs.production.env_vars === 'object');
        record('Pages 项目详情形状（build_config / deployment_configs）',
          detailOk ? 'ok' : ([403, 404].includes(pdetail.status) ? 'skip' : 'fail'),
          `${pdetail.status}${pb && pb.build_config ? ` build_command=${String(pb.build_config.build_command || '').slice(0, 24)}` : ''}`);
        const pdeps = await api(`/accounts/${ctx.accountId}/pages/projects/${encodeURIComponent(pj.name)}/deployments`);
        const dlist = Array.isArray(pdeps.body && pdeps.body.result) ? pdeps.body.result : null;
        const depShapeOk = pdeps.status === 200 && Array.isArray(dlist)
          && dlist.every((d) => typeof d.id === 'string' && typeof d.environment === 'string'
            && d.latest_stage && typeof d.latest_stage.status === 'string');
        record('Pages 部署列表形状（id / environment / latest_stage.status）',
          depShapeOk ? 'ok' : ([403, 404].includes(pdeps.status) ? 'skip' : 'fail'),
          `${pdeps.status}${dlist ? ` ${dlist.length} 条` : ''}`);
        const d0 = first(dlist) || {};
        if (depShapeOk && d0.id) {
          const logs = await api(`/accounts/${ctx.accountId}/pages/projects/${encodeURIComponent(pj.name)}/deployments/${encodeURIComponent(d0.id)}/history/logs`);
          const lb = logs.body && logs.body.result;
          const logOk = logs.status === 200 && !!lb && Array.isArray(lb.data)
            && (lb.data.length === 0 || (typeof lb.data[0].line === 'string' && typeof lb.data[0].ts === 'string'));
          record('Pages 部署构建日志形状（result.data[line/ts]）',
            logOk ? 'ok' : ([403, 404].includes(logs.status) ? 'skip' : 'fail'),
            `${logs.status}${lb && Array.isArray(lb.data) ? ` ${lb.data.length} 行` : ''}`);
        } else {
          record('Pages 部署构建日志形状（result.data[line/ts]）', 'skip', '没有可用部署');
        }
      } else {
        record('Pages 项目详情形状（build_config / deployment_configs）', 'skip', '没有 Pages 项目');
        record('Pages 部署列表形状（id / environment / latest_stage.status）', 'skip', '没有 Pages 项目');
        record('Pages 部署构建日志形状（result.data[line/ts]）', 'skip', '没有 Pages 项目');
      }
    }

    const scripts = await api(`/accounts/${ctx.accountId}/workers/scripts`);
    shape('Workers 脚本形状（数组 + id）', scripts, ['id']);

    const d1 = await api(`/accounts/${ctx.accountId}/d1/database`);
    shape('D1 数据库形状（数组 + uuid）', d1, ['uuid']);

    const addrs = await api(`/accounts/${ctx.accountId}/email/routing/addresses`);
    if ([200].includes(addrs.status)) {
      const list = addrs.body && addrs.body.result;
      const a0 = first(list) || {};
      const idFields = ['id', 'tag', 'email'].filter((k) => k in a0);
      record('Email 目标地址可读', Array.isArray(list) ? 'ok' : 'fail', `${list.length} 个`);
      // 面板删除时用 email 当 identifier。这里只报告 API 提供了哪些标识字段，
      // 便于判断是否该改用更稳定的那个（若 email 不是合法 identifier，删除会 4xx）。
      record('Email 地址的标识字段（面板用 email 当 identifier）',
        idFields.length ? 'ok' : 'fail',
        idFields.length ? `可用：${idFields.join(' / ')}` : '返回里既没有 id 也没有 tag/email');
    } else {
      record('Email 目标地址可读', [403, 404].includes(addrs.status) ? 'skip' : 'fail',
        `${addrs.status}${addrs.status === 403 ? '（需 Email Routing 权限）' : ''}`);
    }
  }
}

/**
 * 写检查：只做一条 TXT 记录，走完"创建 → batch patches 改 TTL → 读回 → 删除"。
 * 这条链路覆盖了两个功能（批量改 TTL、批量删除）共用的 `dns_records/batch` 载荷形状，
 * 也是本仓库里**最值得在真实账户上验一次**的推断。
 */
async function checkWrites(ctx) {
  if (!ctx.zoneId) return record('写检查（DNS batch）', 'skip', '没有可用域名');

  const name = `_cfconsole-live-${Date.now().toString(36)}`;
  const created = await api(`/zones/${ctx.zoneId}/dns_records`, {
    method: 'POST',
    body: { type: 'TXT', name, content: '"live-check"', ttl: 60 },
  });
  const id = created.body && created.body.result && created.body.result.id;
  record('创建 TXT 记录（POST /dns_records）', id ? 'ok' : 'fail',
    id ? id : `${created.status} ${JSON.stringify(created.body).slice(0, 120)}`);
  if (!id) return;

  try {
    const patched = await api(`/zones/${ctx.zoneId}/dns_records/batch`, {
      method: 'POST',
      body: { patches: [{ id, ttl: 300 }] },
    });
    const applied = patched.body && patched.body.result && patched.body.result.patches;
    record('batch 的 patches 可用（面板的"批量改 TTL"依赖它）',
      patched.status === 200 && Array.isArray(applied) && applied.length === 1 ? 'ok' : 'fail',
      `${patched.status} patches=${Array.isArray(applied) ? applied.length : 'n/a'}`);

    const after = await api(`/zones/${ctx.zoneId}/dns_records/${id}`);
    const ttl = after.body && after.body.result && after.body.result.ttl;
    record('patches 真的改了 TTL（读回 300）', ttl === 300 ? 'ok' : 'fail', `ttl=${ttl}`);
  } finally {
    const del = await api(`/zones/${ctx.zoneId}/dns_records/${id}`, { method: 'DELETE' });
    record('清理测试记录（DELETE /dns_records/:id）', del.status === 200 ? 'ok' : 'fail',
      `${del.status}${del.status === 200 ? '' : ' —— 请手动删除 ' + name}`);
  }
}

async function startDryStub() {
  // 干跑：拉起本地桩，把 API 根指过去。用来证明脚本自身的请求形状与断言是自洽的，
  // 同时让没有令牌的人也能看到输出长什么样。
  const stubPort = await new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
  const child = spawn(process.execPath, [path.join(HERE, 'cf-stub.mjs')], {
    env: { ...process.env, STUB_PORT: String(stubPort) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const url = `http://127.0.0.1:${stubPort}/client/v4`;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${url}/zones`);
      if (r.ok) break;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { child, url };
}

(async () => {
  if (process.env.CI === '1' && !DRY) {
    console.error('live-check 只对真实账户运行，不要在 CI 里跑（本仓库 CI 用 npm test）。');
    process.exit(2);
  }
  if (!TOKEN) {
    console.error('缺少 CF_LIVE_TOKEN。只读检查用一个 Read 权限的 Token 即可；');
    console.error('若只想看这个脚本怎么工作，用 npm run live:check:dry（不需要令牌）。');
    process.exit(2);
  }

  let stub = null;
  if (DRY) {
    stub = await startDryStub();
    process.env.CF_API_BASE = stub.url;
    console.log(`[dry] 对着本地桩运行：${stub.url}\n`);
  }

  console.log(`目标：${BASE()}`);
  console.log(`模式：只读${WRITE ? ' + 写检查（会创建并清理一条 TXT）' : '（要跑写检查加 LIVE_WRITE=1）'}\n`);

  const ctx = {};
  try {
    await checkReadOnly(ctx);
    if (WRITE) await checkWrites(ctx);
    else record('写检查（DNS batch / 批量删除载荷）', 'skip', '未开启 LIVE_WRITE=1');
  } catch (e) {
    record('检查过程异常', 'fail', e.message);
  } finally {
    if (stub) stub.child.kill();
  }

  const ok = results.filter((r) => r.state === 'ok').length;
  const bad = results.filter((r) => r.state === 'fail').length;
  const skip = results.filter((r) => r.state === 'skip').length;
  console.log(`\n结果: ${ok} 通过, ${bad} 失败, ${skip} 跳过`);
  if (bad) {
    console.log('失败的项就是"桩与真实服务可能不一致"的地方，优先核对官方文档或直接调整实现。');
  }
  process.exit(bad ? 1 : 0);
})();
